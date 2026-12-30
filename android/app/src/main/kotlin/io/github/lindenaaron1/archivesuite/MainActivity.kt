package io.github.lindenaaron1.archivesuite

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.app.AlertDialog
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.provider.Settings
import android.provider.Telephony
import android.telephony.SubscriptionManager
import android.text.InputType
import android.text.format.DateUtils
import android.view.View
import android.view.WindowInsets
import android.view.WindowManager
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.Switch
import android.widget.Toast
import android.window.OnBackInvokedCallback
import android.window.OnBackInvokedDispatcher
import androidx.core.content.IntentCompat
import java.util.concurrent.Executor
import kotlin.concurrent.thread

/**
 * All screens of the app, one below the other: connect, allow, leave out, keep running, and then the state of things. KEYS
 * stands in front of all of them while the phone's key store doesn't answer.
 */
class MainActivity : Activity() {
    enum class Screen { KEYS, WELCOME, PASTE, MESSAGES, FIRST_OUT, BATTERY, HOME, LEFT_OUT, NAMES, RCS, ABOUT }

    private val app get() = application as App
    private val state get() = app.parts.state
    private val ui by lazy { Ui(this) }
    private val path = ArrayList<Screen>()
    private lateinit var scroll: ScrollView
    private var shown = ""
    /** The screen was drawn while the phone was connecting. */
    private var drawnConnecting = false
    private val changed: () -> Unit = {
        when {
            path.isEmpty() -> Unit
            // The screen was made anew meanwhile, for example because the phone was turned: the answer comes this way.
            drawnConnecting && !app.connecting && path.last() in listOf(Screen.WELCOME, Screen.PASTE) -> if (state.connected) next() else show()
            app.parts.closed != (path.last() == Screen.KEYS) || !fits() -> show()
            // The numbers change while a person reads further down, or looks for a button there: the place stays.
            path.last() == Screen.HOME && homeWords() != shown -> {
                val y = scroll.scrollY
                show()
                scroll.post { scroll.scrollTo(0, y) }
            }
            else -> Unit
        }
        tellUntold()
    }
    private var back: Any? = null

