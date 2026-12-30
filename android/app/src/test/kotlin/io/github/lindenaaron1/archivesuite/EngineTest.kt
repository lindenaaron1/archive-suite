package io.github.lindenaaron1.archivesuite

import android.Manifest
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import org.robolectric.shadows.ShadowLog
import kotlin.concurrent.thread

class EngineTest : BaseTest() {
    private val state get() = app.parts.state
    private val store get() = app.parts.store
    private val waitingFiles get() = java.io.File(app.filesDir, "waiting").list()!!.size

    @Test
    fun olderAndNewMessagesArriveOnce() {
        phone.sms(ANNA, "old in", ago = 100_000)
        phone.sms(ANNA, "old out", sent = true, ago = 90_000)
        val photo = picture(5000)
        phone.mms(BEN, listOf(ME), listOf(BEN), "old picture", listOf("p.jpg" to photo), ago = 80_000)
        phone.connect(archive)
        assertEquals(Engine.Outcome.DONE, run().outcome)
        assertEquals(setOf("old in", "old out", "old picture"), archive.texts.toSet())
        assertArrayEquals(photo, archive.files[sha256(photo)])
        assertEquals(0, store.count())
        assertEquals(0, waitingFiles)
        assertEquals(3, state.copied)

        phone.pass(20)
        phone.sms(ANNA, "new")
        val before = archive.requests.size
        run()
        assertEquals(4, archive.items.size)
        val sent = archive.requests.drop(before).filter { it.path.endsWith("/items") }
        assertEquals(1, sent.single().json.getJSONArray("items").length())

        phone.pass(20)
        run()
        assertEquals(4, archive.items.size)
    }

    @Test
    fun nothingLeavesThePhoneBeforeThePersonHasStarted() {
        phone.sms(ANNA, "private")
        phone.connect(archive, started = false)
        assertEquals(Engine.Outcome.STOPPED, run().outcome)
        assertFalse(archive.requests.any { it.path.endsWith("/items") })
        assertEquals(0, store.count())
    }

    @Test
    fun manyOlderMessagesGoInPortions() {
        repeat(1000) { phone.sms(ANNA, "text $it", ago = 1000L + it) }
        phone.connect(archive)
        assertEquals(Engine.Outcome.DONE, run().outcome)
        assertEquals(1000, archive.items.size)
        assertTrue(archive.requests.filter { it.path.endsWith("/items") }.all { it.json.getJSONArray("items").length() <= 100 })
        assertEquals("the newest first", "text 0", archive.texts.first())
        assertEquals(0, state.older)
    }

    @Test
    fun withoutConnectionMessagesWaitLockedAndGoLater() {
        phone.connect(archive)
        run()
        archive.disturb = { "cut" }
        phone.sms(ANNA, "written in the tunnel")
        phone.mms(BEN, listOf(ME), listOf(BEN), null, listOf("p.jpg" to picture(4000)))
        phone.pass(1)
        assertEquals(Engine.Outcome.LATER, run().outcome)
        assertEquals(2, store.count())
        assertTrue(state.offline)
        // In the queue nobody can read them.
        val disk = (app.getDatabasePath("archive.db").parentFile!!.listFiles()!! + java.io.File(app.filesDir, "waiting").listFiles()!!).joinToString("") { String(it.readBytes(), Charsets.ISO_8859_1) }
        assertFalse(disk.contains("tunnel"))
        assertFalse(disk.contains(ANNA.drop(2)))

        // Deleted on the phone in the meantime, and the phone was restarted: the copy is safe.
        phone.store.db.execSQL("DELETE FROM sms")
        phone.restart()
        archive.disturb = null
        phone.pass(5)
        assertEquals(Engine.Outcome.DONE, run().outcome)
        assertTrue("written in the tunnel" in archive.texts)
        assertEquals(2, archive.items.size)
        assertEquals(0, store.count())
        assertFalse(state.offline)
    }

    @Test
    fun aLostAnswerMakesNoSecondCopy() {
        phone.connect(archive)
        phone.sms(ANNA, "once")
        // The archive stores it, but the answer never reaches the phone.
        archive.disturb = { r -> if (r.path.endsWith("/items")) { archive.disturb = null; synchronized(archive.items) { archive.items[r.json.getJSONArray("items").getJSONObject(0).getString("id")] = JSONObject().put("text", "once") }; "cut" } else null }
        assertEquals(Engine.Outcome.LATER, run().outcome)
        assertEquals(1, store.count())
        run()
        assertEquals(0, store.count())
        assertEquals(1, archive.items.size)
    }

    @Test
    fun aBusyArchiveIsAskedAgainWhenItSays() {
        phone.connect(archive)
        phone.sms(ANNA, "wait")
        archive.disturb = { FakeArchive.Answer(503, JSONObject().put("error", "Later"), mapOf("retry-after" to "120")) }
        val r = run()
        assertEquals(Engine.Outcome.LATER, r.outcome)
        assertEquals(120L, r.after)
        assertEquals(1, store.count())
    }

    @Test
    fun aPageThatStandsInTheWayIsNoAnswer() {
        phone.connect(archive)
        phone.sms(ANNA, "hotel")
        archive.disturb = { FakeArchive.Answer(200) }
        assertEquals(Engine.Outcome.LATER, run().outcome)
        assertEquals(1, store.count())
    }

    @Test
    fun leftOutNumbersStayOnThePhone() {
        phone.sms(ANNA, "family old", ago = 500)
        phone.sms(BEN, "work old", ago = 400)
        phone.mms(ANNA, listOf(ME, BEN), listOf(ANNA, BEN), "group with both", ago = 300)
        phone.connect(archive, started = false)
        app.parts.engine.setLeftOut("(555) 555-0101", "Anna", true)
        state.startedAt = phone.time
        phone.pass(1)
        phone.sms(ANNA, "family new")
        phone.sms(ANNA, "family answer", sent = true)
        run()
        assertEquals(setOf("work old", "group with both"), archive.texts.toSet())
        // The archive knows that it was left out and since when, and not one word more.
        val told = archive.reports.flatMap { (it.optJSONArray("leftOut") ?: org.json.JSONArray()).objects() }.single()
        assertEquals("(555) 555-0101", told.getString("number"))
        assertEquals("2026-03-02T12:00:00Z", told.getString("at"))
        assertTrue(told.getBoolean("out"))
        assertFalse(archive.requests.any { String(it.body).contains("family") })
        // It was told before the first message went out.
        assertTrue(archive.requests.indexOfFirst { it.path.endsWith("/report") } < archive.requests.indexOfFirst { it.path.endsWith("/items") })

        // Archived again: only what comes from now on.
        phone.pass(60)
        app.parts.engine.setLeftOut(ANNA, null, false)
        phone.pass(1)
        phone.sms(ANNA, "welcome back")
        run()
        assertEquals(setOf("work old", "group with both", "welcome back"), archive.texts.toSet())
        assertTrue(archive.leftOut.isEmpty())
        phone.pass(60 * 24)
        run()
        assertEquals(3, archive.items.size)
    }

    @Test
    fun leavingOutTakesWaitingMessagesOutOfTheQueue() {
        phone.connect(archive)
        archive.disturb = { "cut" }
        phone.sms(ANNA, "waits")
        phone.mms(ANNA, listOf(ME), listOf(ANNA), null, listOf("p.jpg" to picture(400)))
        phone.sms(BEN, "stays")
        run()
        assertEquals(3, store.count())
        app.parts.engine.setLeftOut(ANNA, null, true)
        assertEquals(1, store.count())
        assertEquals(0, waitingFiles)
        archive.disturb = null
        run()
        assertEquals(listOf("stays"), archive.texts)
    }

    @Test
    fun theWebPageCanLeaveOutTooAndTakeItBack() {
        phone.connect(archive)
        run()
        archive.leftOut["555-555-0101"] = phone.time
        archive.disturb = { r -> if (r.path.endsWith("/items")) "cut" else null }
        phone.pass(61)
        phone.sms(ANNA, "not this")
        run()
        assertTrue(store.leftOut().single().out)
        assertEquals("it was taken out of the queue", 0, store.count())
        archive.disturb = null
        archive.leftOut.clear()
        phone.pass(61)
        run()
        phone.pass(1)
        phone.sms(ANNA, "this again")
        run()
        assertEquals(listOf("this again"), archive.texts)
    }

    @Test
    fun aChangeOnThePhoneIsNotLostToAnOldAnswer() {
        phone.connect(archive)
        run()
        app.parts.engine.setLeftOut(ANNA, null, true)
        // This answer was on its way before the archive heard of it.
        store.follow(emptyList(), phone.time)
        assertTrue(store.leftOut().single().out)
    }

    @Test
    fun aPauseOnTheWebPage() {
        archive.paused = true
        phone.connect(archive)
        phone.sms(ANNA, "later")
        run()
        assertTrue(state.paused)
        assertEquals(0, archive.items.size)
        assertEquals(1, store.count())
        archive.paused = false
        phone.pass(15)
        run()
        assertEquals(listOf("later"), archive.texts)
    }

    @Test
    fun largeFilesGoOnTheirOwn() {
        val video = picture(3_000_000)
        val small = picture(100, seed = 2)
        phone.connect(archive)
        phone.mms(ANNA, listOf(ME), listOf(ANNA), "video", listOf("v.jpg" to video, "s.jpg" to small))
        run()
        assertArrayEquals(video, archive.files[sha256(video)])
        val item = archive.items.values.single()
        assertTrue(item.getJSONArray("files").objects().none { it.has("data") })
        assertTrue(archive.requests.filter { !it.path.startsWith("/upload/") }.all { it.body.size < 3_000_000 })
        assertEquals(0, waitingFiles)
    }

