package io.github.lindenaaron1.archivesuite

import android.content.Context
import android.content.SharedPreferences
import org.json.JSONException
import org.json.JSONObject
import java.util.Base64

/** What the app found out about RCS chats on this phone. NONE: no chat uses RCS yet, which doesn't say that it is off. */
enum class Rcs { UNKNOWN, NONE, KEPT, MISSING, OFF }

/** Settings and what the last run found. The link to the archive is locked, the rest holds no message and no key. */
class State(context: Context, private val box: Box) : Reader.OwnNumbers {
    val prefs: SharedPreferences = context.getSharedPreferences("state", Context.MODE_PRIVATE)

    private fun edit(f: SharedPreferences.Editor.() -> Unit) = prefs.edit().apply(f).apply()

    /** Null also if the link is there and can't be opened any more: see `linkLost`. */
    var link: Link?
        get() {
            val kept = prefs.getString("link", null) ?: return null
            return try {
                val o = JSONObject(String(box.open(Base64.getDecoder().decode(kept), "link"), Charsets.UTF_8))
                Link(o.getString("a"), o.getString("d"), o.getString("k"))
            } catch (_: Damaged) {
                null
            } catch (_: JSONException) {
                null
            } catch (_: IllegalArgumentException) {
                null
            }
        }
        set(l) = edit {
            if (l == null) remove("link") else putString("link", Base64.getEncoder().encodeToString(box.lock(JSONObject().put("a", l.address).put("d", l.device).put("k", l.key).toString().toByteArray(Charsets.UTF_8), "link")))
        }
    val connected get() = prefs.contains("link")

    /**
     * The person disconnects: from this moment the phone counts as not connected, whatever is still going on. It is on the
     * disk when this returns.
     */
    fun unlink() {
        prefs.edit().remove("link").remove("startedAt").remove("agreed").commit()
    }

    /** The key that locked the link is not the key of today: the connection can't be used any more. */
    val linkLost get() = connected && link == null

    /** The person has finished the first steps: from now on messages go to the archive. */
    var startedAt: Long
        get() = prefs.getLong("startedAt", 0)
        set(v) = edit { putLong("startedAt", v) }

    /** The person has read what the app collects for this archive, and has agreed. */
    var agreed: Boolean
        get() = prefs.getBoolean("agreed", false)
        set(v) = edit { putBoolean("agreed", v) }
    var askedBattery: Boolean
        get() = prefs.getBoolean("askedBattery", false)
        set(v) = edit { putBoolean("askedBattery", v) }

    var paused: Boolean
        get() = prefs.getBoolean("paused", false)
        set(v) = edit { putBoolean("paused", v) }

    /** The archive's own sentence, when it doesn't take the key of this phone any more. */
    var refused: String?
        get() = prefs.getString("refused", null)
        set(v) = edit { putString("refused", v) }
    var refusedAt: Long
        get() = prefs.getLong("refusedAt", 0)
        set(v) = edit { putLong("refusedAt", v) }
    var offline: Boolean
        get() = prefs.getBoolean("offline", false)
        set(v) = edit { putBoolean("offline", v) }

    var offset: Long
        get() = prefs.getLong("offset", 0)
        set(v) = edit { putLong("offset", v) }

    /** The last time the archive answered, and the last time it took a message. */
    var answeredAt: Long
        get() = prefs.getLong("answeredAt", 0)
        set(v) = edit { putLong("answeredAt", v) }
    var copiedAt: Long
        get() = prefs.getLong("copiedAt", 0)
        set(v) = edit { putLong("copiedAt", v) }
    var copied: Int
        get() = prefs.getInt("copied", 0)
        set(v) = edit { putInt("copied", v) }

    var reportedAt: Long
        get() = prefs.getLong("reportedAt", 0)
        set(v) = edit { putLong("reportedAt", v) }
    var reportHours: Int
        get() = prefs.getInt("reportHours", 12)
        set(v) = edit { putInt("reportHours", v) }
    var reportedProblems: String
        get() = prefs.getString("reportedProblems", "") ?: ""
        set(v) = edit { putString("reportedProblems", v) }

    /** When the archive last answered that it can't read this phone's report. 0: it takes them. */
    var reportRefusedAt: Long
        get() = prefs.getLong("reportRefusedAt", 0)
        set(v) = edit { putLong("reportRefusedAt", v) }

