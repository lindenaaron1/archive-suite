package io.github.lindenaaron1.archivesuite

import android.net.Uri
import org.json.JSONArray
import org.json.JSONObject
import java.io.InputStream
import java.time.Instant
import java.util.Base64
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.locks.ReentrantLock

/**
 * The whole way of a message: out of the phone's store into the locked queue, from there to the archive, and out of the
 * queue only when the archive has confirmed it. Every run does what there is to do; it doesn't matter who starts it.
 */
class Engine(
    private val store: Store,
    private val state: State,
    private val reader: Reader,
    private val now: () -> Long,
    /** What the phone looks like from outside: rights, version, sentences. */
    private val phone: Phone,
    /** How long a new picture message is left alone after the first look at it, in ms. */
    private val settle: Long = SETTLE,
    /** Opens a file of the message store. */
    private val open: (Uri) -> InputStream,
) {
    init {
        reader.unused = store::dropFiles
    }

    interface Phone {
        val version: String
        val os: String
        fun mayRead(): Boolean
        /** Sentences for the owner of the archive, in the daily report. */
        fun problems(): List<String>
        /** A long run has come a step further. What the person sees can be brought up to date. */
        fun progress() = Unit
    }

    enum class Outcome { DONE, LATER, SOON, STOPPED }
    /**
     * `after`: seconds the archive asked for, or after which a new picture message can be read. `look`: such a message waits
     * though the archive can't be reached or doesn't take anything, and the phone is to be looked at after so many seconds.
     */
    data class Ran(val outcome: Outcome, val after: Long? = null, val look: Long? = null)

    /** A waiting message with a file that can't be read any more. */
    private class Broken(val item: Waiting) : Exception()

    /** The person left a number out while a file of it was going up. */
    private class NowLeftOut : Exception()

    /** The connection is being taken off the phone: nothing more is sent. */
    private class Ended : Exception()

    private val lock = ReentrantLock()
    private val gate = Any()
    private val asked = AtomicBoolean()

    /** What waits for the end of the run that is going on. While there is something, that run sends nothing more. */
    @Volatile
    private var atEnd: (() -> Unit)? = null
    private val ended get() = atEnd != null

    /** The app has made new parts in the place of these. */
    @Volatile
    private var retired = false

    /** Messages that the archive wants again later. They stay in the queue, and the rest of the run leaves them alone. */
    private val held = HashSet<String>()
    /** Messages that got the answer "later" once in this run. They are sent once more, because the archive may only have had no time. */
    private val again = HashSet<String>()
    /** Messages whose files the archive asked for in this run and has not got yet, and the ones whose files went up in this run. */
    private val wanted = HashSet<String>()
    private val uploaded = HashSet<String>()
    private var failed = false
    /** Messages in a row that the archive refused in this run, and whether there were so many that the run ends. */
    private var refusedInARow = 0
    private var refusesAll = false
    /** Messages the last look left in the phone's store because the queue was full, the ones to be tried again too. */
    private var untaken = 0
    /** Runs in a row that ended with messages the archive was still at work on. */
    private var waitingRuns = 0

    /** Runs now, or once more after the run that is going on. `stop` is asked between two steps. */
    fun run(stop: () -> Boolean = { false }): Ran {
        asked.set(true)
        val halt = { ended || stop() }
        var last = Ran(Outcome.DONE)
        while (asked.get() && !halt()) {
            if (!lock.tryLock()) return Ran(Outcome.DONE)
            try {
                asked.set(false)
                last = once(halt)
            } finally {
                leave()
            }
        }
        return last
    }

    /**
     * Ends the run that is going on as soon as that can be done, and does `then` when nothing is at work any more, before
     * anything else begins. It doesn't wait for that: a run can be in the middle of a request, and the person is not kept
     * waiting. A request that is on its way still arrives; no other one follows it.
     */
    fun end(then: () -> Unit) {
        synchronized(gate) {
            if (!lock.isHeldByCurrentThread && lock.tryLock()) {
                try {
                    then()
                } finally {
                    lock.unlock()
                }
            } else {
                val before = atEnd
                atEnd = if (before == null) then else ({ before(); then() })
            }
        }
    }

    /** New parts stand in the place of these. Whoever still holds these does nothing with them any more. */
    fun retire() {
        retired = true
    }

    /** The end of a run or of connecting. What waited for it is done here, while nothing else can begin. */
    private fun leave() {
        synchronized(gate) {
            try {
                atEnd?.let {
                    waitingRuns = 0
                    it()
                }
            } finally {
                atEnd = null
                lock.unlock()
            }
        }
    }

    /** Asked before every request and between the pieces of a file. */
    private fun alive() {
        if (ended) throw Ended()
    }

    private fun once(stop: () -> Boolean): Ran {
        if (retired) return Ran(Outcome.STOPPED)
        if (store.closed) return Ran(Outcome.LATER)
        held.clear()
        again.clear()
        wanted.clear()
        uploaded.clear()
        failed = false
        refusedInARow = 0
        refusesAll = false
        // A link that is there and can't be opened: the key of the phone is another one than the one that locked it.
        val link = state.link ?: if (state.connected) throw BoxLost() else return Ran(Outcome.STOPPED)
        if (state.startedAt == 0L) return Ran(Outcome.STOPPED)
        if (state.version != phone.version) {
            // A new version may know what the last one didn't.
            store.tryRefusedAgain()
            store.tidy()
            state.version = phone.version
            state.lookedAt = 0
            state.reportRefusedAt = 0
        }
        mend()
        // First the phone, then the network: a new message is safe in the queue even without a connection. One that is still
        // being written gets there with the next look, which every answer below asks for.
        var again = collect(stop)
        if (ended) return Ran(Outcome.STOPPED)
        phone.progress()
        // The archive said no to this phone's key. That can pass (the archive itself had a fault), so it is asked again now and then.
        if (state.refused != null && now() - state.refusedAt in 0 until ASK_AGAIN) return Ran(Outcome.STOPPED, look = again)
        val api = Api(link, now, state.offset, ::alive) { state.offset = it }
        return try {
            speak(api)
            var mends = 0
            while (!state.paused && !stop()) {
                send(api, stop)
                val mended = mend()
                if (state.paused || stop() || refusesAll) break
                if (mended) {
                    // What was damaged in the queue comes out of the phone's store again. Not for ever, if the disk itself is the fault.
                    if (++mends > 3) break
                    again = collect(stop, full = true)
                    continue
                }
                if (untaken == 0) break
                val before = untaken
                again = collect(stop, full = true)
                phone.progress()
                if (untaken >= before && queued(1).isEmpty()) break
            }
            alive()
            if (reportIsDue()) report(api)
            when {
                // The archive could not take a message, or refused so many that the fault may be its own. Again with growing pauses.
                failed || refusesAll -> Ran(Outcome.LATER, look = again)
                // The archive is at work on a message with large files: a minute is enough for most. Not for ever.
                held.isNotEmpty() -> if (++waitingRuns <= MOST_WAITS) Ran(Outcome.SOON, again) else Ran(Outcome.LATER, 300, again)
                else -> {
                    waitingRuns = 0
                    if (again == null) Ran(Outcome.DONE) else Ran(Outcome.SOON, again)
                }
            }
        } catch (_: Ended) {
            Ran(Outcome.STOPPED)
        } catch (e: Offline) {
            state.offline = true
            Ran(Outcome.LATER, e.seconds, again)
        } catch (e: Refused) {
            state.refused = e.message ?: ""
            state.refusedAt = now()
            Ran(Outcome.STOPPED, look = again)
        } catch (_: BadRequest) {
            // Only a question for the settings comes here; messages and reports have answers of their own.
            Ran(Outcome.LATER, look = again)
        }
    }

    /**
     * After something damaged was taken out of the queue: all messages of the phone are compared again, so that the one that
     * is missing now is read once more, and files without a message go.
     */
    private fun mend(): Boolean {
        if (!store.wasMended()) return false
        state.lookedAt = 0
        store.tidy()
        return true
    }

    // --- Out of the phone ---

    /** After how many seconds it is worth looking again, because a message was not finished yet. Null if all are. */
    private fun collect(stop: () -> Boolean, full: Boolean = false): Long? {
        if (!phone.mayRead()) return null
        val recent = now() - RECENT
        val unfinished = store.unfinished()
        // Restored messages and texts with codes, which Android shows hours later, have old times: so now and then all are
        // compared. Also after the clock was set back, and while an old message is not finished.
        val refused = store.refusedRows().associate { it.mark to it.due }
        val all = full || state.older > 0 || refused.values.any(::isDue) || now() - state.lookedAt > LOOK_AT_ALL || state.lookedAt > now() || unfinished.any { it.date < recent }
        if (state.lookedAt == 0L) reader.learnOwnNumbers()
        val since = if (all) 0 else recent
        val listed = reader.rows(since)
        val seen = mapOf(Row.SMS to store.seen(Row.SMS, since), Row.MMS to store.seen(Row.MMS, since))
        val open = listed.rows.filter { r ->
            // What the archive refused is not marked as read. It is left alone until its next try.
            if (refused[r.mark]?.let(::isDue) == false) return@filter false
            val s = seen.getValue(r.kind)[r.id]
            // A picture message that has more parts now than when it was read is read again. One that has fewer is not: a
            // messages app may take old pictures off the phone, and the archive has the whole message already.
            s == null || s.date != r.date || (r.parts >= 0 && s.parts >= 0 && r.parts > s.parts)
        }
        val firstSeen = unfinished.associate { it.mark to it.first }
        // The ones that were refused before come last, so that they never stand in the way of the others.
        val (onceMore, first) = open.partition { it.mark in refused }
        val (fresh, older) = first.partition { it.date >= state.startedAt }
        val leftOut = store.leftOut()
        val lastPicture = state.lastPicture
        var again: Long? = null
        var unreadable = 0
        var left = older.size
        var room = MOST_WAITING - store.waiting()
        var bytes = MOST_BYTES - store.bytes()

        fun take(row: Row, turn: Int) {
            var files = emptyList<WaitingFile>()
            // The phone writes a picture message in several steps, sometimes long after the time the message itself names.
            // So it gets its time from the moment the app first saw it unfinished. If the clock was set back since, from now on.
            val seenAt = firstSeen[row.mark]?.takeIf { it <= now() }
            try {
                // Some apps write the message first, then its pictures piece by piece, then the people. Read in that moment, it
                // would lack something for good and look whole. So a message that is new on the phone is left alone for a while.
                val isNew = turn != Store.AGAIN && (row.date >= state.startedAt || row.id > lastPicture)
                if (row.kind == Row.MMS && (isNew || row.mark in firstSeen) && now() - (seenAt ?: now()) in 0 until settle) {
                    if (seenAt == null) store.unfinished(row, now())
                    again = settle / 1000
                    return
                }
                val waits = seenAt == null || now() - seenAt in 0 until Reader.PATIENCE
                val found = reader.read(row, waits) { name, type, uri -> FromPhone.open { open(uri) }.use { store.keepFile(name, type, it) } } ?: return
                files = found.files
                if (isLeftOut(found.others, row.date, leftOut)) {
                    store.see(row)
                    return
                }
                store.add(row, found, turn)
                files = emptyList()
                room -= 1
                bytes -= found.files.sumOf { it.size }
            } catch (_: NotReady) {
                again = again ?: LOOK_AGAIN
                if (seenAt == null) store.unfinished(row, now())
            } catch (e: SecurityException) {
                throw e
            } catch (e: BoxBusy) {
                throw e
            } catch (_: Exception) {
                // One message that can't be read or kept must not hold up the others. It is counted, told, and tried again.
                unreadable += 1
            } finally {
                // Files of a message that did not get into the queue would lie there for ever.
                store.dropFiles(files)
            }
        }
        for (row in fresh.sortedBy { it.date }) {
            if (stop()) return again
            take(row, Store.NEW)
        }
        // Older messages go through the queue in small portions, so that the phone's memory doesn't hold everything twice.
        for (row in older.sortedByDescending { it.date }) {
            if (stop() || room <= 0 || bytes <= 0) break
            take(row, Store.OLDER)
            left -= 1
        }
        untaken = left + onceMore.size
        for (row in onceMore.sortedByDescending { it.date }) {
            if (stop() || room <= 0 || bytes <= 0) break
            take(row, Store.AGAIN)
            untaken -= 1
        }
        if (all) {
            state.older = left
            state.lookedAt = now()
            state.unreadable = unreadable
            if (Row.MMS !in listed.failed) state.lastPicture = listed.rows.filter { it.kind == Row.MMS }.maxOfOrNull { it.id } ?: 0
            try {
                state.notDownloaded = reader.notDownloaded(now() - Reader.DAY)
            } catch (e: SecurityException) {
                throw e
            } catch (_: RuntimeException) {
                // Only a number for the person; the list of picture messages itself is told as missing below.
            }
            store.forgetUnfinished(now() - Reader.DAY, now())
            store.forgetRefused(listed.rows.mapTo(HashSet()) { it.mark }, setOf(Row.SMS, Row.MMS) - listed.failed)
        } else if (unreadable > state.unreadable) {
            // A short look sees the newest messages only: it can find more that can't be read, never fewer.
            state.unreadable = unreadable
        }
        if (state.notListed != listed.failed) state.notListed = listed.failed
        return again
    }

    /** Also after the clock was set back, when the time for the next try would lie too far ahead. */
    private fun isDue(due: Long) = now() !in due - AGAIN.last() until due

    // --- To the archive ---

    private fun reportIsDue(): Boolean {
        // An archive that can't read the report is not asked with every run.
        if (state.reportRefusedAt != 0L && now() - state.reportRefusedAt in 0 until REPORT_AGAIN) return false
        val hours = minOf(state.reportHours, 12)
        return now() - state.reportedAt >= hours * 3_600_000L || state.reportedAt > now() || phone.problems().joinToString("\n") != state.reportedProblems || store.leftOut().any { !it.told }
    }

    /** Hears the archive before anything is sent: left-out numbers and a pause count from their first minute. */
    private fun speak(api: Api) {
        if (reportIsDue()) {
            if (!report(api)) follow(api.settings())
        } else if (store.waiting() > 0 || state.paused || state.offline || state.refused != null || now() - state.answeredAt > 3_600_000L) {
            follow(api.settings())
        }
    }

    /** False if the archive can't read the report. Messages go on all the same, and the report is tried again later. */
    private fun report(api: Api): Boolean {
        val changes = store.leftOut().filter { !it.told }
        val problems = phone.problems()
        val o = JSONObject()
            .put("version", phone.version)
            .put("os", phone.os)
            .put("waiting", store.count() + state.older)
            .put("problems", JSONArray(problems))
            // A name from the contacts goes along only if the person wants names in the archive.
            .put("leftOut", JSONArray(changes.map { l -> JSONObject().put("number", l.number).put("out", l.out).put("at", Instant.ofEpochMilli(l.changedAt).toString()).apply { if (state.names) l.name?.let { put("name", it) } } }))
        if (state.copiedAt > 0) o.put("lastItemAt", Instant.ofEpochMilli(state.copiedAt).toString())
        val settings = try {
            api.report(o)
        } catch (_: BadRequest) {
            state.reportRefusedAt = now()
            return false
        }
        store.told(changes)
        state.reportedAt = now()
        state.reportRefusedAt = 0
        state.reportedProblems = problems.joinToString("\n")
        follow(settings)
        return true
    }

    private fun follow(s: ArchiveSettings) {
        state.offline = false
        if (state.refused != null) state.refused = null
        state.answeredAt = now()
        state.paused = s.paused
        state.reportHours = s.reportHours
        store.follow(s.leftOut, now())
    }

    private fun send(api: Api, stop: () -> Boolean) {
        var most = MOST_IN_ONE
        var reports = true
        while (!stop() && !state.paused && !refusesAll) {
            // A number that was left out a moment ago must be known to the archive first.
            if (reports && store.leftOut().any { !it.told }) reports = report(api)
            // Left out while this run was going on: such a message goes nowhere.
            val left = store.leftOut()
            val (out, rest) = queued(most).partition { isLeftOut(it.others, it.date, left) }
            out.forEach(store::remove)
            val batch = fitting(rest)
            if (batch.isEmpty()) if (out.isEmpty()) return else continue
            val answer = try {
                // The archive is asked first, in every run anew. A file goes up only after the archive said in this run that it
                // misses it: what the archive knows already costs no upload, also after an answer that got lost on its way.
                val up = batch.filter { it.id in wanted }
                upload(api, up)
                for (w in up) {
                    wanted -= w.id
                    uploaded += w.id
                }
                val request = JSONArray(batch.map(::whole))
                // A large file can take minutes to go up. The person may have left the number out in the meantime.
                val leftNow = store.leftOut()
                if (batch.any { isLeftOut(it.others, it.date, leftNow) }) continue
                // It was read: the next request may be larger again.
                api.items(request).also { most = minOf(most * 2, MOST_IN_ONE) }
            } catch (_: NowLeftOut) {
                continue
            } catch (e: Broken) {
                store.drop(e.item)
                continue
            } catch (e: BadRequest) {
                // One of them is the reason. They go one by one until the archive takes one: if it can't read anything at all, each
                // message goes up only once more.
                if (batch.size == 1) refuse(batch[0], e.message ?: "")
                most = 1
                continue
            }
            val results = answer.first
            var copied = 0
            var moved = false
            batch.forEachIndexed { i, w ->
                val r = results.getOrNull(i)?.takeIf { it.id == w.id } ?: results.find { it.id == w.id }
                when (r?.result) {
                    "stored", "known" -> { store.remove(w); refusedInARow = 0; copied += 1; moved = true }
                    "left-out" -> { store.remove(w); moved = true }
                    "files-missing" -> when {
                        // The usual way of a file that the archive doesn't have yet: it goes up before the next request.
                        w.id !in uploaded -> { wanted += w.id; moved = true }
                        // Its files went up in several runs and never arrived whole. The message is set aside, and the others go on.
                        store.tried(w) >= MOST_TRIES -> { refuse(w, "A file of this message did not arrive whole."); moved = true }
                        // The files went up in this run and did not arrive whole. The next run sends them again; the others go on.
                        else -> {
                            held += w.id
                            failed = true
                            moved = true
                        }
                    }
                    "refused" -> { refuse(w, r.message ?: ""); moved = true }
                    // The archive is at work on it, or it had no time left in this request. Nothing is wrong.
                    "later" -> {
                        if (!again.add(w.id)) held += w.id
                        moved = true
                    }
                    // The archive could not take this one now. It is kept, and the others go on.
                    "failed" -> {
                        held += w.id
                        failed = true
                        moved = true
                    }
                }
            }
            if (copied > 0) {
                state.copied += copied
                state.copiedAt = now()
            }
            follow(answer.second)
            // An answer that says nothing about any of them would go round for ever.
            if (!moved) throw Offline("The archive's answer has the wrong form.")
        }
    }

    /**
     * The archive doesn't take this message. It is tried again, with growing pauses: the fault can lie in the message, but the
     * archive can also have one that is repaired an hour later. An archive that refuses one message after the other is not sent
     * the whole history of the phone: the run ends. The next one goes on with the others and then tries these once more.
     */
    private fun refuse(w: Waiting, why: String) {
        store.refuse(w, why) { tries -> now() + AGAIN[minOf(tries, AGAIN.size) - 1] }
        refusedInARow += 1
        if (refusedInARow >= MOST_REFUSED && !refusesAll) {
            refusesAll = true
            store.tryRefusedAgain(onceOnly = true)
        }
    }

    /** What waits to be sent in this run. */
    private fun queued(most: Int): List<Waiting> = if (held.isEmpty()) store.next(most) else store.next(most + held.size).filter { it.id !in held }.take(most)

    private fun sizeOf(w: Waiting) = w.files.sumOf { it.size }

    /** True if the request only names the files of this message: they are large, or the archive asked for them on their own. */
    private fun goesUp(w: Waiting) = w.id in wanted || w.id in uploaded || sizeOf(w) > INLINE

    /** As many as fit in one request. */
    private fun fitting(list: List<Waiting>): List<Waiting> {
        var size = 0L
        return list.takeWhile { w ->
            size += w.item.toString().length + (if (goesUp(w)) 500L * w.files.size else sizeOf(w) * 4 / 3)
            size <= MOST_REQUEST || w === list.first()
        }
    }

    private fun upload(api: Api, list: List<Waiting>) {
        val owner = HashMap<String, Waiting>()
        val files = list.flatMap { w -> w.files.onEach { owner.putIfAbsent(it.sha256, w) } }.distinctBy { it.sha256 }
        for (part in files.chunked(20)) {
            val places = api.files(part)
            for (f in part) {
                val place = places.find { it.sha256 == f.sha256 } ?: throw Offline("The archive's answer has the wrong form.")
                if (place.have) continue
                try {
                    // A large file can take minutes. It is given up between two pieces when the connection is taken off the phone,
                    // or when the person leaves the number out.
                    val of = owner.getValue(f.sha256)
                    api.upload(place, f.size) { write ->
                        store.openFile(f) { piece ->
                            alive()
                            if (isLeftOut(of.others, of.date, store.leftOut())) throw NowLeftOut()
                            write(piece)
                        }
                    }
                } catch (_: Damaged) {
                    throw Broken(owner.getValue(f.sha256))
                }
            }
        }
    }

    /** The message with its small files inside, or with the names of the files that go up on their own. */
    private fun whole(w: Waiting): JSONObject {
        val inside = !goesUp(w)
        val files = w.files.map { f ->
            val o = JSONObject().put("name", f.name).put("type", f.type).put("sha256", f.sha256).put("size", f.size)
            if (inside) {
                val bytes = java.io.ByteArrayOutputStream(f.size.toInt())
                try {
                    store.openFile(f, bytes::write)
                } catch (_: Damaged) {
                    throw Broken(w)
                }
                o.put("data", Base64.getEncoder().encodeToString(bytes.toByteArray()))
            }
            o
        }
        return JSONObject(w.item.toString()).put("files", JSONArray(files))
    }

    // --- What a person does in the app ---

    /**
     * The first answer of the archive, before the link is kept. `wanted` is asked after it: false, and everything stays as it
     * is, if the person has changed their mind meanwhile. True if the phone is connected now.
     */
    fun connect(link: Link, wanted: () -> Boolean = { true }): Boolean {
        var offset = state.offset
        val s = Api(link, now, offset) { offset = it }.settings()
        // Waits for a run that is going on, and for what is to be done at its end: taking the last connection off the phone.
        lock.lock()
        try {
            check(!retired)
            if (!wanted()) return false
            val before = state.link
            // Whatever is left of an earlier connection goes first. If that can't be done, there is no new connection.
            if (before == null) store.clear()
            state.link = link
            state.offset = offset
            state.refused = null
            state.reportedAt = 0
            state.reportRefusedAt = 0
            // Another connection knows nothing yet: it hears of the left-out numbers again, and gets everything.
            if (before != null && before.device != link.device) {
                store.leftOut().filter { it.out }.forEach { store.setLeftOut(it.number, it.name, true, time()) }
                store.forgetSeen()
            }
            if (before?.device != link.device) {
                state.copied = 0
                state.older = 0
                state.lookedAt = 0
            }
            follow(s)
            return true
        } finally {
            leave()
        }
    }

    /** Now, by the clock of the archive: the newest change of a left-out number counts, wherever it was made. */
    private fun time() = now() + state.offset

    /** Doesn't wait for a run that is going on: that run looks at the list again before each request. */
    fun setLeftOut(number: String, name: String?, out: Boolean) = store.setLeftOut(number, name, out, time())

    companion object {
        const val RECENT = 3 * Reader.DAY
        const val SETTLE = 10_000L
        /** Seconds until the next look at a message that the phone has not finished. */
        const val LOOK_AGAIN = 60L
        const val LOOK_AT_ALL = 3 * 3_600_000L
        const val MOST_WAITING = 400
        const val MOST_BYTES = 60L * 1024 * 1024
        /** Files of a message up to this size go inside the request. */
        const val INLINE = 200L * 1024
        const val MOST_REQUEST = 2_500_000L
        /** Messages in one request. */
        const val MOST_IN_ONE = 50
        /** How often the files of one message are sent before the message is set aside. */
        const val MOST_TRIES = 3
        const val MOST_WAITS = 15
        /** So many messages refused in a row, and the run ends. */
        const val MOST_REFUSED = 50
        /** The pauses before a refused message is tried again. The last one stays. */
        val AGAIN = listOf(3_600_000L, Reader.DAY, 7 * Reader.DAY)
        const val ASK_AGAIN = 6 * 3_600_000L
        const val REPORT_AGAIN = 3_600_000L
    }
}