    @Test
    fun aFileThatTheArchiveMissesIsSentAgain() {
        phone.connect(archive)
        phone.mms(ANNA, listOf(ME), listOf(ANNA), null, listOf("p.jpg" to picture(50)))
        var first = true
        archive.disturb = { r ->
            if (r.path.endsWith("/items") && first) {
                first = false
                val id = r.json.getJSONArray("items").getJSONObject(0).getString("id")
                FakeArchive.Answer(200, JSONObject("""{"results":[{"id":"$id","result":"files-missing","missing":["${sha256(picture(50))}"]}],"settings":{"paused":false,"leftOut":[],"reportHours":12,"now":"2026-03-02T12:00:00Z"}}"""))
            } else null
        }
        run()
        assertEquals(1, archive.items.size)
        assertTrue(archive.requests.any { it.path.startsWith("/upload/") })
    }

    @Test
    fun filesGoUpOnlyWhenTheArchiveMissesThem() {
        phone.connect(archive)
        run()
        val large = picture(300_000)
        phone.mms(ANNA, listOf(ME), listOf(ANNA), "large", listOf("l.jpg" to large))
        val before = archive.requests.size
        run()
        assertEquals(listOf("large"), archive.texts)
        assertArrayEquals(large, archive.files[sha256(large)])
        // The archive was asked first, with the name of the file only.
        val sent = archive.requests.drop(before).filter { it.path.endsWith("/items") || it.path.startsWith("/upload/") }
        assertEquals(listOf("/device/v1/items", "/upload/${sha256(large)}", "/device/v1/items"), sent.map { it.path })
        assertFalse(sent.first().json.getJSONArray("items").getJSONObject(0).getJSONArray("files").getJSONObject(0).has("data"))

        // The phone reads everything again, as after a new connection. What the archive knows costs no upload.
        store.forgetSeen()
        state.lookedAt = 0
        val uploads = archive.requests.count { it.path.startsWith("/upload/") }
        run()
        assertEquals(1, archive.items.size)
        assertEquals(uploads, archive.requests.count { it.path.startsWith("/upload/") })
        assertEquals(0, store.count())
        assertEquals(0, waitingFiles)
    }

    @Test
    fun aMessageTheArchiveIsStillAtWorkOnWaitsAndTheOthersArrive() {
        phone.connect(archive)
        run()
        phone.sms(ANNA, "slow")
        phone.pass(1)
        phone.sms(ANNA, "quick")
        var asked = 0
        archive.instead = { i -> if (i.optString("text") == "slow") "later".also { asked += 1 } else null }
        // Nothing is wrong: the app looks again in a minute.
        assertEquals(Engine.Outcome.SOON, run().outcome)
        assertEquals(listOf("quick"), archive.texts)
        assertEquals("asked once more in the same run, and then left alone", 2, asked)
        assertEquals(1, store.count())
        assertEquals(0, store.refused())
        assertFalse(state.offline)

        archive.instead = null
        phone.pass(1)
        assertEquals(Engine.Outcome.DONE, run().outcome)
        assertEquals(setOf("quick", "slow"), archive.texts.toSet())
        assertEquals(0, store.count())
    }

    @Test
    fun anArchiveThatIsAtWorkForEverIsNotAskedEveryMinuteForEver() {
        phone.connect(archive)
        run()
        phone.sms(ANNA, "slow")
        archive.instead = { "later" }
        repeat(Engine.MOST_WAITS) {
            assertEquals(Engine.Outcome.SOON, run().outcome)
            phone.pass(1)
        }
        val ran = run()
        assertEquals(Engine.Outcome.LATER, ran.outcome)
        assertEquals(300L, ran.after)
        assertEquals(1, store.count())
    }

    @Test
    fun aMessageTheArchiveCouldNotTakeIsSentAgainLater() {
        phone.connect(archive)
        run()
        phone.sms(ANNA, "stumble")
        phone.pass(1)
        phone.sms(ANNA, "fine")
        var asked = 0
        archive.instead = { i -> if (i.optString("text") == "stumble") "failed".also { asked += 1 } else null }
        assertEquals(Engine.Outcome.LATER, run().outcome)
        assertEquals(listOf("fine"), archive.texts)
        assertEquals("once in a run", 1, asked)
        assertEquals(1, store.count())
        assertEquals("it is no fault of the message", 0, store.refused())

        archive.instead = null
        phone.pass(5)
        run()
        assertEquals(setOf("fine", "stumble"), archive.texts.toSet())
        assertEquals(0, store.count())
    }

    @Test
    fun aLargeFileTheArchiveIsAtWorkOnIsNotUploadedTwice() {
        phone.connect(archive)
        run()
        val large = picture(300_000)
        phone.mms(ANNA, listOf(ME), listOf(ANNA), "large", listOf("l.jpg" to large))
        // The archive has the file and hands the message to its worker.
        var later = true
        archive.instead = { i -> if (later && archive.files.containsKey(sha256(large))) "later" else null }
        assertEquals(Engine.Outcome.SOON, run().outcome)
        assertEquals(1, archive.requests.count { it.path.startsWith("/upload/") })
        // The worker is through, and the uploaded file is gone from where it lay.
        later = false
        archive.items[JSONObject(String(archive.requests.last { it.path.endsWith("/items") }.body)).getJSONArray("items").getJSONObject(0).getString("id")] = JSONObject().put("text", "large")
        archive.files.clear()
        phone.pass(1)
        assertEquals(Engine.Outcome.DONE, run().outcome)
        assertEquals("the archive says that it knows the message, and nothing goes up again", 1, archive.requests.count { it.path.startsWith("/upload/") })
        assertEquals(0, store.count())
        assertEquals(0, waitingFiles)
    }

    @Test
    fun oneBadMessageDoesNotHoldUpTheOthers() {
        phone.connect(archive)
        listOf("a", "bad", "c").forEach { phone.sms(ANNA, it) }
        archive.disturb = { r -> if (r.path.endsWith("/items") && String(r.body).contains("\"bad\"")) FakeArchive.Answer(400, JSONObject().put("error", "No.")) else null }
        run()
        assertEquals(setOf("a", "c"), archive.texts.toSet())
        assertEquals(1, store.refused())
        assertTrue(app.problems().any { it.contains("did not take 1 message") })
        // A new version of the app tries it again.
        archive.disturb = null
        state.version = "0.9"
        run()
        assertEquals(3, archive.items.size)
        assertEquals(0, store.refused())
    }

    @Test
    fun aKeyThatWasTakenBackStopsEverythingAndKeepsTheQueue() {
        phone.connect(archive)
        run()
        archive.key = "another-key"
        phone.sms(ANNA, "kept")
        assertEquals(Engine.Outcome.STOPPED, run().outcome)
        assertNotNull(state.refused)
        val asked = archive.requests.size
        phone.pass(15)
        phone.sms(BEN, "kept too")
        run()
        assertEquals("it doesn't ask again and again", asked, archive.requests.size)
        assertEquals(2, store.count())
        archive.key = archive.link.key
        app.parts.engine.connect(archive.link)
        assertNull(state.refused)
        run()
        assertEquals(2, archive.items.size)
    }

    @Test
    fun aWrongClockOnThePhone() {
        val ahead = 3 * 3_600_000L
        archive.close()
        archive = FakeArchive { phone.time + ahead }
        phone.sms(ANNA, "late clock")
        phone.connect(archive)
        app.parts.engine.setLeftOut(BEN, null, true)
        run()
        assertEquals(listOf("late clock"), archive.texts)
        // The archive compares changes by its own clock.
        val at = archive.reports.flatMap { it.getJSONArray("leftOut").objects() }.single().getString("at")
        assertEquals("2026-03-02T15:00:00Z", at)
    }

    @Test
    fun theDailyReport() {
        phone.connect(archive)
        run()
        assertEquals(1, archive.reports.size)
        val r = archive.reports[0]
        assertEquals(BuildConfig.VERSION_NAME, r.getString("version"))
        assertTrue(r.getString("os").startsWith("Android 16"))
        assertEquals(0, r.getInt("waiting"))
        repeat(24 * 4) {
            phone.pass(15)
            run()
        }
        assertEquals("twice a day", 3, archive.reports.size)
        // Something changed: the archive hears of it at once.
        state.rcs = Rcs.MISSING
        run()
        assertEquals(4, archive.reports.size)
        assertTrue(archive.reports.last().getJSONArray("problems").toString().contains("RCS"))
    }

    @Test
    fun withoutTheRightToReadTheReportSaysSo() {
        phone.connect(archive)
        run()
        phone.forbid(Manifest.permission.READ_SMS)
        phone.pass(15)
        val asked = phone.store.asked
        run()
        assertEquals(asked, phone.store.asked)
        assertTrue(archive.reports.last().getJSONArray("problems").toString().contains("may not read messages"))
    }

    @Test
    fun textsThatAndroidShowsHoursLaterAreFound() {
        phone.connect(archive)
        run()
        phone.pass(240)
        phone.sms(ANNA, "code", ago = 180)
        phone.sms(BEN, "restored from a backup", ago = 500_000)
        run()
        assertEquals(setOf("code", "restored from a backup"), archive.texts.toSet())
    }

    @Test
    fun aNumberOfARowThatIsUsedAgain() {
        phone.connect(archive)
        val id = phone.sms(ANNA, "first")
        run()
        phone.store.db.execSQL("DELETE FROM sms WHERE _id = $id")
        phone.pass(1)
        assertEquals(id, phone.sms(BEN, "second"))
        run()
        assertEquals(listOf("first", "second"), archive.texts)
    }

    @Test
    fun anotherArchiveGetsEverything() {
        phone.sms(ANNA, "one")
        phone.connect(archive)
        app.parts.engine.setLeftOut(BEN, null, true)
        run()
        FakeArchive { phone.time }.use { second ->
            val field = Link::class.java.getDeclaredField("device").apply { isAccessible = true }
            field.set(second.link, "seconddevice")
            app.parts.engine.connect(second.link)
            run()
            assertEquals(listOf("one"), second.texts)
            assertEquals(1, second.leftOut.size)
        }
    }

