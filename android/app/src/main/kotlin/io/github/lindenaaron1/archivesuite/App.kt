package io.github.lindenaaron1.archivesuite

import android.Manifest
import android.app.Application
import android.content.Context
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.provider.ContactsContract.PhoneLookup
import android.util.Log
import java.io.File
import java.io.FileNotFoundException
import java.io.IOException
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicInteger

fun Context.may(right: String) = checkSelfPermission(right) == PackageManager.PERMISSION_GRANTED

/** Holds the parts of the app together. There is one of each for the whole program. */
class App : Application(), Engine.Phone {
    /** One after the other, off the screen's thread. */
    val work: ExecutorService = Executors.newSingleThreadExecutor()
    val copying: ExecutorService = Executors.newSingleThreadExecutor()
    /** For what must not wait behind anything else: taking the connection off the phone. */
    val leaving: ExecutorService = Executors.newSingleThreadExecutor()

    /** True while the phone asks an archive for the first time. Known here, because the screen can be made anew meanwhile. */
    @Volatile
    var connecting = false

    /** Why connecting did not work, if the screen on which it began was gone by then. The next one says it. */
    var untold: String? = null

    private val forgotten = AtomicInteger()

    /** How often the person has disconnected. Connecting that began before the last time doesn't connect any more. */
    val disconnects get() = forgotten.get()

    private val screen by lazy { Handler(Looper.getMainLooper()) }
    private val watchers = CopyOnWriteArrayList<() -> Unit>()
    private val names = HashMap<String, String?>()

    /** `closed`: Android's key store did not answer, so nothing that is locked can be read or written at the moment. */
    class Parts(val store: Store, val state: State, val reader: Reader, val engine: Engine, val closed: Boolean = false)

    private var made: Parts? = null
    private var askedUnused = 0L

    /** Tests put in a key of their own, because Android's key store is not there outside a phone. */
    var makeBox: () -> Box = { Box.ofPhone(this) }
    var clock: () -> Long = System::currentTimeMillis
    var settle = Engine.SETTLE

    val parts: Parts
        @Synchronized get() = made ?: make().also { made = it }

    /**
     * The phone lost its key, and with it the connection to the archive. Kept apart from everything else, so that it is
     * still known after the wipe, until the person has connected again.
     */
    var lost: Boolean
        get() = getSharedPreferences("lost", MODE_PRIVATE).getBoolean("lost", false)
        set(v) {
            getSharedPreferences("lost", MODE_PRIVATE).edit().putBoolean("lost", v).commit()
        }

    /**
     * The person disconnected, and what belongs to the connection is not off the phone yet, because a run was still going
     * on. Kept apart, so that it is still known if the app is ended before that run is through.
     */
    private var ending: Boolean
        get() = getSharedPreferences("ending", MODE_PRIVATE).getBoolean("ending", false)
        set(v) {
            getSharedPreferences("ending", MODE_PRIVATE).edit().putBoolean("ending", v).commit()
        }

    private fun make(): Parts {
        // The app was ended in the middle of a disconnect. Nothing is at work yet, so it is finished here.
        if (ending) wipe(lost = false)
        val box = try {
            makeBox()
        } catch (_: BoxBusy) {
            Box.closed()
        } catch (_: BoxLost) {
            // What was locked with the lost key can't be read by anybody. Start anew: the messages are still in the phone's
            // store, and the archive knows the ones it has.
            wipe(lost = true)
            try {
                makeBox()
            } catch (_: BoxBusy) {
                Box.closed()
            } catch (_: BoxLost) {
                Box.closed()
            }
        }
        val store = Store(this, box)
        val state = State(this, box)
        val reader = Reader(contentResolver, ::nameOf, state)
        val engine = Engine(store, state, reader, clock, this, settle) { uri: Uri -> contentResolver.openInputStream(uri) ?: throw FileNotFoundException() }
        return Parts(store, state, reader, engine, box.closed)
    }

    /** Asks the key store once more if it did not answer. True if the parts of the app can be used. Not for the screen's thread. */
    @Synchronized
    fun ready(): Boolean {
        made?.takeIf { it.closed }?.let {
            it.store.close()
            made = null
        }
        return !parts.closed
    }

    /** Runs the engine and keeps the notice right. Never throws: what went wrong is tried again. */
    fun runEngine(stop: () -> Boolean = { false }): Engine.Ran {
        val ran = try {
            synchronized(names) { names.clear() }
            if (ready()) {
                askUnused()
                parts.engine.run(stop)
            } else {
                Engine.Ran(Engine.Outcome.LATER)
            }
        } catch (_: SecurityException) {
            // The right to read was taken away in this moment.
            Engine.Ran(Engine.Outcome.STOPPED)
        } catch (_: BoxLost) {
            forget(lost = true)
            Engine.Ran(Engine.Outcome.STOPPED)
        } catch (_: BoxBusy) {
            Engine.Ran(Engine.Outcome.LATER)
        } catch (e: IOException) {
            said(e)
            Engine.Ran(Engine.Outcome.LATER)
        } catch (e: RuntimeException) {
            said(e)
            Engine.Ran(Engine.Outcome.LATER)
        }
        shown()
        return ran
    }

