package io.github.lindenaaron1.archivesuite

import android.Manifest
import android.content.ComponentName
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ActivityInfo
import android.os.Looper
import android.view.View
import android.view.ViewGroup
import android.widget.Button
import android.widget.EditText
import android.widget.TextView
import androidx.work.Configuration
import androidx.work.testing.SynchronousExecutor
import androidx.work.testing.WorkManagerTestInitHelper
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.robolectric.Robolectric
import org.robolectric.Shadows.shadowOf
import org.robolectric.android.controller.ActivityController
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowAlertDialog
import java.util.Base64

/** A person goes through the app. */
class ScreensTest : BaseTest() {
    private lateinit var a: ActivityController<MainActivity>

    @Before
    fun work() = WorkManagerTestInitHelper.initializeTestWorkManager(app, Configuration.Builder().setExecutor(SynchronousExecutor()).build())

    private fun open() { a = Robolectric.buildActivity(MainActivity::class.java).setup() }

    private fun all(v: View = a.get().window.decorView): List<View> = if (v is ViewGroup) listOf(v) + (0 until v.childCount).flatMap { all(v.getChildAt(it)) } else listOf(v)
    private fun words() = all().filterIsInstance<TextView>().filter { it.visibility == View.VISIBLE }.joinToString("\n") { it.text }
    private fun button(text: String) = all().filterIsInstance<Button>().find { it.text.toString() == text } ?: throw AssertionError("There is no button \"$text\" on:\n${words()}")
    private fun until(what: () -> Boolean) {
        val end = System.currentTimeMillis() + 20_000
        while (!what()) {
            assertTrue("It took too long. On the screen:\n${words()}", System.currentTimeMillis() < end)
            shadowOf(Looper.getMainLooper()).idle()
            Thread.sleep(20)
        }
    }
    private fun press(text: String) {
        button(text).performClick()
        shadowOf(Looper.getMainLooper()).idle()
    }
    /** The person reads where the code leads and says yes or no. */
    private fun answer(yes: Boolean): String {
        val dialog = ShadowAlertDialog.getLatestAlertDialog()
        val words = shadowOf(dialog).title.toString() + "\n" + shadowOf(dialog).message
        dialog.getButton(if (yes) android.content.DialogInterface.BUTTON_POSITIVE else android.content.DialogInterface.BUTTON_NEGATIVE).performClick()
        shadowOf(Looper.getMainLooper()).idle()
        return words
    }
    private fun home() {
        phone.connect(archive)
        app.parts.state.askedBattery = true
        open()
    }
    private val line get() = "AS1." + Base64.getUrlEncoder().encodeToString(JSONObject().put("a", archive.link.address).put("d", archive.link.device).put("k", archive.link.key).put("t", "android").toString().toByteArray())

    @Test
    fun fromTheFirstScreenToTheLast() {
        phone.forbid(Manifest.permission.READ_SMS)
        phone.sms(ANNA, "family", ago = 60)
        phone.sms(BEN, "work", ago = 50)
        open()
        assertTrue(words().contains("Step 1 of 4"))
        press("Paste the line instead")
        press("Connect")
        until { words().contains("This is not a code of Archive Suite") }
        all().filterIsInstance<EditText>().single().setText(line)
        press("Connect")
        // Nothing is sent before the person has seen where the code leads.
        assertTrue(archive.requests.isEmpty())
        assertFalse(app.parts.state.connected)
        val asked = answer(false)
        assertTrue(asked, asked.contains("Connect to this archive?") && asked.contains("127.0.0.1:" + archive.link.address.substringAfterLast(':')))
        assertTrue(archive.requests.isEmpty())
        assertTrue(words().contains("Step 1 of 4") || words().contains("Paste the line"))
        press("Connect")
        assertEquals("Yes, connect", ShadowAlertDialog.getLatestAlertDialog().getButton(android.content.DialogInterface.BUTTON_POSITIVE).text.toString())
        answer(true)
        until { words().contains("Step 2 of 4") }

        assertTrue(words().contains("Android asks you twice now"))
        assertTrue(words(), words().contains("sends them to your firm's archive at 127.0.0.1") && words().contains("even when the app is closed or not in use"))
        press("I agree, allow messages")
        val rights = shadowOf(a.get()).lastRequestedPermission.requestedPermissions.toSet()
        assertEquals(setOf(Manifest.permission.READ_SMS, Manifest.permission.RECEIVE_SMS, Manifest.permission.RECEIVE_MMS, Manifest.permission.POST_NOTIFICATIONS), rights)
        assertTrue(words().contains("Allow restricted settings"))
        phone.allow(*rights.toTypedArray())
        a.pause().resume()
        assertTrue(words().contains("Step 3 of 4"))
        assertFalse(archive.requests.any { it.path.endsWith("/items") })

        press("Choose numbers to leave out")
        until { words().contains("From your newest talks") }
        all().filterIsInstance<Button>().first { it.contentDescription == "Leave out $ANNA" }.performClick()
        until { words().contains("Left out since") }
        press("Done")
        assertTrue(words().contains(ANNA))
        press("Start copying")
        assertTrue(words().contains("Step 4 of 4"))
        press("Not now")
        assertTrue(words().contains("Archiving is on"))
        assertNotNull(shadowOf(app).nextStartedService)

        press("Look for new messages now")
        until { archive.texts == listOf("work") && words().contains("1 message copied") }
        assertTrue(words().contains("Every message has been copied."))
    }

