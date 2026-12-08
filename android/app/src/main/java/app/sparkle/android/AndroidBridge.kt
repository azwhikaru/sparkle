package app.sparkle.android

import android.app.AlertDialog
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.webkit.JavascriptInterface
import android.webkit.WebView
import okhttp3.*
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.concurrent.CompletableFuture
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit

class AndroidBridge(private val activity: Context, private val view: WebView) {
    private val host get() = activity as? MainActivity
    private val workers = Executors.newCachedThreadPool()
    private val scheduler = Executors.newSingleThreadScheduledExecutor()
    private val handler = Handler(Looper.getMainLooper())
    private val http = OkHttpClient.Builder().connectTimeout(15, TimeUnit.SECONDS).readTimeout(60, TimeUnit.SECONDS).build()
    private val sockets = mutableMapOf<String, WebSocket>()
    private val socketPaths = mutableMapOf<String, String>()
    private var memoryTask: ScheduledFuture<*>? = null
    private var watching = false
    private var paused = false
    private var connectionInterval = 500
    private var logLevel = "info"
    private var maxLogEntries = 500
    private var connectionsActive = false
    private var logsLive = false
    private var siderVisible = true
    private var trafficOnly = false
    private val logLock = Any()
    private val pendingLogs = ArrayDeque<JSONObject>()
    private var logFlushScheduled = false
    private val logDateFormat = ThreadLocal.withInitial { SimpleDateFormat("yyyy/M/d HH:mm:ss", Locale.getDefault()) }
    @Volatile private var closed = false
    private val listener: (String, Any?) -> Unit = { event, value ->
        send(JSONObject().put("event", event).put("args", JSONArray().put(value ?: JSONObject.NULL)))
        if (event == "core-started" && watching) handler.post { watch("ALL") }
    }
    init { CoreEngine.subscribe(listener) }

