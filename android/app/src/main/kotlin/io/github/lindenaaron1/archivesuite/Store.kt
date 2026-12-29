package io.github.lindenaaron1.archivesuite

import android.content.ContentValues
import android.content.Context
import android.database.Cursor
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.InputStream
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean

/** A file of a waiting message. It lies locked in the app's own folder. */
data class WaitingFile(val path: String, val name: String, val type: String, val sha256: String, val size: Long)

/** A message that waits until the archive has it. `others`: everybody but the owner of the phone. `kind` and `row`: where it stands in the phone's store. */
data class Waiting(val id: String, val item: JSONObject, val others: List<String>, val files: List<WaitingFile>, val date: Long, val kind: Int, val row: Long)

/** What the app wrote down of a row of the phone's store when it dealt with it. */
class Seen(val date: Long, val parts: Int)

/** A row that the phone had not finished writing. `first`: when the app saw it first. */
class Unfinished(val mark: String, val date: Long, val first: Long)

/** A message the archive refused. Only its place in the phone's store is kept. `due`: from this time on it is read and sent once more. */
class RefusedRow(val mark: String, val due: Long)

/** Everything the app remembers between two runs, apart from settings: what waits, what was read already, and left-out numbers. */
class Store(context: Context, private val box: Box, name: String? = "archive.db") : SQLiteOpenHelper(context, name, null, 4) {
    private val folder = File(context.filesDir, "waiting").apply { mkdirs() }
    private val mended = AtomicBoolean()

    init {
        setWriteAheadLoggingEnabled(true)
    }

    /** The phone's key store did not give the key: nothing here can be read or written at the moment. */
    val closed get() = box.closed

    override fun onCreate(db: SQLiteDatabase) {
        db.execSQL("CREATE TABLE waiting (id TEXT PRIMARY KEY, date INTEGER NOT NULL, turn INTEGER NOT NULL, tries INTEGER NOT NULL DEFAULT 0, size INTEGER NOT NULL, kind INTEGER NOT NULL, row INTEGER NOT NULL, body BLOB NOT NULL)")
        db.execSQL("CREATE INDEX waiting_order ON waiting (turn DESC, date)")
        db.execSQL(WAITING_ROW)
        // The message store gives numbers anew when messages were deleted, so the time belongs to the name of a row.
        db.execSQL("CREATE TABLE seen (kind INTEGER NOT NULL, row INTEGER NOT NULL, date INTEGER NOT NULL, parts INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (kind, row)) WITHOUT ROWID")
        db.execSQL("CREATE INDEX seen_date ON seen (date)")
        // Rows that the phone had not finished writing, and when the app saw each of them first.
        db.execSQL("CREATE TABLE unfinished (kind INTEGER NOT NULL, row INTEGER NOT NULL, date INTEGER NOT NULL, first INTEGER NOT NULL, PRIMARY KEY (kind, row)) WITHOUT ROWID")
        // Messages the archive refused: where they stand in the phone's store, the archive's own sentence, how often, and when to
        // try again. The messages themselves are not kept, or one that is refused again and again would fill the phone.
        db.execSQL("CREATE TABLE refused (kind INTEGER NOT NULL, row INTEGER NOT NULL, date INTEGER NOT NULL, why TEXT NOT NULL, tries INTEGER NOT NULL, due INTEGER NOT NULL, PRIMARY KEY (kind, row)) WITHOUT ROWID")
        // Locked like the messages: these are the numbers a person wants to keep to themselves.
        db.execSQL("CREATE TABLE left_out (id TEXT PRIMARY KEY, body BLOB NOT NULL)")
    }

    override fun onUpgrade(db: SQLiteDatabase, from: Int, to: Int) {
        // Version 3 lacks nothing but this.
        if (from == 3) return db.execSQL(WAITING_ROW)
        // Starting anew loses nothing: the messages are in the phone's store, and the archive knows the ones it has and the
        // numbers that are left out.
        TABLES.forEach { db.execSQL("DROP TABLE IF EXISTS $it") }
        onCreate(db)
    }

    /** An older app over the file of a newer one starts anew too, whatever tables that one had. */
    override fun onDowngrade(db: SQLiteDatabase, from: Int, to: Int) {
        val all = db.rawQuery("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> 'android_metadata'", null)
            .use { c -> buildList { while (c.moveToNext()) add(c.getString(0)) } }
        all.forEach { db.execSQL("DROP TABLE \"$it\"") }
        onCreate(db)
    }

    private inline fun <T> together(f: (SQLiteDatabase) -> T): T {
        val db = writableDatabase
        db.beginTransaction()
        try {
            return f(db).also { db.setTransactionSuccessful() }
        } finally {
            db.endTransaction()
        }
    }

