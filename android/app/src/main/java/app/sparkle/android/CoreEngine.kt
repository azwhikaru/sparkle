package app.sparkle.android

import android.content.Context
import android.content.Intent
import android.util.AtomicFile
import org.json.JSONObject
import java.io.File
import java.net.ServerSocket
import java.util.UUID
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

object CoreEngine {
    val executor = Executors.newSingleThreadExecutor()
    private lateinit var context: Context
    lateinit var home: File
        private set
    private val listeners = CopyOnWriteArrayList<(String, Any?) -> Unit>()
    private var pendingStart: CompletableFuture<JSONObject>? = null
    @Volatile var service: SparkleVpnService? = null
    @Volatile var ready = false
        private set
    @Volatile var running = false
        private set
    @Volatile var lastError: String? = null
        private set
    @Volatile var interfaceGeneration = 0
        private set
    fun interfaceCreated() { interfaceGeneration++ }
    var port: Int = 0
        private set
    lateinit var secret: String
        private set
    private var privatePort = 0
    private lateinit var privateSecret: String
    var controllerUrl = ""
        private set

    fun initialize(application: Context) {
        context = application.applicationContext
        home = File(context.filesDir, "mihomo").apply { mkdirs() }
        val preferences = context.getSharedPreferences("controller", Context.MODE_PRIVATE)
        port = preferences.getInt("port", 0).takeIf { it != 0 }
            ?: ServerSocket(0).use { it.localPort }
        secret = preferences.getString("secret", null) ?: UUID.randomUUID().toString()
        preferences.edit().putInt("port", port).putString("secret", secret).apply()
        privatePort = port; privateSecret = secret
        controllerUrl = "http://127.0.0.1:$port"
    }

    fun info() = JSONObject().put("version", BuildConfig.VERSION_NAME)
        .put("home", home.absolutePath).put("port", port).put("secret", secret)

    fun status() = JSONObject().put("running", running).put("ready", ready)
        .put("interfaceGeneration", interfaceGeneration)
        .put("error", lastError ?: JSONObject.NULL)

    fun subscribe(listener: (String, Any?) -> Unit) { listeners.add(listener) }
    fun unsubscribe(listener: (String, Any?) -> Unit) { listeners.remove(listener) }
    fun emit(event: String, data: Any? = null) { listeners.forEach { it(event, data) } }

    fun setRunning(value: Boolean, error: String? = null) {
        running = value
        lastError = error
        emit("android-vpn-status", status())
    }

    fun readState(): String? = File(context.filesDir, "state.json").takeIf { it.exists() }?.readText()

    fun saveState(state: String) {
        JSONObject(state)
        writeAtomic(File(context.filesDir, "state.json"), state)
        applyAppSettings(state)
        AndroidNetworkMonitor.evaluate()
        emit("android-state-updated")
    }

    private fun applyAppSettings(state: String) {
        val app = JSONObject(state).optJSONObject("app") ?: JSONObject()
        if (ready) NativeCore.utility(JSONObject().put("method", "logs").put("path", File(context.filesDir, "logs").absolutePath)
            .put("enabled", app.optBoolean("saveLogs", true)).put("days", app.optInt("maxLogDays", 7)).put("size", app.optInt("maxLogFileSizeMB", 20)).toString())
    }

    fun reset() {
        if (ready) NativeCore.utility(JSONObject().put("method", "logs").put("enabled", false).toString())
        SubStoreHost.stopServer()
        context.stopService(Intent(context, OverlayService::class.java))
        for (name in listOf("mihomo", "logs", "substore")) {
            val target = File(context.filesDir, name).canonicalFile
            check(target.parentFile == context.filesDir.canonicalFile)
            target.deleteRecursively()
        }
        File(context.filesDir, "state.json").delete()
        File(context.filesDir, "state.json.bak").delete()
        context.getSharedPreferences("substore", Context.MODE_PRIVATE).edit().clear().apply()
        home = File(context.filesDir, "mihomo").apply { mkdirs() }
        ready = false
    }