    /** Brings the notice and the open screen up to date. A fault here must not end a run, or the app. */
    fun shown() {
        try {
            Notices.update(this)
        } catch (e: RuntimeException) {
            said(e)
        }
        changed()
    }

    /** Only the kind of the fault and its place in the program: a message of an error could hold a part of a text. */
    private fun said(e: Exception) {
        Log.w("ArchiveSuite", "${e.javaClass.name} at ${e.stackTrace.firstOrNull { it.className.startsWith("io.github") }}")
    }

    /** Android's answer changes seldom, and on older phones another app has to be asked for it. */
    private fun askUnused() {
        val now = SystemClock.elapsedRealtime()
        if (askedUnused != 0L && now - askedUnused < 3_600_000) return
        askedUnused = now
        Unused.ask(this) { shown() }
    }

    /**
     * Takes the connection and everything that waits off the phone. The phone's messages and the archive stay as they are.
     * `lost`: not the person wanted it; the phone's key is gone.
     *
     * From the moment this returns the phone is not connected, and nothing more is sent. A run that is going on is not
     * waited for: it ends before its next request, and what waits goes off the phone at its end.
     */
    fun forget(lost: Boolean = false) {
        val p = parts
        if (lost) return p.engine.end { replace(p) }
        forgotten.incrementAndGet()
        ending = true
        p.state.unlink()
        p.engine.end {
            val emptied = try {
                p.store.clear()
                true
            } catch (e: RuntimeException) {
                said(e)
                false
            }
            getSharedPreferences("state", MODE_PRIVATE).edit().clear().commit()
            // A queue that could not be emptied now goes at the next start of the app, before anything else is done.
            if (emptied) ending = false
        }
    }

    /**
     * Connects this phone. Waits for the end of a disconnect that is still going on. `since`: `disconnects` when the person
     * said yes. If they have disconnected after that, the phone stays without a connection.
     */
    fun connect(link: Link, since: Int = disconnects) {
        if (!parts.engine.connect(link) { disconnects == since }) return
        // From here on there is a connection to keep.
        ending = false
        lost = false
    }

    /** The key is gone, and with it everything it locked. New parts get a new key. */
    @Synchronized
    private fun replace(p: Parts) {
        // Somebody else was quicker. A connection that was made since then stays.
        if (made !== p) return
        p.engine.retire()
        p.store.close()
        made = null
        wipe(lost = true)
    }

    /** Only while no parts are at work: the files themselves go. */
    private fun wipe(lost: Boolean) {
        val state = getSharedPreferences("state", MODE_PRIVATE)
        if (lost && state.contains("link")) this.lost = true
        deleteDatabase("archive.db")
        File(filesDir, "waiting").listFiles()?.forEach { it.delete() }
        state.edit().clear().commit()
        Box.forget(this)
        ending = false
    }

    fun watch(f: () -> Unit) = watchers.add(f)
    fun unwatch(f: () -> Unit) = watchers.remove(f)
    fun changed() = watchers.forEach { screen.post(it) }

    /** A name from the phone's contacts, only if the person wants names in the archive. */
    private fun nameOf(address: String): String? {
        if (!State.wantsNames(this) || !may(Manifest.permission.READ_CONTACTS)) return null
        return contactName(address)
    }

    fun contactName(address: String): String? {
        if (!may(Manifest.permission.READ_CONTACTS)) return null
        synchronized(names) { if (address in names) return names[address] }
        val name = try {
            contentResolver.query(Uri.withAppendedPath(PhoneLookup.CONTENT_FILTER_URI, Uri.encode(address)), arrayOf(PhoneLookup.DISPLAY_NAME), null, null, null)?.use { if (it.moveToFirst()) it.getString(0) else null }
        } catch (_: RuntimeException) {
            null
        }
        synchronized(names) { names[address] = name }
        return name
    }

    // --- What the engine asks about the phone ---

    override val version = BuildConfig.VERSION_NAME
    override val os get() = "Android ${Build.VERSION.RELEASE}, ${Build.MANUFACTURER} ${Build.MODEL}".take(80)
    override fun mayRead() = may(Manifest.permission.READ_SMS)
    override fun problems(): List<String> = Problems.list(this).filter { it.tell }.map { it.text(this) }
    override fun progress() = shown()
}