    /** What is copied can't be taken back, so the app asks first, and "Cancel" changes nothing. */
    @Test
    fun archivingANumberAgainAsksFirst() {
        home()
        app.parts.engine.setLeftOut(ANNA, "Anna", true)
        press("Left-out numbers")
        press("Archive again")
        assertTrue("nothing changes before the answer", app.parts.store.leftOut().single().out)
        assertEquals("Archive Anna again?\nNew messages with Anna are copied from now on, and the archive never deletes them. The older ones stay out.", answer(false))
        assertTrue(app.parts.store.leftOut().single().out)
        assertTrue(words().contains("Left out since"))
        press("Archive again")
        answer(true)
        until { words().contains("No number is left out.") }
        assertFalse(app.parts.store.leftOut().single().out)
    }

    @Test
    fun aCodeThatTheArchiveDoesNotKnow() {
        open()
        archive.key = "replaced"
        press("Paste the line instead")
        all().filterIsInstance<EditText>().single().setText(line)
        press("Connect")
        answer(true)
        until { words().contains("doesn't know this code") }
        assertFalse(app.parts.state.connected)
        archive.close()
        press("Connect")
        answer(true)
        until { words().contains("can't be reached") }
    }

    @Test
    fun theLineIsNotShownOutsideTheApp() {
        open()
        val secure = android.view.WindowManager.LayoutParams.FLAG_SECURE
        assertEquals(0, a.get().window.attributes.flags and secure)
        press("Paste the line instead")
        assertEquals("no screenshot, and nothing in the list of the last apps", secure, a.get().window.attributes.flags and secure)
        press("Back")
        assertEquals(0, a.get().window.attributes.flags and secure)
        val scan = Robolectric.buildActivity(ScanActivity::class.java).create()
        assertEquals(secure, scan.get().window.attributes.flags and secure)
        scan.destroy()
    }

    @Test
    @Config(sdk = [26])
    fun olderVersionsOfAndroidAskOneQuestion() {
        phone.forbid(Manifest.permission.READ_SMS)
        phone.connect(archive, started = false)
        open()
        assertTrue(words().contains("Step 2 of 4"))
        assertTrue(words().contains("Android asks you now whether the app may read text messages"))
        assertFalse(words().contains("twice"))
        press("I agree, allow messages")
        assertEquals(setOf(Manifest.permission.READ_SMS, Manifest.permission.RECEIVE_SMS, Manifest.permission.RECEIVE_MMS), shadowOf(a.get()).lastRequestedPermission.requestedPermissions.toSet())
    }

