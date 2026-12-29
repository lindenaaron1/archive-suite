package io.github.lindenaaron1.archivesuite

import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.InputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.time.Instant
import java.util.Base64
import java.util.concurrent.CopyOnWriteArrayList
import kotlin.concurrent.thread

/**
 * A small archive for the tests of the app alone. It answers as docs/API.md says and checks every signature. Whether the real
 * archive understands the app is checked with the real code: see android/contract.
 */
class FakeArchive(val now: () -> Long) : AutoCloseable {
    class Request(val method: String, val path: String, val headers: Map<String, String>, val body: ByteArray) {
        val json get() = JSONObject(String(body, Charsets.UTF_8))
    }
    class Answer(val status: Int, val body: JSONObject? = null, val headers: Map<String, String> = emptyMap())

    private val server = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
    val link = Link("http://127.0.0.1:${server.localPort}", "madeupdevice", "made-up-key-of-forty-letters-0123456789a")
    val requests = CopyOnWriteArrayList<Request>()
    val items = LinkedHashMap<String, JSONObject>()
    val files = HashMap<String, ByteArray>()
    val reports = ArrayList<JSONObject>()
    var leftOut = LinkedHashMap<String, Long>()
    var paused = false

    /** Says "later" or "failed" for a message instead of taking it, as the archive does when it is at work or stumbles. */
    var instead: ((JSONObject) -> String?)? = null

    /** An archive that takes two spellings of one number for two numbers. */
    var exact = false
    var key = link.key

    /** Answers instead of the archive. "cut": the connection breaks before the answer, after the work is done. */
    var disturb: ((Request) -> Any?)? = null

    init {
        thread(isDaemon = true) {
            while (!server.isClosed) {
                val s = try { server.accept() } catch (_: Exception) { break }
                try { s.use(::serve) } catch (_: Exception) { /* The phone went away. */ }
            }
        }
    }

    override fun close() = server.close()

    val texts get() = synchronized(items) { items.values.map { it.optString("text") } }

    private fun line(i: InputStream): String {
        val b = StringBuilder()
        while (true) {
            val c = i.read()
            if (c < 0 || c == 10) return b.toString().trimEnd('\r')
            b.append(c.toChar())
        }
    }

    private fun serve(s: Socket) {
        val i = BufferedInputStream(s.getInputStream())
        val (method, path) = line(i).split(' ')
        val headers = generateSequence { line(i).takeIf { it.isNotEmpty() } }.associate { it.substringBefore(':').lowercase() to it.substringAfter(':').trim() }
        val body = ByteArray(headers["content-length"]?.toInt() ?: 0)
        var n = 0
        while (n < body.size) n += i.read(body, n, body.size - n).also { if (it < 0) return }
        val r = Request(method, path, headers, body)
        requests += r
        val own = disturb?.invoke(r)
        val a = own as? Answer ?: synchronized(items) { answer(r) }
        if (own == "cut") return
        val bytes = a.body?.toString()?.toByteArray() ?: ByteArray(0)
        s.getOutputStream().run {
            write("HTTP/1.1 ${a.status} X\r\ncontent-type: application/json\r\ncontent-length: ${bytes.size}\r\nconnection: close\r\n${a.headers.entries.joinToString("") { "${it.key}: ${it.value}\r\n" }}\r\n".toByteArray())
            write(bytes)
            flush()
        }
    }

    private fun iso(ms: Long) = Instant.ofEpochMilli(ms).toString()
    private fun settings() = JSONObject().put("paused", paused).put("reportHours", 12).put("now", iso(now())).put("leftOut", JSONArray(leftOut.map { JSONObject().put("number", it.key).put("since", iso(it.value)) }))

