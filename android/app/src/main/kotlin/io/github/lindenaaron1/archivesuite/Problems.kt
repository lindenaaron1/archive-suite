package io.github.lindenaaron1.archivesuite

import android.Manifest
import android.app.NotificationManager
import android.content.Context
import android.os.Build
import android.os.PowerManager
import androidx.core.content.ContextCompat
import androidx.core.content.PackageManagerCompat
import androidx.core.content.UnusedAppRestrictionsConstants

/** Something that keeps messages from the archive. `tell`: the owner of the archive reads it in the daily report too. */
class Problem(val kind: Kind, private val sentence: Int, private val count: Int? = null, val tell: Boolean = true) {
    enum class Kind { KEYS, RIGHTS, REFUSED, RCS, RCS_UNKNOWN, BATTERY, UNUSED, NOTICES, NOT_LISTED, NOT_DOWNLOADED, UNREADABLE, NOT_TAKEN, REPORT }

    fun text(context: Context): String = if (count != null) context.resources.getQuantityString(sentence, count, count) else context.getString(sentence)
}

/**
 * What Android does with an app that nobody opens for some months: it takes its rights away and stops its work. A running
 * notice doesn't count as opening the app.
 */
object Unused {
    /** Android's answer, or null as long as it has not given one. */
    @Volatile
    var status: Int? = null

    private val atRisk = setOf(UnusedAppRestrictionsConstants.API_30_BACKPORT, UnusedAppRestrictionsConstants.API_30, UnusedAppRestrictionsConstants.API_31)

    /** True if Android will do it to this app, unless the person switches it off. */
    val threatens get() = status in atRisk

    /** Asks Android. On Android 10 and older the answer comes from another app and takes a moment. */
    fun ask(context: Context, then: () -> Unit = {}) {
        try {
            val answer = PackageManagerCompat.getUnusedAppRestrictionsStatus(context)
            answer.addListener(
                {
                    val before = status
                    status = try { answer.get() } catch (_: Exception) { null }
                    if (status != before) then()
                },
                ContextCompat.getMainExecutor(context),
            )
        } catch (_: RuntimeException) {
            // A phone that can't say. Then nothing is shown about it.
        }
    }

    /** The name of the switch, which changed with nearly every version of Android. */
    fun sentence(): Int = when {
        Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU -> R.string.problem_unused_13
        Build.VERSION.SDK_INT >= Build.VERSION_CODES.S -> R.string.problem_unused_12
        Build.VERSION.SDK_INT >= Build.VERSION_CODES.R -> R.string.problem_unused_11
        else -> R.string.problem_unused_10
    }
}

object Problems {
    fun list(app: App): List<Problem> {
        val parts = app.parts
        if (parts.closed) return listOf(Problem(Problem.Kind.KEYS, R.string.problem_keys, tell = false))
        val state = parts.state
        return buildList {
            if (!app.may(Manifest.permission.READ_SMS)) add(Problem(Problem.Kind.RIGHTS, R.string.problem_rights))
            if (state.refused != null) add(Problem(Problem.Kind.REFUSED, R.string.problem_refused, tell = false))
            if (state.rcs == Rcs.MISSING) add(Problem(Problem.Kind.RCS, R.string.problem_rcs))
            if (state.rcs == Rcs.UNKNOWN) add(Problem(Problem.Kind.RCS_UNKNOWN, R.string.problem_rcs_unknown))
            if (state.rcsAgain) add(Problem(Problem.Kind.RCS_UNKNOWN, R.string.problem_rcs_again))
            if (!app.getSystemService(PowerManager::class.java).isIgnoringBatteryOptimizations(app.packageName)) add(Problem(Problem.Kind.BATTERY, R.string.problem_battery))
            if (Unused.threatens) add(Problem(Problem.Kind.UNUSED, Unused.sentence()))
            if (!app.getSystemService(NotificationManager::class.java).areNotificationsEnabled()) add(Problem(Problem.Kind.NOTICES, R.string.problem_notices, tell = false))
            if (Row.SMS in state.notListed) add(Problem(Problem.Kind.NOT_LISTED, R.string.problem_no_texts))
            if (Row.MMS in state.notListed) add(Problem(Problem.Kind.NOT_LISTED, R.string.problem_no_pictures))
            if (state.notDownloaded > 0) add(Problem(Problem.Kind.NOT_DOWNLOADED, R.plurals.problem_not_downloaded, state.notDownloaded))
            if (state.unreadable > 0) add(Problem(Problem.Kind.UNREADABLE, R.plurals.problem_unreadable, state.unreadable))
            parts.store.refused().let { if (it > 0) add(Problem(Problem.Kind.NOT_TAKEN, R.plurals.problem_not_taken, it)) }
            if (state.reportRefusedAt != 0L) add(Problem(Problem.Kind.REPORT, R.string.problem_report, tell = false))
        }
    }
}
