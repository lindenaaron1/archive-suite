package io.github.lindenaaron1.archivesuite

import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.database.ContentObserver
import android.net.ConnectivityManager
import android.net.Network
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.IBinder
import android.os.PowerManager
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequest
import androidx.work.PeriodicWorkRequest
import androidx.work.WorkManager
import androidx.work.Worker
import androidx.work.WorkerParameters
import java.util.concurrent.TimeUnit

/**
 * Stays awake with the steady notice and looks at the message store as soon as it changes. If Android ever ends it, the work
 * in `Work` goes on by itself and starts it again.
 */
class WatchService : Service() {
    private lateinit var thread: HandlerThread
    private lateinit var handler: Handler
    private val app get() = application as App

    private val observer by lazy {
        object : ContentObserver(handler) {
            override fun onChange(selfChange: Boolean) = soon(SETTLE, awake = true)
        }
    }
    private val network = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) = soon(1000, awake = true)
    }

    /** Between a change and the look at it the phone must not fall asleep. One lock for all changes; it ends by itself. */
    private val waiting by lazy {
        getSystemService(PowerManager::class.java).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "archive-suite:wait").apply { setReferenceCounted(false) }
    }

    /** Puts the service in front with its steady notice. Android may say no; tests put their own answer here. */
    internal var toFront: () -> Unit = {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            startForeground(Notices.STEADY, Notices.steady(app), ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
        } else {
            startForeground(Notices.STEADY, Notices.steady(app))
        }
    }

    private val look = Runnable {
        // Reading and sending go on with the screen off; the lock ends by itself if something hangs.
        val awake = getSystemService(PowerManager::class.java).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "archive-suite:run")
        awake.acquire(10 * 60_000L)
        try {
            after(app.runEngine())
        } finally {
            if (awake.isHeld) awake.release()
        }
    }

    private fun after(ran: Engine.Ran) {
        fun lookIn(seconds: Long) = soon(seconds * 1000, awake = seconds < Engine.LOOK_AGAIN)
        ran.look?.let(::lookIn)
        when (ran.outcome) {
            Engine.Outcome.SOON -> lookIn(ran.after ?: Engine.LOOK_AGAIN)
            Engine.Outcome.LATER -> Work.whenOnline(this, ran.after)
            // The connection was taken off the phone: there is nothing to watch any more.
            Engine.Outcome.STOPPED -> if (app.parts.state.startedAt == 0L) stopSelf()
            Engine.Outcome.DONE -> Unit
        }
    }

    /** Several changes in a row make one look. */
    private fun soon(ms: Long, awake: Boolean = false) {
        if (awake) waiting.acquire(ms + 5000)
        handler.removeCallbacks(look)
        handler.postDelayed(look, ms)
    }

    override fun onCreate() {
        super.onCreate()
        thread = HandlerThread("watch").apply { start() }
        handler = Handler(thread.looper)
        contentResolver.registerContentObserver(Uri.parse("content://mms-sms/"), true, observer)
        contentResolver.registerContentObserver(Reader.SMS, true, observer)
        contentResolver.registerContentObserver(Reader.MMS, true, observer)
        getSystemService(ConnectivityManager::class.java).registerDefaultNetworkCallback(network)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        Notices.prepare(this)
        try {
            toFront()
        } catch (_: IllegalStateException) {
            // Android doesn't allow it at this moment, for example when it starts the service again by itself while the app
            // is in the background. The work every 15 minutes copies the messages and tries again.
            return gaveUp()
        } catch (_: SecurityException) {
            return gaveUp()
        }
        running = true
        if (app.parts.state.startedAt == 0L) stopSelf() else soon(0, awake = true)
        return START_STICKY
    }

    private fun gaveUp(): Int {
        running = false
        stopSelf()
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        running = false
        if (waiting.isHeld) waiting.release()
        contentResolver.unregisterContentObserver(observer)
        getSystemService(ConnectivityManager::class.java).unregisterNetworkCallback(network)
        handler.removeCallbacksAndMessages(null)
        thread.quitSafely()
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    companion object {
        /** The phone writes a message in several steps. */
        private const val SETTLE = 3000L

        @Volatile
        var running = false
            private set

        fun start(context: Context) {
            if ((context.applicationContext as App).parts.state.startedAt == 0L) return
            try {
                context.startForegroundService(Intent(context, WatchService::class.java))
            } catch (_: IllegalStateException) {
                // Android doesn't allow it at this moment. The work every 15 minutes copies the messages and tries again.
            } catch (_: SecurityException) {
                // The same.
            }
        }

        fun stop(context: Context) = context.stopService(Intent(context, WatchService::class.java))
    }
}