    private fun <T> list(sql: String, args: Array<String> = emptyArray(), row: (Cursor) -> T): List<T> =
        readableDatabase.rawQuery(sql, args).use { c -> buildList { while (c.moveToNext()) add(row(c)) } }

    // --- Messages that were read already ---

    /** Rows of the message store that were dealt with, by the number of the row. */
    fun seen(kind: Int, since: Long): Map<Long, Seen> = HashMap<Long, Seen>().apply {
        readableDatabase.rawQuery("SELECT row, date, parts FROM seen WHERE kind = ? AND date >= ?", arrayOf("$kind", "$since")).use { c -> while (c.moveToNext()) put(c.getLong(0), Seen(c.getLong(1), c.getInt(2))) }
    }

    private fun see(db: SQLiteDatabase, row: Row) {
        db.execSQL("INSERT OR REPLACE INTO seen (kind, row, date, parts) VALUES (?, ?, ?, ?)", arrayOf<Any>(row.kind, row.id, row.date, row.parts))
        db.execSQL("DELETE FROM unfinished WHERE kind = ? AND row = ?", arrayOf<Any>(row.kind, row.id))
    }

    /** Nothing more is to be done with this row, also if the archive refused it once. */
    fun see(row: Row) = together {
        see(it, row)
        it.execSQL("DELETE FROM refused WHERE kind = ? AND row = ?", arrayOf<Any>(row.kind, row.id))
    }

    /** For another archive: everything is read again. */
    fun forgetSeen() = together { db ->
        db.delete("seen", null, null)
        db.delete("unfinished", null, null)
        db.delete("refused", null, null)
    }

    fun unfinished(): List<Unfinished> = list("SELECT kind, row, date, first FROM unfinished") { Unfinished(Row(it.getInt(0), it.getLong(1), it.getLong(2), false).mark, it.getLong(2), it.getLong(3)) }

    fun unfinished(row: Row, first: Long) {
        writableDatabase.execSQL("INSERT OR REPLACE INTO unfinished (kind, row, date, first) VALUES (?, ?, ?, ?)", arrayOf<Any>(row.kind, row.id, row.date, first))
    }

    /** Rows that were never finished and are gone from the phone by now. */
    fun forgetUnfinished(before: Long, after: Long) {
        writableDatabase.execSQL("DELETE FROM unfinished WHERE first < ? OR first > ?", arrayOf<Any>(before, after))
    }

    // --- The queue ---

    /** A new place for a file, locked while it is written. */
    fun keepFile(name: String, type: String, from: InputStream): WaitingFile {
        val path = UUID.randomUUID().toString()
        val file = File(folder, path)
        try {
            val w = box.lockFile(from, file, path)
            return WaitingFile(path, name, type, w.sha256, w.size)
        } catch (e: Exception) {
            file.delete()
            throw e
        }
    }

    fun dropFiles(files: List<WaitingFile>) = files.forEach { File(folder, it.path).delete() }

    /** `Damaged` if the file can't be read any more. */
    fun openFile(f: WaitingFile, take: (ByteArray) -> Unit) = box.openFile(File(folder, f.path), f.path, take)

    /** Puts a message in the queue and marks its row as read, both or neither. `turn`: `NEW`, `OLDER` or `AGAIN`. */
    fun add(row: Row, found: Found, turn: Int) {
        val o = JSONObject().put("item", found.item).put("others", JSONArray(found.others)).put("files", JSONArray(found.files.map { JSONObject().put("path", it.path).put("name", it.name).put("type", it.type).put("sha256", it.sha256).put("size", it.size) }))
        val body = box.lock(o.toString().toByteArray(Charsets.UTF_8), found.id)
        val old = together { db ->
            val before = opened(raw("SELECT $COLUMNS FROM waiting WHERE id = ?", arrayOf(found.id)))
            db.insertWithOnConflict(
                "waiting", null,
                ContentValues().apply {
                    put("id", found.id)
                    put("date", row.date)
                    put("turn", turn)
                    put("size", found.files.sumOf { it.size })
                    put("kind", row.kind)
                    put("row", row.id)
                    put("body", body)
                },
                SQLiteDatabase.CONFLICT_REPLACE,
            )
            see(db, row)
            // Another row with the very same message: what the archive answers now counts for both.
            for (o in before) if (o.kind != row.kind || o.row != row.id) db.delete("refused", "kind = ? AND row = ?", arrayOf("${o.kind}", "${o.row}"))
            before
        }
        old.forEach { dropFiles(it.files) }
    }