    @Test
    fun theLogSaysNothingOfAMessage() {
        phone.connect(archive)
        phone.sms(ANNA, "secret words")
        phone.mms(BEN, listOf(ME), listOf(BEN), "more secret words", listOf("p.jpg" to picture(9)))
        archive.disturb = { "cut" }
        app.runEngine()
        archive.disturb = null
        app.runEngine()
        assertEquals(2, archive.texts.size)
        // A picture message needs this table to be read.
        phone.mms(BEN, listOf(ME), listOf(BEN), "secret after a fault")
        phone.store.db.execSQL("DROP TABLE threads")
        app.runEngine()
        assertEquals(2, archive.texts.size)
        val log = ShadowLog.getLogs().joinToString("\n") { "${it.tag} ${it.msg} ${it.throwable?.stackTraceToString() ?: ""}" }
        for (word in listOf("secret", ANNA.drop(2), BEN.drop(2), archive.link.key, archive.link.device)) assertFalse(word, log.contains(word))
    }

    // --- Faults on the way ---

    @Test
    fun aFileUploadThatBreaksOffIsTriedAgain() {
        phone.connect(archive)
        run()
        val video = picture(3_000_000)
        phone.mms(ANNA, listOf(ME), listOf(ANNA), "video", listOf("v.jpg" to video))
        archive.disturb = { r -> if (r.path.startsWith("/upload/")) "cut" else null }
        val ran = app.runEngine()
        assertEquals(Engine.Outcome.LATER, ran.outcome)
        assertEquals(1, store.count())
        assertTrue(state.offline)
        archive.disturb = null
        phone.pass(1)
        assertEquals(Engine.Outcome.DONE, app.runEngine().outcome)
        assertArrayEquals(video, archive.files[sha256(video)])
        assertEquals(0, store.count())
    }

    /** A power cut or a full disk can leave one waiting file wrong. That is no reason to give up the connection. */
    private fun aWaitingFileIs(damaged: (ByteArray) -> ByteArray) {
        phone.connect(archive)
        run()
        archive.disturb = { "cut" }
        val photo = picture(5000)
        phone.mms(ANNA, listOf(ME), listOf(ANNA), "pic", listOf("p.jpg" to photo))
        phone.sms(BEN, "after it")
        app.runEngine()
        val f = java.io.File(app.filesDir, "waiting").listFiles()!!.single()
        f.writeBytes(damaged(f.readBytes()))
        archive.disturb = null
        app.runEngine()
        assertTrue("the phone is still connected", state.connected)
        assertFalse(app.lost)
        phone.pass(1)
        app.runEngine()
        assertTrue("the text after it arrives", "after it" in archive.texts)
        // The message is still in the phone's store, so it is read once more and arrives whole.
        assertTrue("pic" in archive.texts)
        assertArrayEquals(photo, archive.files[sha256(photo)])
        assertEquals(0, store.count())
        assertEquals(0, waitingFiles)
    }

    @Test
    fun aWaitingFileWithAWrongByte() = aWaitingFileIs { bytes -> bytes.also { it[100] = (it[100] + 1).toByte() } }

    @Test
    fun aWaitingFileThatIsCutShort() = aWaitingFileIs { it.copyOf(1000) }

    @Test
    fun aWaitingFileThatIsGone() = aWaitingFileIs { ByteArray(0) }

    @Test
    fun aWaitingMessageThatCantBeOpenedIsReadAgainFromThePhone() {
        phone.connect(archive)
        run()
        archive.disturb = { "cut" }
        phone.sms(ANNA, "one")
        phone.sms(BEN, "two")
        run()
        assertEquals(2, store.count())
        store.writableDatabase.execSQL("UPDATE waiting SET body = x'000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f' WHERE rowid = (SELECT min(rowid) FROM waiting)")
        archive.disturb = null
        phone.pass(1)
        app.runEngine()
        assertTrue(state.connected)
        assertEquals(setOf("one", "two"), archive.texts.toSet())
        assertEquals(0, store.count())
    }

    @Test
    fun aLateDownloadedPictureMessageSeenBeforeItsParts() {
        phone.connect(archive)
        run()
        phone.pass(60)
        // Sent half an hour ago and downloaded now: the row is there, its parts are not yet.
        val id = phone.mms(ANNA, listOf(ME), listOf(ANNA), "came late", listOf("p.jpg" to picture(300)), ago = 30)
        phone.store.db.execSQL("UPDATE part SET mid = 999999 WHERE mid = $id")
        phone.store.db.execSQL("UPDATE addr SET msg_id = 999999 WHERE msg_id = $id")
        assertEquals("worth looking again in a minute", Engine.Outcome.SOON, run().outcome)
        assertEquals(0, archive.items.size)
        phone.store.db.execSQL("UPDATE part SET mid = $id WHERE mid = 999999")
        phone.store.db.execSQL("UPDATE addr SET msg_id = $id WHERE msg_id = 999999")
        phone.pass(1)
        run()
        phone.pass(200)
        run()
        assertTrue("the text of the message is in the archive: ${archive.texts}", "came late" in archive.texts)
        assertEquals(1, archive.items.size)
    }

    /** What another app writes is there step by step: the message, its parts with an empty file, the file piece by piece, the people. */
    private fun halfWritten(ago: Long = 0): Pair<Long, (ByteArray) -> Unit> {
        var there = ByteArray(0)
        val id = phone.mms(ANNA, listOf(ME, BEN), listOf(ANNA, BEN), "in pieces", listOf("p.jpg" to there), ago = ago)
        val part = phone.store.db.rawQuery("SELECT max(_id) FROM part WHERE mid = $id", null).use { it.moveToFirst(); it.getLong(0) }
        org.robolectric.Shadows.shadowOf(app.contentResolver).registerInputStreamSupplier(android.net.Uri.parse("content://mms/part/$part")) { java.io.ByteArrayInputStream(there) }
        return id to { there = it }
    }

    private fun wholeAndOnce(photo: ByteArray) {
        val item = archive.items.values.single()
        assertEquals("in pieces", item.getString("text"))
        assertEquals(listOf(sha256(photo)), item.getJSONArray("files").objects().map { it.getString("sha256") })
        assertFalse(item.getJSONObject("extra").has("filesTheAppCouldNotRead"))
        assertEquals("the people who were written last too", 2, item.getJSONArray("to").length())
        assertEquals(0, store.count())
        assertEquals(0, waitingFiles)
    }

    @Test
    fun aPictureThatIsStillBeingWrittenIsNotTakenForAWholeOne() {
        app.settle = Engine.SETTLE
        phone.connect(archive)
        run()
        val photo = picture(700_000)
        val (id, write) = halfWritten()
        phone.store.db.execSQL("UPDATE addr SET msg_id = 999999 WHERE msg_id = $id AND address = '$BEN'")
        // Its file is empty, then cut.
        assertEquals(Engine.Ran(Engine.Outcome.SOON, 10), run())
        write(photo.copyOf(150_000))
        phone.time += 4000
        assertEquals(Engine.Ran(Engine.Outcome.SOON, 10), run())
        assertEquals(0, archive.items.size)
        write(photo)
        phone.store.db.execSQL("UPDATE addr SET msg_id = $id WHERE msg_id = 999999")
        phone.time += 6000
        assertEquals(Engine.Outcome.DONE, run().outcome)
        wholeAndOnce(photo)
        phone.pass(200)
        run()
        wholeAndOnce(photo)
    }

    /** The app that writes stops for a while between the empty file and the picture. */
    @Test
    fun anEmptyPictureWaitsForItsBytes() {
        phone.connect(archive)
        run()
        val photo = picture(700)
        val (_, write) = halfWritten()
        assertEquals(Engine.Ran(Engine.Outcome.SOON, 60), run())
        phone.pass(1)
        assertEquals(Engine.Outcome.SOON, run().outcome)
        assertEquals(0, archive.items.size)
        write(photo)
        phone.pass(1)
        assertEquals(Engine.Outcome.DONE, run().outcome)
        wholeAndOnce(photo)
    }

    /** The archive can't be reached, or says no: the phone is looked at again all the same, and the message is safe in the queue. */
    @Test
    fun aNewPictureMessageComesIntoTheQueueWithoutTheArchive() {
        app.settle = Engine.SETTLE
        phone.connect(archive)
        run()
        archive.disturb = { "cut" }
        val photo = picture(700)
        val (_, write) = halfWritten()
        phone.sms(BEN, "makes the app ask the archive")
        assertEquals(Engine.Ran(Engine.Outcome.LATER, look = 10), run())
        write(photo)
        phone.time += Engine.SETTLE
        assertEquals(Engine.Ran(Engine.Outcome.LATER), run())
        assertEquals(2, store.waiting())
        archive.disturb = null
        archive.key = "replaced"
        phone.mms(BEN, listOf(ME), listOf(BEN), "after the no")
        assertEquals(Engine.Ran(Engine.Outcome.STOPPED, look = 10), run())
        phone.time += 1000
        assertEquals("the archive is not asked now", Engine.Ran(Engine.Outcome.STOPPED, look = 10), run())
        phone.time += Engine.SETTLE
        assertEquals(Engine.Ran(Engine.Outcome.STOPPED), run())
        assertEquals(3, store.waiting())
    }