    private fun send(message: JSONObject) {
        handler.post {
            if (!closed) view.evaluateJavascript("window.__sparkleReceive?.(${message})", null)
        }
    }
    @JavascriptInterface fun postMessage(text: String) {
        if (closed) return
        workers.execute {
            var id = ""
            try {
                val request = JSONObject(text)
                id = request.getString("id")
                val result = dispatch(request.getString("method"), request.optJSONObject("params") ?: JSONObject())
                send(JSONObject().put("id", id).put("result", result ?: JSONObject.NULL))
            } catch (error: Throwable) {
                send(JSONObject().put("id", id).put("error", error.cause?.message ?: error.message ?: error.toString()))
            }
        }
    }
    private fun dispatch(method: String, params: JSONObject): Any? = when (method) {
        "info" -> CoreEngine.info().put("sdk", android.os.Build.VERSION.SDK_INT).put("insets", host?.systemInsets() ?: JSONObject().put("top", 0).put("bottom", 0))
        "status" -> CoreEngine.status()
        "appearance" -> { host?.updateAppearance(params.optBoolean("dark")); null }
        "rendererReady" -> { host?.onRendererReady(); null }
        "notification" -> {
            if (host == null || host!!.requestNotificationPermission().get(120, TimeUnit.SECONDS)) AndroidNotifications.post(activity, params) else false
        }
        "dismissNotification" -> { AndroidNotifications.dismiss(activity, params.getString("id")); null }
        "readState" -> CoreEngine.readState()
        "saveState" -> {
            val result = CompletableFuture<Unit>()
            CoreEngine.executor.execute {
                runCatching { checkState(params); CoreEngine.saveState(params.getString("state")) }.onSuccess { result.complete(Unit) }.onFailure { result.completeExceptionally(it) }
            }
            result.get(30, TimeUnit.SECONDS)
            null
        }
        "commit" -> {
            val complete = CompletableFuture<Unit>()
            CoreEngine.executor.execute {
                runCatching { checkState(params); CoreEngine.commit(params.getString("state"), params.getString("yaml"), params.getJSONObject("options"), params.optBoolean("forceCore")) }
                    .onSuccess { complete.complete(Unit) }.onFailure { complete.completeExceptionally(it) }
            }
            complete.get(90, TimeUnit.SECONDS)
            CoreEngine.status()
        }
        "startVpn" -> {
            check(host?.requestVpnPermission()?.get(180, TimeUnit.SECONDS) == true) { "未授予 VPN 权限" }
            val status = CoreEngine.requestStart(params.getJSONObject("options")).get(60, TimeUnit.SECONDS)
            host?.promptNotificationPermissionOnce()
            status
        }
        "showFloating" -> {
            check(host?.requestOverlayPermission()?.get(180, TimeUnit.SECONDS) == true) { "未授予悬浮窗权限" }
            activity.startForegroundService(Intent(activity, OverlayService::class.java)); null
        }
        "hideFloating" -> { activity.stopService(Intent(activity, OverlayService::class.java)); null }
        "wifiPermission" -> host?.requestWifiPermission()?.get(180, TimeUnit.SECONDS) == true
        "networkDetection" -> { AndroidNetworkMonitor.evaluate(); null }
        "autoRun" -> {
            if (params.optBoolean("enable")) check(host?.requestVpnPermission()?.get(180, TimeUnit.SECONDS) == true) { "未授予 VPN 权限" }
            AndroidPlatform.dispatch(method, params, activity)
        }
        "stopVpn" -> CoreEngine.stop().get(30, TimeUnit.SECONDS)
        "controller" -> {
            check(CoreEngine.ready) { "Mihomo 尚未就绪" }
            val path = params.getString("path")
            require(path.startsWith("/") && !path.startsWith("//"))
            val verb = params.optString("method", "GET")
            val body = if (verb in listOf("GET", "HEAD")) null
                else params.opt("body")?.toString().orEmpty().toRequestBody("application/json".toMediaType())
            val request = Request.Builder().url("${CoreEngine.controllerUrl}$path")
                .header("Authorization", "Bearer ${CoreEngine.secret}").method(verb, body).build()
            val callClient = if (path.startsWith("/upgrade/ui")) http.newBuilder().readTimeout(95, TimeUnit.SECONDS).callTimeout(100, TimeUnit.SECONDS).build() else http
            callClient.newCall(request).execute().use { response ->
                val text = response.body?.string().orEmpty()
                check(response.isSuccessful) { text.ifEmpty { "Mihomo HTTP ${response.code}" } }
                text
            }
        }
        "fetch" -> {
            val uri = Uri.parse(params.getString("url"))
            require(uri.scheme in listOf("http", "https")) { "仅支持 HTTP/HTTPS 地址" }
            val builder = Request.Builder().url(uri.toString())
            val verb = params.optString("method", "GET")
            if (verb in listOf("GET", "HEAD")) builder.method(verb, null)
            else builder.method(verb, (if (params.has("bodyBase64")) android.util.Base64.decode(params.getString("bodyBase64"), android.util.Base64.DEFAULT) else params.optString("body").toByteArray(Charsets.UTF_8)).toRequestBody(null))
            params.optJSONObject("headers")?.let { headers -> headers.keys().forEach { name -> builder.header(name, headers.getString(name)) } }
            params.optString("userAgent").takeIf { it.isNotEmpty() }?.let { builder.header("User-Agent", it) }
            val clientBuilder = http.newBuilder().callTimeout(params.optLong("timeout", 60000).coerceIn(100, 120000), TimeUnit.MILLISECONDS)
            if (params.optBoolean("noRedirects")) clientBuilder.followRedirects(false).followSslRedirects(false)
            val fingerprint = params.optString("fingerprint").replace(":", "").lowercase()
            if (fingerprint.isNotEmpty() && fingerprint != "null") {
                require(fingerprint.matches(Regex("[a-f0-9]{64}"))) { "证书指纹必须为 SHA-256" }
                val factory = javax.net.ssl.TrustManagerFactory.getInstance(javax.net.ssl.TrustManagerFactory.getDefaultAlgorithm())
                factory.init(null as java.security.KeyStore?)
                val original = factory.trustManagers.filterIsInstance<javax.net.ssl.X509TrustManager>().first()
                val pinned = object : javax.net.ssl.X509TrustManager {
                    override fun getAcceptedIssuers() = original.acceptedIssuers
                    override fun checkClientTrusted(chain: Array<out java.security.cert.X509Certificate>, auth: String) = original.checkClientTrusted(chain, auth)
                    override fun checkServerTrusted(chain: Array<out java.security.cert.X509Certificate>, auth: String) {
                        original.checkServerTrusted(chain, auth)
                        val hash = java.security.MessageDigest.getInstance("SHA-256").digest(chain.first().encoded).joinToString("") { "%02x".format(it) }
                        if (hash != fingerprint) throw java.security.cert.CertificateException("订阅证书指纹不匹配")
                    }
                }
                val ssl = javax.net.ssl.SSLContext.getInstance("TLS").apply { init(null, arrayOf(pinned), null) }
                clientBuilder.sslSocketFactory(ssl.socketFactory, pinned)
            }
            val client = clientBuilder.applyOptionalProxy(params).build()
            client.newCall(builder.build()).execute().use { response ->
                val allowed = params.optJSONArray("allowStatuses")
                check(response.isSuccessful || (0 until (allowed?.length() ?: 0)).any { allowed!!.optInt(it) == response.code }) { "请求失败：HTTP ${response.code}" }
                val body = response.body ?: error("下载内容为空")
                require(body.contentLength() <= 16 * 1024 * 1024) { "文件超过 16 MB" }
                val output = java.io.ByteArrayOutputStream()
                body.byteStream().use { input ->
                    val buffer = ByteArray(8192)
                    while (true) {
                        val count = input.read(buffer)
                        if (count < 0) break
                        require(output.size() + count <= 16 * 1024 * 1024) { "文件超过 16 MB" }
                        output.write(buffer, 0, count)
                    }
                }
                val bytes = output.toByteArray()
                require(bytes.size <= 16 * 1024 * 1024) { "文件超过 16 MB" }
                JSONObject().put("text", if (params.optBoolean("binary")) "" else bytes.toString(Charsets.UTF_8)).put("status", response.code)
                    .apply { if (params.optBoolean("binary")) put("base64", android.util.Base64.encodeToString(bytes, android.util.Base64.NO_WRAP)) }
                    .put("headers", JSONObject(response.headers.toMultimap().mapValues { it.value.joinToString(",") }))
            }
        }
        "readTextFile" -> {
            val path = params.getString("path")
            if (path.startsWith("content:")) activity.contentResolver.openInputStream(Uri.parse(path))!!.bufferedReader().use { it.readText() }
            else CoreEngine.managedFile(path).readText()
        }
        "pickFile" -> {
            // A DOM file input uses the same system picker via WebChromeClient.
            error("请使用页面中的文件选择器")
        }
        "writeTextFile" -> { CoreEngine.writeManagedFile(params.getString("path"), params.getString("text")); null }
        "clipboardWrite" -> { handler.post {
            activity.getSystemService(ClipboardManager::class.java).setPrimaryClip(ClipData.newPlainText("Sparkle", params.getString("text")))
        }; null }
        "clipboardRead" -> {
            val result = CompletableFuture<String>()
            handler.post { result.complete(activity.getSystemService(ClipboardManager::class.java).primaryClip?.getItemAt(0)?.coerceToText(activity)?.toString().orEmpty()) }
            result.get(10, TimeUnit.SECONDS)
        }
        "appName" -> runCatching {
            val raw = params.optString("package")
            val pkg = raw.substringBefore(':')
            if (pkg.isEmpty()) "" else activity.packageManager.getApplicationLabel(activity.packageManager.getApplicationInfo(pkg, 0)).toString()
        }.getOrElse { params.optString("package") }
        "openExternal" -> { handler.post {
            val uri = Uri.parse(params.getString("url"))
            if (uri.scheme in listOf("http", "https")) activity.startActivity(Intent(Intent.ACTION_VIEW, uri))
        }; null }
        "alert" -> { handler.post { AlertDialog.Builder(activity).setMessage(params.optString("text")).setPositiveButton("确定", null).show() }; null }
        "background" -> { handler.post { host?.moveTaskToBack(true) }; null }
        "scheduleMaintenance" -> { BackgroundTasks.schedule(activity); null }
        "substoreInfo", "substoreStart" -> SubStoreHost.start(activity)
        "substoreStop" -> { SubStoreHost.stopServer(); null }
        "substoreStopBackend" -> { SubStoreHost.stopBackend(); null }
        "backState" -> { host?.setCanGoBack(params.optBoolean("canGoBack")); null }
        "updateFloating" -> { CoreEngine.emit("android-state-updated"); null }
        "substoreReady" -> { SubStoreHost.markReady(); null }
        "substoreScript" -> SubStoreHost.script(activity)
        "substoreResponse" -> { SubStoreHost.complete(params); null }
        "substoreCache" -> SubStoreHost.cache(activity)
        "restoreSubstoreCache" -> { SubStoreHost.restoreCache(activity, params.getJSONObject("cache")); null }
        "installSubstoreAsset" -> { SubStoreHost.install(activity, params); null }
        "maintenanceFinished" -> { BackgroundTasks.finish(params.getString("id"), params.optString("error")); null }
        "ensureCore" -> {
            val result = CompletableFuture<Unit>()
            CoreEngine.executor.execute { runCatching { CoreEngine.restore() }.onSuccess { result.complete(Unit) }.onFailure { result.completeExceptionally(it) } }
            result.get(30, TimeUnit.SECONDS)
            CoreEngine.status()
        }
        "watch" -> { handler.post {
            connectionInterval = params.optInt("interval", connectionInterval).coerceIn(100, 10000)
            logLevel = params.optString("level", logLevel).takeIf { it in listOf("debug", "info", "warning", "error", "silent") } ?: "info"
            maxLogEntries = params.optInt("maxLogEntries", maxLogEntries).coerceIn(50, 10000)
            if (params.has("connections")) connectionsActive = params.optBoolean("connections")
            if (params.has("logsLive")) logsLive = params.optBoolean("logsLive")
            if (params.has("siderVisible")) siderVisible = params.optBoolean("siderVisible")
            trafficOnly = params.optBoolean("trafficOnly", trafficOnly)
            val reconnect = params.optString("reconnect").takeIf { it.isNotEmpty() }
            watching = true
            watch(reconnect)
            if (logsLive && !paused) flushLogs()
        }; null }
        "clearLogBuffer" -> {
            synchronized(logLock) { pendingLogs.clear() }
            null
        }
        else -> AndroidPlatform.dispatch(method, params, activity)
    }