    /** Android may have given the right long ago. A new connection still starts only after the person has agreed to it. */
    @Test
    fun everyNewConnectionAsksForAYes() {
        phone.sms(ANNA, "work", ago = 60)
        phone.connect(archive, started = false)
        open()
        assertTrue(words().contains("Step 2 of 4") && words().contains("What this app collects"))
        press("I don't agree")
        assertTrue(answer(false).contains("Disconnect this phone?"))
        a.pause().resume()
        assertTrue("no answer is not a yes", words().contains("Step 2 of 4"))
        assertFalse(app.parts.state.agreed)
        press("I agree, allow messages")
        assertNull("the right is there already", shadowOf(a.get()).lastRequestedPermission)
        assertTrue(words().contains("Step 3 of 4"))
        assertFalse(archive.requests.any { it.path.endsWith("/items") })
        app.parts.state.unlink()
        assertFalse("the yes belongs to one connection", app.parts.state.agreed)
    }

    @Test
    fun aPhoneThatHasTheAppFromThePlayStoreIsNotToldOfABlock() {
        phone.forbid(Manifest.permission.READ_SMS)
        phone.connect(archive, started = false)
        shadowOf(app.packageManager).setInstallSourceInfo(app.packageName, "com.android.vending", "com.android.vending")
        open()
        assertTrue(words().contains("Step 2 of 4"))
        assertFalse(words().contains("Did Android block it?"))
    }

    @Test
    fun thePrivacyPolicyOpens() {
        open()
        press("Privacy policy")
        assertEquals("https://github.com/lindenaaron1/archive-suite/blob/main/ANDROID-PRIVACY.md", shadowOf(a.get()).nextStartedActivity.dataString)
    }

    @Test
    fun theStepThatKeepsTheAppRunning() {
        stopsUnused(true)
        phone.connect(archive)
        open()
        assertTrue(words().contains("Step 4 of 4"))
        assertTrue(words().contains("Android stops apps to save battery"))
        assertTrue(words().contains("Pause app activity if unused"))
        press("Open that setting")
        // Android's own screen for it, started in the way Android asks for.
        val started = shadowOf(a.get()).nextStartedActivityForResult
        assertTrue(started.requestCode > 0)
        assertEquals(android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS, started.intent.action)
        assertEquals("package:" + app.packageName, started.intent.dataString)
        // The owner of the archive reads it too, as long as it is so.
        assertTrue(app.problems().any { it.contains("Pause app activity if unused") })

        // One of the two is done: the step stays with the other one.
        stopsUnused(false)
        a.pause().resume()
        shadowOf(Looper.getMainLooper()).idle()
        assertTrue(words().contains("Step 4 of 4"))
        assertFalse(words().contains("Pause app activity if unused"))
        assertFalse(app.parts.state.askedBattery)
        press("Let it run in the background")
        assertEquals(android.provider.Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, shadowOf(a.get()).nextStartedActivity.action)
        shadowOf(app.getSystemService(android.os.PowerManager::class.java)).setIgnoringBatteryOptimizations(app.packageName, true)
        a.pause().resume()
        shadowOf(Looper.getMainLooper()).idle()
        assertTrue(words().contains("Archiving is on"))
        assertTrue("the step doesn't come again", app.parts.state.askedBattery)
        assertFalse(app.problems().any { it.contains("unused") })
    }

    @Test
    fun aPhoneThatStopsUnusedAppsSaysSoOnTheFirstScreenOfTheState() {
        stopsUnused(true)
        home()
        shadowOf(Looper.getMainLooper()).idle()
        assertTrue(words().contains("Pause app activity if unused"))
        press("Open that setting")
        assertEquals(android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS, shadowOf(a.get()).nextStartedActivityForResult.intent.action)
    }

    @Test
    fun noticesThatAreSwitchedOff() {
        shadowOf(app.getSystemService(android.app.NotificationManager::class.java)).setNotificationsEnabled(false)
        home()
        assertTrue(words().contains("The notices of this app are switched off"))
        press("Allow notices")
        val started = shadowOf(a.get()).nextStartedActivity
        assertEquals(android.provider.Settings.ACTION_APP_NOTIFICATION_SETTINGS, started.action)
        assertEquals(app.packageName, started.getStringExtra(android.provider.Settings.EXTRA_APP_PACKAGE))
        // Only for the person at the phone: it keeps no message from the archive.
        assertFalse(app.problems().any { it.contains("notices") })
    }