    private fun writeAtomic(file: File, text: String) {
        val atomic = AtomicFile(file)
        val stream = atomic.startWrite()
        try {
            stream.write(text.toByteArray(Charsets.UTF_8))
            atomic.finishWrite(stream)
        } catch (error: Throwable) {
            atomic.failWrite(stream)
            throw error
        }
    }

    private fun setup(state: String? = readState()) {
        context.assets.list("core-data")?.forEach { name ->
            val target = File(home, name)
            if (!target.exists()) context.assets.open("core-data/$name").use { input -> target.outputStream().use { input.copyTo(it) } }
        }
        NativeCore.load()
        val stored = JSONObject(state ?: "{}")
        val controlled = stored.optJSONObject("controlled") ?: JSONObject()
        val app = stored.optJSONObject("app") ?: JSONObject()
        val address = controlled.optString("external-controller").takeIf { it.isNotEmpty() } ?: "127.0.0.1:$privatePort"
        val parsed = java.net.URI("http://" + if (address.startsWith(':')) "0.0.0.0$address" else address)
        require(parsed.host != null && parsed.port in 1024..65535) { "Android 控制器端口必须在 1024–65535 之间" }
        port = parsed.port
        secret = controlled.optString("secret").takeIf { it.isNotEmpty() } ?: privateSecret
        val connectHost = when (parsed.host) { "0.0.0.0" -> "127.0.0.1"; "[::]", "::" -> "[::1]"; else -> parsed.host }
        controllerUrl = "http://$connectHost:$port"
        NativeCore.utility(JSONObject().put("method", "controller").put("address", address).toString())
        NativeCore.utility(JSONObject().put("method", "environment").put("disableSystemCA", app.optBoolean("disableSystemCA"))
            .put("disableEmbedCA", app.optBoolean("disableEmbedCA")).toString())
        NativeCore.configure(home.absolutePath, port, secret).takeIf { it.isNotEmpty() }?.let { error(it) }
        val deadline = android.os.SystemClock.elapsedRealtime() + 10_000
        var reachable = false
        while (android.os.SystemClock.elapsedRealtime() < deadline) {
            reachable = runCatching {
                val connection = java.net.URI("$controllerUrl/version").toURL().openConnection() as java.net.HttpURLConnection
                try {
                    connection.connectTimeout = 500
                    connection.readTimeout = 500
                    connection.setRequestProperty("Authorization", "Bearer $secret")
                    connection.responseCode == 200
                } finally { connection.disconnect() }
            }.getOrDefault(false)
            if (reachable) break
            Thread.sleep(100)
        }
        check(reachable) { "Mihomo 控制服务未能启动，端口可能被占用" }
        ready = true
    }

