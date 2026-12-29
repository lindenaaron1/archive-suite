package io.github.lindenaaron1.archivesuite

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.security.ProviderException
import javax.crypto.SecretKey
import javax.crypto.spec.SecretKeySpec

/** The phone's own key: when it is lost, and when the key store only doesn't answer for a while. */
class KeysTest : BaseTest() {
    /** A key store that can fail as often as a test wants. */
    private class Keys(var key: SecretKey? = null, var failures: Int = 0) : Box.PhoneKeys {
        var asked = 0
        var made = 0

        /** How often it says that there is no key, though there is one. */
        var blind = 0

        override fun get(): SecretKey? {
            asked += 1
            if (failures > 0) {
                failures -= 1
                throw ProviderException("The key store is busy.")
            }
            if (blind > 0) {
                blind -= 1
                return null
            }
            return key
        }

        override fun make(): SecretKey = SecretKeySpec(ByteArray(32) { 3 }, "AES").also {
            key = it
            made += 1
        }

        override fun forget() {
            key = null
        }
    }

    private val pauses = ArrayList<Long>()
    private fun box(keys: Keys) = Box.ofPhone(app, keys, pauses::add)

    @Test
    fun theKeyIsMadeOnceAndFoundAgain() {
        val keys = Keys()
        val locked = box(keys).lock("a text".toByteArray(), "about")
        assertEquals(1, keys.made)
        assertArrayEquals("a text".toByteArray(), box(keys).open(locked, "about"))
        assertEquals(1, keys.made)
        assertTrue(pauses.isEmpty())
    }

    @Test
    fun aKeyStoreThatFailsTwiceIsAskedAThirdTime() {
        val keys = Keys()
        val locked = box(keys).lock("a text".toByteArray(), "about")
        keys.failures = 2
        assertArrayEquals("a text".toByteArray(), box(keys).open(locked, "about"))
        assertEquals(listOf(300L, 600L), pauses)
    }

    @Test
    fun aKeyStoreThatDoesNotAnswerIsBusyAndNothingIsLost() {
        val keys = Keys()
        val locked = box(keys).lock("a text".toByteArray(), "about")
        keys.failures = 3
        try {
            box(keys)
            fail()
        } catch (_: BoxBusy) {
        }
        // Later it answers again, and everything is as it was.
        assertArrayEquals("a text".toByteArray(), box(keys).open(locked, "about"))
    }

    @Test
    fun aKeyThatIsGoneIsLost() {
        val keys = Keys()
        box(keys)
        keys.key = null
        try {
            box(keys)
            fail()
        } catch (_: BoxLost) {
        }
        assertEquals("no new key is made in its place without anybody knowing", 1, keys.made)
        assertEquals("it was asked three times before the key counted as lost", 4, keys.asked)
    }

    /** Newer versions of Android answer "there is no key" for other faults of the key store too. */
    @Test
    fun aKeyStoreThatSaysOnceThatThereIsNoKeyIsAskedAgain() {
        val keys = Keys()
        val locked = box(keys).lock("a text".toByteArray(), "about")
        keys.blind = 1
        assertArrayEquals("a text".toByteArray(), box(keys).open(locked, "about"))
        assertEquals(listOf(300L), pauses)
        assertEquals(1, keys.made)
    }

    @Test
    fun aKeyStoreThatSaysNoKeyAndThenFailsIsBusyAndNotLost() {
        val keys = Keys()
        val locked = box(keys).lock("a text".toByteArray(), "about")
        keys.blind = 2
        keys.failures = 1
        try {
            box(keys)
            fail()
        } catch (_: BoxBusy) {
        }
        assertArrayEquals("a text".toByteArray(), box(keys).open(locked, "about"))
    }

    @Test
    fun anotherKeyThanTheOneThatLockedIsLostToo() {
        val keys = Keys()
        box(keys)
        keys.key = SecretKeySpec(ByteArray(32) { 4 }, "AES")
        try {
            box(keys)
            fail()
        } catch (_: BoxLost) {
        }
    }

    @Test
    fun aClosedBoxOpensAndLocksNothing() {
        val box = Box.closed()
        assertTrue(box.closed)
        for (use in listOf<() -> Any>({ box.lock(ByteArray(3), "a") }, { box.open(ByteArray(40), "a") })) {
            try {
                use()
                fail()
            } catch (_: BoxBusy) {
            }
        }
    }

    @Test
    fun aBusyKeyStoreKeepsTheConnectionAndTheQueue() {
        phone.connect(archive)
        archive.disturb = { "cut" }
        phone.sms(ANNA, "waits through it")
        app.runEngine()
        assertEquals(1, app.parts.store.count())
        archive.disturb = null

        val good = app.makeBox
        phone.restart()
        app.makeBox = { throw BoxBusy() }
        phone.pass(1)
        val asked = archive.requests.size
        assertEquals(Engine.Outcome.LATER, app.runEngine().outcome)
        assertTrue(app.parts.closed)
        assertEquals(asked, archive.requests.size)
        assertEquals(listOf(Problem.Kind.KEYS), Problems.list(app).map { it.kind })
        assertEquals("Archiving has stopped", Words.status(app).first)
        assertFalse(app.lost)
        assertTrue("the link is still there", app.parts.state.connected)

        // The key store answers again.
        app.makeBox = good
        phone.pass(1)
        assertEquals(Engine.Outcome.DONE, app.runEngine().outcome)
        assertFalse(app.parts.closed)
        assertEquals(listOf("waits through it"), archive.texts)
        assertEquals(0, app.parts.store.count())
    }
}
