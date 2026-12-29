package io.github.lindenaaron1.archivesuite

import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.time.Instant
import java.time.format.DateTimeParseException

/** No connection, or the archive can't answer now: later again. */
class Offline(why: String, val seconds: Long? = null, cause: Throwable? = null) : IOException(why, cause)

/** The archive doesn't take this phone's key any more. */
class Refused(message: String) : Exception(message)

/** The archive can't read this request. The same request again would not help. */
class BadRequest(message: String) : Exception(message)

/** What the archive tells a phone with each answer. */
data class ArchiveSettings(val paused: Boolean, val leftOut: List<Pair<String, Long>>, val reportHours: Int, val now: Long)

data class Result(val id: String, val result: String, val message: String?)
data class UploadPlace(val sha256: String, val have: Boolean, val url: String?, val headers: Map<String, String>)

/**
 * Talks to the archive. `offset` is what the archive's clock is ahead of the phone's; the owner of this object keeps it.
 * `go` is asked before every request, and throws if nothing may be sent any more.
 */
class Api(private val link: Link, private val clock: () -> Long, private var offset: Long, private val go: () -> Unit = {}, private val onOffset: (Long) -> Unit) {

    fun settings(): ArchiveSettings = settingsOf(call("GET", "/device/v1/settings", null))
    fun report(report: JSONObject): ArchiveSettings = settingsOf(call("POST", "/device/v1/report", report))

    fun items(items: JSONArray): Pair<List<Result>, ArchiveSettings> {
        val a = call("POST", "/device/v1/items", JSONObject().put("items", items))
        val results = a.optJSONArray("results") ?: throw Offline("The archive's answer has the wrong form.")
        return results.objects().map { Result(it.optString("id"), it.optString("result"), it.word("message")) } to settingsOf(a.optJSONObject("settings") ?: throw Offline("The archive's answer has the wrong form."))
    }

    fun files(files: List<WaitingFile>): List<UploadPlace> {
        val list = JSONArray(files.map { JSONObject().put("sha256", it.sha256).put("size", it.size).put("type", it.type) })
        val a = call("POST", "/device/v1/files", JSONObject().put("files", list)).optJSONArray("files") ?: throw Offline("The archive's answer has the wrong form.")
        return a.objects().map { f ->
            val headers = f.optJSONObject("headers") ?: JSONObject()
            UploadPlace(f.optString("sha256"), f.optBoolean("have"), f.word("url"), headers.keys().asSequence().associateWith(headers::getString))
        }
    }

    /** Puts one file at the address the archive gave for it. That address is good for this file only, so it needs no signature. */
    fun upload(place: UploadPlace, size: Long, write: ((ByteArray) -> Unit) -> Unit) {
        go()
        var opened: HttpURLConnection? = null
        try {
            // The local mode gives addresses without the name of the computer.
            val c = open(URL(URL(link.address + "/"), place.url ?: throw Offline("The archive's answer has the wrong form.")), "PUT").also { opened = it }
            place.headers.filterKeys { !it.equals("content-length", ignoreCase = true) && !it.equals("host", ignoreCase = true) }.forEach(c::setRequestProperty)
            c.doOutput = true
            c.setFixedLengthStreamingMode(size)
            c.outputStream.use { out -> write(out::write) }
            val status = c.responseCode
            if (status !in 200..299) throw Offline("A file could not be uploaded ($status).")
        } catch (e: Offline) {
            throw e
        } catch (e: IOException) {
            // Large files take long: a connection that breaks off in the middle is the usual case, not a fault.
            throw Offline("There is no connection to the archive.", cause = e)
        } catch (e: RuntimeException) {
            if (!cantBeCalled(e)) throw e
            throw Offline("The address for a file can't be called.", cause = e)
        } finally {
            opened?.disconnect()
        }
    }

    /** An address that can't be called at all, for example with a port that doesn't exist. Some versions of the network code wrap that fault once more. */
    private fun cantBeCalled(e: RuntimeException) = e is IllegalArgumentException || e.cause is IllegalArgumentException

