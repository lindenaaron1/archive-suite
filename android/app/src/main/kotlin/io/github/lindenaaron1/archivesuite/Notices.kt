package io.github.lindenaaron1.archivesuite

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent

/** The steady notice that archiving is on, and one that asks for help. Neither ever shows a message or a number. */
object Notices {
    const val STEADY = 1
    private const val HELP = 2
    private const val STEADY_CHANNEL = "steady"
    private const val HELP_CHANNEL = "help"

    fun prepare(context: Context) {
        context.getSystemService(NotificationManager::class.java).createNotificationChannels(
            listOf(
                NotificationChannel(STEADY_CHANNEL, context.getString(R.string.channel_steady), NotificationManager.IMPORTANCE_LOW).apply { setShowBadge(false) },
                NotificationChannel(HELP_CHANNEL, context.getString(R.string.channel_help), NotificationManager.IMPORTANCE_DEFAULT),
            ),
        )
    }

    private fun build(context: Context, channel: String, title: String, text: String): Notification.Builder =
        Notification.Builder(context, channel)
            .setSmallIcon(R.drawable.ic_notice)
            .setColor(context.getColor(R.color.brand))
            .setContentTitle(title)
            .setContentText(text)
            .setStyle(Notification.BigTextStyle().bigText(text))
            .setContentIntent(PendingIntent.getActivity(context, 0, Intent(context, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE))

    fun steady(app: App): Notification {
        val (title, text) = Words.status(app)
        return build(app, STEADY_CHANNEL, title, text).setOngoing(true).setOnlyAlertOnce(true).setShowWhen(false).setCategory(Notification.CATEGORY_SERVICE).build()
    }

    fun update(app: App) {
        val m = app.getSystemService(NotificationManager::class.java)
        prepare(app)
        if (WatchService.running) m.notify(STEADY, steady(app))
        val parts = app.parts
        val state = parts.state
        val help = when {
            app.lost -> R.string.problem_lost
            state.startedAt == 0L -> null
            // The app asks the key store again by itself. The steady notice and the app say how it stands.
            parts.closed -> null
            !app.may(Manifest.permission.READ_SMS) -> R.string.problem_rights
            state.refused != null -> R.string.problem_refused
            else -> null
        }
        if (help == null) m.cancel(HELP) else m.notify(HELP, build(app, HELP_CHANNEL, app.getString(R.string.status_stopped), app.getString(help)).setOnlyAlertOnce(true).setAutoCancel(false).build())
    }
}

/** The state of things in one title and one sentence, the same in the notice and in the app. */
object Words {
    fun status(app: App): Pair<String, String> {
        val parts = app.parts
        val state = parts.state
        if (parts.closed) return app.getString(R.string.status_stopped) to app.getString(R.string.problem_keys)
        if (!state.connected || state.startedAt == 0L) return app.getString(R.string.status_off) to app.getString(if (app.lost) R.string.problem_lost else R.string.status_off_text)
        val waiting = parts.store.waiting()
        val r = app.resources
        return when {
            !app.may(Manifest.permission.READ_SMS) -> app.getString(R.string.status_stopped) to app.getString(R.string.problem_rights)
            state.refused != null -> app.getString(R.string.status_stopped) to app.getString(R.string.problem_refused)
            state.paused -> app.getString(R.string.status_paused) to app.getString(R.string.status_paused_text)
            state.offline && waiting > 0 -> app.getString(R.string.status_on) to r.getQuantityString(R.plurals.status_offline_waiting, waiting, waiting)
            state.offline -> app.getString(R.string.status_on) to app.getString(R.string.status_offline)
            state.older > 0 -> app.getString(R.string.status_on) to r.getQuantityString(R.plurals.status_older, state.older + waiting, state.older + waiting)
            waiting > 0 -> app.getString(R.string.status_on) to r.getQuantityString(R.plurals.status_waiting, waiting, waiting)
            // The first look at the phone's messages is not through yet.
            state.lookedAt == 0L -> app.getString(R.string.status_on) to app.getString(R.string.status_first)
            else -> {
                // Nothing but messages the archive refused is left. "Every message" would not be true then.
                val refused = parts.store.refused()
                app.getString(R.string.status_on) to if (refused > 0) r.getQuantityString(R.plurals.problem_not_taken, refused, refused) else app.getString(R.string.status_good)
            }
        }
    }
}
