package io.github.lindenaaron1.archivesuite

import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.ByteArrayInputStream

class ReaderTest : BaseTest() {
    private val reader get() = app.parts.reader
    private fun read(row: Row, waits: Boolean = false) = reader.read(row, waits) { name, type, uri -> app.contentResolver.openInputStream(uri)!!.use { app.parts.store.keepFile(name, type, it) } }!!
    private fun only(waits: Boolean = false) = read(reader.rows(0).rows.single(), waits)

    @Test
    fun receivedText() {
        phone.sms(ANNA, "Hello, grüße 👋")
        val f = only()
        assertEquals("message", f.item.getString("kind"))
        assertEquals("in", f.item.getString("direction"))
        assertEquals(ANNA, f.item.getJSONObject("from").getString("address"))
        assertEquals("Hello, grüße 👋", f.item.getString("text"))
        assertEquals("2026-03-02T11:59:58Z", f.item.getString("sentAt"))
        assertEquals("5555550101", f.item.getJSONObject("conversation").getString("id"))
        assertEquals(listOf(ANNA), f.others)
        // The original is the row of the store with all its columns.
        val original = JSONObject(f.item.getString("original")).getJSONObject("sms")
        assertEquals("Hello, grüße 👋", original.getString("body"))
        assertEquals(phone.time, original.getLong("date"))
        assertTrue(original.has("sub_id"))
    }

    @Test
    fun sentText() {
        phone.sms(ANNA, "On my way", sent = true)
        val f = only()
        assertEquals("out", f.item.getString("direction"))
        assertEquals(ANNA, f.item.getJSONArray("to").getJSONObject(0).getString("address"))
        assertEquals("2026-03-02T12:00:00Z", f.item.getString("sentAt"))
    }

    @Test
    fun draftsAndUnsentTextsAreLeftAlone() {
        phone.sms(ANNA, "draft", type = 3)
        phone.sms(ANNA, "still being sent", type = 4)
        phone.sms(ANNA, "failed", type = 5)
        assertEquals(emptyList<Row>(), reader.rows(0).rows)
    }

    @Test
    fun aServiceNumberWithoutAddress() {
        phone.sms(null, "hidden")
        val f = only()
        assertFalse(f.item.has("from"))
        assertFalse(isLeftOut(f.others, phone.time, listOf(LeftOut(ANNA, null, true, 0, 0, 0, true))))
    }

    @Test
    fun pictureMessage() {
        val photo = picture(300_000)
        phone.mms(ANNA, listOf(ME), listOf(ANNA), "Look at this", listOf("beach.jpg" to photo), subject = "Grüße")
        val f = only()
        assertEquals("Look at this", f.item.getString("text"))
        assertEquals("Grüße", f.item.getString("title"))
        assertEquals(ME, f.item.getString("account"))
        assertEquals(listOf(ANNA), f.others)
        val file = f.files.single()
        assertEquals("beach.jpg", file.name)
        assertEquals("image/jpeg", file.type)
        assertEquals(sha256(photo), file.sha256)
        val out = java.io.ByteArrayOutputStream()
        app.parts.store.openFile(file, out::write)
        assertArrayEquals(photo, out.toByteArray())
        val original = JSONObject(f.item.getString("original"))
        assertEquals(3, original.getJSONArray("parts").length())
        assertEquals(2, original.getJSONArray("addresses").length())
    }

    @Test
    fun groupMessageNamesEverybody() {
        phone.mms(ANNA, listOf(ME, BEN), listOf(ANNA, BEN), "Hi both")
        val f = only()
        assertEquals(ME, f.item.getString("account"))
        assertEquals(setOf(ANNA, BEN), f.others.toSet())
        assertEquals("5555550101,5555550102", f.item.getJSONObject("conversation").getString("id"))
        assertEquals(2, f.item.getJSONArray("to").length())
    }

    @Test
    fun ownNumberIsLearnedForTexts() {
        phone.mms(ANNA, listOf(ME), listOf(ANNA), "first", ago = 60)
        phone.sms(BEN, "second")
        reader.learnOwnNumbers()
        val f = read(reader.rows(0).rows.first { it.kind == Row.SMS })
        assertEquals(ME, f.item.getString("account"))
        assertEquals(ME, f.item.getJSONArray("to").getJSONObject(0).getString("address"))
    }

    @Test
    fun sentPictureMessage() {
        phone.mms(null, listOf(ANNA, BEN), listOf(ANNA, BEN), null, listOf("a.jpg" to picture(10)))
        val f = only()
        assertEquals("out", f.item.getString("direction"))
        assertEquals(setOf(ANNA, BEN), f.others.toSet())
        assertFalse(f.item.has("from"))
        assertFalse(f.item.has("text"))
    }

    @Test
    fun aMessageThatIsStillBeingWrittenWaits() {
        phone.mms(ANNA, listOf(ME), listOf(ANNA), null, listOf("first.jpg" to picture(30), "late.jpg" to null))
        try {
            only(waits = true)
            fail()
        } catch (_: NotReady) {
            // It is read again a minute later.
        }
        assertEquals("the picture that could be read doesn't stay behind", 0, java.io.File(app.filesDir, "waiting").list()!!.size)
        // When the time for it is over, the message goes with what there is, and says what is missing.
        val f = only(waits = false)
        assertEquals("late.jpg", f.item.getJSONObject("extra").getString("filesTheAppCouldNotRead"))
        assertEquals("first.jpg", f.files.single().name)
    }