    /** The phone corrects its clock between the two looks. The time that the message gets begins anew. */
    @Test
    fun aClockSetBackDoesNotEndTheWait() {
        app.settle = Engine.SETTLE
        phone.connect(archive)
        run()
        val photo = picture(700)
        val (_, write) = halfWritten()
        assertEquals(Engine.Ran(Engine.Outcome.SOON, 10), run())
        phone.pass(-30)
        assertEquals(Engine.Ran(Engine.Outcome.SOON, 10), run())
        phone.time += Engine.SETTLE
        assertEquals("the empty file gets its ten minutes", Engine.Ran(Engine.Outcome.SOON, 60), run())
        phone.pass(-30)
        assertEquals(Engine.Outcome.SOON, run().outcome)
        assertEquals(0, archive.items.size)
        write(photo)
        phone.pass(1)
        assertEquals(Engine.Outcome.DONE, run().outcome)
        wholeAndOnce(photo)
    }

    @Test
    fun aPictureThatStaysEmptyIsNamedAsMissing() {
        phone.connect(archive)
        run()
        halfWritten()
        assertEquals(Engine.Outcome.SOON, run().outcome)
        phone.pass(11)
        assertEquals(Engine.Outcome.DONE, run().outcome)
        val item = archive.items.values.single()
        assertEquals("p.jpg", item.getJSONObject("extra").getString("filesTheAppCouldNotRead"))
        assertEquals(0, item.optJSONArray("files")?.length() ?: 0)
        assertEquals(0, waitingFiles)
    }

    /** Messages that were on the phone before go at the first look. One with an old date that is new on the phone waits. */
    @Test
    fun onlyMessagesThatAreNewOnThePhoneWait() {
        app.settle = Engine.SETTLE
        repeat(3) { phone.mms(ANNA, listOf(ME), listOf(ANNA), "before $it", listOf("p.jpg" to picture(50, it)), ago = 60L + it) }
        phone.connect(archive)
        assertEquals(Engine.Outcome.DONE, run().outcome)
        assertEquals(3, archive.items.size)
        archive.items.clear()
        phone.pass(200)
        val photo = picture(700)
        val (_, write) = halfWritten(ago = 2000)
        write(photo.copyOf(200))
        assertEquals(Engine.Ran(Engine.Outcome.SOON, 10), run())
        write(photo)
        phone.time += Engine.SETTLE
        assertEquals(Engine.Outcome.DONE, run().outcome)
        wholeAndOnce(photo)
    }

    @Test
    fun aPictureMessageThatNeverGetsItsPartsGoesAsItIsAfterTenMinutes() {
        phone.connect(archive)
        run()
        phone.pass(60)
        phone.mms(ANNA, listOf(ME), listOf(ANNA), "half", listOf("never.jpg" to null), ago = 30)
        assertEquals(Engine.Outcome.SOON, run().outcome)
        phone.pass(5)
        assertEquals(Engine.Outcome.SOON, run().outcome)
        assertEquals(0, archive.items.size)
        phone.pass(6)
        assertEquals(Engine.Outcome.DONE, run().outcome)
        assertEquals("never.jpg", archive.items.values.single().getJSONObject("extra").getString("filesTheAppCouldNotRead"))
    }

    @Test
    fun aPictureMessageThatGetsAPartLaterIsReadAgain() {
        phone.connect(archive)
        run()
        val id = phone.mms(ANNA, listOf(ME), listOf(ANNA), "text first")
        phone.pass(1)
        run()
        assertEquals(1, archive.items.size)
        val photo = picture(700)
        phone.store.db.execSQL("INSERT INTO part (mid, ct, cl, _data) VALUES ($id, 'image/jpeg', 'later.jpg', '/made/up/later.jpg')")
        val part = phone.store.db.rawQuery("SELECT max(_id) FROM part", null).use { it.moveToFirst(); it.getLong(0) }
        org.robolectric.Shadows.shadowOf(app.contentResolver).registerInputStreamSupplier(android.net.Uri.parse("content://mms/part/$part")) { java.io.ByteArrayInputStream(photo) }
        phone.pass(1)
        run()
        assertArrayEquals(photo, archive.files[sha256(photo)])
        phone.pass(1)
        run()
        assertEquals("the message without and with its picture", 2, archive.items.size)
    }

    @Test
    fun leftOutWhenTheTalkIsNotKnown() {
        phone.connect(archive, started = false)
        app.parts.engine.setLeftOut(ANNA, null, true)
        state.startedAt = phone.time
        phone.pass(1)
        // The talk of the message can't be found, and the phone's own number is not known.
        val id = phone.mms(ANNA, listOf(ME), listOf(ANNA), "private picture")
        phone.store.db.execSQL("UPDATE pdu SET thread_id = 0 WHERE _id = $id")
        run()
        assertFalse("nothing of it leaves the phone", archive.requests.any { String(it.body).contains("private picture") })
        assertEquals(0, store.count())
    }

    @Test
    fun anAddressThatCantBeCalledIsNoConnection() {
        try {
            app.parts.engine.connect(Link("https://x.example:99999", "a", "b"))
            fail("connected")
        } catch (_: Offline) {
            // What the screen expects.
        }
        assertFalse(state.connected)
    }

    @Test
    fun textsArriveThoughPictureMessagesCantBeRead() {
        phone.connect(archive)
        phone.sms(ANNA, "a plain text")
        // A message store without the column for the SIM.
        phone.store.db.execSQL("DROP TABLE pdu")
        phone.store.db.execSQL("CREATE TABLE pdu (_id INTEGER PRIMARY KEY, thread_id INTEGER, date INTEGER, date_sent INTEGER DEFAULT 0, msg_box INTEGER, m_id TEXT, sub TEXT, sub_cs INTEGER, ct_t TEXT, m_type INTEGER, tr_id TEXT)")
        app.runEngine()
        phone.pass(1)
        app.runEngine()
        assertTrue("the text is in the archive: ${archive.texts}", "a plain text" in archive.texts)
    }

    @Test
    fun aListThatTheStoreDoesNotGiveIsToldAndTheOtherMessagesArrive() {
        phone.connect(archive)
        phone.sms(ANNA, "a plain text")
        phone.store.db.execSQL("DROP TABLE pdu")
        app.runEngine()
        assertEquals(listOf("a plain text"), archive.texts)
        assertEquals(setOf(Row.MMS), state.notListed)
        phone.pass(1)
        app.runEngine()
        assertTrue(archive.reports.last().getJSONArray("problems").toString().contains("list of its picture messages"))
    }

    @Test
    fun oneFileThatNeverArrivesDoesNotHoldUpTheRest() {
        phone.connect(archive)
        run()
        phone.mms(ANNA, listOf(ME), listOf(ANNA), "stuck", listOf("p.jpg" to picture(50)))
        phone.pass(1)
        repeat(70) { phone.sms(BEN, "text $it") }
        val got = HashSet<String>()
        // This archive keeps saying that the uploaded file is missing.
        archive.disturb = { r ->
            if (r.path.endsWith("/items")) {
                val results = org.json.JSONArray()
                for (i in r.json.getJSONArray("items").objects()) {
                    if (i.optString("text") == "stuck") results.put(JSONObject().put("id", i.getString("id")).put("result", "files-missing").put("missing", org.json.JSONArray().put(sha256(picture(50)))))
                    else { got += i.optString("text"); results.put(JSONObject().put("id", i.getString("id")).put("result", "stored")) }
                }
                FakeArchive.Answer(200, JSONObject().put("results", results).put("settings", JSONObject().put("paused", false).put("leftOut", org.json.JSONArray()).put("reportHours", 12).put("now", java.time.Instant.ofEpochMilli(phone.time).toString())))
            } else null
        }
        app.runEngine()
        assertFalse("the archive answered: the app doesn't say that there is no connection", state.offline)
        phone.pass(1)
        repeat(5) {
            app.runEngine()
            phone.pass(1)
        }
        assertEquals("all 70 texts reached the archive", 70, got.size)
        assertEquals("only the stuck one waits", 1, store.count())
        // It is set aside and shown, and not sent with every run for ever.
        assertEquals(1, store.refused())
        val asked = archive.requests.size
        app.runEngine()
        assertFalse(archive.requests.drop(asked).any { it.path.endsWith("/items") || it.path.startsWith("/upload/") })
    }

    @Test
    fun noFilesStayBehindOfAMessageThatCouldNotBeQueued() {
        phone.connect(archive)
        run()
        phone.mms(ANNA, listOf(ME), listOf(ANNA), "pic", listOf("p.jpg" to picture(5000)))
        // The table of the queue refuses every new row, as a full disk would.
        store.writableDatabase.execSQL("CREATE TRIGGER full BEFORE INSERT ON waiting BEGIN SELECT RAISE(ABORT, 'full'); END")
        repeat(3) {
            app.runEngine()
            phone.pass(1)
        }
        assertEquals("no picture files without a message", 0, waitingFiles)
        assertEquals(1, state.unreadable)
        // The disk has room again.
        store.writableDatabase.execSQL("DROP TRIGGER full")
        phone.pass(200)
        app.runEngine()
        assertEquals(listOf("pic"), archive.texts)
        assertEquals(0, state.unreadable)
    }

    @Test
    fun anArchiveThatSaidNoIsAskedAgainAfterSomeHours() {
        phone.connect(archive)
        run()
        archive.key = "another-key"
        phone.sms(ANNA, "kept")
        assertEquals(Engine.Outcome.STOPPED, run().outcome)
        assertNotNull(state.refused)
        // The fault was the archive's own, and it is put right there.
        archive.key = archive.link.key
        val asked = archive.requests.size
        phone.pass(60)
        assertEquals(Engine.Outcome.STOPPED, run().outcome)
        assertEquals(asked, archive.requests.size)
        phone.pass(6 * 60)
        assertEquals(Engine.Outcome.DONE, run().outcome)
        assertNull(state.refused)
        assertEquals(listOf("kept"), archive.texts)
    }

