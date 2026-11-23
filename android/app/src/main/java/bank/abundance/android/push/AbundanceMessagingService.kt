package bank.abundance.android.push

import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Context
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import bank.abundance.android.R

/**
 * AbundanceMessagingService handles Firebase Cloud Messaging (FCM) push
 * notifications for treasury alerts:
 *   - Agent triggers spend cap
 *   - Emergency Kill Switch engaged
 *   - High-value escrow release awaiting approval
 */
class AbundanceMessagingService : FirebaseMessagingService() {

    private val CHANNEL_ID = "abundance_treasury_alerts"
    private val CHANNEL_NAME = "Treasury Alerts"
    private val CHANNEL_DESCRIPTION = "Push alerts for treasury events (kill switch, spend caps, escrow releases)"

    override fun onCreate() {
        super.onCreate()
        createNotificationChannel()
    }

    override fun onMessageReceived(remoteMessage: RemoteMessage) {
        val title = remoteMessage.notification?.title ?: "Abundance Bank"
        val body = remoteMessage.notification?.body ?: remoteMessage.data["body"] ?: "Treasury alert"
        val category = remoteMessage.data["category"] ?: "general"

        showNotification(title, body, category)
    }

    override fun onNewToken(token: String) {
        super.onNewToken(token)
        // Send the FCM token to the backend so it can push alerts to this device
        registerTokenWithBackend(token)
    }

    private fun createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(
                CHANNEL_ID,
                CHANNEL_NAME,
                NotificationManager.IMPORTANCE_HIGH
            ).apply {
                description = CHANNEL_DESCRIPTION
                enableLights(true)
                enableVibration(true)
            }
            val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            manager.createNotificationChannel(channel)
        }
    }

    private fun showNotification(title: String, body: String, category: String) {
        val builder = NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(title)
            .setContentText(body)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setCategory(when (category) {
                "kill_switch" -> NotificationCompat.CATEGORY_ALARM
                "spend_cap" -> NotificationCompat.CATEGORY_ALARM
                else -> NotificationCompat.CATEGORY_SOCIAL
            })
            .setAutoCancel(true)

        val manager = NotificationManagerCompat.from(this)
        manager.notify((System.currentTimeMillis() / 1000).toInt(), builder.build())
    }

    private fun registerTokenWithBackend(token: String) {
        // TODO: Send FCM token to Abundance Bank backend for push registration
        // POST /api/push/register { token: "..." }
    }
}
