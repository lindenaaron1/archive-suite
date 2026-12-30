package io.github.lindenaaron1.archivesuite

import android.content.ContentUris
import android.content.ContentValues
import android.content.Context
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.Telephony
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.uiautomator.By
import androidx.test.uiautomator.BySelector
import androidx.test.uiautomator.StaleObjectException
import androidx.test.uiautomator.UiDevice
import androidx.test.uiautomator.UiObject2
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.util.regex.Pattern

/*
 * The parts of the test on a real Android that run on the phone. android/emulator/run.ts starts them one after the other and
 * looks into the archive in between.
 */
private val context: Context get() = InstrumentationRegistry.getInstrumentation().targetContext
private val arguments get() = InstrumentationRegistry.getArguments()

/** What a part could not do as on a phone. It goes into the output of the test, where android/emulator/run.ts looks for it. */
private fun said(what: String) = InstrumentationRegistry.getInstrumentation().sendStatus(0, Bundle().apply { putString("stream", "NOT AS PLANNED: $what") })

/** The same made-up picture on both sides: run.ts compares its bytes. */
private fun picture(size: Int) = ByteArray(size) { (it * 31 % 251).toByte() }

/** Puts made-up messages into the phone's own store. The app itself can't: run.ts allows it for these moments only. */
@RunWith(AndroidJUnit4::class)
class Messages {
    private fun values(vararg pairs: Pair<String, Any?>) = ContentValues().apply {
        for ((k, v) in pairs) when (v) {
            is Int -> put(k, v)
            is Long -> put(k, v)
            is String -> put(k, v)
        }
    }

    /**
     * Writes a message. Android 17 hides a message from other apps if another program than the phone's own messages app wrote
     * it, unless the writer says that it is an ordinary one. Older versions don't know that word.
     */
    private fun write(where: String, message: ContentValues): Uri {
        val r = context.contentResolver
        if (Build.VERSION.SDK_INT >= 37) {
            val ordinary = ContentValues(message).apply { put("restricted", false) }
            val made = try { r.insert(Uri.parse(where), ordinary) } catch (_: RuntimeException) { null }
            if (made != null) return made
            said("this Android doesn't let the test say that a message is an ordinary one")
        }
        return r.insert(Uri.parse(where), message) ?: throw AssertionError("The message store did not take the message.")
    }

    private fun sms(address: String, text: String, sent: Boolean, minutesAgo: Long) {
        val at = System.currentTimeMillis() - minutesAgo * 60_000
        write(if (sent) "content://sms/sent" else "content://sms/inbox", values("address" to address, "body" to text, "date" to at, "date_sent" to at, "read" to 1))
    }

    /**
     * The talk a picture message belongs to. Where Android gives none to an app that is not the phone's own messages app, the
     * message goes without one, and the test says so.
     */
    private fun talkOf(people: Set<String>): Long? = try {
        Telephony.Threads.getOrCreateThreadId(context, people)
    } catch (e: RuntimeException) {
        said("this Android gives the test no talk for a picture message, so the message names none ($e)")
        null
    }

    private fun mms(from: String?, to: List<String>, talk: Set<String>, text: String, picture: Int, minutesAgo: Long) {
        val r = context.contentResolver
        val at = System.currentTimeMillis() / 1000 - minutesAgo * 60
        val uri = write(
            if (from == null) "content://mms/sent" else "content://mms/inbox",
            values("thread_id" to talkOf(talk), "date" to at, "date_sent" to at, "m_type" to if (from == null) 128 else 132, "v" to 18, "ct_t" to "application/vnd.wap.multipart.related", "read" to 1, "m_id" to "made-up-$at"),
        )
        val id = ContentUris.parseId(uri)
        for ((address, type) in listOf((from ?: "insert-address-token") to 137) + to.map { it to 151 }) assertNotNull(r.insert(Uri.parse("content://mms/$id/addr"), values("address" to address, "type" to type, "charset" to 106)))
        assertNotNull(r.insert(Uri.parse("content://mms/$id/part"), values("mid" to id, "seq" to 0, "ct" to "text/plain", "chset" to 106, "cl" to "text_0.txt", "text" to text)))
        if (picture > 0) {
            val part = r.insert(Uri.parse("content://mms/$id/part"), values("mid" to id, "seq" to 1, "ct" to "image/jpeg", "name" to "photo.jpg", "cl" to "photo.jpg"))!!
            r.openOutputStream(part)!!.use { it.write(picture(picture)) }
        }
    }

