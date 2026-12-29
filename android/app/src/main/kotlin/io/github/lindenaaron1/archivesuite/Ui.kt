package io.github.lindenaaron1.archivesuite

import android.content.Context
import android.content.res.ColorStateList
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.RippleDrawable
import android.os.Build
import android.text.InputType
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.widget.Button
import android.widget.EditText
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView

/**
 * The few parts every screen is made of. All sizes of text are in sp and nothing has a fixed height, so a large font makes the
 * screen longer and cuts nothing off.
 */
class Ui(private val context: Context) {
    fun dp(n: Int): Int = TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, n.toFloat(), context.resources.displayMetrics).toInt()
    fun color(id: Int): Int = context.getColor(id)

    fun column(padding: Int = 0): LinearLayout = LinearLayout(context).apply {
        orientation = LinearLayout.VERTICAL
        setPadding(dp(padding), dp(padding), dp(padding), dp(padding))
    }

    private fun below(space: Int) = LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = dp(space) }

    fun LinearLayout.logo() = addView(
        ImageView(context).apply {
            setImageResource(R.drawable.logo)
            contentDescription = context.getString(R.string.logo)
        },
        LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT).apply { topMargin = dp(8) },
    )

    fun LinearLayout.title(text: String): TextView = text(text, 24f, R.color.title, 12).apply { heading() }
    fun LinearLayout.section(text: String): TextView = text(text, 18f, R.color.title, 20).apply { heading() }

    private fun TextView.heading() {
        typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) isAccessibilityHeading = true
    }

    fun LinearLayout.text(text: String, size: Float = 16f, color: Int = R.color.text, space: Int = 10): TextView = TextView(context).apply {
        this.text = text
        setTextSize(TypedValue.COMPLEX_UNIT_SP, size)
        setTextColor(color(color))
        setLineSpacing(0f, 1.15f)
        this@text.addView(this, below(space))
    }

    fun LinearLayout.weak(text: String): TextView = text(text, 14f, R.color.weak, 6)

    /** `strong`: the one thing to do on this screen. */
    fun LinearLayout.button(text: String, strong: Boolean = false, spoken: String? = null, press: (Button) -> Unit): Button = Button(context).apply {
        this.text = text
        if (spoken != null) contentDescription = spoken
        isAllCaps = false
        stateListAnimator = null
        gravity = Gravity.CENTER
        minHeight = dp(48)
        minimumHeight = dp(48)
        setPadding(dp(20), dp(10), dp(20), dp(10))
        setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f)
        setTextColor(ColorStateList(arrayOf(intArrayOf(-android.R.attr.state_enabled), intArrayOf()), intArrayOf(color(R.color.weak), color(if (strong) R.color.on_brand else R.color.link))))
        val shape = GradientDrawable().apply {
            cornerRadius = dp(28).toFloat()
            color = ColorStateList(arrayOf(intArrayOf(-android.R.attr.state_enabled), intArrayOf()), intArrayOf(color(R.color.line), color(if (strong) R.color.brand else R.color.card)))
            if (!strong) setStroke(dp(1), color(R.color.weak))
        }
        background = RippleDrawable(ColorStateList.valueOf(color(R.color.line)), shape, null)
        setOnClickListener { press(this) }
        this@button.addView(this, below(12))
    }

    fun LinearLayout.card(warning: Boolean = false, fill: LinearLayout.() -> Unit): LinearLayout = column(16).also { inner ->
        inner.background = GradientDrawable().apply {
            cornerRadius = dp(12).toFloat()
            setColor(color(if (warning) R.color.warn_back else R.color.card))
            setStroke(dp(1), color(if (warning) R.color.warn_line else R.color.line))
        }
        inner.fill()
        addView(inner, below(16))
    }

    fun LinearLayout.field(label: String, type: Int, lines: Int = 1): EditText {
        val name = text(label, 14f, R.color.text, 14)
        return EditText(context).apply {
            id = View.generateViewId()
            name.labelFor = id
            inputType = type or if (lines > 1) InputType.TYPE_TEXT_FLAG_MULTI_LINE else 0
            if (lines == 1) setSingleLine() else { minLines = lines; maxLines = 8 }
            gravity = Gravity.TOP or Gravity.START
            minimumHeight = dp(48)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f)
            setTextColor(color(R.color.text))
            setPadding(dp(12), dp(12), dp(12), dp(12))
            background = GradientDrawable().apply {
                cornerRadius = dp(8).toFloat()
                setColor(color(R.color.card))
                setStroke(dp(1), color(R.color.weak))
            }
            this@field.addView(this, below(4))
        }
    }

    /** A sentence that a screen reader says as soon as it changes. */
    fun LinearLayout.message(): TextView = text("", 16f, R.color.text, 10).apply {
        accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE
        visibility = View.GONE
    }

    fun TextView.say(text: String?) {
        this.text = text ?: ""
        visibility = if (text == null) View.GONE else View.VISIBLE
    }
}
