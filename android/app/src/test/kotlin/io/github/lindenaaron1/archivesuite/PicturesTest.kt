package io.github.lindenaaron1.archivesuite

import android.graphics.Bitmap
import android.graphics.Canvas
import android.os.Bundle
import android.os.Looper
import android.view.View
import android.view.ViewGroup
import android.widget.ScrollView
import androidx.work.Configuration
import androidx.work.testing.SynchronousExecutor
import androidx.work.testing.WorkManagerTestInitHelper
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.robolectric.Robolectric
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import java.io.File

/** Draws every screen in full length into build/screens, for a person to look at after a change. */
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class PicturesTest : BaseTest() {
    @Before
    fun work() = WorkManagerTestInitHelper.initializeTestWorkManager(app, Configuration.Builder().setExecutor(SynchronousExecutor()).build())

    private fun scroller(v: View): ScrollView? = v as? ScrollView ?: (v as? ViewGroup)?.let { g -> (0 until g.childCount).firstNotNullOfOrNull { scroller(g.getChildAt(it)) } }

    private fun draw(mode: String) {
        phone.sms(BEN, "From this morning", ago = 90)
        phone.sms(CARL, "From yesterday", ago = 1500)
        // A phone that stops apps nobody opens, so that the step for it is in the pictures.
        stopsUnused(true)
        phone.connect(archive)
        run()
        app.parts.engine.setLeftOut(ANNA, "Anna", true)
        val folder = File("build/screens").apply { mkdirs() }
        for (s in MainActivity.Screen.entries) {
            val path = stateFor(s)
            val saved = Bundle().apply { putStringArrayList("path", path) }
            val a = Robolectric.buildActivity(MainActivity::class.java).create(saved).start().resume().visible()
            repeat(20) { shadowOf(Looper.getMainLooper()).idle(); Thread.sleep(10) }
            val scroll = scroller(a.get().window.decorView)!!
            val page = scroll.getChildAt(0)
            val height = maxOf(page.height, 1)
            val picture = Bitmap.createBitmap(scroll.width, height, Bitmap.Config.ARGB_8888)
            Canvas(picture).apply { drawColor(app.getColor(R.color.page)) }.also(page::draw)
            val colors = (0 until height step 7).flatMapTo(HashSet()) { y -> (0 until picture.width step 7).map { picture.getPixel(it, y) } }
            assertTrue("$s is empty", colors.size > 3)
            File(folder, "$mode-${s.name.lowercase()}.png").outputStream().use { picture.compress(Bitmap.CompressFormat.PNG, 100, it) }
            a.pause().stop().destroy()
            stateBack()
        }
    }

    @Test
    @Config(sdk = [36], qualifiers = "w390dp-h800dp-xhdpi")
    fun light() = draw("light")

    @Test
    @Config(sdk = [36], qualifiers = "w390dp-h800dp-night-xhdpi")
    fun dark() = draw("dark")
}