    @Test
    fun aReportThatTheArchiveCantReadDoesNotHoldUpTheMessages() {
        phone.connect(archive)
        run()
        archive.disturb = { r -> if (r.path.endsWith("/report")) FakeArchive.Answer(400, JSONObject().put("error", "This report has a field that is not known.")) else null }
        phone.pass(13 * 60)
        phone.sms(ANNA, "goes all the same")
        assertEquals(Engine.Outcome.DONE, run().outcome)
        assertEquals(listOf("goes all the same"), archive.texts)
        assertTrue(Problems.list(app).any { it.kind == Problem.Kind.REPORT && !it.tell })
        fun reports() = archive.requests.count { it.path.endsWith("/report") }
        val asked = reports()
        phone.pass(15)
        phone.sms(ANNA, "and this one")
        run()
        assertEquals("not with every run", asked, reports())
        assertEquals(2, archive.items.size)
        archive.disturb = null
        phone.pass(60)
        run()
        assertEquals(asked + 1, reports())
        assertFalse(Problems.list(app).any { it.kind == Problem.Kind.REPORT })
    }

    @Test
    fun aNameFromTheContactsGoesAlongOnlyIfNamesAreWanted() {
        phone.connect(archive)
        app.parts.engine.setLeftOut(ANNA, "Anna Example", true)
        run()
        assertFalse(archive.requests.any { String(it.body).contains("Anna Example") })
        state.names = true
        app.parts.engine.setLeftOut(BEN, "Ben Example", true)
        run()
        assertEquals("Ben Example", archive.reports.last().getJSONArray("leftOut").getJSONObject(0).getString("name"))
    }

    @Test
    fun theListOfLeftOutNumbersIsLockedOnThePhone() {
        phone.connect(archive)
        app.parts.engine.setLeftOut(ANNA, "Anna Example", true)
        store.close()
        val disk = app.getDatabasePath("archive.db").parentFile!!.listFiles()!!.joinToString("") { String(it.readBytes(), Charsets.ISO_8859_1) }
        assertFalse(disk.contains("Anna Example"))
        assertFalse(disk.contains(ANNA.drop(2)))
        phone.restart()
        assertEquals("Anna Example", store.leftOut().single().name)
    }

    @Test
    fun anArchiveThatSpellsANumberInAnotherWayIsToldInItsOwnSpelling() {
        phone.connect(archive)
        app.parts.engine.setLeftOut(ANNA, null, true)
        run()
        assertEquals(setOf(ANNA), archive.leftOut.keys)
        // This archive keeps the number as its web page spells it, and compares letter for letter.
        archive.leftOut = linkedMapOf("555-555-0101" to phone.time)
        archive.exact = true
        phone.pass(5)
        app.parts.engine.setLeftOut(ANNA, null, false)
        run()
        val told = archive.reports.flatMap { it.getJSONArray("leftOut").objects() }.filter { !it.getBoolean("out") }.map { it.getString("number") }
        assertEquals("first in the phone's spelling, then in the archive's own", listOf(ANNA, "555-555-0101"), told)
        assertTrue(archive.leftOut.isEmpty())
        assertFalse(store.leftOut().single().out)
        phone.pass(61)
        run()
        assertFalse("and it stays that way", store.leftOut().single().out)
        // And the messages of that number are copied again.
        phone.pass(1)
        phone.sms(ANNA, "copied again")
        run()
        assertEquals(listOf("copied again"), archive.texts)
    }

    @Test
    fun theTypedNumberStandsForItsOwnSimOnly() {
        phone.connect(archive)
        state.number = ME
        state.numberSim = "1"
        phone.sms(ANNA, "first card", sim = 1)
        phone.sms(BEN, "second card", sim = 2)
        run()
        val items = archive.items.values.associateBy { it.getString("text") }
        assertEquals(ME, items.getValue("first card").getString("account"))
        assertFalse(items.getValue("second card").has("account"))
    }

    @Test
    fun aClockThatWasSetBackMakesTheAppLookAtEverythingAgain() {
        phone.connect(archive)
        run()
        phone.time -= 7 * 24 * 3_600_000L
        // Older than what an ordinary look takes in.
        phone.sms(ANNA, "restored from a backup", ago = 5 * 24 * 60)
        run()
        assertEquals(listOf("restored from a backup"), archive.texts)
    }

    // --- The list of left-out numbers, changed from two sides at once ---

    /** A run notes what the archive knows, and the person leaves out one number after the other. */
    @Test
    fun twoThreadsChangeTheListOfLeftOutNumbers() {
        phone.connect(archive)
        val s = store
        var stale = 0
        var lost = 0
        repeat(150) { round ->
            s.clear()
            val go = java.util.concurrent.CountDownLatch(1)
            val engine = thread { go.await(); repeat(6) { s.told(s.leftOut().filter { !it.told }) } }
            val person = thread { go.await(); for (i in 0 until 5) s.setLeftOut("+1555555${1000 + i}", null, true, phone.time + round * 10 + i) }
            go.countDown()
            engine.join()
            person.join()
            val seen = s.leftOut().filter { it.out }.map { it.number }.toSet()
            s.close()
            val disk = Store(app, phone.box()).use { f -> f.leftOut().filter { it.out }.map { it.number }.toSet() }
            if (seen != disk) stale += 1
            if (disk.size != 5) lost += 1
        }
        assertEquals("rounds in which the list in memory was older than the one on the disk", 0, stale)
        assertEquals("rounds in which a number was missing on the disk", 0, lost)
    }

    /** The person leaves a number out in the moment in which a run notes that the archive knows the old state. */
    @Test
    fun theNewestChoiceOfThePersonIsNotOverwritten() {
        phone.connect(archive)
        val s = store
        var wrong = 0
        repeat(300) { round ->
            s.clear()
            s.setLeftOut(CARL, null, false, phone.time)
            val sent = s.leftOut()
            val go = java.util.concurrent.CountDownLatch(1)
            val engine = thread { go.await(); s.told(sent) }
            val person = thread { go.await(); s.setLeftOut(CARL, null, true, phone.time + 1 + round) }
            go.countDown()
            engine.join()
            person.join()
            s.close()
            val now = Store(app, phone.box()).use { f -> f.leftOut().singleOrNull() }
            if (now?.out != true) wrong += 1
        }
        assertEquals("rounds in which the number ended as not left out", 0, wrong)
    }

    // --- Messages that are not as usual ---

    /** A messages app takes the picture of an old message off the phone to save room. */
    @Test
    fun aMessageThatLosesAPartIsNotArchivedAgain() {
        phone.connect(archive)
        run()
        val id = phone.mms(ANNA, listOf(ME), listOf(ANNA), "with picture", listOf("p.jpg" to picture(700)))
        phone.pass(1)
        run()
        assertEquals(1, archive.items.size)
        phone.store.db.execSQL("DELETE FROM part WHERE mid = $id AND ct = 'image/jpeg'")
        phone.pass(1)
        run()
        phone.pass(200)
        run()
        assertEquals(1, archive.items.size)
        assertEquals(0, store.count())
    }

    /** A picture can't be read, with a fault other than "not there". */
    @Test
    fun theTextArrivesThoughItsPictureCantBeRead() {
        phone.connect(archive)
        run()
        val id = phone.mms(ANNA, listOf(ME), listOf(ANNA), "words of it", listOf("p.jpg" to picture(700)))
        val part = phone.store.db.rawQuery("SELECT max(_id) FROM part WHERE mid = $id", null).use { it.moveToFirst(); it.getLong(0) }
        org.robolectric.Shadows.shadowOf(app.contentResolver).registerInputStreamSupplier(android.net.Uri.parse("content://mms/part/$part")) {
            object : java.io.InputStream() {
                override fun read(): Int = throw java.io.IOException("EIO")
            }
        }
        // The phone may still be writing the picture: the message gets its ten minutes.
        assertEquals(Engine.Outcome.SOON, app.runEngine().outcome)
        assertEquals(0, archive.items.size)
        assertEquals(0, state.unreadable)
        phone.pass(11)
        assertEquals(Engine.Outcome.DONE, app.runEngine().outcome)
        val item = archive.items.values.single()
        assertEquals("words of it", item.getString("text"))
        assertEquals("p.jpg", item.getJSONObject("extra").getString("filesTheAppCouldNotRead"))
        assertEquals(0, state.unreadable)
        assertEquals(0, waitingFiles)
    }

    /** A text so long that Android doesn't give its row of the queue in one piece. */
    @Test
    fun aVeryLongTextDoesNotHoldUpTheOthers() {
        phone.connect(archive)
        run()
        val long = "a".repeat(1_100_000)
        archive.disturb = { "cut" }
        phone.mms(ANNA, listOf(ME), listOf(ANNA), long)
        app.runEngine()
        phone.pass(1)
        phone.sms(BEN, "after it")
        app.runEngine()
        assertEquals(2, store.count())
        // After a restart both are read from the queue.
        phone.restart()
        archive.disturb = null
        phone.pass(1)
        assertEquals(Engine.Outcome.DONE, app.runEngine().outcome)
        assertTrue("after it" in archive.texts)
        assertTrue("the long text arrived whole", long in archive.texts)
        assertEquals(0, store.count())
    }

    // --- Messages the archive refuses ---

