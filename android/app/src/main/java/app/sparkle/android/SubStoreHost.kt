package app.sparkle.android

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.webkit.WebView
import android.webkit.WebViewClient
import android.webkit.WebResourceRequest
import androidx.webkit.WebViewAssetLoader
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.File
import java.net.ServerSocket
import java.net.Socket
import java.net.InetAddress
import java.net.URLDecoder
import java.security.MessageDigest
import java.util.UUID
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.zip.ZipInputStream

/** Runs the upstream proxy-app build in isolated workers; the frontend has no native bridge. */
object SubStoreHost {
    private lateinit var context: Context
    private val handler = Handler(Looper.getMainLooper())
    private val io = Executors.newCachedThreadPool()
    private val requests = Executors.newSingleThreadExecutor()
    private val pending = ConcurrentHashMap<String, CompletableFuture<JSONObject>>()
    private var server: ServerSocket? = null
    private var view: WebView? = null
    private var bridge: AndroidBridge? = null
    private var ready: CompletableFuture<Unit>? = null
    private var token = ""
    private var port = 0
    private var bindHost = "127.0.0.1"

    @Synchronized fun start(app: Context): JSONObject {
        context = app.applicationContext
        val preferences = context.getSharedPreferences("substore-host", Context.MODE_PRIVATE)
        token = preferences.getString("token", null) ?: UUID.randomUUID().toString().also { preferences.edit().putString("token", it).apply() }
        val configuredHost = JSONObject(CoreEngine.readState() ?: "{}").optJSONObject("app")?.optString("subStoreHost", "127.0.0.1") ?: "127.0.0.1"
        if (server != null && bindHost != configuredHost) stopServer()
        if (server == null) {
            bindHost = if (configuredHost == "0.0.0.0") configuredHost else "127.0.0.1"
            val requestedPort = preferences.getInt("port", 0)
            val socket = runCatching { ServerSocket(requestedPort, 32, InetAddress.getByName(bindHost)) }.getOrElse { ServerSocket(0, 32, InetAddress.getByName(bindHost)) }
            server = socket; port = socket.localPort
            preferences.edit().putInt("port", port).apply()
            io.execute {
                while (!socket.isClosed) runCatching {
                    val connection = socket.accept()
                    io.execute { handle(connection) }
                }
            }
        }
        return JSONObject().put("port", port).put("url", "http://127.0.0.1:$port/$token")
            .put("frontend", "http://127.0.0.1:$port/?api=http://127.0.0.1:$port/$token")
    }

