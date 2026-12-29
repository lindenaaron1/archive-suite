package io.github.lindenaaron1.archivesuite

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import org.robolectric.Shadows.shadowOf
import java.io.ByteArrayInputStream
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

/** The person presses "Disconnect this phone" while the app is at work. */
class DisconnectTest : BaseTest() {
    private val state get() = app.parts.state
    private val store get() = app.parts.store
    private val waitingFiles get() = java.io.File(app.filesDir, "waiting").list()!!.size

    private fun nothingIsLeft() {
        assertFalse(state.connected)
        assertEquals(0L, state.startedAt)
        assertEquals(0, store.count())
        assertEquals(0, waitingFiles)
        assertEquals(0, state.older)
        assertEquals(0L, state.lookedAt)
        assertEquals(0, state.copied)
        assertTrue(store.leftOut().isEmpty())
    }

    /** The press comes while the app waits for the archive's answer to the first messages. Gives what was sent after it. */
    private fun whileSending(): Int {
        repeat(1200) { phone.sms(ANNA, "text $it", ago = 1000L + it) }
        phone.connect(archive)
        app.parts.engine.setLeftOut(CARL, null, true)
        var gone = false
        var connected: Boolean? = null
        var after = 0
        archive.disturb = { r ->
            if (gone) {
                after += 1
            } else if (r.path.endsWith("/items")) {
                gone = true
                app.forget()
                connected = state.connected
            }
            null
        }
        assertEquals(Engine.Outcome.STOPPED, app.runEngine().outcome)
        archive.disturb = null
        assertEquals("not connected from the moment of the press, though the run was still going on", false, connected)
        return after
    }

    @Test
    fun nothingIsSentAfterDisconnect() {
        assertEquals("requests after the person disconnected", 0, whileSending())
        assertEquals("the request that was on its way arrived", 50, archive.items.size)
        nothingIsLeft()
    }

    @Test
    fun anotherArchiveGetsEverythingAfterADisconnectInTheMiddle() {
        whileSending()
        FakeArchive { phone.time }.use { second ->
            app.connect(second.link)
            state.startedAt = phone.time
            repeat(3) {
                app.runEngine()
                phone.pass(200)
            }
            assertEquals(1200, second.items.size)
        }
    }

    /** The press comes while the app reads the phone's store, on another thread, as the button does it. */
    private fun whileReading(): Int {
        repeat(1200) { phone.sms(ANNA, "text $it", ago = 1000L + it) }
        val id = phone.mms(BEN, listOf(ME), listOf(BEN), "a picture", listOf("p.jpg" to picture(500)), ago = 1010)
        val part = phone.store.db.rawQuery("SELECT max(_id) FROM part WHERE mid = $id", null).use { it.moveToFirst(); it.getLong(0) }
        var gone = false
        shadowOf(app.contentResolver).registerInputStreamSupplier(android.net.Uri.parse("content://mms/part/$part")) {
            if (!gone) {
                gone = true
                // The press returns at once, though a run is going on.
                thread { app.forget() }.join()
            }
            ByteArrayInputStream(picture(500))
        }
        phone.connect(archive)
        val before = archive.requests.size
        assertEquals(Engine.Outcome.STOPPED, app.runEngine().outcome)
        assertTrue(gone)
        return archive.requests.size - before
    }

    @Test
    fun nothingGoesOutAfterADisconnectWhileThePhoneIsRead() {
        assertEquals(0, whileReading())
        assertEquals(0, archive.items.size)
        nothingIsLeft()
    }

    @Test
    fun theNextArchiveGetsEverythingAfterADisconnectWhileThePhoneIsRead() {
        whileReading()
        FakeArchive { phone.time }.use { second ->
            app.connect(second.link)
            state.startedAt = phone.time
            repeat(4) {
                app.runEngine()
                phone.pass(200)
            }
            assertEquals(1201, second.items.size)
        }
    }

    @Test
    fun aLargeFileDoesNotGoUpAfterDisconnect() {
        phone.connect(archive)
        run()
        phone.mms(ANNA, listOf(ME), listOf(ANNA), "video", listOf("v.jpg" to picture(3_000_000)))
        // The archive has said that it misses the file, and the app asks where to put it.
        archive.disturb = { r ->
            if (r.path.endsWith("/files")) app.forget()
            null
        }
        assertEquals(Engine.Outcome.STOPPED, app.runEngine().outcome)
        assertFalse(archive.requests.any { it.path.startsWith("/upload/") })
        assertEquals(0, archive.items.size)
        nothingIsLeft()
    }