    @Test
    fun aKeyStoreThatDoesNotAnswerStandsInFrontOfEverything() {
        phone.connect(archive)
        app.parts.state.askedBattery = true
        val good = app.makeBox
        phone.restart()
        app.makeBox = { throw BoxBusy() }
        open()
        assertTrue(words().contains("The phone's key store doesn't answer"))
        assertTrue(words().contains("Nothing is lost"))
        press("Try again")
        until { words().contains("The key store still doesn't answer.") }
        app.makeBox = good
        press("Try again")
        until { words().contains("Archiving is on") }
        assertTrue(app.parts.state.connected)
    }

    @Test
    fun afterALostKeyTheFirstScreenSaysWhy() {
        phone.connect(archive)
        phone.restart()
        app.makeBox = { Box(javax.crypto.spec.SecretKeySpec(ByteArray(32) { 9 }, "AES")) }
        app.runEngine()
        open()
        assertTrue(words().contains("Step 1 of 4"))
        assertTrue(words().contains("This phone lost the key"))
        press("Paste the line instead")
        all().filterIsInstance<EditText>().single().setText(line)
        press("Connect")
        answer(true)
        until { words().contains("Step 2 of 4") }
        assertFalse(app.lost)
    }

    @Test
    fun theNumberIsKeptWithTheSimThatSendsTexts() {
        org.robolectric.shadows.ShadowSubscriptionManager.setDefaultSmsSubscriptionId(2)
        home()
        press("Names and my number")
        all().filterIsInstance<EditText>().single().setText(ME)
        press("Save")
        assertEquals("2", app.parts.state.numberSim)
        phone.sms(ANNA, "on the second card", sim = 2)
        phone.sms(BEN, "on the first card", sim = 1)
        run()
        val items = archive.items.values.associateBy { it.getString("text") }
        assertEquals(ME, items.getValue("on the second card").getString("account"))
        assertFalse(items.getValue("on the first card").has("account"))
    }

    private fun messagesApp() {
        val name = ComponentName("com.example.messages", "com.example.messages.Main")
        shadowOf(app.packageManager).addActivityIfNotPresent(name)
        shadowOf(app.packageManager).addIntentFilterForActivity(name, IntentFilter(Intent.ACTION_MAIN).apply { addCategory(Intent.CATEGORY_LAUNCHER) })
        org.robolectric.shadows.ShadowTelephony.ShadowSms.setDefaultSmsPackage("com.example.messages")
    }

    @Test
    fun theRcsTest() {
        messagesApp()
        phone.time = System.currentTimeMillis()
        phone.connect(archive)
        app.parts.state.askedBattery = true
        open()
        assertTrue(words().contains("Nobody has checked yet whether RCS chats are copied"))
        press("Check it now")
        assertTrue(words().contains("shows a small lock on the send button"))
        press("Look for it")
        assertTrue(words().contains("First press Open my messages app"))
        press("Open my messages app")
        assertEquals("com.example.messages", shadowOf(a.get()).nextStartedActivity.component!!.packageName)
        assertEquals("nothing came", Rcs.MISSING, RcsCheck.look(app) {})
        phone.sms(ANNA, "a chat", sent = true)
        press("Look for it")
        until { words().contains("this message is in the message store") }
        assertTrue(words().contains("If the chat had no lock on the send button, test once more"))
        assertEquals(Rcs.KEPT, app.parts.state.rcs)
        app.parts.state.rcs = Rcs.MISSING
        press("Back")
        assertTrue(words().contains("RCS chats don't show up"))
        press("Show me how")
        assertTrue(words().contains("Switch Turn on RCS chats off"))
        press("I have switched RCS chats off")
        assertEquals(Rcs.OFF, app.parts.state.rcs)
    }

    /** RCS can be on without a chat that uses it: the first one would be missing without a word. */
    @Test
    fun aPhoneWithoutAnRcsChatIsAskedAgain() {
        home()
        press("Check it now")
        press("No chat says \"RCS message\"")
        assertEquals(Rcs.NONE, app.parts.state.rcs)
        assertTrue(words(), words().contains("there is nothing to test now"))
        assertFalse(words().contains("RCS chats are off"))
        press("Back")
        assertTrue("nothing to look at for a month", noButton("Check it now"))
        assertTrue(Problems.list(app).none { it.kind == Problem.Kind.RCS_UNKNOWN })
        // Somebody who sees a first RCS chat needn't wait.
        press("RCS chats")
        press("Test again")
        assertEquals(Rcs.UNKNOWN, app.parts.state.rcs)
        press("No chat says \"RCS message\"")
        press("Back")

        app.parts.state.rcsNoneAt = System.currentTimeMillis() - State.RCS_AGAIN - 1000
        assertTrue(Problems.list(app).any { it.kind == Problem.Kind.RCS_UNKNOWN && it.tell })
        press("RCS chats")
        assertTrue(words().contains("Open a chat whose text box says"))
        press("Back")
        assertTrue(words(), words().contains("A month ago no chat on this phone used RCS"))
        press("Check it now")
        press("No chat says \"RCS message\"")
        assertTrue(words().contains("there is nothing to test now"))
        press("Back")
        assertTrue("asked again only after another month", noButton("Check it now"))
    }