    private fun answer(r: Request): Answer {
        if (r.path.startsWith("/upload/")) {
            files[r.path.removePrefix("/upload/")] = r.body
            return Answer(200)
        }
        val time = r.headers["x-archive-time"]?.toLongOrNull() ?: 0
        if (r.headers["x-archive-device"] != link.device || r.headers["x-archive-signature"] != Signer.sign(key, time, r.method, r.path, r.body)) return Answer(401, JSONObject().put("error", "The key of this device is wrong.").put("now", iso(now())))
        if (kotlin.math.abs(time * 1000 - now()) > 10 * 60_000) return Answer(401, JSONObject().put("error", "The time stamp of this message is missing or too old.").put("now", iso(now())))
        return when ("${r.method} ${r.path}") {
            "GET /device/v1/settings" -> Answer(200, settings())
            "POST /device/v1/report" -> {
                reports += r.json
                for (l in (r.json.optJSONArray("leftOut") ?: JSONArray()).objects()) {
                    val same = leftOut.keys.find { if (exact) it == l.getString("number") else Numbers.same(it, l.getString("number")) }
                    if (l.getBoolean("out")) leftOut.putIfAbsent(same ?: l.getString("number"), Instant.parse(l.getString("at")).toEpochMilli()) else leftOut.remove(same)
                }
                Answer(200, settings())
            }
            "POST /device/v1/files" -> Answer(200, JSONObject().put("files", JSONArray(r.json.getJSONArray("files").objects().map { f ->
                val h = f.getString("sha256")
                if (files[h]?.size?.toLong() == f.getLong("size")) JSONObject().put("sha256", h).put("have", true)
                else JSONObject().put("sha256", h).put("have", false).put("url", "/upload/$h").put("headers", JSONObject().put("content-type", f.getString("type")))
            })))
            "POST /device/v1/items" -> Answer(200, JSONObject().put("results", JSONArray(r.json.getJSONArray("items").objects().map(::take))).put("settings", settings()))
            else -> Answer(404, JSONObject().put("error", "There is nothing at this address."))
        }
    }

    private fun take(i: JSONObject): JSONObject {
        val id = i.getString("id")
        val o = JSONObject().put("id", id)
        // Known already: said before any file is looked at.
        if (items.containsKey(id)) return o.put("result", "known")
        instead?.invoke(i)?.let { return o.put("result", it).apply { if (it == "refused") put("message", REFUSED) } }
        val missing = i.getJSONArray("files").objects().filter { f ->
            val h = f.getString("sha256")
            val bytes = if (f.has("data")) Base64.getDecoder().decode(f.getString("data")).also { files[h] = it } else files[h]
            bytes == null || sha256(bytes) != h
        }.map { it.getString("sha256") }
        if (missing.isNotEmpty()) return o.put("result", "files-missing").put("missing", JSONArray(missing))
        return o.put("result", if (items.put(id, i) == null) "stored" else "known")
    }

    companion object {
        /** The sentence of the real archive for an item it can't read. */
        const val REFUSED = "This item has no id, or a field of it has the wrong form."
    }
}

/** A place for a large file. It reads slowly, and calls `inTheMiddle` once when a part of the file is there. */
class SlowPlace(private val inTheMiddle: () -> Unit) : AutoCloseable {
    private val server = ServerSocket(0, 5, InetAddress.getByName("127.0.0.1"))
    private val count = java.util.concurrent.atomic.AtomicLong()
    private val reader = thread(isDaemon = true) {
        try {
            server.accept().use { s ->
                val i = s.getInputStream()
                val b = ByteArray(65536)
                var called = false
                while (true) {
                    val n = i.read(b)
                    if (n < 0) break
                    count.addAndGet(n.toLong())
                    if (!called && count.get() > 1_000_000) {
                        called = true
                        inTheMiddle()
                        Thread.sleep(500)
                    }
                }
            }
        } catch (_: java.io.IOException) {
            // The phone gave the file up.
        }
    }

    /** How many bytes came, once the phone has let go of this place. */
    fun got(): Long = count.get()

    /** The archive's answer to /files: every file goes here. */
    fun answer(r: FakeArchive.Request) = FakeArchive.Answer(200, JSONObject().put("files", JSONArray(r.json.getJSONArray("files").objects().map { JSONObject().put("sha256", it.getString("sha256")).put("have", false).put("url", "http://127.0.0.1:${server.localPort}/x").put("headers", JSONObject()) })))

    override fun close() {
        server.close()
        reader.join(20_000)
    }
}