    /** A row of the queue as it lies on the disk. `body` is null for a large one: it is fetched in pieces. */
    private class Raw(val id: String, val body: ByteArray?, val size: Int, val date: Long, val kind: Int, val row: Long)

    private fun raw(sql: String, args: Array<String> = emptyArray()): List<Raw> =
        list(sql, args) { Raw(it.getString(0), if (it.isNull(1)) null else it.getBlob(1), it.getInt(2), it.getLong(3), it.getInt(4), it.getLong(5)) }

    /**
     * Android gives a row of a database only if it is smaller than about 2 MB. A message with a very long text is larger,
     * so its body is read piece by piece. Fewer bytes than `size` come back if the row went away in the meantime.
     */
    private fun large(id: String, size: Int): ByteArray {
        val out = ByteArrayOutputStream(size)
        while (out.size() < size) {
            val piece = list("SELECT substr(body, ${out.size() + 1}, $PIECE) FROM waiting WHERE id = ?", arrayOf(id)) { if (it.isNull(0)) null else it.getBlob(0) }.firstOrNull()
            if (piece == null || piece.isEmpty()) break
            out.write(piece)
        }
        return out.toByteArray()
    }

    private fun waiting(r: Raw): Waiting {
        val o = JSONObject(String(box.open(r.body ?: large(r.id, r.size), r.id), Charsets.UTF_8))
        val files = o.getJSONArray("files").objects().map { WaitingFile(it.getString("path"), it.getString("name"), it.getString("type"), it.getString("sha256"), it.getLong("size")) }
        return Waiting(r.id, o.getJSONObject("item"), o.getJSONArray("others").strings(), files, r.date, r.kind, r.row)
    }

    /**
     * Opens what waits. A row that can't be opened any more (a wrong byte after a power cut) is taken out, and its message
     * counts as not read: so it comes out of the phone's store again and doesn't stand in the way of the others.
     */
    private fun opened(rows: List<Raw>): List<Waiting> = rows.mapNotNull { r ->
        try {
            waiting(r)
        } catch (_: Damaged) {
            forget(r.id, r.kind, r.row)
            null
        } catch (_: JSONException) {
            forget(r.id, r.kind, r.row)
            null
        }
    }

    private fun forget(id: String, kind: Int, row: Long) {
        together { db ->
            db.delete("waiting", "id = ?", arrayOf(id))
            db.delete("seen", "kind = ? AND row = ?", arrayOf("$kind", "$row"))
        }
        mended.set(true)
    }

    /** A waiting message with a file that can't be read any more: out of the queue, to be read again from the phone. */
    fun drop(w: Waiting) {
        forget(w.id, w.kind, w.row)
        dropFiles(w.files)
    }

    /** True once after something damaged was taken out: all messages of the phone are to be compared again. */
    fun wasMended(): Boolean = mended.getAndSet(false)

    /** The next messages to send: new ones first, then older ones, the newest first, and last the ones that were refused before. */
    fun next(most: Int): List<Waiting> {
        while (true) {
            val rows = raw("SELECT $COLUMNS FROM waiting ORDER BY turn DESC, CASE turn WHEN $NEW THEN date ELSE -date END LIMIT $most")
            val open = opened(rows)
            // Rows that were damaged are gone now, and others may stand behind them.
            if (open.isNotEmpty() || rows.isEmpty()) return open
        }
    }

    /** Everything that is not in the archive yet: what waits to be sent, and what the archive refused. */
    fun count(): Int = waiting() + refused()

    /** What waits to be sent, and how much room it takes. */
    fun waiting(): Int = list("SELECT count(*) FROM waiting") { it.getInt(0) }.first()
    fun bytes(): Long = list("SELECT coalesce(sum(size + length(body)), 0) FROM waiting") { it.getLong(0) }.first()

    /** Done with: the archive has it, or it stays on the phone because its number is left out. */
    fun remove(w: Waiting) {
        together { db ->
            db.delete("waiting", "id = ?", arrayOf(w.id))
            db.delete("refused", "kind = ? AND row = ?", arrayOf("${w.kind}", "${w.row}"))
        }
        dropFiles(w.files)
    }

    // --- What the archive refused ---

    /** Messages the archive refused, without the ones that wait to be sent once more at this moment. */
    fun refused(): Int = list("SELECT count(*) FROM refused WHERE $NOT_WAITING") { it.getInt(0) }.first()

    /** The archive's own sentences, the most frequent first. */
    fun reasons(most: Int): List<String> = list("SELECT why, count(*) FROM refused WHERE $NOT_WAITING AND why != '' GROUP BY why ORDER BY count(*) DESC, why LIMIT $most") { it.getString(0) }

