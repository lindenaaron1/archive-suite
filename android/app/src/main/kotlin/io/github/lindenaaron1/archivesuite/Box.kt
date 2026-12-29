package io.github.lindenaaron1.archivesuite

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.security.keystore.KeyProperties
import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.io.InputStream
import java.security.GeneralSecurityException
import java.security.KeyStore
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64
import javax.crypto.AEADBadTagException
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

/** What is locked can't be opened any more: the phone lost its key. */
class BoxLost(cause: Throwable? = null) : Exception("The phone's own key is gone.", cause)

/** Android's key store doesn't answer at the moment. Nothing is lost, and it is asked again later. */
class BoxBusy(cause: Throwable? = null) : Exception("The phone's key store does not answer.", cause)

/** One locked piece can't be read: a file that was cut off, or a wrong byte. The key itself is fine. */
class Damaged(cause: Throwable? = null) : Exception("A locked piece is damaged.", cause)

/**
 * AES-256-GCM. `about` is checked when opening, so that one piece can't stand in the place of another. Without a key the box
 * is closed: it opens and locks nothing, and says that the key store is busy.
 */
class Box(private val key: SecretKey?) {
    private val random = SecureRandom()

    val closed get() = key == null

    private fun key(): SecretKey = key ?: throw BoxBusy()

    fun lock(plain: ByteArray, about: String): ByteArray {
        val iv = ByteArray(12).also(random::nextBytes)
        val c = Cipher.getInstance("AES/GCM/NoPadding")
        c.init(Cipher.ENCRYPT_MODE, key(), GCMParameterSpec(128, iv))
        c.updateAAD(about.toByteArray(Charsets.UTF_8))
        return iv + c.doFinal(plain)
    }

    fun open(locked: ByteArray, about: String): ByteArray {
        val with = key()
        try {
            val c = Cipher.getInstance("AES/GCM/NoPadding")
            c.init(Cipher.DECRYPT_MODE, with, GCMParameterSpec(128, locked, 0, 12))
            c.updateAAD(about.toByteArray(Charsets.UTF_8))
            return c.doFinal(locked, 12, locked.size - 12)
        } catch (e: GeneralSecurityException) {
            throw Damaged(e)
        } catch (e: IllegalArgumentException) {
            throw Damaged(e)
        }
    }

    data class Written(val sha256: String, val size: Long)

    /** Files go in pieces, so that a large picture never stands in memory. The file is on the disk when this returns. */
    fun lockFile(from: InputStream, to: File, about: String): Written {
        val hash = MessageDigest.getInstance("SHA-256")
        var size = 0L
        var n = 0
        FileOutputStream(to).use { file ->
            val out = DataOutputStream(file.buffered())
            var piece = from.readUpTo(PIECE)
            while (true) {
                val next = if (piece.size == PIECE) from.readUpTo(PIECE) else ByteArray(0)
                val last = next.isEmpty()
                hash.update(piece)
                size += piece.size
                val locked = lock(piece, "$about ${n++} $last")
                out.writeInt(locked.size)
                out.writeBoolean(last)
                out.write(locked)
                if (last) break
                piece = next
            }
            out.flush()
            // The message is marked as read in the same moment. After a power cut the file has to be there too.
            file.fd.sync()
        }
        return Written(hash.digest().hex(), size)
    }

    /**
     * Gives the pieces of a locked file one after the other. A file that is gone, was cut off or has a wrong byte is
     * `Damaged`; what `take` itself throws is passed on as it is.
     */
    fun openFile(from: File, about: String, take: (ByteArray) -> Unit) {
        val stream = try { DataInputStream(from.inputStream().buffered()) } catch (e: IOException) { throw Damaged(e) }
        stream.use { inp ->
            var n = 0
            while (true) {
                var last = false
                val piece = try {
                    val size = inp.readInt()
                    last = inp.readBoolean()
                    if (size !in 28..PIECE + 28) throw Damaged()
                    open(ByteArray(size).also(inp::readFully), "$about ${n++} $last")
                } catch (e: IOException) {
                    throw Damaged(e)
                }
                take(piece)
                if (last) return
            }
        }
    }