    @Test
    fun namesOnlyIfThePersonWants() {
        home()
        press("Names and my number")
        val names = all().filterIsInstance<android.widget.Switch>().single()
        assertFalse(names.isChecked)
        names.performClick()
        assertEquals(listOf(Manifest.permission.READ_CONTACTS), shadowOf(a.get()).lastRequestedPermission.requestedPermissions.toList())
        all().filterIsInstance<EditText>().single().setText(ME)
        press("Save")
        phone.sms(ANNA, "hello")
        run()
        assertEquals(ME, archive.items.values.single().getString("account"))
        assertFalse(archive.items.values.single().getJSONObject("from").has("name"))
    }

    @Test
    fun disconnecting() {
        phone.connect(archive)
        app.parts.state.askedBattery = true
        archive.disturb = { "cut" }
        phone.sms(ANNA, "waits")
        run()
        open()
        press("Disconnect this phone")
        val dialog = ShadowAlertDialog.getLatestAlertDialog()
        assertTrue(shadowOf(dialog).message.contains("1 message has not been copied yet"))
        assertTrue(shadowOf(dialog).message.contains("look in step 3 whether they are there"))
        dialog.getButton(android.content.DialogInterface.BUTTON_POSITIVE).performClick()
        until { words().contains("Step 1 of 4") }
        assertFalse(app.parts.state.connected)
        assertEquals(0, app.parts.store.count())
    }

    private fun disconnect() {
        press("Disconnect this phone")
        ShadowAlertDialog.getLatestAlertDialog().getButton(android.content.DialogInterface.BUTTON_POSITIVE).performClick()
        shadowOf(Looper.getMainLooper()).idle()
    }

    /** Something else holds the thread that works beside the screen. */
    @Test
    fun disconnectWaitsForNothingElse() {
        home()
        run()
        val end = java.util.concurrent.CountDownLatch(1)
        app.work.execute { end.await(30, java.util.concurrent.TimeUnit.SECONDS) }
        try {
            disconnect()
            until { !app.parts.state.connected }
            phone.sms(ANNA, "after the press")
            phone.pass(1)
            app.runEngine()
            assertEquals(0, archive.items.size)
            until { words().contains("Step 1 of 4") }
        } finally {
            end.countDown()
        }
    }

    /** The test for RCS chats looks for up to 20 seconds. */
    @Test
    fun theRcsTestHoldsUpNothing() {
        messagesApp()
        phone.time = System.currentTimeMillis()
        home()
        press("Check it now")
        press("Open my messages app")
        press("Look for it")
        val began = System.currentTimeMillis()
        press("Back")
        disconnect()
        until { words().contains("Step 1 of 4") }
        press("Paste the line instead")
        all().filterIsInstance<EditText>().single().setText(line)
        press("Connect")
        answer(true)
        until { words().contains("Step 2 of 4") }
        assertTrue("connected again while the test still looks", System.currentTimeMillis() - began < 15_000)
    }

    /** The archive waits with its answer until this is counted down. */
    private fun slowly() = java.util.concurrent.CountDownLatch(1).also { go ->
        archive.disturb = { _ ->
            go.await(20, java.util.concurrent.TimeUnit.SECONDS)
            null
        }
    }

    private fun pasted() {
        press("Paste the line instead")
        all().filterIsInstance<EditText>().single().setText(line)
        press("Connect")
        answer(true)
    }

    private fun noButton(text: String) = all().filterIsInstance<Button>().none { it.text.toString() == text }