    /** The same ones, with the time of their next try. */
    fun refusedRows(): List<RefusedRow> = list("SELECT kind, row, date, due FROM refused WHERE $NOT_WAITING") { RefusedRow(Row(it.getInt(0), it.getLong(1), it.getLong(2), false).mark, it.getLong(3)) }

    /**
     * The archive doesn't want this one as it is. It leaves the queue with its files, and its row counts as not read: when it
     * is `due`, it comes out of the phone's store once more. `due` gets how often it was refused, this time included.
     */
    fun refuse(w: Waiting, why: String, due: (Int) -> Long) {
        together { db ->
            val before = db.rawQuery("SELECT tries FROM refused WHERE kind = ? AND row = ? AND date = ?", arrayOf("${w.kind}", "${w.row}", "${w.date}")).use { if (it.moveToFirst()) it.getInt(0) else 0 }
            db.delete("waiting", "id = ?", arrayOf(w.id))
            db.delete("seen", "kind = ? AND row = ?", arrayOf("${w.kind}", "${w.row}"))
            db.execSQL("INSERT OR REPLACE INTO refused (kind, row, date, why, tries, due) VALUES (?, ?, ?, ?, ?, ?)", arrayOf<Any>(w.kind, w.row, w.date, why.take(200), before + 1, due(before + 1)))
        }
        dropFiles(w.files)
    }

    /** The next look reads them again. `onceOnly`: only the ones that were refused a single time. */
    fun tryRefusedAgain(onceOnly: Boolean = false) {
        writableDatabase.execSQL("UPDATE refused SET due = 0" + if (onceOnly) " WHERE tries = 1" else "")
    }

    /** Forgets the ones that are gone from the phone. `there`: all rows of the kinds whose list the phone gave. */
    fun forgetRefused(there: Set<String>, kinds: Set<Int>) {
        val gone = list("SELECT kind, row, date FROM refused") { Row(it.getInt(0), it.getLong(1), it.getLong(2), false) }.filter { it.kind in kinds && it.mark !in there }
        if (gone.isNotEmpty()) together { db -> gone.forEach { db.delete("refused", "kind = ? AND row = ?", arrayOf("${it.kind}", "${it.id}")) } }
    }

    /** One more time that a file of this message did not arrive whole. Gives the number of times. */
    fun tried(w: Waiting): Int {
        writableDatabase.execSQL("UPDATE waiting SET tries = tries + 1 WHERE id = ?", arrayOf(w.id))
        return list("SELECT tries FROM waiting WHERE id = ?", arrayOf(w.id)) { it.getInt(0) }.firstOrNull() ?: 0
    }

    /** Goes through everything that waits, in small portions. */
    private fun each(f: (Waiting) -> Unit) {
        var after = ""
        while (true) {
            val rows = raw("SELECT $COLUMNS FROM waiting WHERE id > ? ORDER BY id LIMIT 50", arrayOf(after))
            opened(rows).forEach(f)
            after = rows.lastOrNull()?.id ?: return
        }
    }

    /** Takes out what belongs to numbers that are left out now. */
    fun purge(list: List<LeftOut>) {
        if (list.none { it.out }) return
        each { if (isLeftOut(it.others, it.date, list)) remove(it) }
        // Nobody knows here with whom the refused ones were. The next look finds out, and forgets the ones that are left out now.
        tryRefusedAgain()
    }

    /** Files that belong to no message, after a run that was cut off. Never while a message is being read. */
    fun tidy() {
        val used = HashSet<String>()
        each { w -> w.files.mapTo(used) { it.path } }
        folder.listFiles()?.filter { it.name !in used }?.forEach { it.delete() }
    }

    // --- Left-out numbers ---

    /**
     * The person and a run can change the list in the same moment. Every change looks at the list and writes it while it
     * holds this, so that the newer of two changes is not lost to the older one.
     */
    private val changing = Any()

    @Volatile
    private var left: List<LeftOut>? = null

    fun leftOut(): List<LeftOut> = left ?: synchronized(changing) { left ?: readLeftOut().also { left = it } }

    private fun readLeftOut(): List<LeftOut> {
        val out = ArrayList<LeftOut>()
        for ((id, body) in list("SELECT id, body FROM left_out") { it.getString(0) to it.getBlob(1) }) {
            try {
                val o = JSONObject(String(box.open(body, "left $id"), Charsets.UTF_8))
                out += LeftOut(o.getString("number"), o.word("name"), o.getBoolean("out"), o.getLong("since"), o.getLong("until"), o.getLong("changed"), o.getBoolean("told"), id)
            } catch (_: Damaged) {
                // The archive holds the list too, and gives it back with its next answer.
                writableDatabase.delete("left_out", "id = ?", arrayOf(id))
            } catch (_: JSONException) {
                writableDatabase.delete("left_out", "id = ?", arrayOf(id))
            }
        }
        return out.sortedBy { (it.name ?: it.number).lowercase() }
    }

