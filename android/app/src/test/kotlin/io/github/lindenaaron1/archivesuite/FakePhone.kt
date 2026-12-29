package io.github.lindenaaron1.archivesuite

import android.Manifest
import android.content.ContentProvider
import android.content.ContentValues
import android.content.pm.ProviderInfo
import android.database.Cursor
import android.database.sqlite.SQLiteDatabase
import android.net.Uri
import androidx.test.core.app.ApplicationProvider
import org.robolectric.Robolectric
import org.robolectric.Shadows.shadowOf
import org.robolectric.shadows.ShadowContentResolver
import java.io.ByteArrayInputStream
import java.io.FileNotFoundException
import javax.crypto.spec.SecretKeySpec

/**
 * The message store of a phone, with the tables and columns of Android's own. The app reads it through the same addresses as
 * on a phone. It refuses every change that comes that way, so a test fails if the app ever tries one.
 */
class FakeStore : ContentProvider() {
    val db: SQLiteDatabase = SQLiteDatabase.create(null).apply {
        execSQL("CREATE TABLE sms (_id INTEGER PRIMARY KEY, thread_id INTEGER, address TEXT, person INTEGER, date INTEGER, date_sent INTEGER DEFAULT 0, protocol INTEGER, read INTEGER DEFAULT 0, status INTEGER DEFAULT -1, type INTEGER, subject TEXT, body TEXT, service_center TEXT, sub_id INTEGER DEFAULT 1, seen INTEGER DEFAULT 0)")
        execSQL("CREATE TABLE pdu (_id INTEGER PRIMARY KEY, thread_id INTEGER, date INTEGER, date_sent INTEGER DEFAULT 0, msg_box INTEGER, m_id TEXT, sub TEXT, sub_cs INTEGER, ct_t TEXT, m_type INTEGER, tr_id TEXT, sub_id INTEGER DEFAULT 1)")
        execSQL("CREATE TABLE addr (_id INTEGER PRIMARY KEY, msg_id INTEGER, address TEXT, type INTEGER, charset INTEGER DEFAULT 106)")
        execSQL("CREATE TABLE part (_id INTEGER PRIMARY KEY, mid INTEGER, seq INTEGER DEFAULT 0, ct TEXT, name TEXT, cl TEXT, fn TEXT, _data TEXT, text TEXT)")
        execSQL("CREATE TABLE threads (_id INTEGER PRIMARY KEY, date INTEGER, recipient_ids TEXT)")
        execSQL("CREATE TABLE canonical (_id INTEGER PRIMARY KEY, address TEXT)")
    }
    var asked = 0

    /** Some phones give the parts of one message only, and never the list of all parts. */
    var noListOfParts = false

    override fun onCreate() = true
    override fun getType(uri: Uri): String? = null
    override fun insert(uri: Uri, values: ContentValues?): Uri = throw AssertionError("The app tried to add something to the message store.")
    override fun update(uri: Uri, values: ContentValues?, where: String?, args: Array<String>?): Int = throw AssertionError("The app tried to change the message store.")
    override fun delete(uri: Uri, where: String?, args: Array<String>?): Int = throw AssertionError("The app tried to delete from the message store.")

    override fun query(uri: Uri, columns: Array<String>?, where: String?, args: Array<String>?, order: String?): Cursor {
        asked += 1
        val path = uri.pathSegments
        val (table, extra) = when {
            uri.authority == "sms" && path.isEmpty() -> "sms" to null
            uri.authority == "mms" && path.isEmpty() -> "pdu" to null
            uri.authority == "mms" && path == listOf("part") -> if (noListOfParts) throw IllegalArgumentException("There is no $uri") else "part" to null
            uri.authority == "mms" && path.getOrNull(1) == "addr" -> "addr" to "msg_id = ${path[0].toLong()}"
            uri.authority == "mms" && path.getOrNull(1) == "part" -> "part" to "mid = ${path[0].toLong()}"
            uri.authority == "mms-sms" && path == listOf("conversations") && uri.getQueryParameter("simple") == "true" -> "threads" to null
            uri.authority == "mms-sms" && path == listOf("canonical-addresses") -> "canonical" to null
            else -> throw IllegalArgumentException("There is no $uri")
        }
        val all = listOfNotNull(extra, where?.let { "($it)" }).joinToString(" AND ").ifEmpty { null }
        return db.query(table, columns, all, args, null, null, order)
    }
}

/** A phone with messages, and the app on it. */
class FakePhone {
    val app: App = ApplicationProvider.getApplicationContext()
    val store = FakeStore()
    var time = 1_772_452_800_000L // 2026-03-02T12:00:00Z
    private var thread = 0L

