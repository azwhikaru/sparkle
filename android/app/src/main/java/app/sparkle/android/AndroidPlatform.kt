package app.sparkle.android

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Canvas
import android.net.VpnService
import android.os.Debug
import androidx.core.content.FileProvider
import android.util.Base64
import okhttp3.*
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.net.NetworkInterface
import java.security.MessageDigest
import java.util.Collections
import java.util.concurrent.TimeUnit

fun OkHttpClient.Builder.applyOptionalProxy(params: JSONObject): OkHttpClient.Builder {
    if (!params.optBoolean("useProxy")) return this
    val port = params.optInt("proxyPort", 7890)
    if (port <= 0) return this
    proxy(java.net.Proxy(java.net.Proxy.Type.HTTP, java.net.InetSocketAddress("127.0.0.1", port)))
    val credentials = params.optString("proxyAuth")
    if (credentials.isNotEmpty()) {
        proxyAuthenticator { _, response ->
            if (response.request.header("Proxy-Authorization") != null) null
            else response.request.newBuilder()
                .header("Proxy-Authorization", Credentials.basic(credentials.substringBefore(':'), credentials.substringAfter(':', "")))
                .build()
        }
    }
    return this
}

object AndroidPlatform {
    @Volatile private var updateCall: Call? = null
    private fun fileUri(context: Context, file: File) = FileProvider.getUriForFile(context, "${context.packageName}.files", file)
    fun dispatch(method: String, params: JSONObject, context: Context): Any? = when (method) {
        "interfaces" -> JSONObject().apply {
            val connectivity = context.getSystemService(android.net.ConnectivityManager::class.java)
            val underlying = connectivity.allNetworks.filter { connectivity.getNetworkCapabilities(it)?.hasCapability(android.net.NetworkCapabilities.NET_CAPABILITY_NOT_VPN) == true }
                .mapNotNull { connectivity.getLinkProperties(it)?.interfaceName }.toSet()
            Collections.list(NetworkInterface.getNetworkInterfaces()).filter { it.isUp && it.name in underlying }.forEach { iface ->
                put(iface.name, JSONArray().apply { iface.interfaceAddresses.forEach { address ->
                    put(JSONObject().put("address", address.address.hostAddress?.substringBefore('%')).put("family", if (address.address is java.net.Inet4Address) "IPv4" else "IPv6")
                        .put("internal", iface.isLoopback).put("cidr", "${address.address.hostAddress}/${address.networkPrefixLength}").put("netmask", "").put("mac", ""))
                } })
            }
        }
        "appIcon" -> runCatching {
            val pkg = params.optString("package").substringBefore(':')
            if (pkg.isEmpty()) return@runCatching null
            val drawable = context.packageManager.getApplicationIcon(pkg)
            val bitmap = Bitmap.createBitmap(128, 128, Bitmap.Config.ARGB_8888)
            drawable.setBounds(0, 0, 128, 128); drawable.draw(Canvas(bitmap))
            val output = ByteArrayOutputStream(); bitmap.compress(Bitmap.CompressFormat.PNG, 100, output); bitmap.recycle()
            "data:image/png;base64," + Base64.encodeToString(output.toByteArray(), Base64.NO_WRAP)
        }.getOrNull()
        "readImage" -> {
            val file = CoreEngine.managedFile(params.getString("path"))
            require(file.length() <= 16*1024*1024)
            "data:${java.net.URLConnection.guessContentTypeFromName(file.name) ?: "image/png"};base64," + Base64.encodeToString(file.readBytes(), Base64.NO_WRAP)
        }
        "autoRun" -> {
            val preferences = context.getSharedPreferences("android", Context.MODE_PRIVATE)
            if (params.has("enable")) {
                val enable = params.getBoolean("enable")
                if (enable) check(VpnService.prepare(context) == null) { "请先连接一次 VPN 并授予系统权限，再开启开机自启" }
                preferences.edit().putBoolean("autoRun", enable).apply()
            }
            preferences.getBoolean("autoRun", false)
        }
        "coreUtility" -> {
            val input = JSONObject(params.toString())
            if (input.has("path")) input.put("path", CoreEngine.managedFile(input.getString("path")).absolutePath)
            NativeCore.load()
            val result = JSONObject(NativeCore.utility(input.toString()))
            check(!result.has("error")) { result.optString("error") }
            result.opt("result")
        }
        "ping" -> {
            val host = params.getString("host")
            require(host.isNotBlank() && !host.startsWith('-') && !host.contains(Regex("[\\s\\u0000]"))) { "节点地址无效" }
            val timeout = params.optLong("timeout", 5000).coerceIn(100, 60000)
            val process = ProcessBuilder("/system/bin/ping", "-n", "-c", "1", "-W", ((timeout + 999) / 1000).toString(), host).redirectErrorStream(true).start()
            try {
                if (!process.waitFor(timeout + 500, TimeUnit.MILLISECONDS)) 0
                else Regex("time[=<]([0-9.]+)").find(process.inputStream.bufferedReader().readText())?.groupValues?.get(1)?.toDouble()?.toInt()?.coerceAtLeast(1) ?: 0
            } finally { process.destroy(); process.inputStream.close() }
        }
        "shareText" -> {
            val directory = File(context.cacheDir, "shared").apply { mkdirs() }
            val file = File(directory, params.optString("name", "sparkle.yaml").substringAfterLast('/').substringAfterLast('\\'))
            file.writeText(params.optString("text"))
            val uri = fileUri(context, file)
            (context as? Activity)?.runOnUiThread {
                context.startActivity(Intent.createChooser(Intent(Intent.ACTION_SEND).setType("text/plain")
                    .putExtra(Intent.EXTRA_STREAM, uri).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION), "打开或分享文件"))
            }
            null
        }
        "heapSnapshot" -> {
            val file = File(context.cacheDir, "shared/android-heap-${System.currentTimeMillis()}.hprof").apply { parentFile!!.mkdirs() }
            Debug.dumpHprofData(file.absolutePath)
            (context as? Activity)?.runOnUiThread {
                context.startActivity(Intent.createChooser(Intent(Intent.ACTION_SEND).setType("application/octet-stream").putExtra(Intent.EXTRA_STREAM, fileUri(context, file))
                    .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION), "导出 Android 堆快照"))
            }
            file.absolutePath
        }
        "reset" -> {
            CoreEngine.stop().get(30, TimeUnit.SECONDS)
            CoreEngine.reset()
            context.getSharedPreferences("android", Context.MODE_PRIVATE).edit().clear().apply()
            null
        }
        "showMain" -> {
            context.startActivity(Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP))
            null
        }
        "finish" -> {
            context.stopService(Intent(context, OverlayService::class.java))
            (context as? Activity)?.runOnUiThread { context.finishAndRemoveTask() }
            null
        }
        "cancelUpdate" -> { updateCall?.cancel(); null }
        "installUpdate" -> {
            val url = params.getString("url")
            require(url.startsWith("https://"))
            val file = File(context.cacheDir, "shared/sparkle-update.apk").apply { parentFile!!.mkdirs() }
            val digest = MessageDigest.getInstance("SHA-256")
            val call = OkHttpClient.Builder().readTimeout(60, TimeUnit.SECONDS).applyOptionalProxy(params).build()
                .newCall(Request.Builder().url(url).build())
            check(updateCall == null) { "已有更新下载正在进行" }; updateCall = call
            try {
                call.execute().use { response ->
                    check(response.isSuccessful) { "APK 下载失败：HTTP ${response.code}" }
                    val body = response.body ?: error("APK 内容为空")
                    val total = body.contentLength()
                    var count = 0L
                    body.byteStream().use { input -> file.outputStream().use { output ->
                        val buffer = ByteArray(64 * 1024)
                        while (true) {
                            val size = input.read(buffer); if (size < 0) break
                            count += size; require(count <= 512 * 1024 * 1024) { "APK 超过 512 MB" }
                            digest.update(buffer, 0, size); output.write(buffer, 0, size)
                            CoreEngine.emit("update-status", JSONObject().put("downloading", true).put("progress", if (total > 0) count.toDouble() / total * 100 else 0))
                        }
                    } }
                }
                check(digest.digest().joinToString("") { "%02x".format(it) }.equals(params.getString("sha256"), true)) { "APK SHA-256 校验失败" }
                val info = context.packageManager.getPackageArchiveInfo(file.absolutePath, 0)
                check(info?.packageName == context.packageName) { "APK 包名不匹配" }
                val intent = Intent(Intent.ACTION_VIEW).setDataAndType(fileUri(context, file), "application/vnd.android.package-archive")
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_GRANT_READ_URI_PERMISSION)
                context.startActivity(intent)
                CoreEngine.emit("update-status", JSONObject().put("downloading", false).put("progress", 100))
            } catch (error: Throwable) {
                file.delete()
                CoreEngine.emit("update-status", JSONObject().put("downloading", false).put("progress", 0).put("error", error.message))
                throw error
            } finally { updateCall = null }
            null
        }
        else -> error("不支持的 Android 调用：$method")
    }
}
