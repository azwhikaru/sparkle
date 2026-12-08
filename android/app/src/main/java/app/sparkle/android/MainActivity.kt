package app.sparkle.android

import android.app.Activity
import android.app.AlertDialog
import android.Manifest
import android.content.pm.PackageManager
import android.graphics.Color
import android.content.Intent
import android.net.Uri
import android.net.VpnService
import android.os.Build
import android.os.Bundle
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import org.json.JSONObject
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.WebViewAssetLoader
import java.util.concurrent.CompletableFuture

class MainActivity : Activity() {
    private lateinit var webView: WebView
    private lateinit var bridge: AndroidBridge
    private var permission: CompletableFuture<Boolean>? = null
    private var notificationPermission: CompletableFuture<Boolean>? = null
    private var overlayPermission: CompletableFuture<Boolean>? = null
    private var wifiPermission: CompletableFuture<Boolean>? = null
    private var rendererReady = false
    private var pendingDeepLink: String? = null
    private var fileCallback: ValueCallback<Array<Uri>>? = null
    private var backCallback: android.window.OnBackInvokedCallback? = null
    private var backRegistered = false
    @Volatile private var insets = JSONObject().put("top", 0).put("bottom", 0)

    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        WindowCompat.setDecorFitsSystemWindows(window, false)
        window.statusBarColor = Color.TRANSPARENT
        window.navigationBarColor = Color.TRANSPARENT
        if (Build.VERSION.SDK_INT >= 29) {
            window.isStatusBarContrastEnforced = false
            window.isNavigationBarContrastEnforced = false
        }
        if (Build.VERSION.SDK_INT >= 28) window.attributes = window.attributes.apply {
            layoutInDisplayCutoutMode = android.view.WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
        }
        webView = WebView(this)
        val container = FrameLayout(this)
        container.addView(webView, FrameLayout.LayoutParams(-1, -1))
        ViewCompat.setOnApplyWindowInsetsListener(container) { view, insets ->
            val padding = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            val ime = insets.getInsets(WindowInsetsCompat.Type.ime()).bottom
            val keyboard = insets.isVisible(WindowInsetsCompat.Type.ime())
            view.setPadding(padding.left, 0, padding.right, if (keyboard) ime else 0)
            val density = resources.displayMetrics.density
            this.insets = JSONObject().put("top", padding.top / density).put("bottom", if (keyboard) 0 else padding.bottom / density)
            applyInsets()
            insets
        }
        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            setSupportMultipleWindows(false)
            mixedContentMode = android.webkit.WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
        }
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)
        bridge = AndroidBridge(this, webView)
        WebHost.attachBridge(webView, bridge)
        val assets = WebViewAssetLoader.Builder()
            .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this)).build()
        webView.webViewClient = object : WebViewClient() {
            override fun onPageFinished(view: WebView, url: String) { applyInsets() }
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest) = assets.shouldInterceptRequest(request.url)
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                val uri = request.url
                if (uri.scheme == "https" && uri.host == "appassets.androidplatform.net") return false
                if (request.isForMainFrame && uri.scheme in listOf("https", "http")) {
                    runCatching { startActivity(Intent(Intent.ACTION_VIEW, uri)) }
                }
                return true
            }
        }
        webView.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(view: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean {
                fileCallback?.onReceiveValue(null)
                fileCallback = callback
                startActivityForResult(Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
                    addCategory(Intent.CATEGORY_OPENABLE)
                    type = "*/*"
                    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION)
                }, 2)
                return true
            }
        }
        setContentView(container)
        webView.loadUrl("https://appassets.androidplatform.net/assets/index.html")
        updateAppearance(resources.configuration.uiMode and android.content.res.Configuration.UI_MODE_NIGHT_MASK == android.content.res.Configuration.UI_MODE_NIGHT_YES)
        webView.post { handleNotificationIntent(intent); handleDeepLink(intent) }
    }

    override fun onConfigurationChanged(newConfig: android.content.res.Configuration) {
        super.onConfigurationChanged(newConfig)
        ViewCompat.requestApplyInsets(window.decorView)
        webView.post { applyInsets() }
    }

    fun setCanGoBack(canGoBack: Boolean) = runOnUiThread {
        if (Build.VERSION.SDK_INT < 33 || isDestroyed) return@runOnUiThread
        if (canGoBack && !backRegistered) {
            val callback = backCallback ?: android.window.OnBackInvokedCallback { handleBack() }.also { backCallback = it }
            onBackInvokedDispatcher.registerOnBackInvokedCallback(android.window.OnBackInvokedDispatcher.PRIORITY_DEFAULT, callback)
            backRegistered = true
        } else if (!canGoBack && backRegistered) {
            backCallback?.let { onBackInvokedDispatcher.unregisterOnBackInvokedCallback(it) }
            backRegistered = false
        }
    }

    fun systemInsets() = JSONObject(insets.toString())

    private fun applyInsets() {
        webView.evaluateJavascript("document.documentElement.style.setProperty('--android-inset-top','${insets.optDouble("top")}px');document.documentElement.style.setProperty('--android-inset-bottom','${insets.optDouble("bottom")}px')", null)
    }

    fun updateAppearance(dark: Boolean) = runOnUiThread {
        val color = if (dark) Color.BLACK else Color.WHITE
        window.decorView.setBackgroundColor(color)
        webView.setBackgroundColor(color)
        WindowCompat.getInsetsController(window, webView).apply {
            isAppearanceLightStatusBars = !dark
            isAppearanceLightNavigationBars = !dark
        }
    }

    fun requestNotificationPermission(): CompletableFuture<Boolean> {
        val result = CompletableFuture<Boolean>()
        runOnUiThread {
            if (Build.VERSION.SDK_INT < 33 || checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) result.complete(true)
            else if (notificationPermission != null) result.complete(false)
            else {
                notificationPermission = result
                requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 3)
            }
        }
        return result
    }

    fun promptNotificationPermissionOnce() = runOnUiThread {
        if (Build.VERSION.SDK_INT < 33 || checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) return@runOnUiThread
        val prefs = getSharedPreferences("android", MODE_PRIVATE)
        if (prefs.getBoolean("vpnNotificationPrompted", false)) return@runOnUiThread
        prefs.edit().putBoolean("vpnNotificationPrompted", true).apply()
        requestNotificationPermission()
    }

    override fun onRequestPermissionsResult(code: Int, permissions: Array<out String>, grants: IntArray) {
        super.onRequestPermissionsResult(code, permissions, grants)
        if (code == 3) {
            val granted = grants.firstOrNull() == PackageManager.PERMISSION_GRANTED
            notificationPermission?.complete(granted)
            notificationPermission = null
            if (granted) CoreEngine.service?.refreshNotification()
        }
        if (code == 5) {
            if (checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED) requestBackgroundWifiPermission()
            else { wifiPermission?.complete(false); wifiPermission = null }
        }
        if (code == 6) completeWifiPermission()
    }

    fun requestOverlayPermission(): CompletableFuture<Boolean> {
        val result = CompletableFuture<Boolean>()
        runOnUiThread {
            if (android.provider.Settings.canDrawOverlays(this)) result.complete(true)
            else if (overlayPermission != null) result.complete(false)
            else {
                overlayPermission = result
                startActivityForResult(Intent(android.provider.Settings.ACTION_MANAGE_OVERLAY_PERMISSION, Uri.parse("package:$packageName")), 4)
            }
        }
        return result
    }
    fun requestWifiPermission(): CompletableFuture<Boolean> {
        val result = CompletableFuture<Boolean>()
        runOnUiThread {
            if (wifiPermission != null) result.complete(false)
            else {
                wifiPermission = result
                if (checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED) requestBackgroundWifiPermission()
                else requestPermissions(arrayOf(Manifest.permission.ACCESS_COARSE_LOCATION, Manifest.permission.ACCESS_FINE_LOCATION), 5)
            }
        }
        return result
    }
    private fun completeWifiPermission() {
        val granted = checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED &&
            (Build.VERSION.SDK_INT < 29 || checkSelfPermission(Manifest.permission.ACCESS_BACKGROUND_LOCATION) == PackageManager.PERMISSION_GRANTED)
        val location = getSystemService(android.location.LocationManager::class.java)
        val enabled = if (Build.VERSION.SDK_INT >= 28) location.isLocationEnabled else location.isProviderEnabled(android.location.LocationManager.NETWORK_PROVIDER) || location.isProviderEnabled(android.location.LocationManager.GPS_PROVIDER)
        wifiPermission?.complete(granted && enabled); wifiPermission = null
    }
    private fun requestBackgroundWifiPermission() {
        if (Build.VERSION.SDK_INT < 29 || checkSelfPermission(Manifest.permission.ACCESS_BACKGROUND_LOCATION) == PackageManager.PERMISSION_GRANTED) {
            completeWifiPermission(); return
        }
        if (Build.VERSION.SDK_INT == 29) requestPermissions(arrayOf(Manifest.permission.ACCESS_BACKGROUND_LOCATION), 6)
        else AlertDialog.Builder(this).setTitle("读取后台 Wi-Fi 名称")
            .setMessage("按 Wi-Fi SSID 暂停 VPN，需要在系统权限中将位置权限设为“始终允许”，并开启系统位置服务。此功能只读取当前 Wi-Fi 名称。")
            .setPositiveButton("打开权限设置") { _, _ -> startActivityForResult(Intent(android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:$packageName")), 6) }
            .setNegativeButton("取消") { _, _ -> wifiPermission?.complete(false); wifiPermission = null }
            .setOnCancelListener { wifiPermission?.complete(false); wifiPermission = null }.show()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleNotificationIntent(intent)
        handleDeepLink(intent)
    }

    private fun handleDeepLink(intent: Intent) {
        val uri = intent.data ?: return
        if (uri.scheme !in listOf("clash", "mihomo", "sparkle") || uri.host !in listOf("install-config", "install-override")) return
        pendingDeepLink = uri.toString()
        intent.data = null
        deliverDeepLink()
    }
    fun onRendererReady() = runOnUiThread { rendererReady = true; deliverDeepLink() }
    private fun deliverDeepLink() {
        if (!rendererReady) return
        pendingDeepLink?.let { CoreEngine.emit("android-deep-link", it); pendingDeepLink = null }
    }

    private fun handleNotificationIntent(intent: Intent) {
        val title = intent.getStringExtra("notification-title") ?: return
        val body = intent.getStringExtra("notification-body").orEmpty()
        val url = intent.getStringExtra("notification-url")
        intent.removeExtra("notification-title")
        if (url != null && Uri.parse(url).scheme in listOf("https", "http")) runCatching { startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url))) }
        else if (body.isNotEmpty()) AlertDialog.Builder(this).setTitle(title).setMessage(body).setPositiveButton("确定", null).show()
    }

    fun requestVpnPermission(): CompletableFuture<Boolean> {
        val result = CompletableFuture<Boolean>()
        runOnUiThread {
            val intent = VpnService.prepare(this)
            if (intent == null) result.complete(true)
            else if (permission != null) result.completeExceptionally(IllegalStateException("VPN 授权请求尚未完成"))
            else {
                permission = result
                startActivityForResult(intent, 1)
            }
        }
        return result
    }

    private fun handleBack() {
        webView.evaluateJavascript("window.sparkleBack ? window.sparkleBack() : false") { result ->
            if (result != "true") moveTaskToBack(true)
        }
    }
    @Deprecated("Compatibility for Android 12 and earlier")
    override fun onBackPressed() { handleBack() }

    @Deprecated("Activity result compatibility")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode == 1) {
            permission?.complete(resultCode == RESULT_OK)
            permission = null
        }
        if (requestCode == 2) {
            fileCallback?.onReceiveValue(if (resultCode == RESULT_OK && data?.data != null) arrayOf(data.data!!) else null)
            fileCallback = null
        }
        if (requestCode == 4) { overlayPermission?.complete(android.provider.Settings.canDrawOverlays(this)); overlayPermission = null }
        if (requestCode == 6) completeWifiPermission()
    }
    override fun onDestroy() {
        if (Build.VERSION.SDK_INT >= 33 && backRegistered) {
            backCallback?.let { runCatching { onBackInvokedDispatcher.unregisterOnBackInvokedCallback(it) } }
            backRegistered = false
        }
        permission?.complete(false)
        notificationPermission?.complete(false)
        overlayPermission?.complete(false)
        wifiPermission?.complete(false)
        fileCallback?.onReceiveValue(null)
        bridge.close()
        webView.destroy()
        super.onDestroy()
    }
    override fun onStart() {
        super.onStart()
        BackgroundTasks.uiActive = true
        if (::bridge.isInitialized) bridge.setPaused(false)
    }
    override fun onStop() {
        if (::bridge.isInitialized) bridge.setPaused(true)
        BackgroundTasks.uiActive = false
        super.onStop()
    }
}
