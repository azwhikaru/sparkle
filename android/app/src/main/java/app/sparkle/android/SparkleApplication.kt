package app.sparkle.android

import android.app.Application

class SparkleApplication : Application() {
    override fun onCreate() {
        super.onCreate()
        CoreEngine.initialize(this)
        AndroidNetworkMonitor.initialize(this)
    }
}