    /** The press comes in the middle of a file that is going up. */
    @Test
    fun aLargeFileIsGivenUpInTheMiddle() {
        phone.connect(archive)
        run()
        val size = 40_000_000
        phone.mms(ANNA, listOf(ME), listOf(ANNA), "video", listOf("v.jpg" to picture(size)))
        SlowPlace { app.forget() }.use { place ->
            archive.disturb = { r -> if (r.path.endsWith("/files")) place.answer(r) else null }
            assertEquals(Engine.Outcome.STOPPED, app.runEngine().outcome)
            assertTrue("${place.got()} of $size bytes went up", place.got() in 1 until size)
        }
        assertEquals(0, archive.items.size)
        nothingIsLeft()
    }

    /** The queue can't be emptied, as with a full disk, and the person connects again before the app was started anew. */
    @Test
    fun nothingOfTheOldConnectionReachesTheNextOneThoughTheQueueCouldNotBeEmptied() {
        phone.connect(archive)
        app.parts.engine.setLeftOut(CARL, "a private name", true)
        archive.disturb = { "cut" }
        phone.sms(ANNA, "waits")
        app.runEngine()
        val db = store.writableDatabase
        db.execSQL("CREATE TRIGGER full BEFORE DELETE ON waiting BEGIN SELECT RAISE(ABORT, 'full'); END")
        app.forget()
        assertFalse(state.connected)
        FakeArchive { phone.time }.use { second ->
            try {
                app.connect(second.link)
                fail("connected, though the old queue is still there")
            } catch (_: RuntimeException) {
                // The screen says that it did not work.
            }
            assertFalse(state.connected)
            db.execSQL("DROP TRIGGER full")
            app.connect(second.link)
            assertEquals(0, store.count())
            state.startedAt = phone.time
            app.runEngine()
            assertEquals(listOf("waits"), second.texts)
            assertEquals("left-out numbers of the last archive", 0, second.reports.sumOf { it.optJSONArray("leftOut")?.length() ?: 0 })
        }
        // The next start of the app wipes nothing of the new connection.
        phone.restart()
        assertTrue(state.connected)
    }

    /** Many disconnects and connections while two threads copy. */
    @Test
    fun anyOrderOfDisconnectAndConnect() {
        repeat(400) { phone.sms(ANNA, "text $it", ago = 1000L + it) }
        val second = FakeArchive { phone.time }
        val archives = listOf(archive, second)
        val go = java.util.concurrent.atomic.AtomicBoolean(true)
        val faults = java.util.concurrent.CopyOnWriteArrayList<String>()
        val runners = List(2) {
            thread {
                while (go.get()) {
                    try { app.runEngine() } catch (e: Throwable) { faults += e.toString() }
                    Thread.sleep(3)
                }
            }
        }
        val random = java.util.Random(4)
        repeat(120) { n ->
            val x = archives[random.nextInt(2)]
            app.connect(x.link)
            assertEquals(x.link.address, state.link?.address)
            state.startedAt = phone.time
            Thread.sleep(random.nextInt(60).toLong())
            app.forget()
            if (state.connected) faults += "round $n still connected"
            val there = archives.map { it.requests.size }
            if (random.nextBoolean()) Thread.sleep(random.nextInt(30).toLong())
            val y = archives[random.nextInt(2)]
            // Waits for the end of the disconnect. The person has not started yet, so nothing goes out.
            app.connect(y.link)
            val more = archives.mapIndexed { i, f -> f.requests.size - there[i] - (if (f === y) 1 else 0) }.sum()
            if (more > 1) faults += "round $n: $more requests after the press"
            if (store.count() != 0) faults += "round $n: ${store.count()} still waiting"
            app.forget()
        }
        go.set(false)
        runners.forEach {
            it.join(20_000)
            if (it.isAlive) faults += "a run did not end"
        }
        second.close()
        assertTrue(faults.toString(), faults.isEmpty())
        FakeArchive { phone.time }.use { third ->
            app.connect(third.link)
            state.startedAt = phone.time
            repeat(3) {
                app.runEngine()
                phone.pass(200)
            }
            assertEquals(400, third.items.size)
        }
    }