    @Test
    fun older() {
        sms("+15555550101", "Older text received", false, 60 * 24 * 400)
        sms("+15555550101", "Older text sent", true, 60 * 24 * 399)
        sms("+15555550103", "Left out older", false, 60 * 24 * 30)
        mms("+15555550102", listOf("+15555550199"), setOf("+15555550102"), "Older picture", 90_000, 60 * 24 * 20)
        mms("+15555550103", listOf("+15555550199", "+15555550101"), setOf("+15555550103", "+15555550101"), "Older group", 0, 60 * 24 * 10)
        // Many more, older than all the others: copying them takes a while.
        for (i in 1..(arguments.getString("bulk")?.toInt() ?: 0)) sms("+15555550104", "Bulk text $i", false, 500L * 24 * 60 + i)
    }

    @Test
    fun newPicture() = mms("+15555550102", listOf("+15555550199"), setOf("+15555550102"), "New picture", 700_000, 0)

    /** Nothing was changed or deleted by the app. */
    @Test
    fun allStillThere() {
        fun count(uri: String) = context.contentResolver.query(Uri.parse(uri), arrayOf("_id"), null, null, null)!!.use { it.count }
        assertEquals(arguments.getString("sms")!!.toInt(), count("content://sms"))
        assertEquals(arguments.getString("mms")!!.toInt(), count("content://mms"))
    }
}

/** A person goes through the first steps. */
@RunWith(AndroidJUnit4::class)
class FirstSteps {
    private val device = UiDevice.getInstance(InstrumentationRegistry.getInstrumentation())
    private val scroll = By.pkg(BuildConfig.APPLICATION_ID).scrollable(true)

    /** `scrolls`: looks further down the app's own screen too. Not for a question that lies over the app: a wipe could close it. */
    private fun find(what: BySelector, seconds: Int = 30, scrolls: Boolean = true): UiObject2 {
        val end = System.currentTimeMillis() + seconds * 1000
        var down = true
        while (System.currentTimeMillis() < end) {
            device.findObject(what)?.let { return it }
            try {
                // A slow emulator says now and then that something isn't responding. A person would press Wait.
                val wait = device.findObject(By.res("android", "aerr_wait"))
                if (wait != null) {
                    wait.click()
                } else if (scrolls) {
                    val list = device.findObject(scroll)
                    if (list != null && !list.scroll(if (down) androidx.test.uiautomator.Direction.DOWN else androidx.test.uiautomator.Direction.UP, 0.5f)) down = !down
                }
            } catch (_: StaleObjectException) {
                // The screen changed in this moment.
            }
            device.waitForIdle(500)
        }
        val words = device.findObjects(By.pkg(Pattern.compile(".*"))).mapNotNull { try { it.text } catch (_: StaleObjectException) { null } }
        throw AssertionError("Not on the screen: $what. In front is ${device.currentPackageName}. There is: $words")
    }

    /**
     * Finds it and brings it away from the lower edge. There Android's own bar with the Home button lies over the app, and a
     * button that only begins to come out from under the bar is reported as if all of it could be pressed: a press on its
     * middle lands on Home. A person doesn't press what lies under the bar.
     */
    private fun reach(what: BySelector): UiObject2 {
        repeat(8) {
            val found = find(what)
            if (found.visibleCenter.y < device.displayHeight * 0.8) return found
            // At the end of the screen the app itself keeps its last button above the bar.
            val list = device.findObject(scroll) ?: return found
            val more = list.scroll(androidx.test.uiautomator.Direction.DOWN, 0.2f)
            device.waitForIdle(500)
            if (!more) return find(what)
        }
        return find(what)
    }

    /** Titles can have the same words as a button. Some versions of Android show the words of a button in capital letters. */
    private fun button(text: String) = By.clazz("android.widget.Button").text(Pattern.compile(Pattern.quote(text), Pattern.CASE_INSENSITIVE))