    /** True if a dialog over the screen says that the archive doesn't know the code. */
    private fun toldInADialog(before: android.app.AlertDialog) = ShadowAlertDialog.getLatestAlertDialog().let { it !== before && it.isShowing && shadowOf(it).message.contains("doesn't know this code") }

    @Test
    fun thePhoneIsTurnedWhileItConnectsWithTheLine() {
        val go = slowly()
        open()
        pasted()
        assertTrue(words(), words().contains("Connecting…"))
        a.recreate()
        shadowOf(Looper.getMainLooper()).idle()
        assertTrue(words(), words().contains("Paste the line") && words().contains("Connecting…"))
        assertTrue("not a second time", noButton("Connect"))
        go.countDown()
        until { words().contains("Step 2 of 4") }
    }

    @Test
    fun theReasonIsToldAfterThePhoneWasTurned() {
        val go = slowly()
        archive.key = "replaced"
        open()
        pasted()
        val asked = ShadowAlertDialog.getLatestAlertDialog()
        a.recreate()
        shadowOf(Looper.getMainLooper()).idle()
        go.countDown()
        until { !noButton("Connect") && toldInADialog(asked) }
        ShadowAlertDialog.getLatestAlertDialog().dismiss()
        a.pause().resume()
        assertFalse("only once", ShadowAlertDialog.getLatestAlertDialog().isShowing)
    }

    @Test
    fun theReasonIsToldAfterThePersonWentBack() {
        val go = slowly()
        archive.key = "replaced"
        open()
        pasted()
        val asked = ShadowAlertDialog.getLatestAlertDialog()
        press("Back")
        assertTrue(words(), words().contains("Connecting…"))
        go.countDown()
        until { !noButton("Scan the code") && toldInADialog(asked) }
        assertFalse(app.parts.state.connected)
    }

    /**
     * The archive says no to the key of this phone, and the screen shows it. The screen has begun a run of its own, which
     * told the archive that all is well. For an hour after that the app asks only when it has a message to send.
     */
    private fun noLongerKnown() {
        archive.key = "replaced"
        phone.sms(ANNA, "x")
        app.runEngine()
        assertNotNull("The archive has not said no", app.parts.state.refused)
        a.pause().resume()
    }

    /** "Connect again" has to wait for its turn. Meanwhile the person thinks better of it. */
    @Test
    fun disconnectIsTheLastWordWhileThePhoneConnectsAgain() {
        home()
        noLongerKnown()
        archive.key = archive.link.key
        val go = java.util.concurrent.CountDownLatch(1)
        app.work.execute { go.await(20, java.util.concurrent.TimeUnit.SECONDS) }
        press("Connect again")
        pasted()
        press("Back")
        press("Back")
        disconnect()
        // Through with it, and the connecting has still not begun.
        until { words().contains("Step 1 of 4") }
        assertTrue(app.connecting)
        go.countDown()
        until { !app.connecting && !noButton("Scan the code") }
        assertFalse(app.parts.state.connected)
        assertTrue(words(), words().contains("Step 1 of 4"))
    }

    /** The same, and the attempt that was given up fails: nobody complains about its code. */
    @Test
    fun nothingIsToldAboutAnAttemptThatWasGivenUp() {
        home()
        noLongerKnown()
        val go = java.util.concurrent.CountDownLatch(1)
        app.work.execute { go.await(20, java.util.concurrent.TimeUnit.SECONDS) }
        press("Connect again")
        pasted()
        press("Back")
        press("Back")
        disconnect()
        until { words().contains("Step 1 of 4") }
        val asked = ShadowAlertDialog.getLatestAlertDialog()
        go.countDown()
        until { !app.connecting && !noButton("Scan the code") }
        assertTrue("a sentence about the code", asked === ShadowAlertDialog.getLatestAlertDialog())
        assertNull(app.untold)
    }

    /** What the test for RCS chats finds after a disconnect belongs to nothing any more. */
    @Test
    fun theRcsTestSaysNothingAfterADisconnect() {
        messagesApp()
        phone.time = System.currentTimeMillis()
        home()
        press("Check it now")
        press("Open my messages app")
        press("Look for it")
        press("Back")
        disconnect()
        until { words().contains("Step 1 of 4") }
        phone.time = System.currentTimeMillis()
        phone.sms(ANNA, "a chat", sent = true)
        until { Thread.getAllStackTraces().values.none { s -> s.any { it.className.contains("RcsCheck") } } }
        shadowOf(Looper.getMainLooper()).idle()
        assertEquals(Rcs.UNKNOWN, app.parts.state.rcs)
    }