    override fun onCreate(saved: Bundle?) {
        super.onCreate(saved)
        scroll = ScrollView(this).apply {
            isFillViewport = true
            setOnApplyWindowInsetsListener { v, insets ->
                // Android 15 and newer draw the app behind the bars of the system.
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                    val i = insets.getInsets(WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout() or WindowInsets.Type.ime())
                    v.setPadding(i.left, i.top, i.right, i.bottom)
                    WindowInsets.CONSUMED
                } else {
                    @Suppress("DEPRECATION")
                    v.setPadding(insets.systemWindowInsetLeft, insets.systemWindowInsetTop, insets.systemWindowInsetRight, insets.systemWindowInsetBottom)
                    @Suppress("DEPRECATION")
                    insets.consumeSystemWindowInsets()
                }
            }
        }
        setContentView(scroll)
        saved?.getStringArrayList("path")?.mapTo(path) { Screen.valueOf(it) }
        if (path.isEmpty()) path += first() else show()
    }

    override fun onSaveInstanceState(out: Bundle) {
        super.onSaveInstanceState(out)
        out.putStringArrayList("path", path.mapTo(ArrayList()) { it.name })
    }

    override fun onResume() {
        super.onResume()
        app.watch(changed)
        refresh()
        tellUntold()
        // Android's answer comes a moment later.
        Unused.ask(this) { if (!isDestroyed && path.last() in listOf(Screen.BATTERY, Screen.HOME)) refresh() }
        Work.begin(app)
    }

    /** A right may have been given or taken in Android's settings while the app was not in front. */
    private fun refresh() {
        val now = path.last()
        if (now in listOf(Screen.KEYS, Screen.MESSAGES, Screen.BATTERY, Screen.HOME)) {
            val next = first()
            // Everything on that step is done: it doesn't come again as a step.
            if (now == Screen.BATTERY && next == Screen.HOME) state.askedBattery = true
            path[path.lastIndex] = next
        }
        show()
    }

    override fun onPause() {
        app.unwatch(changed)
        super.onPause()
    }

    /** The step that comes next, or the state of things when all are done. */
    private fun first(): Screen = when {
        app.parts.closed -> Screen.KEYS
        !state.connected -> Screen.WELCOME
        state.startedAt == 0L && !(state.agreed && app.may(Manifest.permission.READ_SMS)) -> Screen.MESSAGES
        state.startedAt == 0L -> Screen.FIRST_OUT
        !state.askedBattery && (!runsFreely() || Unused.threatens) -> Screen.BATTERY
        else -> Screen.HOME
    }

    /** False if the screens on the way belong to a connection that is not there any more. */
    private fun fits() = state.connected || path.all { it == Screen.WELCOME || it == Screen.PASTE }

    /** The key store can stop answering, and the connection can go, while any screen is open. */
    private fun settle() {
        val closed = app.parts.closed
        if (closed != (path.last() == Screen.KEYS) || (!closed && !fits())) {
            path.clear()
            path += first()
        }
    }

    private fun runsFreely() = getSystemService(PowerManager::class.java).isIgnoringBatteryOptimizations(packageName)

    private fun open(s: Screen) {
        path += s
        show()
        scroll.scrollTo(0, 0)
    }

    private fun next() {
        path.clear()
        open(first())
    }

    private fun goBack() {
        path.removeAt(path.lastIndex)
        show()
        scroll.scrollTo(0, 0)
    }

    /** The way back is asked for only while there is one, so that Android itself closes the app on the first screen. */
    private fun setBack() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return
        val have = back as OnBackInvokedCallback?
        if (path.size > 1 && have == null) {
            back = OnBackInvokedCallback(::goBack).also { onBackInvokedDispatcher.registerOnBackInvokedCallback(OnBackInvokedDispatcher.PRIORITY_DEFAULT, it) }
        } else if (path.size <= 1 && have != null) {
            onBackInvokedDispatcher.unregisterOnBackInvokedCallback(have)
            back = null
        }
    }

    @Deprecated("Android 12 and older")
    @SuppressLint("GestureBackNavigation")
    override fun onBackPressed() {
        if (path.size > 1) goBack() else @Suppress("DEPRECATION") super.onBackPressed()
    }

    private fun show() = with(ui) {
        settle()
        setBack()
        // The line on that screen is a key. It must not show in a screenshot or in the list of the last apps.
        if (path.last() == Screen.PASTE) window.addFlags(WindowManager.LayoutParams.FLAG_SECURE) else window.clearFlags(WindowManager.LayoutParams.FLAG_SECURE)
        drawnConnecting = app.connecting
        val page = column(20)
        if (path.size > 1) page.button(getString(R.string.back)) { goBack() } else page.logo()
        when (path.last()) {
            Screen.KEYS -> page.keys()
            Screen.WELCOME -> page.welcome()
            Screen.PASTE -> page.paste()
            Screen.MESSAGES -> page.messages()
            Screen.FIRST_OUT -> page.firstOut()
            Screen.BATTERY -> page.battery()
            Screen.HOME -> page.home()
            Screen.LEFT_OUT -> page.leftOut()
            Screen.NAMES -> page.names()
            Screen.RCS -> page.rcs()
            Screen.ABOUT -> page.about()
        }
        scroll.removeAllViews()
        // On a tablet the text stays as wide as it is easy to read.
        val holder = android.widget.FrameLayout(this@MainActivity)
        val wide = resources.displayMetrics.widthPixels
        holder.addView(page, android.widget.FrameLayout.LayoutParams(minOf(wide, dp(640)), android.view.ViewGroup.LayoutParams.WRAP_CONTENT, android.view.Gravity.CENTER_HORIZONTAL))
        scroll.addView(holder)
    }

    /** Work that touches the network or the message store runs beside the screen, one after the other on this thread. */
    private fun <T> beside(work: () -> T, on: Executor = app.work, then: (T) -> Unit) = on.execute {
        val r = work()
        runOnUiThread { if (!isDestroyed) then(r) }
    }

    // --- The key store doesn't answer ---

    private fun LinearLayout.keys(): Unit = with(ui) {
        card(warning = true) {
            title(getString(R.string.keys_title)).apply { (layoutParams as LinearLayout.LayoutParams).topMargin = 0 }
            text(getString(R.string.problem_keys))
        }
        val message = message()
        button(getString(R.string.try_again), strong = true) { b ->
            b.isEnabled = false
            message.say(getString(R.string.trying))
            beside({ app.ready() }) { ok ->
                if (ok) {
                    next()
                    Work.begin(app)
                } else {
                    b.isEnabled = true
                    message.say(getString(R.string.keys_still))
                }
            }
        }
        if (state.connected) button(getString(R.string.disconnect)) { askToDisconnect() }
    }

    // --- Connect ---

    private fun LinearLayout.welcome(): Unit = with(ui) {
        if (app.lost) card(warning = true) { text(getString(R.string.problem_lost), space = 0) }
        weak(getString(R.string.step, 1))
        title(getString(R.string.welcome_title))
        text(getString(R.string.welcome_text))
        text(getString(R.string.welcome_how))
        if (app.connecting) return@with connecting()
        button(getString(R.string.scan), strong = true) {
            if (app.may(Manifest.permission.CAMERA)) scan() else requestPermissions(arrayOf(Manifest.permission.CAMERA), CAMERA)
        }
        button(getString(R.string.paste_instead)) { open(Screen.PASTE) }
        button(getString(R.string.privacy_policy)) { openPrivacyPolicy() }
    }

    /** It can take a while, and the person must see that something is going on. No button to connect stands beside it. */
    private fun LinearLayout.connecting(): Unit = with(ui) {
        card { text(getString(R.string.connecting_long), space = 0).accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE }
    }

    private fun scan() = startActivityForResult(Intent(this, ScanActivity::class.java), SCAN)

    private fun LinearLayout.paste(): Unit = with(ui) {
        title(getString(R.string.paste_title))
        text(getString(R.string.paste_text))
        if (app.connecting) return@with connecting()
        val line = field(getString(R.string.paste_label), InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS or InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD, lines = 3)
        val message = message()
        button(getString(R.string.connect), strong = true) { b ->
            connect(line.text.toString(), {
                b.isEnabled = false
                message.say(getString(R.string.connecting_long))
            }) { why ->
                b.isEnabled = true
                message.say(why)
            }
        }
    }

    /**
     * Nothing is sent before the person has seen where the code leads and has said yes: a code can come from anybody.
     * `begun`: the person said yes. `failed`: it did not work, with the reason, or with null if the person said no.
     */
    private fun connect(line: String, begun: () -> Unit, failed: (String?) -> Unit) {
        val link = try {
            Line.read(line)
        } catch (e: LineWrong) {
            return failed(getString(e.sentence))
        }
        AlertDialog.Builder(this)
            .setTitle(R.string.connect_question)
            .setMessage(getString(R.string.connect_place, Line.place(link)))
            .setNegativeButton(R.string.cancel) { _, _ -> failed(null) }
            .setOnCancelListener { failed(null) }
            .setPositiveButton(R.string.connect_yes) { _, _ ->
                begun()
                connectTo(link, failed)
            }
            .show()
    }

    private fun connectTo(link: Link, failed: (String?) -> Unit) {
        app.connecting = true
        app.untold = null
        val since = app.disconnects
        if (path.last() == Screen.WELCOME) show()
        val page = scroll.getChildAt(0)
        app.work.execute {
            val why = try {
                tryToConnect(link, since)
            } finally {
                app.connecting = false
            }
            runOnUiThread {
                // The person has disconnected meanwhile and is not told about something they have given up.
                if (why != null && app.disconnects != since) {
                    if (!isDestroyed && path.last() == Screen.WELCOME) show()
                    return@runOnUiThread
                }
                // The person went back, or the phone was turned: the screen that is in front by now says the reason.
                if (why != null && (isDestroyed || scroll.getChildAt(0) !== page)) app.untold = why
                if (isDestroyed || app.untold != null) return@runOnUiThread
                if (why == null) {
                    app.shown()
                    next()
                    Work.begin(app)
                } else {
                    if (path.last() == Screen.WELCOME) show()
                    failed(why)
                }
            }
            // For a screen that was made anew in the meantime. After the lines above, which know the reason of a failure.
            app.changed()
        }
    }

    private fun tell(why: String) {
        AlertDialog.Builder(this).setMessage(why).setPositiveButton(android.R.string.ok, null).show()
    }

    private fun tellUntold() {
        if (isDestroyed) return
        app.untold?.let(::tell)
        app.untold = null
    }

    /** Null if it worked, or a sentence for the person. `since`: see App.connect. */
    private fun tryToConnect(link: Link, since: Int): String? =
        try {
            app.connect(link, since)
            null
        } catch (_: Refused) {
            getString(R.string.connect_refused)
        } catch (_: BadRequest) {
            getString(R.string.connect_refused)
        } catch (_: Offline) {
            getString(R.string.connect_offline)
        } catch (_: BoxBusy) {
            getString(R.string.problem_keys)
        } catch (_: RuntimeException) {
            getString(R.string.connect_failed)
        }

    @Deprecated("The replacement needs one more library.")
    override fun onActivityResult(request: Int, result: Int, data: Intent?) {
        val line = data?.getStringExtra(ScanActivity.LINE)
        if (request == SCAN && line != null) {
            connect(line, {}) { why -> if (why != null) tell(why) }
        }
    }

    // --- Rights ---

    private fun LinearLayout.messages(): Unit = with(ui) {
        if (state.startedAt == 0L) weak(getString(R.string.step, 2))
        title(getString(R.string.messages_title))
        // What the app collects stands here, before Android asks, and only a press on the button says yes to it.
        card {
            section(getString(R.string.collects_title)).apply { (layoutParams as LinearLayout.LayoutParams).topMargin = 0 }
            text(getString(R.string.collects_text, state.link?.let(Line::place) ?: ""))
            text(getString(R.string.collects_who))
            button(getString(R.string.privacy_policy)) { openPrivacyPolicy() }
        }
        // Older versions of Android show notices without asking.
        text(getString(if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) R.string.messages_text else R.string.messages_text_one))
        text(getString(R.string.messages_word))
        button(getString(R.string.agree), strong = true) { agree() }
        button(getString(R.string.disagree)) { askToDisconnect() }
        // Android doesn't block an app that comes from the Play Store.
        if (!fromPlayStore()) card {
            section(getString(R.string.blocked_title))
            text(getString(R.string.blocked_text))
            button(getString(R.string.open_app_info)) { openAppInfo() }
        }
    }

    private fun agree() {
        state.agreed = true
        // The right can be there already, for example from an earlier connection.
        if (!app.may(Manifest.permission.READ_SMS)) return askForMessages()
        next()
        lookNow()
    }

    private fun fromPlayStore(): Boolean = try {
        val by = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) packageManager.getInstallSourceInfo(packageName).installingPackageName
        else @Suppress("DEPRECATION") packageManager.getInstallerPackageName(packageName)
        by == "com.android.vending"
    } catch (_: PackageManager.NameNotFoundException) {
        false
    }

    private fun openPrivacyPolicy() = start(Intent(Intent.ACTION_VIEW, Uri.parse(PRIVACY_POLICY)))

    private fun askForMessages() {
        val rights = mutableListOf(Manifest.permission.READ_SMS, Manifest.permission.RECEIVE_SMS, Manifest.permission.RECEIVE_MMS)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) rights += Manifest.permission.POST_NOTIFICATIONS
        requestPermissions(rights.toTypedArray(), MESSAGES)
    }

    private fun openAppInfo() = start(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:$packageName")))

    private fun start(i: Intent) {
        try {
            startActivity(i)
        } catch (_: ActivityNotFoundException) {
            Toast.makeText(this, android.R.string.httpErrorUnsupportedScheme, Toast.LENGTH_SHORT).show()
        }
    }

    override fun onRequestPermissionsResult(request: Int, rights: Array<String>, results: IntArray) {
        when (request) {
            CAMERA -> if (app.may(Manifest.permission.CAMERA)) scan() else open(Screen.PASTE)
            MESSAGES -> if (app.may(Manifest.permission.READ_SMS)) {
                next()
                lookNow()
            }
            CONTACTS -> {
                state.names = app.may(Manifest.permission.READ_CONTACTS)
                if (!state.names) Toast.makeText(this, R.string.names_blocked, Toast.LENGTH_LONG).show()
                show()
            }
        }
    }

    // --- Leave out ---

    private fun LinearLayout.firstOut(): Unit = with(ui) {
        weak(getString(R.string.step, 3))
        title(getString(R.string.first_out_title))
        text(getString(R.string.first_out_text))
        val n = app.parts.store.leftOut().filter { it.out }
        if (n.isNotEmpty()) text(n.joinToString("\n") { it.name ?: it.number })
        button(getString(R.string.choose_numbers)) { open(Screen.LEFT_OUT) }
        text(getString(R.string.start_note))
        button(getString(R.string.start_copying), strong = true) {
            state.startedAt = app.clock()
            next()
            Work.begin(app)
        }
    }

    private fun LinearLayout.leftOut(): Unit = with(ui) {
        title(getString(R.string.left_out_title))
        text(getString(R.string.left_out_text))
        val out = app.parts.store.leftOut().filter { it.out }
        if (out.isEmpty()) text(getString(R.string.left_out_none), color = R.color.weak)
        for (l in out) card {
            text(if (l.name != null) "${l.name}\n${l.number}" else l.number, space = 0)
            weak(getString(R.string.left_out_since, day(l.since)))
            button(getString(R.string.archive_again), spoken = getString(R.string.archive_again_named, l.name ?: l.number)) { askToArchiveAgain(l.number, l.name ?: l.number) }
        }
        val number = field(getString(R.string.number_label), InputType.TYPE_CLASS_PHONE)
        val message = message()
        button(getString(R.string.leave_out)) {
            val n = number.text.toString()
            if (n.count { it.isDigit() } < 3) message.say(getString(R.string.number_wrong)) else leave(n, app.contactName(n), true)
        }
        if (path.size > 1) button(getString(R.string.done), strong = true) { goBack() }
        text(getString(R.string.already_copied_note), 14f, R.color.weak)
        if (app.may(Manifest.permission.READ_SMS)) {
            val talks = column()
            addView(talks)
            beside({ try { app.parts.reader.talks(60).map { it to app.contactName(it) } } catch (_: RuntimeException) { emptyList() } }) { list ->
                val open = list.filter { (n) -> out.none { Numbers.same(it.number, n) } }
                if (open.isNotEmpty()) talks.section(getString(R.string.newest_talks))
                for ((n, name) in open) talks.card {
                    text(if (name != null) "$name\n$n" else n, space = 0)
                    button(getString(R.string.leave_out), spoken = getString(R.string.leave_out_named, name ?: n)) { leave(n, name, true) }
                }
            }
        }
    }

    /** Asks before a person's messages go to the archive again. What is copied there can't be taken back. */
    private fun askToArchiveAgain(number: String, who: String) {
        AlertDialog.Builder(this).setTitle(getString(R.string.archive_again_question, who)).setMessage(getString(R.string.archive_again_text, who)).setNegativeButton(R.string.cancel, null).setPositiveButton(R.string.archive_again) { _, _ -> leave(number, null, false) }.show()
    }

    private fun leave(number: String, name: String?, out: Boolean) {
        app.parts.engine.setLeftOut(number, name, out)
        val y = scroll.scrollY
        show()
        scroll.post { scroll.scrollTo(0, y) }
        lookNow()
    }

    private fun day(ms: Long): String = DateUtils.formatDateTime(this, ms, DateUtils.FORMAT_SHOW_DATE or DateUtils.FORMAT_SHOW_YEAR or DateUtils.FORMAT_SHOW_TIME)

    // --- Keep running ---

    private fun LinearLayout.battery(): Unit = with(ui) {
        weak(getString(R.string.step, 4))
        title(getString(R.string.battery_title))
        val battery = !runsFreely()
        if (battery) {
            text(getString(R.string.battery_text))
            button(getString(R.string.battery_allow), strong = true) { runFreely() }
        }
        if (Unused.threatens) {
            text(getString(Unused.sentence()))
            button(getString(R.string.unused_open), strong = !battery) { manageUnused() }
        }
        button(getString(R.string.not_now)) {
            state.askedBattery = true
            next()
        }
    }

    /** Android's own screen with the switch that keeps it from stopping an app nobody opens. Android wants it started this way. */
    private fun manageUnused() {
        try {
            startActivityForResult(IntentCompat.createManageUnusedAppRestrictionsIntent(this, packageName), UNUSED)
        } catch (_: UnsupportedOperationException) {
            openAppInfo()
        } catch (_: ActivityNotFoundException) {
            openAppInfo()
        }
    }

    private fun openNotices() = start(Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, packageName))

    @SuppressLint("BatteryLife")
    private fun runFreely() = start(Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:$packageName")))

    // --- The state of things ---

    private fun homeWords(): String = Words.status(app).toString() + state.copied + state.copiedAt / 60_000 + state.answeredAt / 60_000 + Problems.list(app).joinToString { it.text(this) }

    private fun LinearLayout.home(): Unit = with(ui) {
        shown = homeWords()
        val (head, sentence) = Words.status(app)
        val good = state.refused == null && app.may(Manifest.permission.READ_SMS)
        card(warning = !good) {
            title(head).apply {
                if (good && !state.paused) setTextColor(ui.color(R.color.good))
                (layoutParams as LinearLayout.LayoutParams).topMargin = 0
            }
            text(sentence).accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE
            text(resources.getQuantityString(R.plurals.copied, state.copied, state.copied))
            weak(getString(R.string.last_copy, if (state.copiedAt > 0) day(state.copiedAt) else getString(R.string.never)))
            weak(getString(R.string.last_answer, if (state.answeredAt > 0) day(state.answeredAt) else getString(R.string.never)))
        }
        val problems = Problems.list(app)
        if (problems.isNotEmpty()) section(getString(R.string.to_do))
        for (p in problems) card(warning = true) {
            text(p.text(this@MainActivity), space = 0)
            when (p.kind) {
                Problem.Kind.RIGHTS -> button(getString(R.string.fix_rights)) { open(Screen.MESSAGES) }
                Problem.Kind.REFUSED -> button(getString(R.string.fix_refused)) { open(Screen.WELCOME) }
                Problem.Kind.RCS -> button(getString(R.string.fix_rcs)) { open(Screen.RCS) }
                Problem.Kind.RCS_UNKNOWN -> button(getString(R.string.fix_rcs_unknown)) { open(Screen.RCS) }
                Problem.Kind.BATTERY -> button(getString(R.string.battery_allow)) { runFreely() }
                Problem.Kind.UNUSED -> button(getString(R.string.unused_open)) { manageUnused() }
                Problem.Kind.NOTICES -> button(getString(R.string.fix_notices)) { openNotices() }
                // The archive's own sentences, the most frequent first.
                Problem.Kind.NOT_TAKEN -> for (why in app.parts.store.reasons(3)) weak(getString(R.string.not_taken_reason, why))
                Problem.Kind.KEYS, Problem.Kind.NOT_LISTED, Problem.Kind.NOT_DOWNLOADED, Problem.Kind.UNREADABLE, Problem.Kind.REPORT -> Unit
            }
        }
        button(getString(R.string.look_now)) { b ->
            b.isEnabled = false
            b.text = getString(R.string.looking)
            lookNow { show() }
        }
        button(getString(R.string.left_out_title)) { open(Screen.LEFT_OUT) }
        button(getString(R.string.names_and_number)) { open(Screen.NAMES) }
        button(getString(R.string.rcs_chats)) { open(Screen.RCS) }
        button(getString(R.string.open_archive)) { state.link?.let { start(Intent(Intent.ACTION_VIEW, Uri.parse(it.address))) } }
        button(getString(R.string.about)) { open(Screen.ABOUT) }
        button(getString(R.string.disconnect)) { askToDisconnect() }
    }

    /** On a thread of its own: the first copy of all older messages can take long, and the screens stay usable meanwhile. */
    private fun lookNow(then: () -> Unit = {}): Unit = app.copying.execute {
        val ran = app.runEngine()
        ran.look?.let { Work.soon(app, it) }
        when (ran.outcome) {
            Engine.Outcome.LATER -> Work.whenOnline(app, ran.after)
            // A picture message that is new or not finished, or one the archive is still at work on: again in a minute at most.
            Engine.Outcome.SOON -> Work.soon(app, ran.after ?: Engine.LOOK_AGAIN)
            else -> Unit
        }
        runOnUiThread { if (!isDestroyed) then() }
    }

    private fun askToDisconnect() {
        val waiting = app.parts.store.count() + state.older
        val text = (if (waiting > 0) resources.getQuantityString(R.plurals.disconnect_waiting, waiting, waiting) + "\n\n" else "") + getString(R.string.disconnect_text)
        AlertDialog.Builder(this).setTitle(R.string.disconnect_question).setMessage(text).setNegativeButton(R.string.cancel, null).setPositiveButton(R.string.disconnect) { _, _ ->
            Work.none(app)
            WatchService.stop(app)
            beside({ app.forget() }, app.leaving) { next() }
        }.show()
    }

    // --- Names and number ---

    private fun LinearLayout.names(): Unit = with(ui) {
        title(getString(R.string.names_and_number))
        @SuppressLint("UseSwitchCompatOrMaterialCode")
        val names = Switch(this@MainActivity).apply {
            text = getString(R.string.names_switch)
            textSize = 16f
            minHeight = dp(48)
            setTextColor(ui.color(R.color.text))
            isChecked = state.names && app.may(Manifest.permission.READ_CONTACTS)
            setOnCheckedChangeListener { _, on ->
                if (on && !app.may(Manifest.permission.READ_CONTACTS)) requestPermissions(arrayOf(Manifest.permission.READ_CONTACTS), CONTACTS) else state.names = on
            }
        }
        // Before the switch: the person reads what goes to the archive before they say yes to it.
        text(getString(R.string.names_text))
        addView(names)
        val number = field(getString(R.string.own_number_label), InputType.TYPE_CLASS_PHONE)
        number.setText(state.number)
        weak(getString(R.string.own_number_text))
        button(getString(R.string.save), strong = true) {
            state.number = number.text.toString()
            state.numberSim = textSim()
            Toast.makeText(this@MainActivity, R.string.saved, Toast.LENGTH_SHORT).show()
            goBack()
        }
    }

    /** The SIM that sends texts at this moment, named as the message store names it. Empty if the phone doesn't say. */
    private fun textSim(): String = try {
        SubscriptionManager.getDefaultSmsSubscriptionId().takeIf { it >= 0 }?.toString() ?: ""
    } catch (_: RuntimeException) {
        ""
    }

    // --- RCS ---

    private fun LinearLayout.rcs(): Unit = with(ui) {
        title(getString(R.string.rcs_chats))
        // Asked again after a while, with the same steps as the first time.
        val rcs = if (state.rcsAgain) Rcs.UNKNOWN else state.rcs
        when (rcs) {
            Rcs.NONE -> text(getString(R.string.rcs_none))
            Rcs.KEPT -> text(getString(R.string.rcs_kept))
            Rcs.OFF -> text(getString(R.string.rcs_off))
            Rcs.MISSING -> {
                text(getString(R.string.rcs_missing))
                card { text(getString(R.string.rcs_how), space = 0) }
                button(getString(R.string.rcs_open)) { openMessagesApp() }
                button(getString(R.string.rcs_switched_off), strong = true) { found(Rcs.OFF) }
            }
            Rcs.UNKNOWN -> {
                text(getString(R.string.rcs_text))
                text(getString(R.string.rcs_step))
                button(getString(R.string.rcs_open)) {
                    state.rcsTestAt = System.currentTimeMillis()
                    openMessagesApp()
                }
                val message = message()
                button(getString(R.string.rcs_look), strong = true) { b ->
                    if (state.rcsTestAt == 0L) {
                        message.say(getString(R.string.rcs_not_yet))
                        return@button
                    }
                    b.isEnabled = false
                    message.say(getString(R.string.looking))
                    // It can take 20 seconds, so it holds up nothing else. After a disconnect its answer is of no use any more.
                    thread {
                        val r = RcsCheck.look(app)
                        runOnUiThread { if (!isDestroyed && state.rcsTestAt != 0L) found(r) }
                    }
                }
                button(getString(R.string.rcs_no_chat)) {
                    state.rcsNoneAt = System.currentTimeMillis()
                    found(Rcs.NONE)
                }
            }
        }
        if (rcs != Rcs.UNKNOWN) button(getString(R.string.rcs_again)) { found(Rcs.UNKNOWN) }
    }

    private fun found(r: Rcs) {
        state.rcs = r
        state.rcsTestAt = 0
        show()
    }

    private fun openMessagesApp() {
        val name = Telephony.Sms.getDefaultSmsPackage(this)
        val i = name?.let { packageManager.getLaunchIntentForPackage(it) }
        if (i == null) Toast.makeText(this, R.string.no_messages_app, Toast.LENGTH_LONG).show() else start(i)
    }

    // --- About ---

    private fun LinearLayout.about(): Unit = with(ui) {
        title(getString(R.string.about))
        text(getString(R.string.about_text, BuildConfig.VERSION_NAME))
        text(getString(R.string.about_limits))
        button(getString(R.string.privacy_policy)) { openPrivacyPolicy() }
        section(getString(R.string.licences))
        text(resources.openRawResource(R.raw.licences).use { String(it.readBytes(), Charsets.UTF_8) }, 13f, R.color.weak)
    }

    companion object {
        private const val CAMERA = 1
        private const val MESSAGES = 2
        private const val CONTACTS = 3
        private const val SCAN = 4
        private const val UNUSED = 5
        private const val PRIVACY_POLICY = "https://github.com/lindenaaron1/archive-suite/blob/main/ANDROID-PRIVACY.md"
    }
}

/** Whether the message that the person has just sent in an RCS chat can be seen by other apps. */
object RcsCheck {
    fun look(app: App, wait: (Long) -> Unit = Thread::sleep): Rcs {
        val since = app.parts.state.rcsTestAt - 5000
        // The messages app may need a moment to write it down.
        repeat(10) {
            val there = try { app.parts.reader.rows(since).rows.any { it.sent } } catch (_: RuntimeException) { false }
            if (there) return Rcs.KEPT
            wait(2000)
        }
        return Rcs.MISSING
    }
}
