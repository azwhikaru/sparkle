package app.sparkle.android

import android.webkit.WebView
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature

object WebHost {
    fun attachBridge(view: WebView, bridge: AndroidBridge) {
        view.isVerticalScrollBarEnabled = false
        view.isHorizontalScrollBarEnabled = false
        check(WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) { "请更新 Android System WebView 后再打开 Sparkle" }
        WebViewCompat.addWebMessageListener(view, "SparkleNative", setOf("https://appassets.androidplatform.net")) { _, message, origin, mainFrame, _ ->
            if (mainFrame && origin.toString() == "https://appassets.androidplatform.net") message.data?.let { bridge.postMessage(it) }
        }
    }
}
