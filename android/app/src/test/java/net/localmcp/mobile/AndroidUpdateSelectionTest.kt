package net.localmcp.mobile

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.IOException

class AndroidUpdateSelectionTest {
    private data class Candidate(val channel: String, val code: Long, val version: String, val sha: String)
    private val beta = Candidate("preview", 601045, "0.3.0-beta.45", "preview-sha")
    private val stable = Candidate("stable", 603000, "0.3.0", "stable-sha")
    private val later = Candidate("preview", 605001, "0.3.1-beta.1", "later-sha")

    private fun select(values: Map<String, Candidate>): Candidate = AndroidUpdateSelection.select(
        listOf("preview", "stable"),
        { values[it] ?: throw IOException("unavailable") },
        { a, b -> AndroidUpdateSelection.compare(a.code, a.version, b.code, b.version) }
    )

    @Test fun selectsStableThenHigherPreviewAndKeepsWholeManifest() {
        assertEquals(stable, select(mapOf("preview" to beta, "stable" to stable)))
        assertEquals(later, select(mapOf("preview" to later, "stable" to stable)))
    }

    @Test fun survivesEitherFailureAndRejectsBoth() {
        assertEquals(stable, select(mapOf("stable" to stable)))
        assertEquals(beta, select(mapOf("preview" to beta)))
        try { select(emptyMap()); throw AssertionError("expected failure") } catch (_: IOException) { }
    }

    @Test fun semverBreaksCodeTies() {
        assertTrue(AndroidUpdateSelection.compare(1, "0.3.0", 1, "0.3.0-beta.45") > 0)
        assertTrue(AndroidUpdateSelection.compare(1, "0.3.0-beta.45", 1, "0.3.0-beta.9") > 0)
    }
}