    @Test
    fun refusedMessagesTakeNoPlaceAwayFromTheOlderOnes() {
        repeat(420) { phone.sms(ANNA, "bad $it", ago = 1000L + it) }
        repeat(30) { phone.sms(BEN, "good $it", ago = 100_000L + it) }
        phone.connect(archive)
        archive.instead = { i -> if (i.optString("text").startsWith("bad")) "refused" else null }
        // A run ends after 50 refused ones in a row, and the next one goes on behind them.
        var runs = 0
        while (archive.items.size < 30) {
            assertTrue("the ones behind arrive at last", ++runs <= 9)
            assertEquals(Engine.Outcome.LATER, app.runEngine().outcome)
        }
        // After that each of the others is tried once more, and then there is a longer pause.
        while (app.runEngine().outcome == Engine.Outcome.LATER) assertTrue("this has an end", ++runs <= 20)
        // They stay on the phone with the archive's own sentence, and "Copying older messages" has an end.
        assertEquals(420, store.refused())
        assertEquals(listOf(FakeArchive.REFUSED), store.reasons(3))
        assertEquals(0, store.waiting())
        assertEquals(0, state.older)
        val words = Words.status(app).second
        assertFalse(words, words.contains("Copying older"))
        assertFalse("not every message has been copied", words.contains("Every message"))
        assertTrue(words, words.contains("did not take 420 messages"))
        // Nothing of them is sent again, and the archive is not asked because of them.
        val asked = archive.requests.size
        phone.pass(15)
        app.runEngine()
        assertEquals(asked, archive.requests.size)
        // A new message goes as usual.
        phone.sms(BEN, "new")
        phone.pass(15)
        app.runEngine()
        assertEquals(31, archive.items.size)
    }

    /** The archive refuses everything for a while: the phone keeps little, and the archive gets everything once it is repaired. */
    @Test
    fun anArchiveThatRefusesEverythingDoesNotFillThePhone() {
        repeat(130) { phone.mms(ANNA, listOf(ME), listOf(ANNA), "p $it", listOf("p.jpg" to picture(1_000_000, it)), ago = 1000L + it) }
        phone.connect(archive)
        archive.instead = { "refused" }
        fun kept() = java.io.File(app.filesDir, "waiting").listFiles()!!.sumOf { it.length() }
        repeat(4) {
            assertEquals(Engine.Outcome.LATER, app.runEngine().outcome)
            assertTrue("${kept()} bytes on the phone", kept() <= Engine.MOST_BYTES + 2_000_000)
            phone.pass(15)
        }
        assertEquals(0, archive.items.size)
        assertEquals("nothing is forgotten", 130, store.count() + state.older)
        assertTrue(app.problems().any { it.contains("did not take") })
        archive.instead = null
        repeat(3) {
            app.runEngine()
            phone.pass(25 * 60)
        }
        assertEquals(130, archive.items.size)
        assertEquals(0, store.count())
        assertEquals(0, waitingFiles)
        assertEquals("Every message has been copied.", Words.status(app).second)
    }

    /** The run ends after 50, and the next one sends everything again if the archive is well by then. */
    @Test
    fun theNextRunTriesAgainWhatAnArchiveInTroubleRefused() {
        repeat(200) { phone.sms(ANNA, "text $it", ago = 1000L + it) }
        phone.connect(archive)
        archive.instead = { "refused" }
        assertEquals(Engine.Outcome.LATER, app.runEngine().outcome)
        assertEquals("not the whole history is sent for nothing", 50, archive.requests.filter { it.path.endsWith("/items") }.sumOf { it.json.getJSONArray("items").length() })
        archive.instead = null
        assertEquals(Engine.Outcome.DONE, app.runEngine().outcome)
        assertEquals(200, archive.items.size)
        assertEquals(0, store.count())
    }

    /** The same for an archive that can't read the whole request (400). */
    @Test
    fun aRunEndsAfterFiftyRequestsTheArchiveCantRead() {
        repeat(200) { phone.sms(ANNA, "text $it", ago = 1000L + it) }
        phone.connect(archive)
        archive.disturb = { r -> if (r.path.endsWith("/items")) FakeArchive.Answer(400, JSONObject().put("error", "No.")) else null }
        assertEquals(Engine.Outcome.LATER, app.runEngine().outcome)
        assertEquals(50, store.refused())
        archive.disturb = null
        assertEquals(Engine.Outcome.DONE, app.runEngine().outcome)
        assertEquals(200, archive.items.size)
    }

    @Test
    fun aRefusedMessageIsTriedAgainWithGrowingPauses() {
        phone.connect(archive)
        run()
        phone.sms(ANNA, "not taken")
        phone.mms(BEN, listOf(ME), listOf(BEN), "with a picture", listOf("p.jpg" to picture(5000)))
        archive.instead = { "refused" }
        fun sent() = archive.requests.filter { it.path.endsWith("/items") }.sumOf { it.json.getJSONArray("items").length() }
        assertEquals(Engine.Outcome.DONE, app.runEngine().outcome)
        assertEquals("no file stays on the phone twice", 0, waitingFiles)
        assertEquals(2, store.refused())
        val tries = ArrayList<Int>()
        // Nothing, an hour, nothing, a day, nothing, a week, nothing, another week. Far longer than the last three days are looked at.
        for (hours in listOf<Long>(0, 2, 2, 23, 24, 100, 70, 170)) {
            phone.pass(hours * 60 + 1)
            val before = sent()
            app.runEngine()
            tries += sent() - before
            assertEquals(2, store.refused())
        }
        assertEquals(listOf(0, 2, 0, 2, 0, 0, 2, 2), tries)
        archive.instead = null
        phone.pass(169 * 60)
        app.runEngine()
        assertEquals(setOf("not taken", "with a picture"), archive.texts.toSet())
        assertEquals(0, store.refused())
    }

    @Test
    fun aRefusedMessageThatIsGoneFromThePhoneIsForgotten() {
        phone.connect(archive)
        archive.instead = { "refused" }
        val id = phone.sms(ANNA, "deleted later")
        phone.sms(BEN, "stays")
        app.runEngine()
        assertEquals(2, store.refused())
        phone.store.db.execSQL("DELETE FROM sms WHERE _id = $id")
        phone.pass(200)
        app.runEngine()
        assertEquals(1, store.refused())
    }

    @Test
    fun aNumberLeftOutAfterItsMessageWasRefused() {
        phone.connect(archive)
        archive.instead = { "refused" }
        phone.sms(CARL, "private words")
        app.runEngine()
        assertEquals(1, store.refused())
        archive.instead = null
        app.parts.engine.setLeftOut(CARL, null, true)
        phone.pass(1)
        app.runEngine()
        assertEquals("nobody waits for it any more", 0, store.count())
        phone.pass(200 * 60)
        app.runEngine()
        assertEquals(0, archive.items.size)
    }

    private fun cantRead(bad: (String) -> Boolean) {
        archive.disturb = { r -> if (r.path.endsWith("/items") && bad(String(r.body, Charsets.UTF_8))) FakeArchive.Answer(400, JSONObject().put("error", "No.")) else null }
    }
    private fun requests() = archive.requests.filter { it.path.endsWith("/items") }

    /** On mobile data: what a run sends to an archive that can't read anything. */
    @Test
    fun anArchiveThatCantReadAnythingCostsLittle() {
        repeat(300) { phone.mms(ANNA, listOf(ME), listOf(ANNA), "p $it", listOf("p.jpg" to picture(100_000, it)), ago = 1000L + it) }
        phone.connect(archive)
        cantRead { true }
        assertEquals(Engine.Outcome.LATER, app.runEngine().outcome)
        assertEquals(50, store.refused())
        assertEquals("one full request, and then each message on its own", 51, requests().size)
        val bytes = requests().sumOf { it.body.size.toLong() }
        assertTrue("$bytes bytes", bytes < 12_000_000)
    }

    /** The archive can't read every tenth message. The others arrive in the same run, and not one by one. */
    @Test
    fun aFewMessagesTheArchiveCantReadCostLittle() {
        repeat(300) { phone.sms(ANNA, if (it % 10 == 5) "bad $it" else "good $it", ago = 1000L + it) }
        phone.connect(archive)
        cantRead { it.contains("\"bad ") }
        assertEquals(Engine.Outcome.DONE, app.runEngine().outcome)
        assertEquals(270, archive.items.size)
        assertEquals(30, store.refused())
        val sent = requests().sumOf { it.json.getJSONArray("items").length() }
        assertTrue("$sent messages sent", sent < 3 * 300)
    }

    /** Behind the one that can't be read the requests are soon full again. */
    @Test
    fun oneMessageTheArchiveCantReadDoesNotSendTheOthersOneByOne() {
        repeat(400) { phone.sms(ANNA, if (it == 0) "bad" else "good $it", ago = 1000L + it) }
        phone.connect(archive)
        cantRead { it.contains("\"bad\"") }
        run()
        assertEquals(399, archive.items.size)
        assertTrue("${requests().size} requests", requests().size <= 16)
    }

    /** Problems.list and the notice ask this several times, partly on the screen's thread. */
    @Test
    fun theQuestionForRefusedMessagesNeedsNoLookAtEveryWaitingOne() {
        val plan = store.readableDatabase.rawQuery("EXPLAIN QUERY PLAN SELECT count(*) FROM refused WHERE NOT EXISTS (SELECT 1 FROM waiting w WHERE w.kind = refused.kind AND w.row = refused.row)", null).use { c -> buildList { while (c.moveToNext()) add(c.getString(3)) } }
        assertTrue(plan.toString(), plan.any { it.contains("waiting_row") })
    }