    private fun put(l: LeftOut) {
        val id = UUID.randomUUID().toString()
        val o = JSONObject().put("number", l.number).put("out", l.out).put("since", l.since).put("until", l.until).put("changed", l.changedAt).put("told", l.told)
        if (l.name != null) o.put("name", l.name)
        val body = box.lock(o.toString().toByteArray(Charsets.UTF_8), "left $id")
        together { db ->
            // The same number in another spelling is the same entry.
            readLeftOut().filter { Numbers.same(it.number, l.number) }.forEach { db.delete("left_out", "id = ?", arrayOf(it.id)) }
            db.insertOrThrow("left_out", null, ContentValues().apply { put("id", id); put("body", body) })
        }
        left = null
    }

    private fun changed(number: String, name: String?, out: Boolean, at: Long, told: Boolean): LeftOut {
        val have = leftOut().find { Numbers.same(it.number, number) }
        return LeftOut(have?.number ?: number.trim(), name ?: have?.name, out, if (out && have?.out != true) at else have?.since ?: at, if (out) 0 else at, at, told)
    }

    /** The person chose it on the phone. */
    fun setLeftOut(number: String, name: String?, out: Boolean, at: Long) {
        synchronized(changing) { put(changed(number, name, out, at, told = false)) }
        if (out) purge(leftOut())
    }

    /** The archive knows these changes now, unless they were changed again in the meantime. */
    fun told(sent: List<LeftOut>) = synchronized(changing) {
        for (l in sent) leftOut().find { it.id == l.id && it.changedAt == l.changedAt }?.let { put(it.copy(told = true)) }
    }

    /** Takes over what was changed on the web page. What the archive doesn't know yet stays as it is on the phone. */
    fun follow(archive: List<Pair<String, Long>>, now: Long) {
        val more = synchronized(changing) {
            val mine = leftOut()
            var more = false
            for ((number, since) in archive) {
                val have = mine.find { Numbers.same(it.number, number) }
                if (have?.told == false || have?.out == true) continue
                if (have != null && since <= have.until && have.number != number) {
                    // The archive keeps the number in another spelling and still leaves it out, though it was told otherwise.
                    // It is told once more, in its own spelling.
                    put(have.copy(number = number, told = false))
                    continue
                }
                put(changed(number, null, true, since, told = true))
                more = true
            }
            for (l in mine) if (l.told && l.out && archive.none { Numbers.same(it.first, l.number) }) put(changed(l.number, l.name, false, now, told = true))
            more
        }
        if (more) purge(leftOut())
    }

    /** Forgets everything. Nothing in the archive changes. */
    fun clear() {
        synchronized(changing) {
            together { db -> TABLES.forEach { db.delete(it, null, null) } }
            left = null
        }
        mended.set(false)
        folder.listFiles()?.forEach { it.delete() }
        try {
            // What was deleted lies in the file, locked, until something else is written over it. This makes the file anew.
            writableDatabase.execSQL("VACUUM")
            writableDatabase.rawQuery("PRAGMA wal_checkpoint(TRUNCATE)", null).use { it.moveToFirst() }
        } catch (_: RuntimeException) {
            // Somebody is reading at this moment. What is left is locked and belongs to no message any more.
        }
    }

    companion object {
        /** The turns in the queue. */
        const val NEW = 2
        const val OLDER = 1
        const val AGAIN = 0

        private val TABLES = listOf("waiting", "seen", "unfinished", "refused", "left_out")

        /** Every question with NOT_WAITING looks here, once for each refused message. */
        private const val WAITING_ROW = "CREATE INDEX waiting_row ON waiting (kind, row)"
        private const val NOT_WAITING = "NOT EXISTS (SELECT 1 FROM waiting w WHERE w.kind = refused.kind AND w.row = refused.row)"

        /** A body up to this size comes with its row. A larger one is fetched in pieces of this size. */
        private const val PIECE = 500 * 1024
        private const val COLUMNS = "id, CASE WHEN length(body) <= $PIECE THEN body END, length(body), date, kind, row"
    }
}

fun JSONArray.objects(): List<JSONObject> = (0 until length()).mapNotNull(::optJSONObject)
fun JSONArray.strings(): List<String> = (0 until length()).map(::getString)
