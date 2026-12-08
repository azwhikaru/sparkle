package app.sparkle.android

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.net.wifi.WifiManager
import org.json.JSONObject

object AndroidNetworkMonitor {
    private lateinit var context: Context
    @Volatile private var paused = false
    private val handler = android.os.Handler(android.os.Looper.getMainLooper())
    private var offlineSince = 0L
    private val delayedCheck = Runnable { evaluate() }
    fun initialize(app: Context) {
        context = app.applicationContext
        val manager = context.getSystemService(ConnectivityManager::class.java)
        val request = NetworkRequest.Builder().addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
            .addCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN).build()
        manager.registerNetworkCallback(request, object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) { evaluate() }
            override fun onLost(network: Network) { evaluate() }
            override fun onCapabilitiesChanged(network: Network, capabilities: NetworkCapabilities) { evaluate() }
        })
    }
    fun evaluate() {
        CoreEngine.executor.execute {
            val service = CoreEngine.service ?: return@execute
            if (!service.desiredRunning) { paused = false; return@execute }
            val app = JSONObject(CoreEngine.readState() ?: "{}").optJSONObject("app") ?: JSONObject()
            val manager = context.getSystemService(ConnectivityManager::class.java)
            val networks = manager.allNetworks.filter { manager.getNetworkCapabilities(it)?.let { caps ->
                caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) && caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN)
            } == true }
            val bypass = app.optJSONArray("networkDetectionBypass")
            val bypassed = networks.any { network ->
                val iface = manager.getLinkProperties(network)?.interfaceName.orEmpty()
                (0 until (bypass?.length() ?: 0)).any { iface.contains(bypass!!.optString(it), true) }
            }
            @Suppress("DEPRECATION")
            val ssid = runCatching { context.getSystemService(WifiManager::class.java).connectionInfo.ssid.trim('"') }.getOrDefault("")
            val ssids = app.optJSONArray("pauseSSID")
            val wifiPaused = networks.any { manager.getNetworkCapabilities(it)?.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) == true } &&
                (0 until (ssids?.length() ?: 0)).any { ssids!!.optString(it) == ssid }
            val shouldPause = !bypassed && ((app.optBoolean("networkDetection") && networks.isEmpty()) || wifiPaused)
            if (!bypassed && app.optBoolean("networkDetection") && networks.isEmpty() && !wifiPaused) {
                val now = android.os.SystemClock.elapsedRealtime()
                if (offlineSince == 0L) offlineSince = now
                val wait = app.optLong("networkDetectionInterval", 10).coerceIn(1, 3600)*1000 - (now-offlineSince)
                if (wait > 0) { handler.removeCallbacks(delayedCheck); handler.postDelayed(delayedCheck, wait); return@execute }
            } else { offlineSince = 0; handler.removeCallbacks(delayedCheck) }
            runCatching {
                if (shouldPause && CoreEngine.running) {
                    service.closeTunnel(); paused = true; CoreEngine.setRunning(false)
                } else if (!shouldPause && paused) {
                    service.openTunnel(service.options); paused = false; CoreEngine.setRunning(true)
                }
            }.onFailure { CoreEngine.setRunning(false, it.message) }
        }
    }
    fun userStopped() { paused = false }
}
