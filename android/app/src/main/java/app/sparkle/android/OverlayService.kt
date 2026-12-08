package app.sparkle.android

import android.app.Service
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Intent
import android.content.pm.ServiceInfo
import android.graphics.Color
import android.graphics.PixelFormat
import android.os.Build
import android.os.IBinder
import android.provider.Settings
import android.view.MotionEvent
import android.view.ViewConfiguration
import android.view.WindowManager
import android.webkit.WebView
import android.webkit.WebViewClient
import android.webkit.WebResourceRequest
import androidx.core.app.NotificationCompat
import androidx.webkit.WebViewAssetLoader
import kotlin.math.abs

/** Hosts Sparkle's existing FloatingApp with Android overlay permission. */
class OverlayService : Service() {
    private var view: WebView? = null
    private var bridge: AndroidBridge? = null
    private val manager by lazy { getSystemService(WindowManager::class.java) }
    override fun onBind(intent: Intent?): IBinder? = null
    override fun onCreate() {
        super.onCreate()
        if (!Settings.canDrawOverlays(this)) { stopSelf(); return }
        getSystemService(NotificationManager::class.java).createNotificationChannel(NotificationChannel("overlay", "悬浮窗", NotificationManager.IMPORTANCE_LOW))
        val notification = NotificationCompat.Builder(this, "overlay").setSmallIcon(R.drawable.ic_notification)
            .setContentTitle("Sparkle").setContentText("流量悬浮窗运行中").setOngoing(true)
            .setContentIntent(PendingIntent.getActivity(this, 2, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE)).build()
        if (Build.VERSION.SDK_INT >= 34) startForeground(2, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE) else startForeground(2, notification)
        val density = resources.displayMetrics.density
        val web = WebView(this); view = web
        web.settings.javaScriptEnabled = true; web.settings.domStorageEnabled = true
        web.settings.allowFileAccess = false; web.settings.allowContentAccess = false
        web.setBackgroundColor(Color.TRANSPARENT)
        bridge = AndroidBridge(this, web); WebHost.attachBridge(web, bridge!!)
        val assets = WebViewAssetLoader.Builder().addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this)).build()
        web.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest) = assets.shouldInterceptRequest(request.url)
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) = true
        }
        val preferences = getSharedPreferences("overlay", MODE_PRIVATE)
        val layout = WindowManager.LayoutParams((132*density).toInt(), (40*density).toInt(), WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE, PixelFormat.TRANSLUCENT).apply {
            gravity = android.view.Gravity.TOP or android.view.Gravity.START
            x = preferences.getInt("x", (resources.displayMetrics.widthPixels-148*density).toInt()); y = preferences.getInt("y", (120*density).toInt())
        }
        var downX = 0f; var downY = 0f; var startX = 0; var startY = 0; var dragging = false
        val slop = ViewConfiguration.get(this).scaledTouchSlop
        web.setOnTouchListener { _, event ->
            when (event.actionMasked) {
                MotionEvent.ACTION_DOWN -> { downX = event.rawX; downY = event.rawY; startX = layout.x; startY = layout.y; dragging = false; false }
                MotionEvent.ACTION_MOVE -> {
                    if (abs(event.rawX-downX) > slop || abs(event.rawY-downY) > slop) dragging = true
                    if (dragging) {
                        layout.x = (startX+event.rawX-downX).toInt().coerceIn(0, (resources.displayMetrics.widthPixels-layout.width).coerceAtLeast(0))
                        layout.y = (startY+event.rawY-downY).toInt().coerceIn(0, (resources.displayMetrics.heightPixels-layout.height).coerceAtLeast(0))
                        manager.updateViewLayout(web, layout)
                    }
                    dragging
                }
                MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> { if (dragging) preferences.edit().putInt("x", layout.x).putInt("y", layout.y).apply(); dragging }
                else -> false
            }
        }
        manager.addView(web, layout)
        web.loadUrl("https://appassets.androidplatform.net/assets/index.html?floating=1")
    }
    override fun onDestroy() {
        bridge?.close()
        view?.let { runCatching { manager.removeView(it) }; it.destroy() }
        super.onDestroy()
    }
}
