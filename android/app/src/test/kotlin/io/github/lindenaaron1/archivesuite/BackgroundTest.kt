package io.github.lindenaaron1.archivesuite

import android.Manifest
import android.app.NotificationManager
import android.app.Service
import android.content.Intent
import android.net.Uri
import android.os.Looper
import android.provider.Telephony
import androidx.work.Configuration
import androidx.work.ListenableWorker
import androidx.work.NetworkType
import androidx.work.WorkInfo
import androidx.work.WorkManager
import androidx.work.testing.SynchronousExecutor
import androidx.work.testing.TestWorkerBuilder
import androidx.work.testing.WorkManagerTestInitHelper
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.robolectric.Robolectric
import org.robolectric.Shadows.shadowOf
import org.robolectric.shadows.ShadowPowerManager
import java.util.concurrent.Executors

/** What runs by itself: the service, the work every 15 minutes, a restart of the phone. */
class BackgroundTest : BaseTest() {
    @Before
    fun work() = WorkManagerTestInitHelper.initializeTestWorkManager(app, Configuration.Builder().setExecutor(SynchronousExecutor()).build())

    private fun of(name: String): WorkInfo? = WorkManager.getInstance(app).getWorkInfosForUniqueWork(name).get().firstOrNull { !it.state.isFinished }
    private fun notice(id: Int) = shadowOf(app.getSystemService(NotificationManager::class.java)).getNotification(id)
    private fun broadcast(action: String, type: String? = null) {
        val i = Intent(action).setPackage(app.packageName).apply { if (type != null) setType(type) }
        for (r in listOf(StartReceiver::class.java, MessageReceiver::class.java, PictureMessageReceiver::class.java)) {
            val found = app.packageManager.queryBroadcastReceivers(i, 0).any { it.activityInfo.name == r.name }
            if (found) r.getDeclaredConstructor().newInstance().onReceive(app, i)
        }
    }

    @Test
    fun afterARestartArchivingGoesOnByItself() {
        phone.connect(archive)
        phone.restart()
        broadcast(Intent.ACTION_BOOT_COMPLETED)
        assertEquals(WatchService::class.java.name, shadowOf(app).nextStartedService.component!!.className)
        assertNotNull(of("always"))
        assertNotNull(of("soon"))
    }

    @Test
    fun afterAnUpdateToo() {
        phone.connect(archive)
        broadcast(Intent.ACTION_MY_PACKAGE_REPLACED)
        assertNotNull(of("always"))
        assertNotNull(shadowOf(app).nextStartedService)
    }

    @Test
    fun aPhoneThatIsNotConnectedDoesNothing() {
        broadcast(Intent.ACTION_BOOT_COMPLETED)
        broadcast(Telephony.Sms.Intents.SMS_RECEIVED_ACTION)
        assertNull(shadowOf(app).nextStartedService)
        assertNull(of("always"))
        assertNull(of("soon"))
    }

    @Test
    fun newTextsWakeTheApp() {
        phone.connect(archive)
        ShadowPowerManager.clearWakeLocks()
        broadcast(Telephony.Sms.Intents.SMS_RECEIVED_ACTION)
        assertNotNull(of("soon"))
        // The phone stays awake until the message is written down and copied.
        assertTrue(ShadowPowerManager.getLatestWakeLock().isHeld)
        WorkManager.getInstance(app).cancelAllWork()
        broadcast(Telephony.Sms.Intents.WAP_PUSH_RECEIVED_ACTION, "application/vnd.wap.mms-message")
        assertNotNull(of("soon"))
    }

    @Test
    fun theWorkEvery15MinutesCopiesWithoutTheService() {
        phone.connect(archive)
        phone.sms(ANNA, "by the work")
        val worker = TestWorkerBuilder.from(app, CopyWorker::class.java, Executors.newSingleThreadExecutor()).build()
        assertEquals(ListenableWorker.Result.success(), worker.doWork())
        assertEquals(listOf("by the work"), archive.texts)
    }

    @Test
    fun withoutConnectionTheWorkWaitsForOne() {
        phone.connect(archive)
        phone.sms(ANNA, "waits")
        archive.disturb = { "cut" }
        val always = TestWorkerBuilder.from(app, CopyWorker::class.java, Executors.newSingleThreadExecutor()).build()
        assertEquals(ListenableWorker.Result.success(), always.doWork())
        assertEquals(NetworkType.CONNECTED, of("online")!!.constraints.requiredNetworkType)
        val once = TestWorkerBuilder.from(app, CopyWorker::class.java, Executors.newSingleThreadExecutor()).setTags(listOf(Work.ONCE)).build()
        assertEquals("again and again until it works", ListenableWorker.Result.retry(), once.doWork())
        archive.disturb = null
        assertEquals(ListenableWorker.Result.success(), once.doWork())
        assertEquals(listOf("waits"), archive.texts)
    }

