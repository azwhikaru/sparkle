package app.sparkle.android

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import org.json.JSONObject
import java.util.concurrent.atomic.AtomicInteger

object AndroidNotifications {
    private val sequence = AtomicInteger(100)
    fun post(context: Context, payload: JSONObject): Boolean {
        if (Build.VERSION.SDK_INT >= 33 && context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) return false
        val manager = NotificationManagerCompat.from(context)
        if (!manager.areNotificationsEnabled()) return false
        context.getSystemService(NotificationManager::class.java).createNotificationChannel(
            NotificationChannel("events", "应用通知", NotificationManager.IMPORTANCE_DEFAULT)
        )
        val id = payload.optString("id").takeIf { it.isNotEmpty() }?.hashCode() ?: sequence.incrementAndGet()
        val title = payload.optString("title", "Sparkle")
        val body = payload.optString("body")
        val intent = Intent(context, MainActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
            .putExtra("notification-title", title).putExtra("notification-body", body)
        payload.optString("url").takeIf { it.startsWith("https://") || it.startsWith("http://") }?.let { intent.putExtra("notification-url", it) }
        val notification = NotificationCompat.Builder(context, "events")
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(title).setContentText(body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(body))
            .setContentIntent(PendingIntent.getActivity(context, id, intent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE))
            .setAutoCancel(true).setOnlyAlertOnce(true)
            .build()
        manager.notify("sparkle-events", id, notification)
        return true
    }
    fun dismiss(context: Context, id: String) { NotificationManagerCompat.from(context).cancel("sparkle-events", id.hashCode()) }
}
