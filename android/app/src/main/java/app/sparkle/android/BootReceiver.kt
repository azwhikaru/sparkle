package app.sparkle.android

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.net.VpnService
import org.json.JSONObject

class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != Intent.ACTION_BOOT_COMPLETED) return
        if (!context.getSharedPreferences("android", Context.MODE_PRIVATE).getBoolean("autoRun", false) || VpnService.prepare(context) != null) return
        runCatching {
            val options = CoreEngine.savedOptions()
            context.startForegroundService(Intent(context, SparkleVpnService::class.java).putExtra("options", options.toString()))
        }
    }
}