    private fun until(what: () -> Boolean) {
        val end = System.currentTimeMillis() + 20_000
        while (!what()) {
            assertTrue("It took too long.", System.currentTimeMillis() < end)
            shadowOf(Looper.getMainLooper()).idle()
            Thread.sleep(20)
        }
    }

    @Test
    fun theServiceCopiesAsSoonAsTheStoreChanges() {
        phone.connect(archive)
        val service = Robolectric.buildService(WatchService::class.java).create().startCommand(0, 1)
        val looper = shadowOf(WatchService::class.java.getDeclaredField("handler").apply { isAccessible = true }.let { it.get(service.get()) as android.os.Handler }.looper)
        looper.idle()
        until { app.parts.state.answeredAt > 0 }
        val steady = shadowOf(service.get()).lastForegroundNotification
        assertEquals("Archiving is on", steady.extras.getString("android.title"))
        assertTrue(steady.flags and android.app.Notification.FLAG_ONGOING_EVENT != 0)

        phone.sms(ANNA, "seen at once")
        app.contentResolver.notifyChange(Uri.parse("content://sms/1"), null)
        looper.idleFor(java.time.Duration.ofSeconds(4))
        until { archive.items.size == 1 }
        assertEquals(listOf("seen at once"), archive.texts)
        service.destroy()
        assertFalse(WatchService.running)
    }

    /** The first look comes while the message may still be written. The second one comes by itself, ten seconds later. */
    @Test
    fun theServiceComesBackForANewPictureMessage() {
        app.settle = Engine.SETTLE
        phone.connect(archive)
        val service = Robolectric.buildService(WatchService::class.java).create().startCommand(0, 1)
        val looper = shadowOf(WatchService::class.java.getDeclaredField("handler").apply { isAccessible = true }.let { it.get(service.get()) as android.os.Handler }.looper)
        looper.idle()
        until { app.parts.state.answeredAt > 0 }
        phone.mms(ANNA, listOf(ME), listOf(ANNA), "with a picture", listOf("p.jpg" to picture(300)))
        app.contentResolver.notifyChange(Uri.parse("content://mms/1"), null)
        looper.idleFor(java.time.Duration.ofSeconds(4))
        until { app.parts.store.unfinished().size == 1 }
        assertEquals(0, archive.items.size)
        phone.time += Engine.SETTLE
        looper.idleFor(java.time.Duration.ofSeconds(10))
        until { archive.items.size == 1 }
        service.destroy()
    }

    @Test
    fun theServiceComesBackAlsoWhenTheArchiveCantBeReached() {
        app.settle = Engine.SETTLE
        phone.connect(archive)
        val service = Robolectric.buildService(WatchService::class.java).create().startCommand(0, 1)
        val looper = shadowOf(WatchService::class.java.getDeclaredField("handler").apply { isAccessible = true }.let { it.get(service.get()) as android.os.Handler }.looper)
        looper.idle()
        until { app.parts.state.answeredAt > 0 }
        archive.disturb = { "cut" }
        phone.sms(ANNA, "makes the app ask the archive")
        phone.mms(ANNA, listOf(ME), listOf(ANNA), "with a picture", listOf("p.jpg" to picture(300)))
        app.contentResolver.notifyChange(Uri.parse("content://mms/1"), null)
        looper.idleFor(java.time.Duration.ofSeconds(4))
        until { app.parts.store.unfinished().size == 1 && app.parts.state.offline }
        assertEquals(1, app.parts.store.waiting())
        phone.time += Engine.SETTLE
        looper.idleFor(java.time.Duration.ofSeconds(10))
        until { app.parts.store.waiting() == 2 }
        service.destroy()
    }

    /** The same for the work that Android starts by itself. */
    @Test
    fun theWorkComesBackAlsoWhenTheArchiveCantBeReached() {
        app.settle = Engine.SETTLE
        phone.connect(archive)
        app.runEngine()
        archive.disturb = { "cut" }
        phone.sms(ANNA, "makes the app ask the archive")
        phone.mms(ANNA, listOf(ME), listOf(ANNA), "with a picture", listOf("p.jpg" to picture(300)))
        assertNull(of("soon"))
        TestWorkerBuilder.from(app, CopyWorker::class.java, Executors.newSingleThreadExecutor()).build().doWork()
        assertNotNull(of("soon"))
        assertNotNull("and once more when there is a connection", of("online"))
    }