    /** Android's key store is not there outside a phone, so the tests have a key of their own. */
    val box: () -> Box = { Box(SecretKeySpec(ByteArray(32) { 7 }, "AES")) }

    init {
        store.attachInfo(app, ProviderInfo().apply { authority = "sms;mms;mms-sms" })
        listOf("sms", "mms", "mms-sms").forEach { ShadowContentResolver.registerProviderInternal(it, store) }
        app.makeBox = box
        app.clock = { time }
        // Most tests write a whole message at once and read it in the same moment. The tests of that wait set it themselves.
        app.settle = 0
        allow(Manifest.permission.READ_SMS, Manifest.permission.RECEIVE_SMS, Manifest.permission.RECEIVE_MMS)
    }

    fun allow(vararg rights: String) = shadowOf(app).grantPermissions(*rights)
    fun forbid(vararg rights: String) = shadowOf(app).denyPermissions(*rights)

    private fun add(table: String, vararg values: Pair<String, Any?>): Long = store.db.insertOrThrow(table, null, ContentValues().apply {
        for ((k, v) in values) when (v) {
            null -> putNull(k)
            is Int -> put(k, v)
            is Long -> put(k, v)
            else -> put(k, v.toString())
        }
    })

    fun talk(vararg people: String): Long {
        val ids = people.map { p -> store.db.rawQuery("SELECT _id FROM canonical WHERE address = ?", arrayOf(p)).use { if (it.moveToFirst()) it.getLong(0) else add("canonical", "address" to p) } }
        val key = ids.sorted().joinToString(" ")
        store.db.rawQuery("SELECT _id FROM threads WHERE recipient_ids = ?", arrayOf(key)).use { if (it.moveToFirst()) return it.getLong(0) }
        return add("threads", "recipient_ids" to key, "date" to time + thread++)
    }

    /** `ago`: minutes. `sim`: the number that the phone gave the SIM card. */
    fun sms(address: String?, text: String, sent: Boolean = false, ago: Long = 0, type: Int = if (sent) 2 else 1, sim: Int = 1): Long =
        add("sms", "address" to address, "body" to text, "type" to type, "date" to time - ago * 60_000, "date_sent" to if (sent) 0L else time - ago * 60_000 - 2000, "thread_id" to address?.let { talk(it) }, "sub_id" to sim)

    fun mms(from: String?, to: List<String>, talk: List<String>, text: String? = null, pictures: List<Pair<String, ByteArray?>> = emptyList(), subject: String? = null, ago: Long = 0, type: Int = if (from == null) 128 else 132): Long {
        val id = add("pdu", "thread_id" to talk(*talk.toTypedArray()), "date" to (time - ago * 60_000) / 1000, "date_sent" to if (from == null) 0L else (time - ago * 60_000) / 1000 - 3, "msg_box" to if (from == null) 2 else 1, "m_type" to type, "sub" to subject?.let { String(it.toByteArray(), Charsets.ISO_8859_1) }, "sub_cs" to 106, "ct_t" to "application/vnd.wap.multipart.related")
        add("addr", "msg_id" to id, "address" to (from ?: "insert-address-token"), "type" to 137)
        to.forEach { add("addr", "msg_id" to id, "address" to it, "type" to 151) }
        add("part", "mid" to id, "seq" to -1, "ct" to "application/smil", "cl" to "smil.xml", "text" to "<smil><body/></smil>")
        if (text != null) add("part", "mid" to id, "ct" to "text/plain", "cl" to "text_0.txt", "text" to text)
        for ((name, bytes) in pictures) {
            val part = add("part", "mid" to id, "ct" to "image/jpeg", "cl" to name, "_data" to "/made/up/$name")
            shadowOf(app.contentResolver).registerInputStreamSupplier(Uri.parse("content://mms/part/$part")) { if (bytes == null) throw FileNotFoundException("gone") else ByteArrayInputStream(bytes) }
        }
        return id
    }

    /** Connected and with the first steps done, as if a person had been through them. */
    fun connect(archive: FakeArchive, started: Boolean = true) {
        app.parts.engine.connect(archive.link)
        if (started) app.parts.state.startedAt = time
    }

    /** The phone is switched off and on: nothing in memory stays. */
    fun restart() {
        app.parts.store.close()
        App::class.java.getDeclaredField("made").apply { isAccessible = true }.set(app, null)
    }

    fun pass(minutes: Long) {
        time += minutes * 60_000
    }
}

fun picture(size: Int, seed: Int = 1) = ByteArray(size) { ((it * 31 + seed * 7) % 251).toByte() }
