package io.github.lindenaaron1.archivesuite

import android.content.ContentResolver
import android.database.Cursor
import android.net.Uri
import org.json.JSONArray
import org.json.JSONObject
import java.io.FileNotFoundException
import java.io.IOException
import java.io.InputStream
import java.time.Instant
import java.util.Base64

/**
 * A row of the phone's message store. `date` in ms since 1970. `parts`: how many parts a picture message has at this moment,
 * or -1 if the store doesn't tell.
 */
data class Row(val kind: Int, val id: Long, val date: Long, val sent: Boolean, val parts: Int = 0) {
    /** Names the row together with its time, because the store gives numbers anew. */
    val mark get() = "$kind $id $date"

    companion object {
        const val SMS = 1
        const val MMS = 2
    }
}

/** A message as the archive wants it. `others`: everybody but the owner of the phone. */
class Found(val id: String, val item: JSONObject, val files: List<WaitingFile>, val others: List<String>)

/** The phone hasn't finished writing this message. */
class NotReady : Exception("not ready")

/** A file of the message store can't be read at this moment. */
class Unreadable(cause: IOException) : IOException("A file of the message store can't be read.", cause)

/**
 * A file of the message store. Every fault of opening or reading it is `Unreadable`, so that it can't be taken for a fault
 * of writing the locked copy, such as a full disk.
 */
class FromPhone private constructor(private val from: InputStream) : InputStream() {
    override fun read(): Int = marked { from.read() }
    override fun read(b: ByteArray, off: Int, len: Int): Int = marked { from.read(b, off, len) }
    override fun close() {
        try {
            from.close()
        } catch (_: IOException) {
            // Everything was read by then.
        }
    }

    companion object {
        fun open(open: () -> InputStream) = FromPhone(marked(open))

        private inline fun <T> marked(f: () -> T): T = try {
            f()
        } catch (e: IOException) {
            throw Unreadable(e)
        }
    }
}

