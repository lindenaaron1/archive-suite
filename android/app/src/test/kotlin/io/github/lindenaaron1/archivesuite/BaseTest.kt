package io.github.lindenaaron1.archivesuite

import android.Manifest
import org.junit.After
import org.junit.Before
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36])
abstract class BaseTest {
    protected lateinit var phone: FakePhone
    protected lateinit var archive: FakeArchive
    protected val app get() = phone.app

    @Before
    fun begin() {
        Unused.status = null
        phone = FakePhone()
        archive = FakeArchive { phone.time }
        // As if the person had told Android never to stop this app. The tests of that step say otherwise.
        stopsUnused(false)
    }

    /** What Android does with this app when nobody opens it for months. */
    protected fun stopsUnused(yes: Boolean) = shadowOf(app.packageManager).setAutoRevokeWhitelisted(!yes)

    @After
    fun end() {
        archive.close()
        app.forget()
        app.lost = false
        Unused.status = null
    }

    protected fun run() = app.parts.engine.run()

    /** Brings the phone into the state in which the app shows this screen, and gives the way to the screen. */
    protected fun stateFor(s: MainActivity.Screen): ArrayList<String> {
        if (s == MainActivity.Screen.MESSAGES) phone.forbid(Manifest.permission.READ_SMS) else phone.allow(Manifest.permission.READ_SMS)
        app.parts.state.agreed = s != MainActivity.Screen.MESSAGES
        app.parts.state.askedBattery = s != MainActivity.Screen.BATTERY
        app.parts.state.startedAt = if (s == MainActivity.Screen.MESSAGES || s == MainActivity.Screen.FIRST_OUT) 0 else phone.time
        app.lost = s == MainActivity.Screen.WELCOME
        if (s == MainActivity.Screen.KEYS) {
            phone.restart()
            app.makeBox = { throw BoxBusy() }
        }
        val first = s in listOf(MainActivity.Screen.KEYS, MainActivity.Screen.WELCOME, MainActivity.Screen.MESSAGES, MainActivity.Screen.FIRST_OUT, MainActivity.Screen.BATTERY, MainActivity.Screen.HOME)
        return if (first) arrayListOf(s.name) else arrayListOf("HOME", s.name)
    }

    /** The key store answers again. */
    protected fun stateBack() {
        app.makeBox = phone.box
        check(app.ready())
    }

    companion object {
        const val ANNA = "+15555550101"
        const val BEN = "+15555550102"
        const val CARL = "+15555550103"
        const val ME = "+15555550199"
    }
}
