package app.ccmobile.ui

import androidx.compose.ui.graphics.Color
import app.ccmobile.data.AssistantItem
import app.ccmobile.data.NoteItem
import app.ccmobile.data.SessionSummary
import app.ccmobile.data.ToolItem
import app.ccmobile.data.ToolState
import app.ccmobile.data.UserItem
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class SessionSearchHelperTest {

    @Test
    fun localFilterMatchesTitleRepoAndScope() {
        val sessions = listOf(
            SessionSummary(id = "s1", cwd = "/home/agy-mobile", title = "Add Gemini Helium", status = "idle", updatedAt = 100L),
            SessionSummary(id = "s2", cwd = "/home/agy-mobile", title = "Fix bridge restart", status = "working", updatedAt = 300L),
            SessionSummary(id = "s3", cwd = "/home/video", title = "Render helium shader", status = "idle", updatedAt = 200L),
        )

        val allHelium = SessionSearchHelper.localFilter(sessions, "helium", scope = "all")
        assertEquals(listOf("s3", "s1"), allHelium.map { it.sid })

        val agyActive = SessionSearchHelper.localFilter(sessions, "agy-mobile", scope = "active")
        assertEquals(listOf("s2"), agyActive.map { it.sid })

        val agyFinished = SessionSearchHelper.localFilter(sessions, "agy-mobile", scope = "finished")
        assertEquals(listOf("s1"), agyFinished.map { it.sid })
    }

    @Test
    fun findMatchingItemIndicesAndBestInitialMatchPickClickedSnippet() {
        val items = listOf(
            UserItem(key = "u1", text = "Please support Gemini Helium."),
            AssistantItem(key = "a1", text = "Checking model-catalog.mjs for helium support."),
            ToolItem(key = "t1", name = "run_command", summary = "agy models", delta = null, state = ToolState.Done, output = "gemini-helium-high"),
            NoteItem(key = "n1", text = "Switched to Gemini Helium", error = false),
        )

        val indices = SessionSearchHelper.findMatchingItemIndices(items, "gemini helium")
        assertEquals(listOf(0, 2, 3), indices)

        val pos = SessionSearchHelper.bestInitialMatchPosition(items, indices, "…Switched to Gemini Helium…")
        assertEquals(2, pos) // points to indices[2] == 3 (NoteItem)
    }

    @Test
    fun highlightTextSpansAllOccurrencesCaseInsensitively() {
        val annotated = SessionSearchHelper.highlightText(
            "Gemini Helium and gemini-helium-xhigh",
            "helium",
            Color.Red,
            Color.Yellow,
        )
        assertEquals("Gemini Helium and gemini-helium-xhigh", annotated.text)
        assertEquals(2, annotated.spanStyles.size)
        assertTrue(annotated.spanStyles.any { it.start == 7 && it.end == 13 })
        assertTrue(annotated.spanStyles.any { it.start == 25 && it.end == 31 })
    }
}