/** Reads the phone's message store. Only query and openInputStream are used here: nothing is ever written, changed or deleted. */
class Reader(
    private val resolver: ContentResolver,
    private val nameOf: (String) -> String? = { null },
    private val own: OwnNumbers = OwnNumbers.None,
) {
    /** The phone's own numbers. The message store tells them only in picture messages, so they are remembered for each SIM. */
    interface OwnNumbers {
        fun of(sim: String): String?
        /** `from`: who wrote the message that names this number. One message alone proves nothing. */
        fun learned(sim: String, number: String, from: String)

        object None : OwnNumbers {
            override fun of(sim: String): String? = null
            override fun learned(sim: String, number: String, from: String) = Unit
        }
    }

    private fun <T> read(uri: Uri, columns: Array<String>? = null, where: String? = null, args: Array<String>? = null, order: String? = null, row: (Cursor) -> T): List<T> {
        val c = resolver.query(uri, columns, where, args, order) ?: throw IllegalStateException("The message store gives no answer.")
        return c.use { buildList { while (it.moveToNext()) add(row(it)) } }
    }

    /** What the store listed. `failed`: the kinds of messages whose list it did not give. */
    class Listed(val rows: List<Row>, val failed: Set<Int>)

    /** Only the right to read is a reason to stop; any other fault of one list must not hold up the other one. */
    private fun <T> tried(f: () -> T): T? = try {
        f()
    } catch (e: SecurityException) {
        throw e
    } catch (_: RuntimeException) {
        null
    }

    /** Finished messages, received and sent, from this time on. Drafts and what is still being sent are left alone. */
    fun rows(since: Long): Listed {
        val texts = tried { read(SMS, arrayOf("_id", "date", "type"), "type IN (1, 2) AND date >= ?", arrayOf("$since")) { Row(Row.SMS, it.getLong(0), it.getLong(1), it.getInt(2) == 2) } }
        val pictures = tried {
            // The store is asked in seconds, as nearly every phone keeps this time. One that keeps ms gives all rows, and the rest is sorted out here.
            val found = read(MMS, arrayOf("_id", "date", "msg_box"), "msg_box IN (1, 2) AND m_type IN ($RECEIVED, $SENT) AND date >= ?", arrayOf("${since / 1000}")) { Triple(it.getLong(0), ms(it.getLong(1)), it.getInt(2) == 2) }.filter { it.second >= since }
            val parts = partsFrom(found.minOfOrNull { it.first })
            found.map { (id, date, sent) -> Row(Row.MMS, id, date, sent, if (parts == null) -1 else parts[id] ?: 0) }
        }
        return Listed((texts ?: emptyList()) + (pictures ?: emptyList()), setOfNotNull(Row.SMS.takeIf { texts == null }, Row.MMS.takeIf { pictures == null }))
    }

    /** How many parts each picture message has, from this row on. Null if the store doesn't give the list of all parts. */
    private fun partsFrom(first: Long?): Map<Long, Int>? {
        if (first == null) return emptyMap()
        return tried {
            val count = HashMap<Long, Int>()
            read(PARTS, arrayOf("mid"), "mid >= ?", arrayOf("$first")) { it.getLong(0) }.forEach { count[it] = (count[it] ?: 0) + 1 }
            count
        }
    }

    /** Picture messages that the phone has not downloaded, though it was told of them before this time. */
    fun notDownloaded(before: Long): Int = read(MMS, arrayOf("_id", "date"), "msg_box = 1 AND m_type = $NOTIFIED") { ms(it.getLong(1)) }.count { it < before }

    /** `waits`: the phone may still be writing this message, so one without its parts is `NotReady`. */
    fun read(row: Row, waits: Boolean, keep: (name: String, type: String, uri: Uri) -> WaitingFile): Found? = if (row.kind == Row.SMS) sms(row) else mms(row, waits, keep)

    // --- SMS ---

    private fun sms(row: Row): Found? {
        val record = read(SMS, where = "_id = ?", args = arrayOf("${row.id}"), row = ::record).firstOrNull() ?: return null
        val address = record.word("address")
        val text = record.word("body") ?: ""
        val others = listOfNotNull(address)
        val item = item(row, "sms", record, others, others, own.of(record.word("sub_id") ?: ""), record.optLong("date_sent"))
        if (text.isNotEmpty()) item.put("text", text)
        item.put("original", JSONObject().put("sms", record).toString())
        val id = "sms-" + name("sms", row, others, text)
        return Found(id, item.put("id", id), emptyList(), others)
    }

    // --- MMS ---

    private class Part(val record: JSONObject) {
        val id = record.optLong("_id")
        val type = (record.word("ct") ?: "application/octet-stream").lowercase().substringBefore(';').trim()
        val isText get() = type == "text/plain"
        val isLayout get() = type == "application/smil"
    }

    private fun mms(row: Row, waits: Boolean, keep: (String, String, Uri) -> WaitingFile): Found? {
        val record = read(MMS, where = "_id = ?", args = arrayOf("${row.id}"), row = ::record).firstOrNull() ?: return null
        val people = read(Uri.parse("content://mms/${row.id}/addr"), row = ::record)
        val parts = read(Uri.parse("content://mms/${row.id}/part"), order = "seq, _id", row = ::record).map(::Part)
        // The phone writes a picture message in several steps. A message without parts gets time to be finished.
        if (waits && (parts.isEmpty() || people.isEmpty())) throw NotReady()

        fun addresses(vararg types: Int) = people.filter { it.optInt("type") in types }.mapNotNull { it.word("address") }.filter { it != "insert-address-token" }
        val from = addresses(FROM).firstOrNull()
        val to = addresses(TO, CC, BCC).distinct()
        val thread = recipients(record.optLong("thread_id"))
        val sim = record.word("sub_id") ?: ""
        val mine = if (row.sent) null else ownNumber(from, to, thread)
        if (mine != null && from != null) own.learned(sim, mine, from)
        val account = from?.takeIf { row.sent } ?: own.of(sim) ?: mine
        // `mine` too: the talk doesn't count it as somebody else, whether it is a new number of this phone or that of a person
        // who got the message while this phone is a hidden receiver.
        fun isMine(a: String) = listOfNotNull(account, mine).any { Numbers.same(a, it) }
        val others = Numbers.once(
            when {
                // The own number can be wrong. It must never make the only receiver disappear, who may be left out.
                row.sent -> to.filterNot(::isMine).ifEmpty { to }
                // Without the own number the talk itself says who is in it.
                account == null && thread.isNotEmpty() -> thread
                // Neither is known. A message to one receiver came to the owner of the phone, so only its sender is somebody else.
                account == null && from != null && to.size <= 1 -> listOf(from)
                else -> listOfNotNull(from) + to.filterNot(::isMine)
            },
        )

        val files = ArrayList<WaitingFile>()
        val lost = ArrayList<String>()
        try {
            val texts = ArrayList<String>()
            for (p in parts) {
                if (p.isLayout) continue
                val name = fileName(p, files.size + 1)
                try {
                    if (p.isText) (p.record.word("text") ?: textOf(p))?.let { texts += it }
                    else {
                        val f = keep(name, p.type, Uri.parse("content://mms/part/${p.id}"))
                        files += f
                        // The phone makes an empty file first and fills it later.
                        if (f.size == 0L) {
                            if (waits) throw NotReady()
                            files -= f
                            unused(listOf(f))
                            lost += name
                        }
                    }
                } catch (_: FileNotFoundException) {
                    if (waits) throw NotReady()
                    lost += name
                } catch (_: Unreadable) {
                    // Any other fault of reading: the phone may still be writing the file, or the file is damaged. The
                    // message gets its time, and then goes without this file.
                    if (waits) throw NotReady()
                    lost += name
                }
            }
            val text = texts.joinToString("\n")
            val item = item(row, "mms", record, if (row.sent) others else listOfNotNull(from), others, account, ms(record.optLong("date_sent")))
            // Everybody in a group, the own number too: that is how the message names them.
            if (!row.sent) item.put("to", JSONArray(to.map(::person)))
            // The archive leaves its owner out of a group by this; without it a group could be taken for a talk with one person.
            if (account == null && others.size > 1) item.put("account", "number not known")
            subject(record)?.let { item.put("title", it) }
            if (text.isNotEmpty()) item.put("text", text)
            if (lost.isNotEmpty()) item.getJSONObject("extra").put("filesTheAppCouldNotRead", lost.joinToString(", "))
            item.put("original", JSONObject().put("mms", record).put("addresses", JSONArray(people)).put("parts", JSONArray(parts.map { it.record })).toString())
            val id = "mms-" + name("mms", row, others, (subject(record) ?: "") + "\n" + text + "\n" + files.joinToString { it.sha256 })
            return Found(id, item.put("id", id), files, others)
        } catch (e: Throwable) {
            throw e.also { unused(files) }
        }
    }

    /** Set by whoever keeps the files: takes them away again when a message could not be read to its end. */
    var unused: (List<WaitingFile>) -> Unit = {}

    /** A received message names its receivers, the owner of the phone too; the talk names everybody but the owner. */
    private fun ownNumber(from: String?, to: List<String>, thread: List<String>): String? {
        if (thread.isEmpty()) return null
        return to.filter { a -> (from == null || !Numbers.same(a, from)) && thread.none { Numbers.same(it, a) } }.singleOrNull()
    }

    /** Looks at the newest received picture messages, so that the own number is known before the first message goes out. */
    fun learnOwnNumbers(most: Int = 100) {
        fun newest(vararg columns: String) = tried { read(MMS, arrayOf(*columns), "msg_box = 1 AND m_type = $RECEIVED", order = "date DESC", row = ::record) }
        // Not every message store has the column for the SIM. Without the own number the app works too, so no fault here stops it.
        val some = (newest("_id", "thread_id", "sub_id") ?: newest("_id", "thread_id") ?: return).take(most)
        val known = HashMap<String, Boolean>()
        // The oldest first, in the order they came: the last number that two people wrote to is today's.
        for (r in some.asReversed()) {
            val sim = r.word("sub_id") ?: ""
            if (known.getOrPut(sim) { own.of(sim) != null }) continue
            tried {
                val people = read(Uri.parse("content://mms/${r.optLong("_id")}/addr"), row = ::record)
                val from = people.find { it.optInt("type") == FROM }?.word("address")
                ownNumber(from, people.filter { it.optInt("type") in listOf(TO, CC) }.mapNotNull { it.word("address") }, recipients(r.optLong("thread_id")))?.let { if (from != null) own.learned(sim, it, from) }
            }
        }
    }

    private var addresses: Map<Long, String>? = null

    private fun recipients(thread: Long): List<String> {
        if (thread <= 0) return emptyList()
        val ids = read(THREADS, arrayOf("_id", "recipient_ids"), "_id = ?", arrayOf("$thread")) { it.getString(1) }.firstOrNull()?.split(' ')?.mapNotNull { it.toLongOrNull() } ?: return emptyList()
        if (addresses?.keys?.containsAll(ids) != true) addresses = read(ADDRESSES) { it.getLong(it.getColumnIndexOrThrow("_id")) to (it.getString(it.getColumnIndexOrThrow("address")) ?: "") }.toMap()
        return ids.mapNotNull { addresses?.get(it) }.filter { it.isNotEmpty() }
    }

    /** The people of the newest talks, to choose from. */
    fun talks(most: Int): List<String> =
        Numbers.once(read(THREADS, arrayOf("_id"), order = "date DESC") { it.getLong(0) }.take(most).map(::recipients).filter { it.size == 1 }.map { it[0] })

    /** A text that lies in a file of its own. Null if the part has neither a text nor a file. An empty file is not written yet. */
    private fun textOf(p: Part): String? = try {
        val bytes = FromPhone.open { resolver.openInputStream(Uri.parse("content://mms/part/${p.id}")) ?: throw FileNotFoundException() }.use { it.readBytes() }
        if (bytes.isEmpty() && p.record.word("_data") != null) throw Unreadable(IOException("The file is empty."))
        String(bytes, Charsets.UTF_8)
    } catch (e: Unreadable) {
        if (e.cause !is FileNotFoundException || p.record.word("_data") != null) throw e
        null
    }

    private fun fileName(p: Part, n: Int): String {
        val name = listOf("fn", "name", "cl").firstNotNullOfOrNull { p.record.word(it) }?.substringAfterLast('/')?.trim()
        val ending = ENDINGS[p.type] ?: p.type.substringAfter('/').filter { it.isLetterOrDigit() }.take(8)
        return when {
            name.isNullOrEmpty() -> "file-$n.$ending"
            '.' in name -> name
            else -> "$name.$ending"
        }.take(200)
    }

    /** Subjects stand in the store as single bytes; `sub_cs` says how to read them. 106 is UTF-8. */
    private fun subject(record: JSONObject): String? {
        val s = record.word("sub") ?: return null
        val set = record.optInt("sub_cs")
        return if ((set == 106 || set == 0) && s.all { it.code < 256 }) String(s.toByteArray(Charsets.ISO_8859_1), Charsets.UTF_8).takeIf { '\uFFFD' !in it } ?: s else s
    }

    // --- Both ---

    private fun person(address: String) = JSONObject().put("address", address).apply { nameOf(address)?.let { put("name", it) } }

    private fun item(row: Row, store: String, record: JSONObject, first: List<String>, others: List<String>, account: String?, sent: Long): JSONObject {
        val o = JSONObject().put("kind", "message").put("direction", if (row.sent) "out" else "in")
        if (account != null) o.put("account", account)
        val me = account?.let { JSONObject().put("address", it) }
        if (row.sent) {
            if (me != null) o.put("from", me)
            o.put("to", JSONArray(first.map(::person)))
        } else {
            first.firstOrNull()?.let { o.put("from", person(it)) }
            o.put("to", JSONArray(listOfNotNull(me)))
        }
        // The network's own time, unless it is plainly wrong; then the time the phone wrote down.
        val time = if (!row.sent && sent > 0 && sent in row.date - DAY..row.date + 60_000) sent else row.date
        o.put("sentAt", Instant.ofEpochMilli(time).toString())
        if (others.isNotEmpty()) {
            val id = others.map(Numbers::canonical).sorted().joinToString(",")
            val names = others.map { nameOf(it) ?: it }
            o.put("conversation", JSONObject().put("id", if (id.length <= 200) id else "group-" + sha256(id.toByteArray()).take(40)).put("name", names.joinToString(", ").take(300)))
        }
        val extra = JSONObject().put("type", store.uppercase()).put("phoneTime", Instant.ofEpochMilli(row.date).toString())
        record.word("sub_id")?.let { extra.put("sim", it) }
        return o.put("extra", extra)
    }

    /**
     * The name of a message comes from what it says, when, and with whom, not from its number in the phone. So a message that
     * is read again after a new installation or on a new phone makes no second copy.
     */
    private fun name(kind: String, row: Row, others: List<String>, content: String): String =
        sha256("$kind\n${if (row.sent) "out" else "in"}\n${row.date}\n${others.map(Numbers::canonical).sorted().joinToString(",")}\n$content".toByteArray(Charsets.UTF_8)).take(40)

    /** A row with all its columns, as the store holds it. */
    private fun record(c: Cursor): JSONObject {
        val o = JSONObject()
        for (i in 0 until c.columnCount) {
            when (c.getType(i)) {
                Cursor.FIELD_TYPE_INTEGER -> o.put(c.getColumnName(i), c.getLong(i))
                Cursor.FIELD_TYPE_FLOAT -> o.put(c.getColumnName(i), c.getDouble(i))
                Cursor.FIELD_TYPE_STRING -> o.put(c.getColumnName(i), c.getString(i))
                Cursor.FIELD_TYPE_BLOB -> o.put(c.getColumnName(i), Base64.getEncoder().encodeToString(c.getBlob(i)))
            }
        }
        return o
    }

    companion object {
        val SMS: Uri = Uri.parse("content://sms")
        val MMS: Uri = Uri.parse("content://mms")
        val THREADS: Uri = Uri.parse("content://mms-sms/conversations?simple=true")
        val ADDRESSES: Uri = Uri.parse("content://mms-sms/canonical-addresses")
        private val PARTS: Uri = Uri.parse("content://mms/part")

        /** How long a picture message without its parts is given, counted from the moment the app first saw it. */
        const val PATIENCE = 10 * 60_000L
        const val DAY = 24 * 3_600_000L

        /** The store of picture messages keeps times in seconds; a number this large can only be ms (as seconds it would be the year 5138). */
        private const val MS_FROM = 100_000_000_000L

        fun ms(time: Long): Long = if (time > MS_FROM) time else time * 1000

        // Numbers of the MMS standard: kinds of messages, and kinds of addresses.
        private const val SENT = 128
        private const val NOTIFIED = 130
        private const val RECEIVED = 132
        private const val FROM = 137
        private const val TO = 151
        private const val CC = 130
        private const val BCC = 129

        private val ENDINGS = mapOf(
            "image/jpeg" to "jpg", "image/jpg" to "jpg", "image/png" to "png", "image/gif" to "gif", "image/webp" to "webp", "image/heic" to "heic", "image/heif" to "heif", "image/bmp" to "bmp", "image/vnd.wap.wbmp" to "wbmp",
            "video/3gpp" to "3gp", "video/mp4" to "mp4", "audio/amr" to "amr", "audio/mpeg" to "mp3", "audio/mp4" to "m4a", "audio/ogg" to "ogg", "audio/3gpp" to "3gp",
            "text/x-vcard" to "vcf", "text/vcard" to "vcf", "text/x-vcalendar" to "vcs", "application/pdf" to "pdf",
        )
    }
}

/** A text that is there and isn't empty. */
fun JSONObject.word(name: String): String? = if (isNull(name)) null else opt(name)?.toString()?.takeIf { it.isNotEmpty() }
