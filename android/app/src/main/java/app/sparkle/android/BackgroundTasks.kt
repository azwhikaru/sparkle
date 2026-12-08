package app.sparkle.android

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.webkit.WebView
import android.webkit.WebViewClient
import android.webkit.WebResourceRequest
import androidx.webkit.WebViewAssetLoader
import androidx.work.*
import java.util.UUID
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit

object BackgroundTasks {
    @Volatile var uiActive = false
    private val pending = ConcurrentHashMap<String, CompletableFuture<String>>()
    fun schedule(context: Context) {
        val request = PeriodicWorkRequestBuilder<ProfileMaintenanceWorker>(15, TimeUnit.MINUTES)
            .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build()).build()
        WorkManager.getInstance(context).enqueueUniquePeriodicWork("sparkle-maintenance", ExistingPeriodicWorkPolicy.KEEP, request)
    }
    fun finish(id: String, error: String) { pending.remove(id)?.complete(error) }
    fun run(context: Context): String {
        if (uiActive) return ""
        val id = UUID.randomUUID().toString()
        val result = CompletableFuture<String>()
        pending[id] = result
        val handler = Handler(Looper.getMainLooper())
        var view: WebView? = null
        var bridge: AndroidBridge? = null
        handler.post {
            runCatching {
                view = WebView(context)
                view!!.settings.javaScriptEnabled = true
                view!!.settings.domStorageEnabled = true
                view!!.settings.allowFileAccess = false
                view!!.settings.allowContentAccess = false
                bridge = AndroidBridge(context, view!!)
                WebHost.attachBridge(view!!, bridge!!)
                val assets = WebViewAssetLoader.Builder().addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(context)).build()
                view!!.webViewClient = object : WebViewClient() {
                    override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest) = assets.shouldInterceptRequest(request.url)
                    override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) = true
                }
                view!!.loadUrl("https://appassets.androidplatform.net/assets/index.html?maintenance=$id")
            }.onFailure { result.complete(it.message ?: "后台更新失败") }
        }
        return try { result.get(110, TimeUnit.SECONDS) } finally {
            pending.remove(id)
            handler.post { bridge?.close(); view?.destroy() }
        }
    }
}

class ProfileMaintenanceWorker(context: Context, params: WorkerParameters) : Worker(context, params) {
    override fun doWork(): Result = runCatching {
        val error = BackgroundTasks.run(applicationContext)
        if (error.isEmpty()) Result.success() else Result.retry()
    }.getOrElse { Result.retry() }
}