    /** Messages in the phone's store that are not in the queue yet, and when all of them were last looked at. */
    var older: Int
        get() = prefs.getInt("older", 0)
        set(v) = edit { putInt("older", v) }
    var lookedAt: Long
        get() = prefs.getLong("lookedAt", 0)
        set(v) = edit { putLong("lookedAt", v) }
    /** The highest number of a picture message when all were last looked at. Before the first look no older one counts as new. */
    var lastPicture: Long
        get() = prefs.getLong("lastPicture", Long.MAX_VALUE)
        set(v) = edit { putLong("lastPicture", v) }
    var unreadable: Int
        get() = prefs.getInt("unreadable", 0)
        set(v) = edit { putInt("unreadable", v) }
    var notDownloaded: Int
        get() = prefs.getInt("notDownloaded", 0)
        set(v) = edit { putInt("notDownloaded", v) }

    /** The kinds of messages (Row.SMS, Row.MMS) whose list the phone's store did not give at the last look. */
    var notListed: Set<Int>
        get() = (prefs.getString("notListed", "") ?: "").split(' ').mapNotNull { it.toIntOrNull() }.toSet()
        set(v) = edit { putString("notListed", v.sorted().joinToString(" ")) }
    var version: String
        get() = prefs.getString("version", "") ?: ""
        set(v) = edit { putString("version", v) }

    var names: Boolean
        get() = prefs.getBoolean("names", false)
        set(v) = edit { putBoolean("names", v) }
    /** The number the person typed, and the SIM that was the one for texts at that moment ("" if the phone did not say). */
    var number: String
        get() = prefs.getString("number", "") ?: ""
        set(v) = edit { putString("number", v.trim()) }
    var numberSim: String
        get() = prefs.getString("numberSim", "") ?: ""
        set(v) = edit { putString("numberSim", v) }
    var rcs: Rcs
        get() = Rcs.entries.find { it.name == prefs.getString("rcs", null) } ?: Rcs.UNKNOWN
        set(v) = edit { putString("rcs", v.name) }
    /** When the person said that no chat uses RCS. */
    var rcsNoneAt: Long
        get() = prefs.getLong("rcsNoneAt", 0)
        set(v) = edit { putLong("rcsNoneAt", v) }
    /** No chat used RCS, and that was so long ago that a first one may have come. No app can see that by itself. */
    val rcsAgain get() = rcs == Rcs.NONE && System.currentTimeMillis() - rcsNoneAt !in 0 until RCS_AGAIN

    /**
     * What the phone itself told comes first. The typed number stands for its own SIM, and for messages that name no SIM. A
     * number that only one person wrote to is better than none.
     */
    override fun of(sim: String): String? = prefs.getString("own $sim", null)
        ?: number.takeIf { it.isNotEmpty() && (numberSim.isEmpty() || sim.isEmpty() || sim == "-1" || sim == numberSim) }
        ?: maybe(sim).lastOrNull()?.first

    /** Numbers that could be the own one, the newest last. Of the person who wrote to it the last four digits are enough: they only tell two people apart. */
    private fun maybe(sim: String): List<Pair<String, String>> =
        (prefs.getString("maybe $sim", "") ?: "").split('\n').filter { '\t' in it }.map { it.substringBefore('\t') to it.substringAfter('\t') }

    /**
     * A picture message to somebody else that has this phone as a hidden receiver ("Bcc") looks as if that person's number
     * were the own one. So a number counts only when two different people wrote to it.
     */
    override fun learned(sim: String, number: String, from: String) {
        if (number.any { it < ' ' } || prefs.getString("own $sim", null)?.let { Numbers.same(it, number) } == true) return
        val who = Numbers.canonical(from).takeLast(4)
        val seen = maybe(sim).filterNot { (n, by) -> Numbers.same(n, number) && by == who } + (number to who)
        if (seen.any { (n, by) -> Numbers.same(n, number) && by != who }) edit { putString("own $sim", number).remove("maybe $sim") }
        else edit { putString("maybe $sim", seen.takeLast(10).joinToString("\n") { (n, by) -> "$n\t$by" }) }
    }

    var rcsTestAt: Long
        get() = prefs.getLong("rcsTestAt", 0)
        set(v) = edit { putLong("rcsTestAt", v) }

    companion object {
        /** After so long the person is asked again whether a chat uses RCS. */
        const val RCS_AGAIN = 30 * 24 * 3_600_000L

        /** Asked for every name, so it doesn't need the key. */
        fun wantsNames(context: Context) = context.getSharedPreferences("state", Context.MODE_PRIVATE).getBoolean("names", false)
    }
}