    private fun checkState(params: JSONObject) {
        if (params.has("expectedState")) {
            val expected = if (params.isNull("expectedState")) null else params.getString("expectedState")
            check(expected == CoreEngine.readState()) { "配置已由后台任务更新，请重试" }
        }
    }

    fun setPaused(value: Boolean) {
        handler.post {
            if (closed || paused == value) return@post
            paused = value
            watch()
            if (!paused && logsLive) flushLogs()
        }
    }

    private fun watch(reconnect: String? = null) {
        if (!CoreEngine.ready || closed || !watching) {
            sockets.values.forEach { it.cancel() }
            sockets.clear()
            socketPaths.clear()
            stopMemoryTicker()
            return
        }
        val desired = linkedMapOf<String, String>()
        if (!paused && (trafficOnly || siderVisible)) desired["mihomoTraffic"] = "/traffic"
        if (!trafficOnly && connectionsActive) desired["mihomoConnections"] = "/connections?interval=$connectionInterval"
        if (!paused && !trafficOnly) desired["mihomoLogs"] = "/logs?level=$logLevel"

        val stale = sockets.keys.filter { it !in desired }
        for (key in stale) {
            sockets.remove(key)?.cancel()
            socketPaths.remove(key)
        }
        for ((event, path) in desired) {
            if (reconnect == "ALL" || reconnect == event || socketPaths[event] != path || sockets[event] == null) {
                sockets.remove(event)?.cancel()
                socketPaths[event] = path
                connect(event, path)
            }
        }
        if (!paused && !trafficOnly && siderVisible) startMemoryTicker() else stopMemoryTicker()
    }

