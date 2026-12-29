package io.github.lindenaaron1.archivesuite

import java.security.MessageDigest
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

fun ByteArray.hex(): String {
    val digits = "0123456789abcdef"
    val out = StringBuilder(size * 2)
    for (b in this) out.append(digits[b.toInt() shr 4 and 15]).append(digits[b.toInt() and 15])
    return out.toString()
}

fun sha256(data: ByteArray): String = MessageDigest.getInstance("SHA-256").digest(data).hex()

object Signer {
    const val DEVICE = "x-archive-device"
    const val TIME = "x-archive-time"
    const val SIGNATURE = "x-archive-signature"

    /** "sha256=" + HMAC-SHA256(key, time + "." + METHOD + "." + path + "." + body) as hex. `time` is in seconds since 1970. */
    fun sign(key: String, time: Long, method: String, path: String, body: ByteArray): String {
        val mac = Mac.getInstance("HmacSHA256")
        mac.init(SecretKeySpec(key.toByteArray(Charsets.UTF_8), "HmacSHA256"))
        mac.update("$time.${method.uppercase(java.util.Locale.ROOT)}.$path.".toByteArray(Charsets.UTF_8))
        return "sha256=" + mac.doFinal(body).hex()
    }
}