    /** What the scanner gives back. */
    private fun scanned() {
        press("Scan the code")
        val asked = shadowOf(a.get()).nextStartedActivityForResult
        shadowOf(a.get()).receiveResult(asked.intent, android.app.Activity.RESULT_OK, Intent().putExtra(ScanActivity.LINE, line))
        shadowOf(Looper.getMainLooper()).idle()
        answer(true)
    }

    /** The archive takes its time. The screen says so, also when it is made anew meanwhile. */
    @Test
    fun aSentenceStaysWhileThePhoneConnectsAfterAScan() {
        phone.allow(Manifest.permission.CAMERA)
        val go = java.util.concurrent.CountDownLatch(1)
        archive.disturb = { _ ->
            go.await(20, java.util.concurrent.TimeUnit.SECONDS)
            null
        }
        open()
        scanned()
        assertTrue(words(), words().contains("Connecting…") && words().contains("up to two minutes"))
        assertFalse("not a second time", words().contains("Scan the code"))
        a.recreate()
        shadowOf(Looper.getMainLooper()).idle()
        assertTrue(words(), words().contains("Connecting…"))
        go.countDown()
        until { !words().contains("Connecting…") }
        until { words().contains("Step 2 of 4") }
    }

    @Test
    fun aScanOfACodeThatDoesNotWorkGivesTheButtonsBack() {
        phone.allow(Manifest.permission.CAMERA)
        open()
        archive.key = "replaced"
        scanned()
        until { words().contains("Scan the code") }
        assertTrue(shadowOf(ShadowAlertDialog.getLatestAlertDialog()).message.contains("doesn't know this code"))
        assertFalse(app.parts.state.connected)
    }

    @Test
    fun theReasonOfTheArchiveStandsBesideAMessageItDidNotTake() {
        phone.connect(archive)
        app.parts.state.askedBattery = true
        archive.instead = { "refused" }
        phone.sms(ANNA, "not taken")
        run()
        open()
        assertTrue(words(), words().contains("The archive did not take 1 message."))
        assertTrue(words(), words().contains("The archive said: ${FakeArchive.REFUSED}"))
    }

    /** A picture message that the phone has not finished: the button looks again a minute later by itself. */
    @Test
    fun lookingNowComesBackForAMessageThatIsNotFinished() {
        fun soon() = androidx.work.WorkManager.getInstance(app).getWorkInfosForUniqueWork("soon").get().any { !it.state.isFinished }
        phone.connect(archive)
        app.parts.state.askedBattery = true
        run()
        open()
        assertFalse(soon())
        phone.mms(ANNA, listOf(ME), listOf(ANNA), "half there", listOf("p.jpg" to null))
        press("Look for new messages now")
        until { soon() }
        assertEquals(0, archive.items.size)
    }

    /** The same while the archive can't be reached. */
    @Test
    fun lookingNowComesBackAlsoWhenTheArchiveCantBeReached() {
        fun soon() = androidx.work.WorkManager.getInstance(app).getWorkInfosForUniqueWork("soon").get().any { !it.state.isFinished }
        app.settle = Engine.SETTLE
        phone.connect(archive)
        app.parts.state.askedBattery = true
        run()
        open()
        archive.disturb = { "cut" }
        phone.sms(ANNA, "makes the app ask the archive")
        phone.mms(ANNA, listOf(ME), listOf(ANNA), "new", listOf("p.jpg" to picture(300)))
        press("Look for new messages now")
        until { soon() }
        assertTrue(app.parts.state.offline)
        assertEquals(1, app.parts.store.waiting())
    }