    private fun startMemoryTicker() {
        if (memoryTask != null || closed || paused) return
        memoryTask = scheduler.scheduleAtFixedRate({
            if (closed || paused || !CoreEngine.ready || trafficOnly || !siderVisible) return@scheduleAtFixedRate
            runCatching {
                NativeCore.load()
                val raw = JSONObject(NativeCore.utility("{\"method\":\"memory\"}"))
                val result = raw.optJSONObject("result") ?: return@scheduleAtFixedRate
                send(JSONObject().put("event", "mihomoMemory").put("args", JSONArray().put(result)))
            }
        }, 0, 1, TimeUnit.SECONDS)
    }

    private fun stopMemoryTicker() {
        memoryTask?.cancel(false)
        memoryTask = null
    }

    private fun flushLogs() {
        val batch = synchronized(logLock) {
            logFlushScheduled = false
            if (closed || paused || !logsLive || pendingLogs.isEmpty()) return
            JSONArray().apply {
                while (pendingLogs.isNotEmpty()) put(pendingLogs.removeFirst())
            }
        }
        send(JSONObject().put("event", "mihomoLogsBatch").put("args", JSONArray().put(batch)))
    }

    private fun connect(event: String, path: String) {
        if (!watching || closed || (paused && event != "mihomoConnections")) return
        val request = Request.Builder().url("${CoreEngine.controllerUrl.replaceFirst("http", "ws")}$path")
            .header("Authorization", "Bearer ${CoreEngine.secret}").build()
        val socket = http.newWebSocket(request, object : WebSocketListener() {
            override fun onMessage(webSocket: WebSocket, text: String) {
                runCatching {
                    val payload = JSONObject(text)
                    if (event == "mihomoLogs") {
                        if (payload.optString("time").isEmpty()) {
                            payload.put("time", logDateFormat.get()?.format(Date()).orEmpty())
                        }
                        val shouldSchedule = synchronized(logLock) {
                            while (pendingLogs.size >= maxLogEntries) pendingLogs.removeFirst()
                            pendingLogs.addLast(payload)
                            if (logsLive && !paused && !logFlushScheduled) {
                                logFlushScheduled = true
                                true
                            } else false
                        }
                        if (shouldSchedule) handler.postDelayed({ flushLogs() }, 120)
                        return
                    }
                    if (event == "mihomoConnections") {
                        payload.optJSONArray("connections")?.let { list ->
                            for (i in 0 until list.length()) {
                                val meta = list.optJSONObject(i)?.optJSONObject("metadata") ?: continue
                                if (meta.optString("processPath").isEmpty()) {
                                    val proc = meta.optString("process")
                                    if (proc.isNotEmpty()) meta.put("processPath", proc)
                                }
                            }
                        }
                    }
                    send(JSONObject().put("event", event).put("args", JSONArray().put(payload)))
                }
            }
            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) { reconnect(webSocket) }
            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) { reconnect(webSocket) }
            private fun reconnect(socket: WebSocket) {
                handler.postDelayed({
                    if (!closed && watching && (!paused || event == "mihomoConnections") && sockets[event] === socket && socketPaths[event] == path) {
                        connect(event, path)
                    }
                }, 1500)
            }
        })
        sockets[event] = socket
    }
    fun close() {
        closed = true; watching = false; paused = true
        CoreEngine.unsubscribe(listener)
        stopMemoryTicker()
        handler.removeCallbacksAndMessages(null)
        sockets.values.forEach { it.cancel() }; sockets.clear(); socketPaths.clear()
        scheduler.shutdownNow()
        workers.shutdownNow()
        http.dispatcher.cancelAll()
    }
}