    /** Presses it. While messages are copied the app draws its first screen anew every few seconds, so a button can be gone in the moment it is found. */
    private fun press(what: BySelector, scrolls: Boolean = true) {
        repeat(5) {
            try {
                (if (scrolls) reach(what) else find(what, scrolls = false)).click()
                return
            } catch (_: StaleObjectException) {
                // Drawn anew in this moment: looked for again.
            }
        }
        (if (scrolls) reach(what) else find(what, scrolls = false)).click()
    }

    private fun press(text: String) = press(button(text))

    private fun openApp() = context.startActivity(context.packageManager.getLaunchIntentForPackage(BuildConfig.APPLICATION_ID)!!.addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK or android.content.Intent.FLAG_ACTIVITY_CLEAR_TASK))

    /** From the first screen to the question whether the address is the right one. */
    private fun connect() {
        openApp()
        press("Paste the line instead")
        find(By.clazz("android.widget.EditText")).text = arguments.getString("line")!!
        press("Connect")
        // The app shows where the code leads and asks before it sends anything there.
        find(By.textContains("10.0.2.2"), scrolls = false)
        press(button("Yes, connect"), scrolls = false)
    }

    private fun leaveOutTheNumber() {
        press("Choose numbers to leave out")
        // The app offers the newest talks. Where Android doesn't show them to the app, a person would type the number.
        val offer = By.desc(Pattern.compile("Leave out \\+?1?5555550103"))
        val offered = try { find(offer, 20) } catch (_: AssertionError) { null }
        if (offered != null) {
            press(offer)
        } else {
            said("the app doesn't offer the talk with the number to leave out, so the number is typed")
            find(By.clazz("android.widget.EditText")).text = "+15555550103"
            press("Leave out")
        }
        find(By.textContains("Left out since"))
        press("Done")
    }

    /** From "Start copying" to the first screen of a phone that archives. */
    private fun start() {
        press("Start copying")
        // The step that keeps the app running. It comes only where Android would stop the app.
        val later = try { find(button("Not now"), 20) } catch (_: AssertionError) { null }
        if (later != null) {
            press("Not now")
        } else {
            said("the step that keeps the app running did not come")
        }
        find(By.text("Archiving is on"))
        val begin = System.currentTimeMillis()
        while (!WatchService.running && System.currentTimeMillis() - begin < 15_000) Thread.sleep(200)
        assertTrue("the service runs", WatchService.running)
    }

    @Test
    fun setUp() {
        connect()
        press("I agree, allow messages")
        // Android's own questions: one for messages, and since Android 13 one for notices.
        val allow = By.res(Pattern.compile(".*:id/permission_allow_button"))
        press(allow, scrolls = false)
        // On a slow phone the second question can come late, or lie over the next step already.
        val end = System.currentTimeMillis() + 60_000
        while (System.currentTimeMillis() < end && (device.findObject(allow) != null || device.findObject(By.textContains("Step 3")) == null)) {
            try { device.findObject(allow)?.click() } catch (_: StaleObjectException) { /* It is gone already. */ }
            device.waitForIdle(500)
        }
        leaveOutTheNumber()
        start()
    }

    /** The person opens the app while it copies the older messages, and takes the connection off the phone. */
    @Test
    fun disconnect() {
        openApp()
        try {
            find(By.textStartsWith("Copying older messages"), 20, scrolls = false)
        } catch (_: AssertionError) {
            said("the app was not copying older messages when Disconnect was pressed")
        }
        press("Disconnect this phone")
        // The app asks first. Its question lies over the app, with Android's own button for yes.
        press(By.res("android", "button1"), scrolls = false)
        find(button("Scan the code"))
        // The app stays alive for a while. Whatever it still sent now would show in the archive's list of requests.
        Thread.sleep(20_000)
        find(button("Scan the code"))
        assertTrue("the service has ended", !WatchService.running)
    }

    /** The phone gets a new connection. The right to read messages is still there. */
    @Test
    fun connectAgain() {
        connect()
        // Android still allows the messages, but a new connection asks for a new yes.
        press("I agree, allow messages")
        find(By.textContains("Step 3"))
        // The archive gives a new phone the numbers that are left out on the owner's other phones.
        val known = try { find(By.textContains("5555550103"), 10) } catch (_: AssertionError) { null }
        if (known == null) {
            said("the new connection did not bring the left-out number along, so it is chosen again")
            leaveOutTheNumber()
        }
        start()
    }
}
