package io.github.lindenaaron1.archivesuite

import android.annotation.SuppressLint
import android.app.Activity
import android.content.Context
import android.content.Intent
import android.graphics.ImageFormat
import android.graphics.Matrix
import android.graphics.RectF
import android.graphics.SurfaceTexture
import android.hardware.camera2.CameraAccessException
import android.hardware.camera2.CameraCaptureSession
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraDevice
import android.hardware.camera2.CameraManager
import android.hardware.camera2.CaptureRequest
import android.media.Image
import android.media.ImageReader
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.HandlerThread
import android.util.Size
import android.view.Gravity
import android.view.Surface
import android.view.TextureView
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.view.WindowInsets
import android.view.WindowManager
import android.widget.FrameLayout
import android.widget.TextView
import com.google.zxing.BarcodeFormat
import com.google.zxing.BinaryBitmap
import com.google.zxing.DecodeHintType
import com.google.zxing.LuminanceSource
import com.google.zxing.MultiFormatReader
import com.google.zxing.NotFoundException
import com.google.zxing.PlanarYUVLuminanceSource
import com.google.zxing.common.HybridBinarizer
import java.nio.ByteBuffer

/** Finds a QR code in the grey values of a picture. */
object Codes {
    private val reader = MultiFormatReader().apply { setHints(mapOf(DecodeHintType.POSSIBLE_FORMATS to listOf(BarcodeFormat.QR_CODE), DecodeHintType.TRY_HARDER to true)) }

    @Synchronized
    fun read(source: LuminanceSource): String? = one(source) ?: one(source.invert())

    /** The second way is for a page in dark colors. */
    private fun one(source: LuminanceSource): String? = try {
        reader.decodeWithState(BinaryBitmap(HybridBinarizer(source))).text
    } catch (_: NotFoundException) {
        null
    } finally {
        reader.reset()
    }

    /** The first plane of a camera picture is grey; its lines can be longer than the picture is wide. */
    fun grey(buffer: ByteBuffer, line: Int, width: Int, height: Int): PlanarYUVLuminanceSource {
        val bytes = ByteArray(buffer.remaining()).also(buffer::get)
        // The last line may be shorter than the others.
        val whole = if (bytes.size < line * height) bytes.copyOf(line * height) else bytes
        return PlanarYUVLuminanceSource(whole, line, height, 0, 0, width, height, false)
    }
}

/** Shows the camera until it sees a code of Archive Suite. No picture is kept, and the camera is used on this screen only. */
class ScanActivity : Activity() {
    private lateinit var view: TextureView
    private lateinit var hint: TextView
    private var thread: HandlerThread? = null
    private var handler: Handler? = null
    private var camera: CameraDevice? = null
    private var pictures: ImageReader? = null
    private var size = Size(1280, 720)
    private var sensor = 90
    private var done = false

