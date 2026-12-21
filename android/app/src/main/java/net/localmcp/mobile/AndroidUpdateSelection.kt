package net.localmcp.mobile

import java.io.IOException

internal object AndroidUpdateSelection {
    fun <T> select(channels: List<String>, fetch: (String) -> T, compare: (T, T) -> Int): T {
        var best: T? = null
        var lastError: Exception? = null
        for (channel in channels) {
            try {
                val candidate = fetch(channel)
                val current = best
                if (current == null || compare(candidate, current) > 0) best = candidate
            } catch (err: Exception) {
                lastError = err
            }
        }
        return best ?: throw (lastError ?: IOException("Failed to fetch update manifest"))
    }

    fun compare(aCode: Long, aVersion: String, bCode: Long, bVersion: String): Int {
        val code = aCode.compareTo(bCode)
        return if (code != 0) code else compareSemver(aVersion, bVersion)
    }

    private fun compareSemver(a: String, b: String): Int {
        fun parts(value: String): Pair<List<String>, List<String>> {
            val clean = value.trim().removePrefix("v").substringBefore('+')
            return Pair(clean.substringBefore('-').split('.'), if (clean.contains('-')) clean.substringAfter('-').split('.') else emptyList())
        }
        val left = parts(a)
        val right = parts(b)
        for (i in 0..2) {
            val cmp = (left.first.getOrNull(i)?.toLongOrNull() ?: 0L).compareTo(right.first.getOrNull(i)?.toLongOrNull() ?: 0L)
            if (cmp != 0) return cmp
        }
        if (left.second.isEmpty() != right.second.isEmpty()) return if (left.second.isEmpty()) 1 else -1
        for (i in 0 until maxOf(left.second.size, right.second.size)) {
            val x = left.second.getOrNull(i) ?: return -1
            val y = right.second.getOrNull(i) ?: return 1
            if (x == y) continue
            val xn = x.toLongOrNull()
            val yn = y.toLongOrNull()
            return if (xn != null && yn != null) xn.compareTo(yn) else if (xn != null) -1 else if (yn != null) 1 else x.compareTo(y)
        }
        return 0
    }
}