    // Called only on executor. Keep both the previous config and persisted state on failure.
    fun commit(state: String, yaml: String, options: JSONObject, forceCore: Boolean = false) {
        JSONObject(state)
        val previousHome = home
        val previousYaml = File(previousHome, "config.yaml").takeIf { it.exists() }?.readText()
        val root = File(context.filesDir, "mihomo")
        val workDir = options.optString("workDir").takeIf { it.isNotEmpty() && it != "null" }
        require(workDir == null || workDir.matches(Regex("[a-zA-Z0-9_-]+"))) { "工作目录标识无效" }
        home = (if (workDir == null) root else File(root, "profiles/$workDir")).apply { mkdirs() }
        val config = File(home, "config.yaml")
        val previous = config.takeIf { it.exists() }?.readText()
        val previousOptions = service?.options
        fun coreSettings(text: String?): List<String> {
            val stored = JSONObject(text ?: "{}")
            val controlled = stored.optJSONObject("controlled") ?: JSONObject()
            val app = stored.optJSONObject("app") ?: JSONObject()
            return listOf(controlled.optString("external-controller"), controlled.optString("secret"), app.optBoolean("disableSystemCA").toString(), app.optBoolean("disableEmbedCA").toString())
        }
        val reloadCore = forceCore || !ready || previous != yaml || previousHome != home || coreSettings(readState()) != coreSettings(state)
        val rebuildTunnel = running && service?.requiresNewInterface(options) == true
        var tunnelChanged = false
        try {
            if (reloadCore) {
                writeAtomic(config, yaml)
                setup(state)
            }
            if (rebuildTunnel) {
                tunnelChanged = true
                service?.openTunnel(options)
            } else service?.updateOptions(options)
            writeAtomic(File(context.filesDir, "state.json"), state)
            applyAppSettings(state)
            AndroidNetworkMonitor.evaluate()
            lastError = null
        } catch (error: Throwable) {
            if (previousYaml != null) {
                runCatching {
                    if (previous != null) writeAtomic(config, previous) else config.delete()
                    home = previousHome
                    writeAtomic(File(home, "config.yaml"), previousYaml)
                    if (reloadCore) setup()
                    if (tunnelChanged && running && previousOptions != null) service?.openTunnel(previousOptions)
                    else if (previousOptions != null) service?.updateOptions(previousOptions)
                }.onFailure {
                    service?.stopSelf()
                    setRunning(false, it.message)
                }
            } else {
                ready = false
            }
            throw error
        }
        if (reloadCore) emit("core-started")
        emit("android-state-updated")
        emit("android-vpn-status", status())
    }

    fun restore() {
        if (!ready) {
            val state = JSONObject(readState() ?: "{}")
            val id = state.optJSONObject("profiles")?.optString("current").orEmpty()
            if (state.optJSONObject("app")?.optBoolean("diffWorkDir") == true && id.matches(Regex("[a-zA-Z0-9_-]+"))) home = File(context.filesDir, "mihomo/profiles/$id").apply { mkdirs() }
            check(File(home, "config.yaml").exists()) { "请先打开 Sparkle 导入配置" }
            setup()
        }
    }

    fun savedOptions(): JSONObject {
        val state = JSONObject(readState() ?: "{}")
        val config = state.optJSONObject("controlled") ?: JSONObject()
        val tun = config.optJSONObject("tun") ?: JSONObject()
        return JSONObject().put("ipv6", config.optBoolean("ipv6", true)).put("stack", "gvisor")
            .put("mtu", tun.optInt("mtu", 1500)).put("outboundInterface", config.optString("interface-name"))
    }

    @Synchronized fun requestStart(options: JSONObject): CompletableFuture<JSONObject> {
        check(pendingStart == null) { "VPN 正在启动" }
        val result = CompletableFuture<JSONObject>()
        pendingStart = result
        try {
            val intent = Intent(context, SparkleVpnService::class.java)
                .putExtra("options", options.toString())
            context.startForegroundService(intent)
        } catch (error: Throwable) {
            pendingStart = null
            result.completeExceptionally(error)
        }
        return result
    }

    @Synchronized fun completeStart(error: Throwable? = null) {
        if (error == null) pendingStart?.complete(status())
        else pendingStart?.completeExceptionally(error)
        pendingStart = null
    }

    fun stop(): CompletableFuture<JSONObject> {
        val result = CompletableFuture<JSONObject>()
        executor.execute {
            runCatching {
                service?.desiredRunning = false
                AndroidNetworkMonitor.userStopped()
                service?.closeTunnel()
                service?.stopSelf()
                setRunning(false)
                result.complete(status())
            }.onFailure { result.completeExceptionally(it) }
        }
        return result
    }

    fun managedFile(path: String): File {
        val candidate = File(path)
        val file = (if (candidate.isAbsolute) candidate else File(home, path)).canonicalFile
        check(file.toPath().startsWith(context.filesDir.canonicalFile.toPath())) { "文件不在应用目录中" }
        return file
    }

    fun writeManagedFile(path: String, text: String) {
        val file = managedFile(path)
        file.parentFile?.mkdirs()
        writeAtomic(file, text)
    }
}