    override fun onCreate(saved: Bundle?) {
        super.onCreate(saved)
        // The code in the picture is a key. It must not show in a screenshot or in the list of the last apps.
        window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        view = TextureView(this).apply { contentDescription = getString(R.string.scan_text) }
        hint = TextView(this).apply {
            setText(R.string.scan_text)
            textSize = 18f
            setTextColor(getColor(R.color.text))
            setBackgroundColor(getColor(R.color.card))
            gravity = Gravity.CENTER
        }
        val room = Ui(this).dp(20)
        setContentView(FrameLayout(this).apply {
            addView(view, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))
            addView(hint, FrameLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT, Gravity.BOTTOM))
            hint.setPadding(room, room, room, room)
            setOnApplyWindowInsetsListener { _, insets ->
                val below = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) insets.getInsets(WindowInsets.Type.systemBars()).bottom else @Suppress("DEPRECATION") insets.systemWindowInsetBottom
                hint.setPadding(room, room, room, room + below)
                insets
            }
        })
    }

    override fun onResume() {
        super.onResume()
        thread = HandlerThread("camera").apply { start() }
        handler = Handler(thread!!.looper)
        if (view.isAvailable) openCamera()
        view.surfaceTextureListener = object : TextureView.SurfaceTextureListener {
            override fun onSurfaceTextureAvailable(s: SurfaceTexture, w: Int, h: Int) = openCamera()
            override fun onSurfaceTextureSizeChanged(s: SurfaceTexture, w: Int, h: Int) = turn()
            override fun onSurfaceTextureDestroyed(s: SurfaceTexture) = true
            override fun onSurfaceTextureUpdated(s: SurfaceTexture) = Unit
        }
    }

    override fun onPause() {
        close()
        thread?.quitSafely()
        thread = null
        handler = null
        super.onPause()
    }

    private fun close() {
        camera?.close()
        camera = null
        pictures?.close()
        pictures = null
    }

    private fun noCamera() = runOnUiThread { hint.setText(R.string.scan_no_camera) }

    /** The right was asked for before this screen opened. */
    @SuppressLint("MissingPermission")
    private fun openCamera() {
        val manager = getSystemService(Context.CAMERA_SERVICE) as CameraManager
        try {
            val all = manager.cameraIdList
            val id = all.find { manager.getCameraCharacteristics(it).get(CameraCharacteristics.LENS_FACING) == CameraCharacteristics.LENS_FACING_BACK } ?: all.firstOrNull() ?: return noCamera()
            val about = manager.getCameraCharacteristics(id)
            sensor = about.get(CameraCharacteristics.SENSOR_ORIENTATION) ?: 90
            // About a million points are enough for a code and quick to look through.
            val sizes = about.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP)?.getOutputSizes(ImageFormat.YUV_420_888)
            size = sizes?.minByOrNull { kotlin.math.abs(it.width * it.height - 1280 * 720) } ?: size
            turn()
            manager.openCamera(id, object : CameraDevice.StateCallback() {
                override fun onOpened(c: CameraDevice) {
                    if (handler == null) return c.close()
                    camera = c
                    show(c)
                }
                override fun onDisconnected(c: CameraDevice) = c.close()
                override fun onError(c: CameraDevice, error: Int) {
                    c.close()
                    noCamera()
                }
            }, handler)
        } catch (_: CameraAccessException) {
            noCamera()
        } catch (_: SecurityException) {
            noCamera()
        } catch (_: IllegalArgumentException) {
            noCamera()
        }
    }

    private fun show(c: CameraDevice) {
        val texture = view.surfaceTexture ?: return
        texture.setDefaultBufferSize(size.width, size.height)
        val screen = Surface(texture)
        val reader = ImageReader.newInstance(size.width, size.height, ImageFormat.YUV_420_888, 2).also { pictures = it }
        reader.setOnImageAvailableListener({ r ->
            try {
                r.acquireLatestImage()?.use(::look)
            } catch (_: IllegalStateException) {
                // The screen was left in this moment, and the pictures were closed with it.
            }
        }, handler)
        try {
            val request = c.createCaptureRequest(CameraDevice.TEMPLATE_PREVIEW).apply {
                addTarget(screen)
                addTarget(reader.surface)
                set(CaptureRequest.CONTROL_AF_MODE, CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_PICTURE)
            }.build()
            @Suppress("DEPRECATION") // The new form asks for Android 9.
            c.createCaptureSession(listOf(screen, reader.surface), object : CameraCaptureSession.StateCallback() {
                override fun onConfigured(s: CameraCaptureSession) {
                    try {
                        s.setRepeatingRequest(request, null, handler)
                    } catch (_: CameraAccessException) {
                        noCamera()
                    } catch (_: IllegalStateException) {
                        // The screen was closed in this moment.
                    }
                }
                override fun onConfigureFailed(s: CameraCaptureSession) = noCamera()
            }, handler)
        } catch (_: CameraAccessException) {
            noCamera()
        } catch (_: IllegalStateException) {
            // The screen was closed in this moment.
        }
    }

    private fun look(image: Image) {
        if (done) return
        val p = image.planes[0]
        val text = Codes.read(Codes.grey(p.buffer, p.rowStride, image.width, image.height)) ?: return
        if (done) return
        done = true
        runOnUiThread {
            setResult(RESULT_OK, Intent().putExtra(LINE, text))
            finish()
        }
    }

    /** Fills the screen with the picture of the camera without pulling it out of shape. */
    private fun turn() {
        val w = view.width.toFloat()
        val h = view.height.toFloat()
        if (w == 0f || h == 0f) return
        @Suppress("DEPRECATION")
        val degrees = when ((if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) display else windowManager.defaultDisplay)?.rotation) {
            Surface.ROTATION_90 -> 90
            Surface.ROTATION_180 -> 180
            Surface.ROTATION_270 -> 270
            else -> 0
        }
        // The texture is already turned for the phone's natural position; it fills the view, whatever its shape.
        val upright = sensor % 180 != 0
        val pw = (if (upright) size.height else size.width).toFloat()
        val ph = (if (upright) size.width else size.height).toFloat()
        val all = RectF(0f, 0f, w, h)
        val sideways = degrees % 180 != 0
        val shown = if (sideways) RectF(0f, 0f, ph, pw) else RectF(0f, 0f, pw, ph)
        val scale = maxOf(w / shown.width(), h / shown.height())
        val m = Matrix()
        val picture = RectF(0f, 0f, pw * scale, ph * scale).apply { offset(all.centerX() - centerX(), all.centerY() - centerY()) }
        m.setRectToRect(all, picture, Matrix.ScaleToFit.FILL)
        m.postRotate(-degrees.toFloat(), all.centerX(), all.centerY())
        view.setTransform(m)
    }

    companion object {
        const val LINE = "line"
    }
}
