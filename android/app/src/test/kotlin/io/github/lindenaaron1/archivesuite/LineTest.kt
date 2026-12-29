package io.github.lindenaaron1.archivesuite

import com.google.zxing.BarcodeFormat
import com.google.zxing.EncodeHintType
import com.google.zxing.qrcode.QRCodeWriter
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.fail
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.nio.ByteBuffer
import java.util.Base64

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36])
class LineTest {
    private fun line(json: String) = "AS1." + Base64.getUrlEncoder().withoutPadding().encodeToString(json.toByteArray())
    private val good = line("""{"a":"https://archive.example.com/","d":"abcdefghijkl","k":"key","t":"android"}""")

    private fun wrong(sentence: Int, text: String, allowHttp: Boolean = false) = try {
        Line.read(text, allowHttp)
        fail("It took: $text")
    } catch (e: LineWrong) {
        assertEquals(sentence, e.sentence)
    }

    @Test
    fun aGoodLine() {
        assertEquals(Link("https://archive.example.com", "abcdefghijkl", "key"), Line.read(good, false))
        // Broken into several lines by a mail program, with words in front.
        assertEquals("abcdefghijkl", Line.read("Here it is:\n ${good.chunked(20).joinToString("\r\n ")} ", false).device)
        assertEquals("Link", Line.read(good, false).toString())
    }

    @Test
    fun wrongLines() {
        wrong(R.string.line_not_ours, "")
        wrong(R.string.line_not_ours, "https://example.com")
        wrong(R.string.line_not_whole, good.dropLast(9))
        wrong(R.string.line_not_whole, "AS1.***")
        wrong(R.string.line_not_whole, line("""{"a":"https://x.example","t":"android"}"""))
        wrong(R.string.line_other_device, line("""{"a":"https://x.example","d":"a","k":"b","t":"iphone"}"""))
        val open = line("""{"a":"http://10.0.2.2:4630","d":"a","k":"b","t":"android"}""")
        wrong(R.string.line_not_https, open)
        wrong(R.string.line_not_https, line("""{"a":"ftp://x.example","d":"a","k":"b","t":"android"}"""), allowHttp = true)
        assertEquals("http://10.0.2.2:4630", Line.read(open, true).address)
    }

    @Test
    fun anAddressThatHidesWhereItLeadsOrCantBeCalled() {
        // A name in front of the address, something behind it, or a port that doesn't exist.
        wrong(R.string.line_not_whole, line("""{"a":"https://archive.example.com@x.example","d":"a","k":"b","t":"android"}"""))
        wrong(R.string.line_not_whole, line("""{"a":"https://x.example/?to=archive.example.com","d":"a","k":"b","t":"android"}"""))
        wrong(R.string.line_not_whole, line("""{"a":"https://x.example/#archive.example.com","d":"a","k":"b","t":"android"}"""))
        wrong(R.string.line_not_whole, line("""{"a":"https://x.example:99999","d":"a","k":"b","t":"android"}"""))
        wrong(R.string.line_not_whole, line("""{"a":"https://x.example:0","d":"a","k":"b","t":"android"}"""))
    }

    @Test
    fun thePlaceThatThePersonIsAskedAbout() {
        assertEquals("archive.example.com", Line.place(Line.read(good, false)))
        assertEquals("10.0.2.2:4630", Line.place(Link("http://10.0.2.2:4630", "a", "b")))
        assertEquals("archive.example.com", Line.place(Link("https://archive.example.com/some/path", "a", "b")))
    }

    /** A picture as the camera gives it: grey values, with lines that are longer than the picture. */
    private fun photo(text: String, dark: Boolean): Triple<ByteBuffer, Int, Int> {
        val size = 720
        val stride = 768
        val code = QRCodeWriter().encode(text, BarcodeFormat.QR_CODE, 400, 400, mapOf(EncodeHintType.MARGIN to 2))
        val bytes = ByteArray(stride * (size - 1) + size) { i ->
            val x = i % stride - 150
            val y = i / stride - 150
            val black = x in 0 until 400 && y in 0 until 400 && code[x, y]
            (if (black != dark) 40 else 200).toByte()
        }
        return Triple(ByteBuffer.wrap(bytes), stride, size)
    }

    @Test
    fun theCameraReadsTheCode() {
        for (dark in listOf(false, true)) {
            val (b, stride, size) = photo(good, dark)
            assertEquals(good, Codes.read(Codes.grey(b, stride, size, size)))
        }
        assertNull(Codes.read(Codes.grey(ByteBuffer.wrap(ByteArray(640 * 480)), 640, 640, 480)))
    }
}