    /** The file of the last version, as it lies on a phone. Nothing in it is lost. */
    @Test
    fun theDatabaseOfTheLastVersionIsTakenOver() {
        phone.connect(archive)
        app.parts.engine.setLeftOut(CARL, "Carl", true)
        archive.instead = { "refused" }
        phone.sms(ANNA, "refused once")
        run()
        archive.disturb = { "cut" }
        phone.sms(BEN, "waits")
        run()
        fun content(db: android.database.sqlite.SQLiteDatabase) = listOf("waiting", "seen", "unfinished", "refused", "left_out").associateWith { t ->
            db.rawQuery("SELECT * FROM $t ORDER BY 1, 2", null).use { c -> buildList { while (c.moveToNext()) add((0 until c.columnCount).map { if (c.getType(it) == android.database.Cursor.FIELD_TYPE_BLOB) c.getBlob(it).toList() else c.getString(it) }) } }
        }
        val before = content(store.readableDatabase)
        assertEquals(listOf(1, 1, 0, 1, 1), before.values.map { it.size })
        store.close()
        val file = app.getDatabasePath("archive.db")
        app.deleteDatabase("archive.db")
        android.database.sqlite.SQLiteDatabase.openOrCreateDatabase(file, null).use { db ->
            db.execSQL("CREATE TABLE waiting (id TEXT PRIMARY KEY, date INTEGER NOT NULL, turn INTEGER NOT NULL, tries INTEGER NOT NULL DEFAULT 0, size INTEGER NOT NULL, kind INTEGER NOT NULL, row INTEGER NOT NULL, body BLOB NOT NULL)")
            db.execSQL("CREATE INDEX waiting_order ON waiting (turn DESC, date)")
            db.execSQL("CREATE TABLE seen (kind INTEGER NOT NULL, row INTEGER NOT NULL, date INTEGER NOT NULL, parts INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (kind, row)) WITHOUT ROWID")
            db.execSQL("CREATE INDEX seen_date ON seen (date)")
            db.execSQL("CREATE TABLE unfinished (kind INTEGER NOT NULL, row INTEGER NOT NULL, date INTEGER NOT NULL, first INTEGER NOT NULL, PRIMARY KEY (kind, row)) WITHOUT ROWID")
            db.execSQL("CREATE TABLE refused (kind INTEGER NOT NULL, row INTEGER NOT NULL, date INTEGER NOT NULL, why TEXT NOT NULL, tries INTEGER NOT NULL, due INTEGER NOT NULL, PRIMARY KEY (kind, row)) WITHOUT ROWID")
            db.execSQL("CREATE TABLE left_out (id TEXT PRIMARY KEY, body BLOB NOT NULL)")
            for ((t, rows) in before) for (r in rows) db.execSQL("INSERT INTO $t VALUES (${r.joinToString(", ") { "?" }})", r.map { v -> if (v is List<*>) ByteArray(v.size) { v[it] as Byte } else v }.toTypedArray())
            db.version = 3
        }
        phone.restart()
        assertEquals(before, content(store.readableDatabase))
        val indexes = store.readableDatabase.rawQuery("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'waiting' AND sql IS NOT NULL ORDER BY name", null).use { c -> buildList { while (c.moveToNext()) add(c.getString(0)) } }
        assertEquals(listOf("waiting_order", "waiting_row"), indexes)
        archive.disturb = null
        archive.instead = null
        phone.pass(61)
        run()
        assertEquals(setOf("refused once", "waits"), archive.texts.toSet())
        assertEquals(0, store.count())
        assertTrue(store.leftOut().single().out)
    }

    /** An older file is not taken over: the messages come out of the phone's store again. */
    @Test
    fun anOlderDatabaseIsMadeAnew() {
        phone.connect(archive)
        phone.sms(ANNA, "one")
        store.close()
        val file = app.getDatabasePath("archive.db")
        app.deleteDatabase("archive.db")
        android.database.sqlite.SQLiteDatabase.openOrCreateDatabase(file, null).use { db ->
            db.execSQL("CREATE TABLE waiting (id TEXT PRIMARY KEY, date INTEGER NOT NULL, fresh INTEGER NOT NULL, refused TEXT, tries INTEGER NOT NULL DEFAULT 0, size INTEGER NOT NULL, kind INTEGER NOT NULL, row INTEGER NOT NULL, body BLOB NOT NULL)")
            db.execSQL("CREATE TABLE seen (kind INTEGER NOT NULL, row INTEGER NOT NULL, date INTEGER NOT NULL, parts INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (kind, row)) WITHOUT ROWID")
            db.execSQL("CREATE TABLE left_out (id TEXT PRIMARY KEY, body BLOB NOT NULL)")
            db.version = 2
        }
        phone.restart()
        run()
        assertEquals(listOf("one"), archive.texts)
        assertEquals(0, store.count())
    }

    /** An older app over the file of a newer one: it starts anew instead of standing still. */
    @Test
    fun aNewerDatabaseIsMadeAnew() {
        phone.connect(archive)
        phone.sms(ANNA, "one")
        store.writableDatabase.execSQL("CREATE TABLE \"of a newer version\" (id INTEGER PRIMARY KEY)")
        store.writableDatabase.version = 99
        phone.restart()
        run()
        assertEquals(listOf("one"), archive.texts)
        val tables = store.readableDatabase.rawQuery("SELECT count(*) FROM sqlite_master WHERE name = 'of a newer version'", null).use { it.moveToFirst(); it.getInt(0) }
        assertEquals(0, tables)
    }

    @Test
    fun aRefusedMessageIsTriedAgainAfterTheClockWasSetBack() {
        phone.connect(archive)
        archive.instead = { "refused" }
        phone.sms(ANNA, "not taken")
        run()
        assertEquals(1, store.refused())
        archive.instead = null
        phone.time -= 365L * Reader.DAY
        run()
        assertEquals(listOf("not taken"), archive.texts)
    }

    /** Only refused ones that follow each other end a run. */
    @Test
    fun aGoodOneAfterEachRefusedOneKeepsTheRunGoing() {
        repeat(60) {
            phone.sms(ANNA, "bad $it", ago = 2000L - 2 * it)
            phone.sms(BEN, "good $it", ago = 1999L - 2 * it)
        }
        phone.connect(archive)
        archive.instead = { i -> if (i.getString("text").startsWith("bad")) "refused" else null }
        assertEquals(Engine.Outcome.DONE, app.runEngine().outcome)
        assertEquals(60, archive.items.size)
        assertEquals(60, store.refused())
    }

    @Test
    fun moreRefusedOnesThanThereArePlacesGoInOneRun() {
        repeat(450) { phone.sms(ANNA, "text $it", ago = 1000L + it) }
        phone.connect(archive)
        archive.instead = { "refused" }
        var runs = 0
        while (store.refused() < 450) {
            assertTrue("${store.refused()} after $runs runs", runs++ < 30)
            app.runEngine()
        }
        archive.instead = null
        phone.pass(8 * 24 * 60)
        assertEquals(Engine.Outcome.DONE, app.runEngine().outcome)
        assertEquals(450, archive.items.size)
        assertEquals(0, store.count())
    }

    /** The phone's store has the very same message in two rows, and both were refused. One answer counts for both. */
    @Test
    fun twoRowsWithTheSameRefusedMessage() {
        phone.connect(archive)
        archive.instead = { "refused" }
        phone.sms(ANNA, "twice")
        run()
        phone.sms(ANNA, "twice")
        run()
        assertEquals(2, store.refused())
        archive.instead = null
        phone.pass(61)
        run()
        assertEquals(1, archive.items.size)
        assertEquals("nothing is told as missing", 0, store.count())
    }

    @Test
    fun anotherArchiveGetsAtOnceWhatTheLastOneRefused() {
        phone.connect(archive)
        archive.instead = { "refused" }
        phone.sms(ANNA, "not taken")
        run()
        assertEquals(1, store.refused())
        FakeArchive { phone.time }.use { second ->
            Link::class.java.getDeclaredField("device").apply { isAccessible = true }.set(second.link, "seconddevice")
            app.connect(second.link)
            run()
            assertEquals(listOf("not taken"), second.texts)
        }
    }

    // --- Left out in the last moment ---

    @Test
    fun aNumberLeftOutWhileItsPictureGoesUp() {
        phone.connect(archive)
        run()
        phone.mms(CARL, listOf(ME), listOf(CARL), "private words", listOf("v.jpg" to picture(3_000_000)))
        var pressed = false
        archive.disturb = { r ->
            if (r.path.startsWith("/upload/") && !pressed) {
                pressed = true
                app.parts.engine.setLeftOut(CARL, null, true)
            }
            null
        }
        assertEquals(Engine.Outcome.DONE, app.runEngine().outcome)
        assertTrue(pressed)
        assertEquals("messages of the left-out number in the archive", 0, archive.items.size)
        assertEquals("the archive has heard of the number", 1, archive.leftOut.size)
        assertEquals(0, store.count())
        assertEquals(0, waitingFiles)
    }

    /** A large file is given up in the middle, and a message to somebody else that waits with it arrives. */
    @Test
    fun anUploadEndsWhenItsNumberIsLeftOut() {
        phone.connect(archive)
        run()
        val size = 40_000_000
        phone.mms(CARL, listOf(ME), listOf(CARL), "private words", listOf("v.jpg" to picture(size)))
        phone.pass(1)
        phone.mms(ANNA, listOf(ME), listOf(ANNA), "for the archive", listOf("p.jpg" to picture(1_000_000, 2)))
        SlowPlace { app.parts.engine.setLeftOut(CARL, null, true) }.use { place ->
            archive.disturb = { r -> if (r.path.endsWith("/files") && place.got() == 0L) place.answer(r) else null }
            assertEquals(Engine.Outcome.DONE, app.runEngine().outcome)
            assertTrue("${place.got()} of $size bytes went up", place.got() in 1 until size)
        }
        assertEquals(listOf("for the archive"), archive.texts)
        assertEquals(0, store.count())
        assertEquals(0, waitingFiles)
    }

    /** What the archive's core counts on: after connecting again the same message has the same id, whatever its account is. */
    @Test
    fun theIdOfAMessageDoesNotDependOnTheOwnNumber() {
        phone.sms(ANNA, "one text", ago = 100)
        phone.connect(archive)
        state.number = ME
        run()
        val before = archive.items.entries.single()
        app.forget()
        assertEquals("nothing of the old connection stays", "", state.number)
        FakeArchive { phone.time }.use { second ->
            app.connect(second.link)
            state.startedAt = phone.time
            run()
            val after = second.items.entries.single()
            assertEquals(before.key, after.key)
            assertEquals(ME, before.value.getString("account"))
            assertFalse(after.value.has("account"))
        }
    }