    private fun open(url: URL, method: String) = (url.openConnection() as HttpURLConnection).apply {
        requestMethod = method
        connectTimeout = 20_000
        readTimeout = 90_000
        instanceFollowRedirects = false
        useCaches = false
    }

    private fun call(method: String, path: String, body: JSONObject?): JSONObject {
        val bytes = body?.toString()?.toByteArray(Charsets.UTF_8) ?: ByteArray(0)
        return try {
            once(method, path, bytes)
        } catch (e: WrongTime) {
            // The archive says what time it is; the signature is made again with that.
            offset = e.now - clock()
            onOffset(offset)
            try { once(method, path, bytes) } catch (again: WrongTime) { throw Refused(again.message ?: "") }
        }
    }

    private class WrongTime(val now: Long, message: String) : Exception(message)

    private fun once(method: String, path: String, body: ByteArray): JSONObject {
        go()
        val time = (clock() + offset) / 1000
        var opened: HttpURLConnection? = null
        try {
            val c = open(URL(link.address + path), method).also { opened = it }
            c.setRequestProperty(Signer.DEVICE, link.device)
            c.setRequestProperty(Signer.TIME, "$time")
            c.setRequestProperty(Signer.SIGNATURE, Signer.sign(link.key, time, method, path, body))
            c.setRequestProperty("accept", "application/json")
            if (method != "GET") {
                c.setRequestProperty("content-type", "application/json")
                c.doOutput = true
                c.setFixedLengthStreamingMode(body.size)
                c.outputStream.use { it.write(body) }
            }
            val status = c.responseCode
            val text = (if (status < 400) c.inputStream else c.errorStream)?.use { String(it.readBytes(), Charsets.UTF_8) } ?: ""
            val answer = try { JSONObject(text) } catch (_: JSONException) { null }
            val error = answer?.word("error")
            return when {
                status in 200..299 && answer != null -> answer
                status == 401 && error != null -> {
                    val now = timeOf(answer.optString("now"))
                    // More than a few minutes apart: the clock is the reason, not the key.
                    if (now != null && kotlin.math.abs(now - time * 1000) > 4 * 60_000) throw WrongTime(now, error)
                    throw Refused(error)
                }
                status == 400 || status == 413 -> throw BadRequest(error ?: "The archive can't read this request ($status).")
                // Also pages of a hotel or airport network that stand in the way: they have no JSON.
                else -> throw Offline("The archive can't answer now ($status).", c.getHeaderField("retry-after")?.toLongOrNull())
            }
        } catch (e: Offline) {
            throw e
        } catch (e: IOException) {
            throw Offline("There is no connection to the archive.", cause = e)
        } catch (e: RuntimeException) {
            if (!cantBeCalled(e)) throw e
            throw Offline("The address of the archive can't be called.", cause = e)
        } finally {
            opened?.disconnect()
        }
    }

    private fun settingsOf(o: JSONObject): ArchiveSettings {
        val now = timeOf(o.optString("now")) ?: throw Offline("The archive's answer has the wrong form.")
        val ahead = now - clock()
        // Small differences are the way through the network, not the clock.
        val next = if (kotlin.math.abs(ahead) < 30_000) 0 else ahead
        if (kotlin.math.abs(next - offset) > 5_000) {
            offset = next
            onOffset(next)
        }
        val out = (o.optJSONArray("leftOut") ?: JSONArray()).objects().map { it.optString("number") to (timeOf(it.optString("since")) ?: now) }.filter { it.first.isNotEmpty() }
        return ArchiveSettings(o.optBoolean("paused"), out, o.optInt("reportHours", 12).coerceIn(1, 24), now)
    }

    companion object {
        fun timeOf(s: String?): Long? = try { s?.takeIf { it.isNotEmpty() }?.let { Instant.parse(it).toEpochMilli() } } catch (_: DateTimeParseException) { null }
    }
}