    @Test
    fun aPictureMessageWithoutItsPartsWaitsToo() {
        val id = phone.mms(ANNA, listOf(ME), listOf(ANNA), "the text")
        phone.store.db.execSQL("DELETE FROM part WHERE mid = $id")
        val row = reader.rows(0).rows.single()
        assertEquals(0, row.parts)
        try {
            read(row, waits = true)
            fail()
        } catch (_: NotReady) {
        }
        phone.mms(BEN, listOf(ME), listOf(BEN), "whole", listOf("p.jpg" to picture(30)))
        assertEquals("the layout, the text and the picture", 3, reader.rows(0).rows.single { it.id != id }.parts)
    }

    @Test
    fun aStoreThatKeepsTheTimeOfPictureMessagesInMilliseconds() {
        val id = phone.mms(ANNA, listOf(ME), listOf(ANNA), "exact")
        val seconds = only().id
        phone.store.db.execSQL("UPDATE pdu SET date = date * 1000, date_sent = date_sent * 1000 WHERE _id = $id")
        val row = reader.rows(phone.time - 60_000).rows.single()
        assertEquals(phone.time, row.date)
        val f = read(row)
        assertEquals("2026-03-02T11:59:57Z", f.item.getString("sentAt"))
        assertEquals("the same message has the same name", seconds, f.id)
        assertTrue(reader.rows(phone.time + 60_000).rows.isEmpty())
    }

    @Test
    fun announcedPictureMessagesAreCountedNotRead() {
        phone.mms(ANNA, listOf(ME), listOf(ANNA), ago = 3 * 24 * 60, type = 130)
        assertEquals(emptyList<Row>(), reader.rows(0).rows)
        assertEquals(1, reader.notDownloaded(phone.time - Reader.DAY))
        assertEquals(0, reader.notDownloaded(phone.time - 5 * Reader.DAY))
    }

    @Test
    fun theSameMessageGetsTheSameNameOnAnotherPhone() {
        val a = phone.sms(ANNA, "same")
        val first = only().id
        phone.store.db.execSQL("UPDATE sms SET _id = 77, thread_id = 9, address = '(555) 555-0101' WHERE _id = $a")
        assertEquals(first, only().id)
        phone.store.db.execSQL("UPDATE sms SET body = 'other'")
        assertNotEquals(first, only().id)
    }

    @Test
    fun aMessageThatWasDeletedMeanwhile() {
        val id = phone.sms(ANNA, "gone")
        val row = reader.rows(0).rows.single()
        phone.store.db.execSQL("DELETE FROM sms WHERE _id = $id")
        assertNull(reader.read(row, false) { _, _, _ -> throw AssertionError() })
    }

    @Test
    fun newestTalks() {
        phone.sms(ANNA, "1")
        phone.sms(BEN, "2")
        phone.mms(ANNA, listOf(ME, CARL), listOf(ANNA, CARL), "3")
        assertEquals(listOf(BEN, ANNA), reader.talks(10))
    }

    @Test
    fun lockedFilesCantBeChangedOrCut() {
        val store = app.parts.store
        val data = picture(700_000)
        val f = store.keepFile("a", "image/png", ByteArrayInputStream(data))
        val disk = java.io.File(app.filesDir, "waiting/${f.path}")
        val bytes = disk.readBytes()
        assertFalse(String(bytes, Charsets.ISO_8859_1).contains(String(data.copyOf(40), Charsets.ISO_8859_1)))
        for (wrong in listOf(bytes.copyOf(bytes.size - 400_000), bytes.copyOf().also { it[5000] = (it[5000] + 1).toByte() }, ByteArray(0))) {
            disk.writeBytes(wrong)
            try {
                store.openFile(f) {}
                fail()
            } catch (_: Damaged) {
                // Never taken for a lost key: only this one file is of no use any more.
            }
        }
        disk.delete()
        try {
            store.openFile(f) {}
            fail()
        } catch (_: Damaged) {
        }
    }

    @Test
    fun oneListThatTheStoreDoesNotGiveDoesNotHideTheOther() {
        phone.sms(ANNA, "a text")
        phone.mms(BEN, listOf(ME), listOf(BEN), "a picture message")
        phone.store.db.execSQL("ALTER TABLE pdu RENAME TO gone")
        val texts = reader.rows(0)
        assertEquals(listOf(Row.SMS), texts.rows.map { it.kind })
        assertEquals(setOf(Row.MMS), texts.failed)
        phone.store.db.execSQL("ALTER TABLE gone RENAME TO pdu")
        phone.store.db.execSQL("ALTER TABLE sms RENAME TO gone")
        val pictures = reader.rows(0)
        assertEquals(listOf(Row.MMS), pictures.rows.map { it.kind })
        assertEquals(setOf(Row.SMS), pictures.failed)
    }

    @Test
    fun aStoreThatDoesNotListAllPartsStillGivesItsMessages() {
        phone.mms(BEN, listOf(ME), listOf(BEN), "read all the same", listOf("p.jpg" to picture(30)))
        phone.store.noListOfParts = true
        val row = reader.rows(0).rows.single()
        assertEquals("the number of parts is not known", -1, row.parts)
        assertEquals("read all the same", read(row, waits = true).item.getString("text"))
    }

    @Test
    fun theSameNumberTwiceInAGroupCountsOnce() {
        phone.mms(null, listOf(ANNA, "(555) 555-0101", BEN), listOf(ANNA, BEN), "to both")
        assertEquals(listOf(ANNA, BEN), only().others)
    }
}