    /** Android's answer about unused apps comes on the screen's thread, where a fault of the database would end the app. */
    @Test
    fun aFaultOfTheDatabaseAfterAndroidsAnswerDoesNotEndTheApp() {
        stopsUnused(true)
        phone.connect(archive)
        val service = Robolectric.buildService(WatchService::class.java).create().startCommand(0, 1)
        assertTrue(WatchService.running)
        // The service has its first look behind it, with Android's answer. From here on nothing else is at work.
        shadowOf(WatchService::class.java.getDeclaredField("handler").apply { isAccessible = true }.let { it.get(service.get()) as android.os.Handler }.looper).idle()
        shadowOf(Looper.getMainLooper()).idle()
        assertTrue("the service has asked", Unused.threatens)
        // As if an hour had passed: this run asks again. The answer waits until the screen's thread has time for it.
        Unused.status = null
        App::class.java.getDeclaredField("askedUnused").apply { isAccessible = true }.set(app, 0L)
        app.runEngine()
        assertFalse(Unused.threatens)
        app.parts.store.writableDatabase.execSQL("DROP TABLE waiting")
        shadowOf(Looper.getMainLooper()).idle()
        assertTrue("Android has answered", Unused.threatens)
        service.destroy()
        phone.restart()
        app.deleteDatabase("archive.db")
    }

    @Test
    fun aServiceThatMayNotComeToTheFrontGivesUpQuietly() {
        phone.connect(archive)
        val service = Robolectric.buildService(WatchService::class.java).create()
        // Android says no when it starts the service again by itself while the app is in the background.
        service.get().toFront = { throw IllegalStateException("not allowed now") }
        assertEquals(Service.START_NOT_STICKY, service.get().onStartCommand(null, 0, 1))
        assertFalse(WatchService.running)
        assertTrue(shadowOf(service.get()).isStoppedBySelf)
        service.get().toFront = { throw SecurityException("not allowed") }
        assertEquals(Service.START_NOT_STICKY, service.get().onStartCommand(null, 0, 2))
        service.destroy()
        // The work every 15 minutes still copies.
        phone.sms(ANNA, "without the service")
        TestWorkerBuilder.from(app, CopyWorker::class.java, Executors.newSingleThreadExecutor()).build().doWork()
        assertEquals(listOf("without the service"), archive.texts)
    }

    @Test
    fun theServiceEndsWhenTheConnectionIsTakenOffThePhone() {
        phone.connect(archive)
        val service = Robolectric.buildService(WatchService::class.java).create().startCommand(0, 1)
        val looper = shadowOf(WatchService::class.java.getDeclaredField("handler").apply { isAccessible = true }.let { it.get(service.get()) as android.os.Handler }.looper)
        looper.idle()
        until { app.parts.state.answeredAt > 0 }
        assertFalse(shadowOf(service.get()).isStoppedBySelf)
        app.forget()
        app.contentResolver.notifyChange(Uri.parse("content://sms/1"), null)
        looper.idleFor(java.time.Duration.ofSeconds(4))
        until { shadowOf(service.get()).isStoppedBySelf }
        service.destroy()
    }

    @Test
    fun aNoticeAsksForHelpWhenArchivingHasStopped() {
        phone.connect(archive)
        app.runEngine()
        assertNull(notice(2))
        archive.key = "another"
        phone.sms(ANNA, "x")
        app.runEngine()
        assertEquals("Archiving has stopped", notice(2).extras.getString("android.title"))
        archive.key = archive.link.key
        app.parts.engine.connect(archive.link)
        app.runEngine()
        assertNull(notice(2))
        phone.forbid(Manifest.permission.READ_SMS)
        app.runEngine()
        assertNotNull(notice(2))
    }

    @Test
    fun aLostKeyOfThePhoneMeansConnectingAgain() {
        phone.connect(archive)
        archive.disturb = { "cut" }
        phone.sms(ANNA, "still in the store")
        app.runEngine()
        phone.restart()
        app.makeBox = { Box(javax.crypto.spec.SecretKeySpec(ByteArray(32) { 9 }, "AES")) }
        assertFalse(app.lost)
        app.runEngine()
        assertFalse(app.parts.state.connected)
        // The person is told why, and what to do.
        assertTrue(app.lost)
        assertTrue(notice(2).extras.getString("android.text")!!.contains("lost the key"))
        archive.disturb = null
        phone.connect(archive)
        app.runEngine()
        assertEquals(listOf("still in the store"), archive.texts)
    }
}