    @Synchronized private fun ensureHost(): CompletableFuture<Unit> {
        ready?.let { return it }
        val result = CompletableFuture<Unit>(); ready = result
        handler.post {
            runCatching {
                val web = WebView(context); view = web
                web.settings.javaScriptEnabled = true
                web.settings.allowFileAccess = false
                web.settings.allowContentAccess = false
                bridge = AndroidBridge(context, web)
                WebHost.attachBridge(web, bridge!!)
                val assets = WebViewAssetLoader.Builder().addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(context)).build()
                web.webViewClient = object : WebViewClient() {
                    override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest) = assets.shouldInterceptRequest(request.url)
                    override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) = true
                }
                web.loadUrl("https://appassets.androidplatform.net/assets/substore-host.html")
            }.onFailure { result.completeExceptionally(it) }
        }
        return result
    }
    fun markReady() { ready?.complete(Unit) }
    fun script(app: Context): String {
        val file = File(app.filesDir, "substore/backend.js")
        return if (file.exists()) file.readText() else app.assets.open("substore/backend.js").bufferedReader().use { it.readText() }
    }
    fun complete(params: JSONObject) {
        params.optJSONObject("cache")?.let { context.getSharedPreferences("substore", Context.MODE_PRIVATE).edit().putString("cache", it.toString()).apply() }
        pending.remove(params.getString("id"))?.complete(params.optJSONObject("response") ?: JSONObject().put("status", 500))
    }
    private fun dispatch(request: JSONObject): JSONObject = requests.submit<JSONObject> {
        val configured = JSONObject(CoreEngine.readState() ?: "{}").optJSONObject("app") ?: JSONObject()
        if (configured.optBoolean("useCustomSubStore")) {
            val base = configured.optString("customSubStoreUrl").trimEnd('/')
            require(base.startsWith("http://") || base.startsWith("https://")) { "请填写有效的自建 Sub-Store 后端地址" }
            val uri = java.net.URI(request.getString("url"))
            val method = request.optString("method", "GET")
            val headers = request.optJSONObject("headers") ?: JSONObject()
            val builder = Request.Builder().url(base + uri.rawPath + (uri.rawQuery?.let { "?$it" } ?: ""))
            headers.keys().forEach { name -> if (name !in listOf("host", "content-length", "connection", "origin")) builder.header(name, headers.getString(name)) }
            val body = if (method in listOf("GET", "HEAD")) null else request.optString("body").toRequestBody(headers.optString("content-type", "application/json").toMediaTypeOrNull())
            return@submit OkHttpClient.Builder().readTimeout(90, TimeUnit.SECONDS).build().newCall(builder.method(method, body).build()).execute().use { response ->
                require((response.body?.contentLength() ?: 0) <= 16*1024*1024)
                val bytes = response.body?.bytes() ?: ByteArray(0)
                require(bytes.size <= 16*1024*1024)
                JSONObject().put("status", response.code).put("headers", JSONObject(response.headers.toMultimap().mapValues { it.value.joinToString(",") }))
                    .put("body", bytes.toString(Charsets.UTF_8))
            }
        }
        ensureHost().get(20, TimeUnit.SECONDS)
        val id = UUID.randomUUID().toString()
        val result = CompletableFuture<JSONObject>(); pending[id] = result
        val app = JSONObject(CoreEngine.readState() ?: "{}").optJSONObject("app") ?: JSONObject()
        val controlled = JSONObject(CoreEngine.readState() ?: "{}").optJSONObject("controlled") ?: JSONObject()
        val payload = JSONObject().put("id", id).put("request", request)
            .put("cache", JSONObject(context.getSharedPreferences("substore", Context.MODE_PRIVATE).getString("cache", "{}")!!))
            .put("proxy", JSONObject().put("useProxy", app.optBoolean("useProxyInSubStore")).put("proxyPort", controlled.optInt("mixed-port", 7890)))
        CoreEngine.emit("substore-request", payload)
        try { result.get(100, TimeUnit.SECONDS) } finally { pending.remove(id) }
    }.get(120, TimeUnit.SECONDS)

    private fun line(input: BufferedInputStream): String {
        val output = StringBuilder()
        while (output.length < 65536) {
            val byte = input.read(); if (byte == -1 || byte == 10) return output.toString().trimEnd('\r')
            output.append(byte.toChar())
        }
        error("HTTP 请求头过大")
    }
    private fun handle(socket: Socket) {
        socket.use { connection ->
            connection.soTimeout = 120000
            runCatching {
                val input = BufferedInputStream(connection.getInputStream())
                val first = line(input).split(' ')
                require(first.size >= 2)
                val method = first[0]; val rawPath = first[1]
                val headers = JSONObject()
                while (true) {
                    val header = line(input); if (header.isEmpty()) break
                    val separator = header.indexOf(':'); require(separator > 0)
                    headers.put(header.substring(0, separator).lowercase(), header.substring(separator+1).trim())
                }
                val origin = headers.optString("origin")
                val ownOrigin = "http://${headers.optString("host")}"
                if (origin.isNotEmpty() && origin != ownOrigin && origin != "https://appassets.androidplatform.net") {
                    respond(connection, 403, "Origin not allowed".toByteArray(), JSONObject()); return@runCatching
                }
                val size = headers.optInt("content-length", 0)
                require(size in 0..(16*1024*1024))
                val bytes = ByteArray(size)
                var read = 0
                while (read < size) { val count = input.read(bytes, read, size-read); require(count > 0); read += count }
                val responseHeaders = JSONObject().put("Access-Control-Allow-Origin", origin.ifEmpty { ownOrigin })
                    .put("Access-Control-Allow-Headers", "Content-Type,Authorization").put("Access-Control-Allow-Methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS")
                if (method == "OPTIONS") { respond(connection, 200, ByteArray(0), responseHeaders); return@runCatching }
                if (rawPath.startsWith("/$token/")) {
                    headers.remove("origin")
                    val request = JSONObject().put("method", method).put("url", "https://sub.store${rawPath.removePrefix("/$token")}")
                        .put("headers", headers).put("body", bytes.toString(Charsets.UTF_8))
                    val result = dispatch(request)
                    result.optJSONObject("headers")?.let { extra -> extra.keys().forEach { responseHeaders.put(it, extra.get(it)) } }
                    respond(connection, result.optInt("status", 200), result.optString("body").toByteArray(Charsets.UTF_8), responseHeaders)
                } else {
                    val path = URLDecoder.decode(rawPath.substringBefore('?'), "UTF-8").trimStart('/').ifEmpty { "index.html" }
                    require(!path.split('/').any { it == ".." || it.contains('\\') })
                    val custom = File(context.filesDir, "substore/frontend")
                    val base = if (File(custom, "dist/index.html").exists()) File(custom, "dist") else custom
                    val file = File(base, path)
                    val data = if (file.isFile) file.readBytes() else runCatching { context.assets.open("substore/frontend/$path").use { it.readBytes() } }.getOrElse {
                        context.assets.open("substore/frontend/index.html").use { it.readBytes() }
                    }
                    val mime = when (path.substringAfterLast('.')) { "js", "mjs" -> "application/javascript"; "css" -> "text/css"; "json" -> "application/json"; "svg" -> "image/svg+xml"; "png" -> "image/png"; "ico" -> "image/x-icon"; "woff2" -> "font/woff2"; else -> "text/html" }
                    respond(connection, 200, data, responseHeaders.put("Content-Type", mime))
                }
            }.onFailure { runCatching { respond(connection, 500, (it.cause?.message ?: it.message ?: "Sub-Store error").toByteArray(), JSONObject()) } }
        }
    }
    private fun respond(socket: Socket, status: Int, bytes: ByteArray, headers: JSONObject) {
        val output = socket.getOutputStream()
        val text = StringBuilder("HTTP/1.1 $status Response\r\nConnection: close\r\nContent-Length: ${bytes.size}\r\n")
        headers.keys().forEach { key -> if (key.lowercase() !in listOf("content-length", "connection") && !key.contains(Regex("[\\r\\n]")) && !headers.optString(key).contains(Regex("[\\r\\n]"))) text.append("$key: ${headers.optString(key)}\r\n") }
        text.append("\r\n"); output.write(text.toString().toByteArray(Charsets.UTF_8)); output.write(bytes); output.flush()
    }
    @Synchronized fun stopBackend() {
        val oldView = view; val oldBridge = bridge
        view = null; bridge = null; ready = null
        pending.values.forEach { it.completeExceptionally(IllegalStateException("Sub-Store 后端已停止")) }; pending.clear()
        handler.post { oldBridge?.close(); oldView?.destroy() }
    }
    @Synchronized fun stopServer() {
        server?.close(); server = null
        val oldView = view; val oldBridge = bridge
        view = null; bridge = null; ready = null
        pending.values.forEach { it.completeExceptionally(IllegalStateException("Sub-Store 已停止")) }; pending.clear()
        handler.post { oldBridge?.close(); oldView?.destroy() }
    }
    fun cache(app: Context) = JSONObject(app.getSharedPreferences("substore", Context.MODE_PRIVATE).getString("cache", "{}")!!)
    fun restoreCache(app: Context, value: JSONObject) { app.getSharedPreferences("substore", Context.MODE_PRIVATE).edit().putString("cache", value.toString()).apply() }

    fun install(app: Context, params: JSONObject) {
        val url = params.getString("url"); require(url.startsWith("https://"))
        val client = OkHttpClient.Builder()
            .connectTimeout(15, TimeUnit.SECONDS)
            .readTimeout(60, TimeUnit.SECONDS)
            .applyOptionalProxy(params)
            .build()
        val bytes = client.newCall(Request.Builder().url(url).build()).execute().use { response ->
            check(response.isSuccessful) { "Sub-Store 下载失败：HTTP ${response.code}" }
            val body = response.body ?: error("下载为空")
            require(body.contentLength() <= 32*1024*1024)
            body.byteStream().use { input ->
                val output = java.io.ByteArrayOutputStream()
                val buffer = ByteArray(8192)
                while (true) { val size = input.read(buffer); if (size < 0) break; require(output.size()+size <= 32*1024*1024); output.write(buffer, 0, size) }
                output.toByteArray()
            }
        }
        require(bytes.size <= 32*1024*1024)
        val digest = MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }
        check(digest.equals(params.getString("sha256"), true)) { "Sub-Store SHA-256 校验失败" }
        val directory = File(app.filesDir, "substore").apply { mkdirs() }
        if (params.getString("type") == "backend") File(directory, "backend.js").writeBytes(bytes)
        else {
            val root = File(directory, "frontend").apply { mkdirs() }.canonicalFile
            var total = 0L
            ZipInputStream(bytes.inputStream()).use { zip ->
                while (true) {
                    val entry = zip.nextEntry ?: break
                    val target = File(root, entry.name).canonicalFile
                    require(target.path.startsWith(root.path+File.separator))
                    if (entry.isDirectory) target.mkdirs()
                    else {
                        target.parentFile!!.mkdirs()
                        target.outputStream().use { output ->
                            val buffer = ByteArray(8192)
                            while (true) { val size = zip.read(buffer); if (size < 0) break; total += size; require(total <= 64*1024*1024); output.write(buffer, 0, size) }
                        }
                    }
                }
            }
        }
        stopServer()
    }
}
