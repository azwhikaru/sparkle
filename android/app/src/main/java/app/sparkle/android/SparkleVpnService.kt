/*
 * VPN fd / protect integration adapted from MetaCubeX/ClashMetaForAndroid and
 * concord-net/FlClash (GPL-3.0). See android/THIRD_PARTY_NOTICES.md.
 */
package app.sparkle.android

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.LinkProperties
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.net.VpnService
import android.os.Build
import android.os.PowerManager
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import org.json.JSONObject
import java.net.InetSocketAddress
import java.util.Locale
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit

class SparkleVpnService : VpnService() {
    @Volatile var options = JSONObject()
        private set
    private var tunnelOpen = false
    @Volatile var desiredRunning = false
    private val connectivity by lazy { getSystemService(ConnectivityManager::class.java) }
    private val notificationManager by lazy { getSystemService(NotificationManager::class.java) }
    private val powerManager by lazy { getSystemService(PowerManager::class.java) }
    private val trafficLock = Any()
    private val trafficExecutor: ScheduledExecutorService = Executors.newSingleThreadScheduledExecutor()
    private var trafficFuture: ScheduledFuture<*>? = null
    @Volatile private var lastNotificationText = ""
    @Volatile private var screenReceiverRegistered = false
    private val screenReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            when (intent?.action) {
                Intent.ACTION_SCREEN_OFF -> stopTrafficNotification(resetText = false)
                Intent.ACTION_SCREEN_ON -> if (tunnelOpen) startTrafficNotification(immediate = true)
            }
        }
    }
    private val availableNetworks = linkedSetOf<Network>()
    private val networkCallback = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) {
            synchronized(availableNetworks) { availableNetworks.add(network) }
            syncUnderlyingNetworks()
            CoreEngine.executor.execute {
                if (CoreEngine.ready) NativeCore.resetNetwork()
            }
        }
        override fun onLost(network: Network) {
            synchronized(availableNetworks) { availableNetworks.remove(network) }
            syncUnderlyingNetworks()
            CoreEngine.executor.execute {
                if (CoreEngine.ready) NativeCore.resetNetwork()
            }
        }
        override fun onCapabilitiesChanged(network: Network, capabilities: NetworkCapabilities) {
            if (capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) &&
                capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN)
            ) {
                synchronized(availableNetworks) { availableNetworks.add(network) }
            }
            syncUnderlyingNetworks()
        }
        override fun onLinkPropertiesChanged(network: Network, properties: LinkProperties) {
            syncUnderlyingNetworks()
            CoreEngine.executor.execute {
                if (CoreEngine.ready) NativeCore.resetNetwork()
            }
        }
    }

    private fun resolveUnderlyingNetworks(iface: String = options.optString("outboundInterface")): Array<Network>? {
        if (iface.isEmpty()) return null
        val snapshot = synchronized(availableNetworks) { availableNetworks.toList() }
        val matched = snapshot.firstOrNull { connectivity.getLinkProperties(it)?.interfaceName == iface }
            ?: connectivity.allNetworks.firstOrNull {
                connectivity.getNetworkCapabilities(it)?.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN) == true &&
                    connectivity.getLinkProperties(it)?.interfaceName == iface
            }
        return matched?.let { arrayOf(it) }
    }

    private fun syncUnderlyingNetworks() {
        if (!tunnelOpen) return
        runCatching { setUnderlyingNetworks(resolveUnderlyingNetworks()) }
    }

    private fun buildNotification(text: String): Notification =
        NotificationCompat.Builder(this, "vpn")
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle("Sparkle")
            .setContentText(text)
            .setContentIntent(PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE))
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setShowWhen(false)
            .setLocalOnly(true)
            .setCategory(Notification.CATEGORY_SERVICE)
            .build()

    private fun updateNotification(text: String) {
        synchronized(trafficLock) {
            if (text == lastNotificationText) return
            lastNotificationText = text
        }
        notificationManager.notify(1, buildNotification(text))
    }

    private fun formatSpeed(bytes: Long): String {
        val value = bytes.coerceAtLeast(0L).toDouble()
        return when {
            value < 1024 -> "${bytes.coerceAtLeast(0L)} B/s"
            value < 1024 * 1024 -> String.format(Locale.US, "%.1f KB/s", value / 1024.0)
            value < 1024 * 1024 * 1024 -> String.format(Locale.US, "%.2f MB/s", value / (1024.0 * 1024.0))
            else -> String.format(Locale.US, "%.2f GB/s", value / (1024.0 * 1024.0 * 1024.0))
        }
    }

    private fun pollTrafficAndUpdateNotification(): Boolean {
        if (!tunnelOpen || !CoreEngine.ready || !powerManager.isInteractive) return false
        val raw = runCatching {
            JSONObject(NativeCore.utility("{\"method\":\"traffic\"}"))
        }.getOrNull() ?: return false
        if (raw.has("error")) return false
        val data = raw.optJSONObject("result") ?: return false
        val up = data.optLong("up", 0L)
        val down = data.optLong("down", 0L)
        updateNotification("↑ ${formatSpeed(up)}   ↓ ${formatSpeed(down)}")
        return true
    }

    private fun startTrafficNotification(immediate: Boolean = false) {
        synchronized(trafficLock) {
            if (!tunnelOpen || !powerManager.isInteractive || trafficFuture != null || trafficExecutor.isShutdown) return
            val initialDelay = if (immediate) 0L else 1L
            trafficFuture = trafficExecutor.scheduleWithFixedDelay({
                runCatching { pollTrafficAndUpdateNotification() }
            }, initialDelay, 1, TimeUnit.SECONDS)
        }
    }

    private fun stopTrafficNotification(resetText: Boolean) {
        synchronized(trafficLock) {
            trafficFuture?.cancel(false)
            trafficFuture = null
            if (resetText) lastNotificationText = ""
        }
    }

    fun refreshNotification() {
        if (!tunnelOpen) return
        synchronized(trafficLock) { lastNotificationText = "" }
        if (!trafficExecutor.isShutdown) {
            trafficExecutor.execute {
                runCatching {
                    if (!pollTrafficAndUpdateNotification()) {
                        updateNotification("↑ 0 B/s   ↓ 0 B/s")
                    }
                }
            }
        }
        startTrafficNotification(immediate = false)
    }

    override fun onCreate() {
        super.onCreate()
        CoreEngine.service = this
        notificationManager.createNotificationChannel(NotificationChannel("vpn", "VPN", NotificationManager.IMPORTANCE_LOW))
        val initialText = "VPN 运行中"
        lastNotificationText = initialText
        val notification = buildNotification(initialText)
        if (Build.VERSION.SDK_INT >= 34) startForeground(1, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
        else startForeground(1, notification)
        val request = NetworkRequest.Builder()
            .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
            .addCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN).build()
        connectivity.registerNetworkCallback(request, networkCallback)
        val filter = IntentFilter().apply {
            addAction(Intent.ACTION_SCREEN_ON)
            addAction(Intent.ACTION_SCREEN_OFF)
        }
        ContextCompat.registerReceiver(this, screenReceiver, filter, ContextCompat.RECEIVER_NOT_EXPORTED)
        screenReceiverRegistered = true
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        CoreEngine.executor.execute {
            try {
                CoreEngine.restore()
                openTunnel(intent?.getStringExtra("options")?.let { JSONObject(it) } ?: CoreEngine.savedOptions())
                desiredRunning = true
                CoreEngine.setRunning(true)
                AndroidNetworkMonitor.evaluate()
                CoreEngine.completeStart()
            } catch (error: Throwable) {
                runCatching { closeTunnel() }
                CoreEngine.setRunning(false, error.message)
                CoreEngine.completeStart(error)
                stopSelf()
            }
        }
        return START_STICKY
    }

    // Owns the interface only through the detached fd handed to the library.
    fun requiresNewInterface(next: JSONObject): Boolean =
        options.optBoolean("ipv6", true) != next.optBoolean("ipv6", true) ||
        options.optInt("mtu", 1500).coerceIn(1280, 9000) != next.optInt("mtu", 1500).coerceIn(1280, 9000)

    fun updateOptions(next: JSONObject) {
        val changedInterface = options.optString("outboundInterface") != next.optString("outboundInterface")
        options = JSONObject(next.toString())
        if (changedInterface) {
            syncUnderlyingNetworks()
            if (CoreEngine.ready) NativeCore.resetNetwork()
        }
    }

    fun openTunnel(next: JSONObject) {
        closeTunnel()
        options = next
        val ipv6 = next.optBoolean("ipv6", true)
        val mtu = next.optInt("mtu", 1500).coerceIn(1280, 9000)
        val builder = Builder().setSession("Sparkle").setMtu(mtu).setBlocking(false)
            .addAddress("172.19.0.1", 30).addRoute("0.0.0.0", 0).addDnsServer("172.19.0.2")
        if (ipv6) builder.addAddress("fdfe:dcba:9876::1", 126).addRoute("::", 0).addDnsServer("fdfe:dcba:9876::2")
        if (Build.VERSION.SDK_INT >= 29) builder.setMetered(false)
        // Unprivileged Android VpnService uses userspace gVisor over the TUN fd to avoid kernel/netd
        // loopback TCP resets; disallowing the app package prevents Sparkle sockets from self-looping.
        runCatching { builder.addDisallowedApplication(packageName) }
        builder.setUnderlyingNetworks(resolveUnderlyingNetworks(next.optString("outboundInterface")))
        val descriptor = builder.establish() ?: error("VPN 授权已失效")
        CoreEngine.interfaceCreated()
        val fd = descriptor.detachFd()
        try {
            val error = NativeCore.startTun(this, fd, "gvisor",
                "172.19.0.1/30" + if (ipv6) ",fdfe:dcba:9876::1/126" else "",
                "0.0.0.0" + if (ipv6) ",::" else "", mtu)
            check(error.isEmpty()) { error }
            tunnelOpen = true
            syncUnderlyingNetworks()
            updateNotification("↑ 0 B/s   ↓ 0 B/s")
            startTrafficNotification()
        } catch (error: Throwable) {
            // startTUN takes fd ownership once the native call is entered.
            runCatching { NativeCore.stopTun() }
            throw error
        }
    }

    fun closeTunnel() {
        stopTrafficNotification(resetText = true)
        if (tunnelOpen) {
            NativeCore.stopTun()
            tunnelOpen = false
        }
    }

    override fun onRevoke() { CoreEngine.stop() }

    fun protectSocket(fd: Int): Boolean = runCatching {
        if (!protect(fd)) return@runCatching false
        val iface = options.optString("outboundInterface")
        if (iface.isNotEmpty()) {
            val network = connectivity.allNetworks.firstOrNull { connectivity.getLinkProperties(it)?.interfaceName == iface }
                ?: return@runCatching false
            android.os.ParcelFileDescriptor.fromFd(fd).use { network.bindSocket(it.fileDescriptor) }
        }
        true
    }.getOrDefault(false)

    fun resolveProcess(protocol: Int, source: String, target: String): String = runCatching {
        if (Build.VERSION.SDK_INT < 29) return@runCatching ""
        fun address(value: String): InetSocketAddress {
            val idx = value.lastIndexOf(':')
            val host = value.substring(0, idx).removePrefix("[").removeSuffix("]")
            val port = value.substring(idx + 1).toInt()
            return InetSocketAddress(android.net.InetAddresses.parseNumericAddress(host), port)
        }
        val uid = connectivity.getConnectionOwnerUid(protocol, address(source), address(target))
        if (uid < 0) return@runCatching ""
        "$uid\n${packageManager.getPackagesForUid(uid)?.firstOrNull().orEmpty()}"
    }.getOrDefault("")

    override fun onDestroy() {
        if (screenReceiverRegistered) {
            runCatching { unregisterReceiver(screenReceiver) }
            screenReceiverRegistered = false
        }
        stopTrafficNotification(resetText = true)
        trafficExecutor.shutdownNow()
        runCatching { connectivity.unregisterNetworkCallback(networkCallback) }
        CoreEngine.executor.execute {
            if (CoreEngine.service === this) {
                closeTunnel()
                CoreEngine.service = null
                CoreEngine.setRunning(false)
                CoreEngine.completeStart(IllegalStateException("VPN 服务已停止"))
            }
        }
        super.onDestroy()
    }
}