    /** What `ofPhone` needs of Android's key store. */
    interface PhoneKeys {
        /** The key, or null if there is none. */
        fun get(): SecretKey?
        fun make(): SecretKey
        fun forget()
    }

    private object StoreKeys : PhoneKeys {
        private fun store() = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }

        // The key itself is asked for. The question whether there is one is answered with "no" for other faults of the key
        // store too; this one throws for them.
        override fun get(): SecretKey? = store().getKey(NAME, null) as SecretKey?

        override fun make(): SecretKey = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").run {
            init(
                KeyGenParameterSpec.Builder(NAME, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                    .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                    .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                    .setKeySize(256)
                    .build(),
            )
            generateKey()
        }

        override fun forget() = store().deleteEntry(NAME)
    }

    companion object {
        const val PIECE = 256 * 1024
        private const val NAME = "archive-suite"
        private const val TRIES = 3

        fun closed() = Box(null)

        private fun InputStream.readUpTo(most: Int): ByteArray {
            val b = ByteArray(most)
            var n = 0
            while (n < most) {
                val r = read(b, n, most - n)
                if (r < 0) break
                n += r
            }
            return if (n == most) b else b.copyOf(n)
        }

        /**
         * The key that locks the queue. It lies on the phone only in a form that Android's own key store has locked, and the
         * key for that never leaves the key store.
         *
         * `BoxLost` only if the key store says every time that it has no key, or its key doesn't open what it locked. A key
         * store that gives an error, or says once that there is no key, is asked three times and is then `BoxBusy`: such
         * faults pass, and a wiped connection doesn't come back.
         */
        fun ofPhone(context: Context, keys: PhoneKeys = StoreKeys, pause: (Long) -> Unit = Thread::sleep): Box {
            val prefs = context.getSharedPreferences("box", Context.MODE_PRIVATE)
            val kept = prefs.getString("key", null)
            var last: Exception? = null
            var missing = 0
            repeat(TRIES) { n ->
                if (n > 0) pause(300L * n)
                try {
                    if (kept == null) {
                        val outer = Box(keys.get() ?: keys.make())
                        val fresh = ByteArray(32).also(SecureRandom()::nextBytes)
                        check(prefs.edit().putString("key", Base64.getEncoder().encodeToString(outer.lockWithStore(fresh))).commit())
                        return Box(SecretKeySpec(fresh, "AES"))
                    }
                    val key = keys.get()
                    if (key == null) {
                        missing += 1
                        return@repeat
                    }
                    return Box(SecretKeySpec(Box(key).openWithStore(Base64.getDecoder().decode(kept)), "AES"))
                } catch (e: BoxLost) {
                    throw e
                } catch (e: AEADBadTagException) {
                    throw BoxLost(e)
                } catch (e: KeyPermanentlyInvalidatedException) {
                    throw BoxLost(e)
                } catch (e: IllegalArgumentException) {
                    // What was kept is not a locked key at all.
                    throw BoxLost(e)
                } catch (e: GeneralSecurityException) {
                    last = e
                } catch (e: RuntimeException) {
                    // The key store's own errors are of this kind (ProviderException), and a full disk while the key is written.
                    last = e
                }
            }
            if (missing == TRIES) throw BoxLost()
            throw BoxBusy(last)
        }

        fun forget(context: Context, keys: PhoneKeys = StoreKeys) {
            context.getSharedPreferences("box", Context.MODE_PRIVATE).edit().clear().commit()
            try {
                keys.forget()
            } catch (_: GeneralSecurityException) {
                // There is nothing to delete.
            } catch (_: RuntimeException) {
                // The key store doesn't answer. The key locks nothing any more.
            }
        }
    }

    /** Android's key store wants to choose the starting value itself. */
    private fun lockWithStore(plain: ByteArray): ByteArray {
        val c = Cipher.getInstance("AES/GCM/NoPadding")
        c.init(Cipher.ENCRYPT_MODE, key())
        return c.iv + c.doFinal(plain)
    }

    private fun openWithStore(locked: ByteArray): ByteArray {
        val c = Cipher.getInstance("AES/GCM/NoPadding")
        c.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, locked, 0, 12))
        return c.doFinal(locked, 12, locked.size - 12)
    }
}
