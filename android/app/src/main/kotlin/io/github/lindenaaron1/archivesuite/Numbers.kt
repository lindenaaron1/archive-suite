package io.github.lindenaaron1.archivesuite

/**
 * Phone numbers and addresses, compared in the same way as the archive does it. The rule and its examples are in
 * contract.json; the archive's own code is tested against the same examples.
 */
object Numbers {
    private val space = Regex("[\\s().-]")

    /** A name or an e-mail address is the same only letter for letter. */
    private fun isName(s: String) = s.any { it.isLetter() || it == '@' }

    /**
     * The same address, however it is written: "+1 (555) 555-0100" and "5555550100". No country is assumed, so a number may
     * be written with or without the code of its country or town.
     */
    fun same(a: String, b: String): Boolean {
        val x = a.trim().lowercase()
        val y = b.trim().lowercase()
        if (x == y) return x != ""
        if (isName(x) || isName(y)) return false
        // Zeros in front are a way of dialling, not a part of the number.
        val dx = x.filter { it in '0'..'9' }.trimStart('0')
        val dy = y.filter { it in '0'..'9' }.trimStart('0')
        if (dx.length < 7 || dy.length < 7) return false
        if (dx == dy) return true
        val (long, short) = if (dx.length >= dy.length) dx to dy else dy to dx
        if (long.length > short.length && long.endsWith(short)) return true
        if (short.length <= 10 || long.takeLast(10) != short.takeLast(10)) return false
        // Both name a country, and the last ten digits are the same: "8" in front inside the country and "7" from outside, or
        // one more digit behind the code of the country, as some countries write mobile numbers.
        val f = long.dropLast(10)
        val g = short.dropLast(10)
        return (f == "7" && g == "8") || (f == "8" && g == "7") || (f.length == g.length + 1 && f.startsWith(g))
    }

    /** Each number once, in the spelling that came first. */
    fun once(list: List<String>): List<String> = ArrayList<String>().also { out -> for (a in list) if (out.none { same(it, a) }) out += a }

    private fun plain(number: String): String = number.trim().lowercase().replace(space, "")

    /**
     * One spelling for the names of conversations and of messages. It only has to stay the same for one number in one
     * spelling; whether two numbers are the same is asked with `same`.
     */
    fun canonical(number: String): String {
        val s = number.trim().lowercase()
        val d = s.filter { it in '0'..'9' }
        return if (!isName(s) && d.length >= 10) d.takeLast(10) else plain(s)
    }
}

/**
 * A number the person chose. `out` false: it was left out until `until` and is archived again since then. Times in ms since
 * 1970. `id` names the entry on this phone only.
 */
data class LeftOut(val number: String, val name: String?, val out: Boolean, val since: Long, val until: Long, val changedAt: Long, val told: Boolean, val id: String = "")

/**
 * True if everybody else in the talk is left out. A group with somebody else in it is kept. While a number is left out,
 * nothing of it is taken, older messages neither; when it is archived again, only what is newer than that.
 */
fun isLeftOut(others: List<String>, date: Long, list: List<LeftOut>): Boolean =
    list.isNotEmpty() && others.isNotEmpty() && others.all { a -> list.any { (it.out || date < it.until) && Numbers.same(it.number, a) } }