/** Looks and sends, whoever asked for it. */
class CopyWorker(context: Context, parameters: WorkerParameters) : Worker(context, parameters) {
    override fun doWork(): Result {
        val app = applicationContext as App
        WatchService.start(app)
        val ran = app.runEngine { isStopped }
        val once = tags.contains(Work.ONCE)
        ran.look?.let { Work.soon(app, it) }
        return when (ran.outcome) {
            Engine.Outcome.LATER -> if (once) Result.retry() else Result.success().also { Work.whenOnline(app, ran.after) }
            Engine.Outcome.SOON -> Result.success().also { Work.soon(app, ran.after ?: Engine.LOOK_AGAIN) }
            else -> Result.success()
        }
    }
}

object Work {
    const val ONCE = "once"
    private const val ALWAYS = "always"

    /** Every 15 minutes, the shortest that Android allows. It is there again after a restart of the phone. */
    fun always(context: Context) {
        WorkManager.getInstance(context).enqueueUniquePeriodicWork(ALWAYS, ExistingPeriodicWorkPolicy.UPDATE, PeriodicWorkRequest.Builder(CopyWorker::class.java, 15, TimeUnit.MINUTES).build())
    }

    fun soon(context: Context, seconds: Long) {
        val w = OneTimeWorkRequest.Builder(CopyWorker::class.java).setInitialDelay(seconds, TimeUnit.SECONDS).build()
        WorkManager.getInstance(context).enqueueUniqueWork("soon", ExistingWorkPolicy.REPLACE, w)
    }

    /** As soon as there is a connection, and then again with growing pauses until everything is in the archive. */
    fun whenOnline(context: Context, after: Long?) {
        val w = OneTimeWorkRequest.Builder(CopyWorker::class.java)
            .addTag(ONCE)
            .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
            .setInitialDelay((after ?: 15).coerceIn(5, 3600), TimeUnit.SECONDS)
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS)
            .build()
        WorkManager.getInstance(context).enqueueUniqueWork("online", ExistingWorkPolicy.KEEP, w)
    }

    fun none(context: Context) {
        WorkManager.getInstance(context).cancelAllWork()
    }

    /** Everything that runs by itself. */
    fun begin(app: App) {
        if (app.parts.state.startedAt == 0L) return
        always(app)
        WatchService.start(app)
    }
}

/** Keeps the phone's processor awake for a while. The lock ends by itself. */
object Awake {
    fun hold(context: Context, ms: Long) {
        try {
            context.getSystemService(PowerManager::class.java).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "archive-suite:wait").acquire(ms)
        } catch (_: RuntimeException) {
            // Without it the copy comes a little later.
        }
    }
}

/** A text arrived. What it says is not looked at here: it comes out of the message store like every other one. */
open class MessageReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val app = context.applicationContext as App
        if (app.parts.state.startedAt == 0L) return
        // The message is written into the phone's store a moment after this. Until it is copied the phone stays awake.
        Awake.hold(app, (delay + 10) * 1000)
        WatchService.start(app)
        Work.soon(app, delay)
    }

    // Android 17 can keep a new text from other apps for up to five seconds, while it looks whether the text holds a code.
    protected open val delay = 8L
}

/** A picture message is announced here; the phone downloads it a little later. */
class PictureMessageReceiver : MessageReceiver() {
    override val delay = 45L
}

/** The phone was started, or the app was updated. */
class StartReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action == Intent.ACTION_BOOT_COMPLETED || intent.action == Intent.ACTION_MY_PACKAGE_REPLACED) {
            val app = context.applicationContext as App
            Work.begin(app)
            if (app.parts.state.startedAt != 0L) Work.soon(app, 5)
        }
    }
}