    /** The phone is a hidden receiver ("Bcc") of a picture message to Ben. It sees Ben as the only receiver, in a talk with Anna. */
    private fun hiddenCopy(text: String, ago: Long = 0) = phone.mms(ANNA, listOf(BEN), listOf(ANNA), text, ago = ago)

    @Test
    fun aHiddenCopyDoesNotLetALeftOutPersonThrough() {
        phone.connect(archive, started = false)
        app.parts.engine.setLeftOut(BEN, null, true)
        state.startedAt = phone.time
        phone.pass(1)
        hiddenCopy("a copy for you")
        run()
        phone.pass(1)
        phone.mms(null, listOf(BEN), listOf(BEN), "private for Ben", listOf("p.jpg" to picture(700)))
        run()
        assertEquals(listOf("a copy for you"), archive.texts)
        assertFalse("nothing of it leaves the phone", archive.requests.any { String(it.body).contains("private for Ben") })
        assertEquals("not its picture either", 0, archive.files.size)
        assertEquals(0, store.count())
    }

    @Test
    fun aHiddenCopyDoesNotReplaceTheOwnNumber() {
        phone.connect(archive)
        state.number = ME
        state.numberSim = "1"
        phone.pass(1)
        hiddenCopy("a copy")
        phone.sms(CARL, "typed")
        run()
        phone.pass(1)
        phone.mms(BEN, listOf(ME), listOf(BEN), "Ben to me")
        phone.mms(CARL, listOf(ME), listOf(CARL), "Carl to me")
        run()
        state.number = ""
        phone.pass(1)
        hiddenCopy("another copy")
        hiddenCopy("and one more")
        phone.sms(CARL, "learned")
        run()
        val items = archive.items.values.associateBy { it.getString("text") }
        assertEquals("every message has the phone's own number", setOf(ME), items.values.map { it.optString("account") }.toSet())
        assertEquals(7, items.size)
        val copy = items.getValue("a copy")
        assertEquals("it says whom it was sent to", BEN, copy.getJSONArray("to").getJSONObject(0).getString("address"))
        assertEquals("and stands in the talk where the phone shows it", "5555550101", copy.getJSONObject("conversation").getString("id"))
    }

    @Test
    fun aNewNumberOfThePhoneCountsWhenTwoPeopleWroteToIt() {
        val new = "+15555550198"
        phone.connect(archive)
        for (who in listOf(ANNA, BEN)) phone.mms(who, listOf(ME), listOf(who), "old number")
        run()
        assertEquals(ME, state.of("1"))
        phone.pass(1)
        phone.mms(ANNA, listOf(new), listOf(ANNA), "first to the new number")
        phone.mms(ANNA, listOf(new), listOf(ANNA), "second to the new number")
        run()
        assertEquals("one person alone proves nothing", ME, state.of("1"))
        assertEquals("the talk stays one with Anna alone", setOf("5555550101", "5555550102"), archive.items.values.map { it.getJSONObject("conversation").getString("id") }.toSet())
        phone.pass(1)
        phone.mms(BEN, listOf(new), listOf(BEN), "Ben has it too")
        run()
        assertEquals(new, state.of("1"))
    }

    @Test
    fun theFirstLookTakesTheNumberThatTwoPeopleWroteTo() {
        phone.mms(BEN, listOf(ME), listOf(BEN), "Ben", ago = 50)
        phone.mms(CARL, listOf(ME), listOf(CARL), "Carl", ago = 40)
        hiddenCopy("the newest is a copy", ago = 30)
        phone.sms(CARL, "older text", ago = 20)
        phone.connect(archive)
        run()
        assertEquals(ME, archive.items.values.single { it.getString("text") == "older text" }.getString("account"))
    }

    /** A text that lies in a file of the message store and can't be read. */
    @Test
    fun aTextInAFileThatCantBeReadIsNamed() {
        phone.connect(archive)
        run()
        val id = phone.mms(ANNA, listOf(ME), listOf(ANNA), null, listOf("p.jpg" to picture(700)))
        phone.store.db.execSQL("INSERT INTO part (mid, ct, cl, _data) VALUES ($id, 'text/plain', 'text_0.txt', '/made/up/text')")
        val part = phone.store.db.rawQuery("SELECT max(_id) FROM part WHERE mid = $id", null).use { it.moveToFirst(); it.getLong(0) }
        org.robolectric.Shadows.shadowOf(app.contentResolver).registerInputStreamSupplier(android.net.Uri.parse("content://mms/part/$part")) {
            object : java.io.InputStream() {
                override fun read(): Int = throw java.io.IOException("EIO")
            }
        }
        assertEquals("it gets its ten minutes", Engine.Outcome.SOON, app.runEngine().outcome)
        assertEquals(0, archive.items.size)
        assertEquals(0, waitingFiles)
        phone.pass(11)
        assertEquals(Engine.Outcome.DONE, app.runEngine().outcome)
        val item = archive.items.values.single()
        assertEquals("text_0.txt", item.getJSONObject("extra").getString("filesTheAppCouldNotRead"))
        assertEquals(1, item.getJSONArray("files").length())
    }

    /** A text part with neither a text nor a file is an empty text. Nothing is missing. */
    @Test
    fun anEmptyTextPartIsNoFault() {
        phone.connect(archive)
        run()
        val id = phone.mms(ANNA, listOf(ME), listOf(ANNA), null, listOf("p.jpg" to picture(700)))
        phone.store.db.execSQL("INSERT INTO part (mid, ct, cl) VALUES ($id, 'text/plain', 'text_0.txt')")
        val part = phone.store.db.rawQuery("SELECT max(_id) FROM part WHERE mid = $id", null).use { it.moveToFirst(); it.getLong(0) }
        org.robolectric.Shadows.shadowOf(app.contentResolver).registerInputStreamSupplier(android.net.Uri.parse("content://mms/part/$part")) { throw java.io.FileNotFoundException("no file") }
        assertEquals(Engine.Outcome.DONE, app.runEngine().outcome)
        assertFalse(archive.items.values.single().getJSONObject("extra").has("filesTheAppCouldNotRead"))
    }

    // --- Large files ---

    /** The archive has stored the message with its large file, and the answer got lost. */
    @Test
    fun aLostAnswerCostsNoSecondUpload() {
        phone.connect(archive)
        run()
        phone.mms(ANNA, listOf(ME), listOf(ANNA), "video", listOf("v.jpg" to picture(3_000_000)))
        var uploads = 0
        var cut = false
        archive.disturb = { r ->
            if (r.path.startsWith("/upload/")) uploads += 1
            // As the real archive: uploaded files are removed once their message is stored.
            if (r.path.endsWith("/files") && archive.items.isNotEmpty()) archive.files.clear()
            if (r.path.endsWith("/items") && uploads == 1 && !cut) {
                cut = true
                "cut"
            } else {
                null
            }
        }
        assertEquals(Engine.Outcome.LATER, app.runEngine().outcome)
        assertEquals(1, archive.items.size)
        assertEquals(1, store.count())
        phone.pass(1)
        assertEquals(Engine.Outcome.DONE, app.runEngine().outcome)
        assertEquals("the archive is asked first, and says that it knows the message", 1, uploads)
        assertEquals(0, store.count())
        assertEquals(0, waitingFiles)
    }

    /** The same, and the app was ended in between: what it knew of the upload is gone from its memory. */
    @Test
    fun afterARestartTheArchiveIsAskedBeforeAFileGoesUpAgain() {
        phone.connect(archive)
        run()
        val video = picture(3_000_000)
        phone.mms(ANNA, listOf(ME), listOf(ANNA), "video", listOf("v.jpg" to video))
        // The file arrives, and the archive can't take the message itself at that moment.
        var uploads = 0
        archive.disturb = { r ->
            if (r.path.startsWith("/upload/")) uploads += 1
            if (r.path.endsWith("/items") && uploads == 1) FakeArchive.Answer(503, JSONObject().put("error", "Later")) else null
        }
        assertEquals(Engine.Outcome.LATER, app.runEngine().outcome)
        assertEquals(1, uploads)
        assertEquals(0, archive.items.size)
        archive.disturb = { r ->
            if (r.path.startsWith("/upload/")) uploads += 1
            null
        }
        phone.restart()
        phone.pass(1)
        assertEquals(Engine.Outcome.DONE, app.runEngine().outcome)
        assertEquals(listOf("video"), archive.texts)
        assertEquals("the archive still had the file, so it went up once", 1, uploads)
    }

    // --- What the person sees meanwhile ---

    @Test
    fun beforeTheFirstLookNobodyIsToldThatEverythingIsCopied() {
        phone.sms(ANNA, "old", ago = 500)
        phone.connect(archive)
        assertEquals("The app is looking at the messages on this phone.", Words.status(app).second)
        run()
        assertEquals("Every message has been copied.", Words.status(app).second)
    }

    @Test
    fun aLongFirstCopyTellsHowFarItIs() {
        repeat(1000) { phone.sms(ANNA, "text $it", ago = 1000L + it) }
        phone.connect(archive)
        val told = ArrayList<String>()
        val watcher = { told += Words.status(app).second; Unit }
        var steps = 0
        app.watch { steps += 1 }
        archive.disturb = { r ->
            if (r.path.endsWith("/items")) watcher()
            null
        }
        run()
        org.robolectric.Shadows.shadowOf(android.os.Looper.getMainLooper()).idle()
        assertTrue("the screen was told $steps times", steps >= 3)
        assertTrue(told.toString(), told.first().startsWith("Copying older messages: "))
        assertEquals(1000, archive.items.size)
    }
}
