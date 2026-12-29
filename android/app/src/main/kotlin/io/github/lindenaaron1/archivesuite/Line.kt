package io.github.lindenaaron1.archivesuite

import org.json.JSONException
import org.json.JSONObject
import java.net.URI
import java.util.Base64

/** Where the archive is, and the key of this phone only. */
data class Link(val address: String, val device: String, val key: String) {
    /** Never in a log by accident. */
    override fun toString(): String = "Link"
}

/** Something a person can put right. The message is a resource with a plain sentence. */
class LineWrong(val sentence: Int) : Exception()

/** The line that the web page shows as a QR code and as text: "AS1." and base64url of {"a": address, "d": device, "k": key, "t": type}. */
object Line {
    private const val START = "AS1."

    fun read(text: String, allowHttp: Boolean = BuildConfig.DEBUG): Link {
        // A pasted line may hold spaces and line ends that a mail or chat program put in.
        val line = text.filterNot { it.isWhitespace() || it == '\u200b' }
        val at = line.indexOf(START)
        if (at < 0) throw LineWrong(R.string.line_not_ours)
        val o = try {
            JSONObject(String(Base64.getUrlDecoder().decode(line.substring(at + START.length).trimEnd('=')), Charsets.UTF_8))
        } catch (_: IllegalArgumentException) {
            throw LineWrong(R.string.line_not_whole)
        } catch (_: JSONException) {
            throw LineWrong(R.string.line_not_whole)
        }
        val type = o.optString("t")
        if (type.isNotEmpty() && type != "android") throw LineWrong(R.string.line_other_device)
        val address = o.optString("a").trimEnd('/')
        val device = o.optString("d")
        val key = o.optString("k")
        val uri = try { URI(address) } catch (_: Exception) { null }
        if (uri?.host == null || device.isEmpty() || key.isEmpty()) throw LineWrong(R.string.line_not_whole)
        if (uri.scheme != "https" && !(uri.scheme == "http" && allowHttp)) throw LineWrong(R.string.line_not_https)
        // A name and password in front of the address would hide where it really leads. Nothing may hang behind it either.
        if (uri.userInfo != null || uri.rawQuery != null || uri.rawFragment != null) throw LineWrong(R.string.line_not_whole)
        if (uri.port != -1 && uri.port !in 1..65535) throw LineWrong(R.string.line_not_whole)
        return Link(address, device, key)
    }

    /** Where a link leads, to show it to the person before anything is sent there. */
    fun place(link: Link): String = try {
        URI(link.address).let { if (it.port == -1) it.host else "${it.host}:${it.port}" } ?: link.address
    } catch (_: Exception) {
        link.address
    }
}