    /** Nothing may be cut off: every text needs the height that its words take. */
    private fun allReadable(what: String) {
        for (s in MainActivity.Screen.entries) {
            val way = stateFor(s)
            val out = android.os.Bundle().apply { putStringArrayList("path", way) }
            a = Robolectric.buildActivity(MainActivity::class.java).create(out).start().restoreInstanceState(out).resume().visible()
            shadowOf(Looper.getMainLooper()).idle()
            assertTrue("$what: $s is not the screen that is shown:\n${words()}", words().contains(marks.getValue(s)))
            for (t in all().filterIsInstance<TextView>().filter { it.visibility == View.VISIBLE && it.text.isNotEmpty() && it.layout != null }) {
                assertTrue("$what, $s: \"${t.text.take(40)}\" is cut off", t.height >= t.layout.height + t.paddingTop + t.paddingBottom)
                assertTrue("$what, $s: \"${t.text.take(40)}\" is wider than the screen", t.width <= a.get().resources.displayMetrics.widthPixels)
            }
            for (b in all().filterIsInstance<Button>()) assertTrue("$what, $s: ${b.text} is too small to press", b.height >= 48 * a.get().resources.displayMetrics.density - 1)
            a.pause().stop().destroy()
            stateBack()
        }
    }

    /** Words that only this screen shows. */
    private val marks = mapOf(
        MainActivity.Screen.KEYS to "key store doesn't answer",
        MainActivity.Screen.WELCOME to "This phone lost the key",
        MainActivity.Screen.PASTE to "Line from the web page",
        MainActivity.Screen.MESSAGES to "Did Android block it?",
        MainActivity.Screen.FIRST_OUT to "Is there anybody to leave out?",
        MainActivity.Screen.BATTERY to "Keep it running",
        MainActivity.Screen.HOME to "Look for new messages now",
        MainActivity.Screen.LEFT_OUT to "A group is still copied",
        MainActivity.Screen.NAMES to "Send names from my contacts",
        MainActivity.Screen.RCS to "Open my messages app",
        MainActivity.Screen.ABOUT to "MIT licence",
    )

    @Test
    @Config(sdk = [36], qualifiers = "w360dp-h640dp-xhdpi", fontScale = 2.0f)
    fun everyScreenWithALargeFont() {
        stopsUnused(true)
        phone.connect(archive)
        app.parts.engine.setLeftOut(ANNA, "Anna", true)
        allReadable("large font")
    }

    @Test
    @Config(sdk = [26], qualifiers = "w320dp-h480dp-night-mdpi")
    fun everyScreenOnAnOldSmallPhoneInTheDark() {
        phone.connect(archive)
        allReadable("old phone")
    }

    /** Words stand out from what is behind them, as the rules for readable pages ask (4.5 to 1). */
    @Test
    fun colorsInLightAndDark() {
        fun light(c: Int): Double = listOf(android.graphics.Color.red(c) to 0.2126, android.graphics.Color.green(c) to 0.7152, android.graphics.Color.blue(c) to 0.0722).sumOf { (v, w) ->
            val s = v / 255.0
            w * if (s <= 0.03928) s / 12.92 else Math.pow((s + 0.055) / 1.055, 2.4)
        }
        for (mode in listOf("notnight", "night")) {
            org.robolectric.RuntimeEnvironment.setQualifiers("+$mode")
            for ((front, back) in listOf(R.color.text to R.color.card, R.color.text to R.color.page, R.color.text to R.color.warn_back, R.color.weak to R.color.card, R.color.weak to R.color.page, R.color.link to R.color.card, R.color.title to R.color.page, R.color.on_brand to R.color.brand, R.color.good to R.color.card)) {
                val (x, y) = listOf(light(app.getColor(front)), light(app.getColor(back))).sortedDescending()
                assertTrue("$mode: ${app.resources.getResourceEntryName(front)} on ${app.resources.getResourceEntryName(back)}", (x + 0.05) / (y + 0.05) >= 4.5)
            }
        }
    }

    @Test
    fun theAppAsksForNoRightToSend() {
        val rights = app.packageManager.getPackageInfo(app.packageName, android.content.pm.PackageManager.GET_PERMISSIONS).requestedPermissions!!.toSet()
        assertFalse(rights.contains(Manifest.permission.SEND_SMS))
        assertFalse(rights.any { it.contains("WRITE") })
        assertEquals(ActivityInfo::class.java, app.packageManager.getActivityInfo(ComponentName(app, ScanActivity::class.java), 0).also { assertFalse(it.exported) }.javaClass)
    }
}
