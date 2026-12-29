package io.github.lindenaaron1.archivesuite

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.util.Base64

/**
 * The app and the archive have to mean the same. contract.json was written by the archive's own code (android/contract); here
 * the app has to come to the same results. The other way round, this test writes down the requests that the app really makes,
 * and android/contract/contract.test.ts gives them to the archive's own code.
 */
class ContractTest : BaseTest() {
    private fun resource(name: String) = String(javaClass.classLoader!!.getResourceAsStream(name)!!.readBytes(), Charsets.UTF_8)
    private val contract by lazy { JSONObject(resource("contract.json")) }

    @Test
    fun theLineOfTheArchive() {
        val o = contract.getJSONObject("line")
        assertEquals(Link(o.getString("address"), o.getString("device"), o.getString("key")), Line.read(o.getString("text"), false))
    }

    @Test
    fun signatures() {
        for (s in contract.getJSONArray("signatures").objects()) {
            assertEquals(s.getString("signature"), Signer.sign(s.getString("key"), s.getLong("time"), s.getString("method"), s.getString("path"), Base64.getDecoder().decode(s.getString("body"))))
        }
    }

    @Test
    fun sameNumbers() {
        val pairs = contract.getJSONObject("numbers").getJSONArray("pairs").objects()
        assertTrue(pairs.size > 20)
        for (s in pairs) {
            val (a, b) = s.getString("a") to s.getString("b")
            assertEquals("$a and $b", s.getBoolean("same"), Numbers.same(a, b))
            assertEquals("$b and $a", s.getBoolean("same"), Numbers.same(b, a))
        }
    }

    /** A country with short numbers, and two numbers of two countries that share their last ten digits. */
    @Test
    fun shortNumbersAndTwoCountries() {
        assertTrue(Numbers.same("+4555501234", "55501234"))
        assertFalse(Numbers.same("+44 5555 550100", "+1 555 555 0100"))
    }

    @Test
    fun aListNamesEachNumberOnce() {
        assertEquals(listOf("+1 555 555 0100", "Bank"), Numbers.once(listOf("+1 555 555 0100", "(555) 555-0100", "Bank", "bank", "5555550100")))
    }

    @Test
    fun theRequestsOfTheApp() {
        // The numbers of the device and the key come from the contract, so that the archive's code can check the signatures.
        val line = contract.getJSONObject("line")
        archive.close()
        archive = FakeArchive { phone.time }
        for ((name, value) in listOf("device" to line.getString("device"), "key" to line.getString("key"))) Link::class.java.getDeclaredField(name).apply { isAccessible = true }.set(archive.link, value)
        archive.key = archive.link.key

        val large = picture(250_000)
        phone.sms(ANNA, "Older text, grüße 👋", ago = 50_000)
        phone.mms(BEN, listOf(ME), listOf(BEN), "A small picture", listOf("small.jpg" to picture(900)), subject = "Subject", ago = 40_000)
        phone.mms(null, listOf(ANNA, BEN), listOf(ANNA, BEN), "To both of you", listOf("large.jpg" to large), ago = 30_000)
        phone.mms(CARL, listOf(ME, BEN), listOf(CARL, BEN), "A left-out person in a group", ago = 20_000)
        phone.sms(CARL, "This must not leave the phone", ago = 10_000)
        phone.connect(archive, started = false)
        app.parts.engine.setLeftOut(CARL, "Carl", true)
        app.parts.state.startedAt = phone.time
        phone.pass(1)
        phone.sms(BEN, "New, and sent", sent = true)
        run()
        phone.pass(5)
        app.parts.engine.setLeftOut(CARL, null, false)
        run()
        assertEquals(5, archive.items.size)
        assertArrayEquals(large, archive.files[sha256(large)])

        val list = JSONArray(archive.requests.map { r ->
            JSONObject().put("method", r.method).put("path", r.path).put("headers", JSONObject(r.headers.filterKeys { it.startsWith("x-archive") || it == "content-type" }.toSortedMap() as Map<*, *>)).put("body", Base64.getEncoder().encodeToString(r.body))
        })
        val folder = File("build/contract").apply { mkdirs() }
        val now = list.toString(1) + "\n"
        File(folder, "app-requests.json").writeText(now)
        assertEquals("The app talks in another way than before. Copy build/contract/app-requests.json to android/app/src/test/resources and run the test in android/contract.", resource("app-requests.json"), now)
    }
}