    /** The person scans the code of another archive while the last run for the old one has not ended yet. */
    @Test
    fun connectingAgainWaitsForTheEndOfTheDisconnect() {
        repeat(120) { phone.sms(ANNA, "text $it", ago = 1000L + it) }
        phone.connect(archive)
        val arrived = CountDownLatch(1)
        val go = CountDownLatch(1)
        archive.disturb = { r ->
            if (r.path.endsWith("/items") && arrived.count == 1L) {
                arrived.countDown()
                go.await(20, TimeUnit.SECONDS)
            }
            null
        }
        val old = thread { app.runEngine() }
        assertTrue(arrived.await(20, TimeUnit.SECONDS))
        app.forget()
        FakeArchive { phone.time }.use { second ->
            val again = thread { app.connect(second.link) }
            again.join(500)
            assertTrue("it waits for the run that is going on", again.isAlive)
            assertFalse(state.connected)
            go.countDown()
            old.join()
            again.join()
            assertEquals(second.link.address, state.link?.address)
            assertEquals("the queue of the old connection is gone", 0, store.count())
            state.startedAt = phone.time
            app.runEngine()
            assertEquals(120, second.items.size)
            assertEquals("one request was on its way to the old archive, and no other followed", 50, archive.items.size)
        }
    }

    /** "Connect again" waits for the archive's answer, and the person disconnects meanwhile. */
    @Test
    fun aDisconnectWhileThePhoneConnectsAgainIsTheLastWord() {
        phone.connect(archive)
        val arrived = CountDownLatch(1)
        val go = CountDownLatch(1)
        FakeArchive { phone.time }.use { second ->
            second.disturb = { _ ->
                arrived.countDown()
                go.await(20, TimeUnit.SECONDS)
                null
            }
            val again = thread { app.connect(second.link) }
            assertTrue(arrived.await(20, TimeUnit.SECONDS))
            app.forget()
            assertFalse(state.connected)
            go.countDown()
            again.join()
            assertFalse("connected though Disconnect came last", state.connected)
            nothingIsLeft()
            // The next time the person connects it counts again.
            app.connect(second.link)
            assertTrue(state.connected)
        }
    }

    /** "Connect again" has its answer already and waits for the end of a run. The person disconnects in this moment. */
    @Test
    fun aDisconnectWhileConnectingWaitsForARunIsTheLastWord() {
        phone.connect(archive)
        phone.sms(ANNA, "on its way")
        val arrived = CountDownLatch(1)
        val go = CountDownLatch(1)
        archive.disturb = { r ->
            if (r.path.endsWith("/items") && arrived.count == 1L) {
                arrived.countDown()
                go.await(20, TimeUnit.SECONDS)
            }
            null
        }
        val run = thread { app.runEngine() }
        assertTrue(arrived.await(20, TimeUnit.SECONDS))
        FakeArchive { phone.time }.use { second ->
            val again = thread { app.connect(second.link) }
            // It has asked the second archive and stands before the lock that the run holds.
            val end = System.nanoTime() + 20_000_000_000
            while (again.stackTrace.none { it.methodName == "lock" } && System.nanoTime() < end) Thread.sleep(5)
            assertTrue(again.stackTrace.any { it.methodName == "lock" })
            app.forget()
            go.countDown()
            run.join()
            again.join()
            assertFalse("connected though Disconnect came last", state.connected)
            nothingIsLeft()
        }
    }

    /** Android ends the app between the press and the end of the run that was going on. */
    @Test
    fun aDisconnectThatWasCutOffIsFinishedAtTheNextStart() {
        phone.connect(archive)
        archive.disturb = { "cut" }
        phone.sms(ANNA, "waits")
        phone.mms(BEN, listOf(ME), listOf(BEN), null, listOf("p.jpg" to picture(4000)))
        app.runEngine()
        assertEquals(2, store.count())
        // What the press writes down at once, before anything else.
        app.getSharedPreferences("ending", 0).edit().putBoolean("ending", true).commit()
        state.unlink()
        phone.restart()
        nothingIsLeft()
        assertNull(state.link)
        assertFalse(app.lost)

        // A later connection is not touched by it.
        archive.disturb = null
        phone.connect(archive)
        phone.restart()
        assertTrue(state.connected)
        assertEquals(Engine.Outcome.DONE, app.runEngine().outcome)
        assertEquals(2, archive.items.size)
    }

    @Test
    fun disconnectWhileTheKeyStoreDoesNotAnswer() {
        phone.connect(archive)
        phone.sms(ANNA, "waits")
        archive.disturb = { "cut" }
        app.runEngine()
        phone.restart()
        val good = app.makeBox
        app.makeBox = { throw BoxBusy() }
        assertTrue(app.parts.closed)
        app.forget()
        assertFalse(state.connected)
        app.makeBox = good
        assertTrue(app.ready())
        nothingIsLeft()
    }
}
