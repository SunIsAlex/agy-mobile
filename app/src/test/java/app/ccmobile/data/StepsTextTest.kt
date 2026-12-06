package app.ccmobile.data

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class StepsTextTest {

    @Test
    fun parsesUpdateStepsArrayAndJsonStringAndTodoWrite() {
        val arrayInput = JsonObject(
            mapOf(
                "steps" to JsonArray(
                    listOf(
                        JsonObject(mapOf("title" to JsonPrimitive("Inspect files"), "status" to JsonPrimitive("done"))),
                        JsonObject(mapOf("title" to JsonPrimitive("Edit code"), "status" to JsonPrimitive("in_progress"))),
                        JsonObject(mapOf("title" to JsonPrimitive("Run tests"), "status" to JsonPrimitive("pending"))),
                    ),
                ),
            ),
        )
        val parsed = StepsText.fromToolInput("update_steps", arrayInput)
        assertNotNull(parsed)
        assertEquals(3, parsed!!.size)
        assertTrue(parsed[0].isDone)
        assertTrue(parsed[1].isInProgress)
        assertFalse(parsed[2].isTerminal)

        val stringInput = JsonObject(
            mapOf(
                "steps" to JsonPrimitive("""[{"title":"Step A","status":"skipped"},{"title":"Step B","status":"failed"}]"""),
            ),
        )
        val parsedStr = StepsText.fromToolInput("update_steps", stringInput)!!
        assertEquals(listOf(StepItem("Step A", "skipped"), StepItem("Step B", "failed")), parsedStr)

        val todoInput = JsonObject(
            mapOf(
                "todos" to JsonArray(
                    listOf(
                        JsonObject(mapOf("content" to JsonPrimitive("Write spec"), "status" to JsonPrimitive("completed"))),
                        JsonObject(mapOf("content" to JsonPrimitive("Verify build"), "status" to JsonPrimitive("in_progress"))),
                    ),
                ),
            ),
        )
        val parsedTodo = StepsText.fromToolInput("TodoWrite", todoInput)!!
        assertEquals("Write spec", parsedTodo[0].title)
        assertEquals("done", parsedTodo[0].status)
        assertEquals("Verify build", parsedTodo[1].title)
        assertEquals("in_progress", parsedTodo[1].status)

        assertNull(StepsText.fromToolInput("run_command", arrayInput))
    }

    @Test
    fun countsSummaryWindowAndNotificationFormatting() {
        val tenSteps = (1..10).map { i ->
            val st = when {
                i <= 5 -> "done"
                i == 6 -> "in_progress"
                i == 7 -> "skipped"
                i == 8 -> "failed"
                else -> "pending"
            }
            StepItem("Step $i", st)
        }
        val counts = StepsText.counts(tenSteps)
        assertEquals(5, counts.done)
        assertEquals(1, counts.inProgress)
        assertEquals(1, counts.skipped)
        assertEquals(1, counts.failed)
        assertEquals(10, counts.total)
        assertFalse(counts.allFinished)

        assertEquals("5/10 steps · 1 skipped · 1 failed", StepsText.summaryLine(tenSteps))
        assertEquals("5/10", StepsText.shortBadge(tenSteps))
        assertEquals("Step 6", StepsText.currentStepTitle(tenSteps))

        val win = StepsText.window(tenSteps, maxVisible = 7)
        assertEquals(7, win.items.size)
        assertEquals(3, win.earlierHidden)
        assertEquals(0, win.laterHidden)
        assertTrue(win.items.any { it.title == "Step 6" && it.isInProgress })

        val lines = StepsText.formatNotificationLines(tenSteps, maxVisible = 7)
        assertEquals("⋮ 3 earlier", lines.first())
        assertTrue(lines.contains("✓ Step 5"))
        assertTrue(lines.contains("▶ Step 6"))
        assertTrue(lines.contains("⊘ Step 7"))
        assertTrue(lines.contains("✕ Step 8"))
        assertTrue(lines.contains("○ Step 9"))

        val session = SessionSummary(id = "s1", cwd = "/tmp/app", title = "Ship feature", status = "working", lastActivity = "5/10 · Step 6", steps = tenSteps)
        val bigText = StepsText.formatWorkingBigText(session, maxVisible = 7)
        assertTrue(bigText.startsWith("5/10 steps · 1 skipped · 1 failed\n⋮ 3 earlier"))

        val doneOnly = listOf(StepItem("Only step", "done"))
        assertTrue(StepsText.counts(doneOnly).allFinished)
        val bigDone = StepsText.formatWorkingBigText(session.copy(lastActivity = "bash: ls", steps = doneOnly))
        assertTrue(bigDone.startsWith("1/1 steps · bash: ls\n✓ Only step"))
    }

    @Test
    fun toolSummaryAndTranscriptUpdateAndClearOnNewUserPrompt() {
        val toolInput = JsonObject(
            mapOf(
                "steps" to JsonArray(
                    listOf(
                        JsonObject(mapOf("title" to JsonPrimitive("Prepare"), "status" to JsonPrimitive("done"))),
                        JsonObject(mapOf("title" to JsonPrimitive("Execute"), "status" to JsonPrimitive("in_progress"))),
                    ),
                ),
            ),
        )
        assertEquals("1/2 steps · Execute", ToolText.summary("update_steps", toolInput))

        val transcript = Transcript("s1", "Test")
        transcript.apply(
            JsonObject(
                mapOf(
                    "type" to JsonPrimitive("assistant"),
                    "message" to JsonObject(
                        mapOf(
                            "role" to JsonPrimitive("assistant"),
                            "content" to JsonArray(
                                listOf(
                                    JsonObject(
                                        mapOf(
                                            "type" to JsonPrimitive("tool_use"),
                                            "id" to JsonPrimitive("t1"),
                                            "name" to JsonPrimitive("update_steps"),
                                            "input" to toolInput,
                                        ),
                                    ),
                                ),
                            ),
                        ),
                    ),
                ),
            ),
        )
        assertEquals(2, transcript.currentSteps().size)
        assertEquals("Execute", transcript.currentSteps()[1].title)

        transcript.apply(
            JsonObject(
                mapOf(
                    "type" to JsonPrimitive("user"),
                    "message" to JsonObject(
                        mapOf(
                            "role" to JsonPrimitive("user"),
                            "content" to JsonPrimitive("Start next turn"),
                        ),
                    ),
                ),
            ),
        )
        assertTrue(transcript.currentSteps().isEmpty())
    }
}
