package app.sparkle.android

object NativeCore {
    private val loaded by lazy { System.loadLibrary("sparkle"); true }
    fun load() { check(loaded) }
    external fun configure(home: String, port: Int, secret: String): String
    external fun startTun(service: SparkleVpnService, fd: Int, stack: String, address: String, dns: String, mtu: Int): String
    external fun stopTun()
    external fun resetNetwork()
    external fun utility(request: String): String
}
