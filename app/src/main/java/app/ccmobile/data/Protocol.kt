package app.ccmobile.data

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.doubleOrNull

val json = Json { ignoreUnknownKeys = true }
private val prettyJson = Json { prettyPrint = true }

/** Live state of one native swarm member (see readSwarmState() in ccm-bridge.mjs). */
@Serializable
data class SwarmMemberSummary(
    val name: String,
    val role: String = "worker",
    val model: String = "",
    val status: String = "waiting",
    val activity: String = "",
    val killed: Boolean = false,
    val posts: Int = 0,
    val failure: String? = null,
)

/** Live summary of a session's native swarm attached to SessionSummary or swarm_board events. */
@Serializable
data class SwarmSummary(
    val active: Boolean = false,
    val working: Int = 0,
    val waiting: Int = 0,
    val killed: Int = 0,
    val title: String = "",
    val head: Int = 0,
    val members: List<SwarmMemberSummary> = emptyList(),
)

/** One post from a native swarm's board.jsonl. */
@Serializable
data class SwarmBoardMessage(
    val seq: Int,
    val agent: String = "",
    val text: String = "",
    val time: String = "",
    val channel: String? = null,
)

/** A session as the bridge summarises it (see Session.summary() in ccm-bridge.mjs). */
@Serializable
data class SessionSummary(
    val id: String,
    val cwd: String,
    val title: String,
    val model: String? = null,
    val effectiveModel: String? = null,
    /** Active billing source for this session: "sub" (Google subscription) or "api" (Gemini API). */
    val billing: String? = null,
    /** Reasoning effort (low…max), or null for the model's default. */
    val effort: String? = null,
    val mode: String = "default",
    val status: String = "idle",
    val createdAt: Long = 0,
    val updatedAt: Long = 0,
    val lastActivity: String = "",
    val pending: Int = 0,
    val costUsd: Double = 0.0,
    val inputTokens: Long = 0,
    val outputTokens: Long = 0,
    val thinkingTokens: Long = 0,
    val cacheReadTokens: Long = 0,
    val requests: Int = 0,
    val running: Boolean = false,
    /** Continue by itself once a usage limit resets. */
    val autoContinue: Boolean = false,
    /** When a task stopped by a usage limit can go on (status "limited"), epoch ms. */
    val resumeAt: Long? = null,
    /** Background jobs Claude is waiting on (it wakes up when each finishes). */
    val background: List<String> = emptyList(),
    /** TCP ports the task's processes listen on (a dev server, say). */
    val ports: List<Int> = emptyList(),
    /** True while Swarm mode is armed for the session's next turn. */
    val swarmMode: Boolean = false,
    /** Live swarm summary once the native swarm roster has been created, or null. */
    val swarm: SwarmSummary? = null,
    /** Live step checklist (`update_steps` / `TodoWrite`) for the current or most recent turn. */
    val steps: List<StepItem> = emptyList(),
    /** Pinned skill name for this session (e.g. "science-explainer-video"), or null for auto. */
    val skill: String? = null,
    /** The user stopped the turn and AGY hasn't let go of it yet (bridges with "force_interrupt"). */
    val stopping: Boolean = false,
) {
    val isActive: Boolean get() = status == "working" || status == "needs_approval"
    /** Not finished: working, waiting for approval, paused by a usage limit, running background work, or active swarm. */
    val isOpen: Boolean get() = isActive || status == "limited" || background.isNotEmpty() || (swarm?.active == true)
    val repoName: String get() = cwd.trimEnd('/').substringAfterLast('/')
    val readTokens: Long get() = inputTokens + cacheReadTokens
}

/** A Claude Code session on the bridge's machine that the bridge isn't tracking yet (see listCliSessions()). */
@Serializable
data class ClaudeSession(
    val id: String,
    val cwd: String,
    val title: String,
    val lastPrompt: String = "",
    val model: String? = null,
    val updatedAt: Long = 0,
) {
    val repoName: String get() = cwd.trimEnd('/').substringAfterLast('/')
}

/** One matching message snippet returned by the bridge's `search_sessions` op. */
@Serializable
data class SearchSnippet(
    val role: String = "assistant",
    val snippet: String = "",
    val matchStart: Int = -1,
    val matchEnd: Int = -1,
    val seq: Long = 0,
    val timestamp: String? = null,
)

/** One matching session returned by the bridge's `search_sessions` op. */
@Serializable
data class SearchSessionHit(
    val sid: String,
    val title: String = "",
    val cwd: String = "",
    val repoName: String = "",
    val status: String = "idle",
    val updatedAt: Long = 0,
    val model: String? = null,
    val titleMatched: Boolean = false,
    val matchCount: Int = 0,
    val matches: List<SearchSnippet> = emptyList(),
) {
    val displayRepo: String get() = repoName.ifBlank { cwd.trimEnd('/').substringAfterLast('/') }
}

/** One plan-limit window from the CLI's rate_limit_event or quota API. */
@Serializable
data class LimitWindow(
    val id: String,
    val utilization: Double,
    val resetsAt: Long = 0,
    val disabled: Boolean = false,
    val description: String? = null,
)

/** The account's plan limits as of Claude's last reply through the bridge. */
@Serializable
data class Limits(val status: String = "allowed", val windows: List<LimitWindow> = emptyList(), val updatedAt: Long = 0)

@Serializable
data class DayUsage(
    val date: String,
    val input: Long = 0,
    val output: Long = 0,
    val thinking: Long = 0,
    val cacheRead: Long = 0,
    val cacheWrite: Long = 0,
    val requests: Int = 0,
    val apiInput: Long = 0,
    val apiOutput: Long = 0,
    val apiRequests: Int = 0,
    val apiCostUsd: Double = 0.0,
) {
    /** Everything Claude read: fresh input plus cache reads and writes. */
    val read: Long get() = input + cacheRead + cacheWrite
}

/** Tokens for one model or project; [input] includes cache reads and writes. */
@Serializable
data class UsageShare(val key: String, val output: Long = 0, val input: Long = 0, val requests: Int = 0)

/** Token use from Claude Code's transcripts on the bridge's machine (see usageSummary()). */
@Serializable
data class Usage(
    val days: List<DayUsage> = emptyList(),
    val models: List<UsageShare> = emptyList(),
    val projects: List<UsageShare> = emptyList(),
    val sessions: Int = 0,
    val dailyApiLimitUsd: Double = 0.0,
    val todayApiCostUsd: Double = 0.0,
)

/** A process running as the bridge's user (see listProcesses() in ccm-bridge.mjs). */
@Serializable
data class ProcInfo(
    val pid: Int,
    val ppid: Int = 0,
    val name: String,
    val args: List<String> = emptyList(),
    val cwd: String? = null,
    /** Linux state letter: R running, S sleeping, T stopped (paused), Z zombie. */
    val state: String = "S",
    val startedAt: Long = 0,
    val cpuSeconds: Double = 0.0,
    /** CPU use since the previous listing, in percent of one core; null on the first listing. */
    val cpu: Double? = null,
    val rssKb: Long = 0,
    /** bridge, keeper, claude, job (started by a task's Claude) or other. */
    val role: String = "other",
    val sid: String? = null,
    /** A job that left its task's process tree (nohup/setsid), found by its environment. */
    val detached: Boolean = false,
    /** Its command can be run again (false for programs that rename themselves, like npm). */
    val restartable: Boolean = false,
) {
    val paused: Boolean get() = state == "T" || state == "t"
}

/** `claude auth status` on the bridge: who Claude Code is signed in as there. */
@Serializable
data class AuthStatus(
    val loggedIn: Boolean = false,
    val authMethod: String? = null,
    val email: String? = null,
    val orgName: String? = null,
    val subscriptionType: String? = null,
    val provider: String? = null,
    val hasGeminiKey: Boolean = false,
    val maskedGeminiKey: String? = null,
    val dailyApiLimitUsd: Double = 0.0,
    val todayApiUsd: Double = 0.0,
    val autoRenew: Boolean = true,
    val tokenExpiresAt: Long = 0,
    val lastRenewedAt: Long = 0,
    val needsRelogin: Boolean = false,
    val renewalError: String? = null,
)

/** Outbound proxy settings stored on the bridge (see getProxyConfig() in ccm-bridge.mjs). */
@Serializable
data class ProxyConfig(
    val mode: String = "auto",
    val url: String = "",
    val noProxy: String = "",
    val effectiveUrl: String = "",
)

/** Connectivity and latency check result from the bridge's `test_proxy` op. */
@Serializable
data class ProxyTestResult(
    val ok: Boolean = false,
    val latencyMs: Long = 0,
    val statusCode: Int? = null,
    val proxyUrl: String = "",
    val error: String? = null,
)

/** A sign-in page from `claude auth login`. local: it only finishes in a browser on the bridge's machine. */
@Serializable
data class TermLink(val url: String, val local: Boolean)

/** One entry returned by the bridge's `ls` directory browser. */
@Serializable
data class DirEntry(
    val name: String,
    val path: String,
    val isDir: Boolean = true,
    val isGit: Boolean = false,
)

/** Directory listing from the bridge's `ls` op for the in-app folder browser. */
@Serializable
data class DirListing(
    val path: String,
    val parent: String? = null,
    val home: String? = null,
    val roots: List<String> = emptyList(),
    val chrootRootfs: String? = null,
    val entries: List<DirEntry> = emptyList(),
)

/** A terminal the bridge opened: its id, recent output (base64) and, for a login, its sign-in pages. */
data class TermOpened(val id: String, val replay: String, val links: List<TermLink>)

@Serializable
data class Repo(val path: String, val name: String, val branch: String? = null)

/** A skill discovered on the bridge machine (workspace, personal global, or built-in). */
@Serializable
data class SkillInfo(
    val name: String,
    val description: String = "",
    val path: String = "",
    val scope: String = "global",
    val builtin: Boolean = false,
)

/** One reasoning-effort level supported by a discovered CLI model. */
@Serializable
data class EffortOption(
    val id: String,
    val label: String = "",
    val variantId: String? = null,
)

/** A model dynamically discovered from `agy models` (grouped across its supported effort levels). */
@Serializable
data class ModelInfo(
    val id: String,
    val label: String = "",
    val shortLabel: String = "",
    val efforts: List<EffortOption> = emptyList(),
    val defaultEffort: String? = null,
    val rawIds: List<String> = emptyList(),
)

/** One of Claude's questions (AskUserQuestion) and its choices. */
data class Question(val question: String, val header: String, val multiSelect: Boolean, val options: List<QuestionOption>)
data class QuestionOption(val label: String, val description: String)

/** A pending `can_use_tool` request from Claude Code, waiting for the user. */
data class Approval(
    val sid: String,
    val sessionTitle: String,
    val requestId: String,
    val toolName: String,
    val summary: String,
    val detail: String,
    val canAlways: Boolean,
    /** Set when Claude is asking (AskUserQuestion): answered by choosing, not by allowing. */
    val questions: List<Question> = emptyList(),
)

fun JsonObject.str(key: String): String? = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.content
fun JsonObject.obj(key: String): JsonObject? = this[key] as? JsonObject
fun JsonObject.arr(key: String): JsonArray? = this[key] as? JsonArray
fun JsonObject.bool(key: String): Boolean? = (this[key] as? JsonPrimitive)?.booleanOrNull
fun JsonObject.num(key: String): Double? = (this[key] as? JsonPrimitive)?.doubleOrNull

/** Builds an [Approval] from a stream-json `control_request` message, or null if it isn't a permission prompt. */
fun approvalFrom(sid: String, sessionTitle: String, message: JsonObject): Approval? {
    val request = message.obj("request") ?: return null
    if (request.str("subtype") != "can_use_tool") return null
    val requestId = message.str("request_id") ?: return null
    val tool = request.str("tool_name") ?: "Tool"
    val input = request.obj("input") ?: JsonObject(emptyMap())
    val canAlways = request.arr("permission_suggestions")
        ?.any { (it as? JsonObject)?.str("type") == "addRules" } == true
    return Approval(
        sid = sid,
        sessionTitle = sessionTitle,
        requestId = requestId,
        toolName = request.str("display_name") ?: tool,
        summary = ToolText.summary(tool, input),
        detail = ToolText.detail(tool, input),
        canAlways = canAlways,
        questions = if (tool == "AskUserQuestion" || tool == "ask_question") questionsIn(input) else emptyList(),
    )
}

private fun questionsIn(input: JsonObject): List<Question> = input.arr("questions").orEmpty().mapNotNull { q ->
    (q as? JsonObject)?.let {
        Question(
            question = it.str("question") ?: return@let null,
            header = it.str("header").orEmpty(),
            multiSelect = it.bool("multiSelect") == true || it.bool("is_multi_select") == true,
            options = it.arr("options").orEmpty().mapNotNull { o ->
                when (o) {
                    is JsonPrimitive -> o.takeIf { p -> p.isString }?.content?.let { label -> QuestionOption(label, "") }
                    is JsonObject -> o.str("label")?.let { label -> QuestionOption(label, o.str("description").orEmpty()) }
                    else -> null
                }
            },
        )
    }
}

/** Short, human-readable descriptions of tool calls. */
object ToolText {
    fun summary(name: String, input: JsonObject): String {
        val raw = when (name) {
            "Bash", "run_command" -> input.str("CommandLine") ?: input.str("command") ?: input.str("toolSummary")
            "Read", "Write", "Edit", "MultiEdit", "NotebookEdit",
            "read_file", "write_file", "edit_file",
            "view_file", "write_to_file", "replace_file_content", "multi_replace_file_content", "sed_file" ->
                (input.str("Path") ?: input.str("TargetFile") ?: input.str("AbsolutePath") ?: input.str("file_path") ?: input.str("notebook_path"))?.let(::shortPath)
            "Grep", "Glob", "grep_search", "find_by_name" ->
                (input.str("Query") ?: input.str("Pattern") ?: input.str("pattern"))?.let { "\"$it\"" }
            "LS", "list_dir" -> (input.str("DirectoryPath") ?: input.str("path"))?.let(::shortPath)
            "WebFetch", "read_url_content", "open_browser_url", "read_browser_page" -> input.str("Url") ?: input.str("url")
            "WebSearch", "search_web" -> input.str("query")
            "Task", "Agent", "invoke_subagent", "browser_subagent", "define_subagent", "manage_subagents" ->
                input.arr("Subagents")?.firstOrNull()?.let { (it as? JsonObject)?.let { s -> s.str("Role") ?: s.str("TypeName") ?: s.str("role") ?: s.str("type_name") } }
                    ?: input.str("Role") ?: input.str("TaskName") ?: input.str("Name") ?: input.str("toolSummary") ?: input.str("description") ?: input.str("Action")
            "manage_task" -> listOfNotNull(input.str("Action"), input.str("TaskId")).joinToString(" ").ifBlank { null }
            "schedule" -> input.str("Prompt") ?: input.str("CronExpression")
            "swarm" -> listOfNotNull(
                input.str("action"),
                input.str("op"),
                input.str("name") ?: input.str("channel") ?: input.str("title"),
                input.str("model"),
            ).joinToString(" ").ifBlank { null }
            "post_message" -> listOfNotNull(
                input.str("channel")?.takeIf { it.isNotBlank() && it != "main" }?.let { "#$it" },
                input.str("text"),
            ).joinToString(": ").ifBlank { null }
            "read_board" -> listOfNotNull(
                input.str("channel")?.takeIf { it.isNotBlank() }?.let { if (it == "*") "all channels" else "#$it" },
                (input["since"] as? JsonPrimitive)?.content?.let { "since #$it" },
            ).joinToString(" · ").ifBlank { "read board" }
            "swarm_wait" -> (input["since"] as? JsonPrimitive)?.content?.let { "waiting since #$it" } ?: "waiting for board updates"
            "send_message" -> input.str("Recipient")
            "ask_question", "AskUserQuestion" ->
                input.arr("questions")?.firstOrNull()?.let { (it as? JsonObject)?.str("question") } ?: input.str("toolSummary")
            "update_steps", "TodoWrite" -> StepsText.fromToolInput(name, input)?.takeIf { it.isNotEmpty() }?.let { st ->
                val c = StepsText.counts(st)
                "${c.done}/${c.total} steps" + (StepsText.currentStepTitle(st)?.let { " · $it" } ?: "")
            }
            "ExitPlanMode" -> "Plan ready for review"
            else -> input.str("toolSummary") ?: input.str("toolAction")
                ?: input.values.firstNotNullOfOrNull { (it as? JsonPrimitive)?.takeIf { p -> p.isString }?.content }
        }
        return raw?.lineSequence()?.firstOrNull()?.take(200).orEmpty()
    }

    fun detail(name: String, input: JsonObject): String = when (name) {
        "Bash", "run_command" -> (input.str("CommandLine") ?: input.str("command")).orEmpty()
        "ExitPlanMode" -> input.str("plan").orEmpty()
        "Edit", "edit_file", "replace_file_content" -> buildString {
            append((input.str("Path") ?: input.str("TargetFile") ?: input.str("file_path")).orEmpty())
            (input.str("Target") ?: input.str("TargetContent") ?: input.str("old_string"))?.lines()?.forEach { append("\n− ").append(it) }
            (input.str("Replacement") ?: input.str("ReplacementContent") ?: input.str("new_string"))?.lines()?.forEach { append("\n+ ").append(it) }
        }
        "multi_replace_file_content" -> buildString {
            append(input.str("TargetFile").orEmpty())
            input.arr("ReplacementChunks").orEmpty().forEach { chunk ->
                val c = chunk as? JsonObject ?: return@forEach
                c.str("TargetContent")?.lines()?.forEach { append("\n− ").append(it) }
                c.str("ReplacementContent")?.lines()?.forEach { append("\n+ ").append(it) }
            }
        }
        "Write", "write_file", "write_to_file" -> (input.str("Path") ?: input.str("TargetFile") ?: input.str("file_path")).orEmpty() + "\n" +
            (input.str("Content") ?: input.str("CodeContent") ?: input.str("content")).orEmpty().take(4000)
        else -> prettyJson.encodeToString(JsonObject.serializer(), input)
    }

    /** Lines added and removed by an Edit or Write call, for the "+18 −4" badge. */
    fun lineDelta(name: String, input: JsonObject): Pair<Int, Int>? = when (name) {
        "Edit", "edit_file", "replace_file_content" ->
            lineCount(input.str("Replacement") ?: input.str("ReplacementContent") ?: input.str("new_string")) to
                lineCount(input.str("Target") ?: input.str("TargetContent") ?: input.str("old_string"))
        "multi_replace_file_content" -> {
            val chunks = input.arr("ReplacementChunks").orEmpty().mapNotNull { it as? JsonObject }
            if (chunks.isEmpty()) null
            else chunks.sumOf { lineCount(it.str("ReplacementContent")) } to chunks.sumOf { lineCount(it.str("TargetContent")) }
        }
        "Write", "write_file", "write_to_file" -> lineCount(input.str("Content") ?: input.str("CodeContent") ?: input.str("content")) to 0
        else -> null
    }

    fun shortPath(path: String): String = path.trimEnd('/').split('/').takeLast(2).joinToString("/")

    private fun lineCount(s: String?): Int = if (s.isNullOrEmpty()) 0 else s.trimEnd('\n').count { it == '\n' } + 1
}

/** Text of a tool_result's content, which is either a string or a list of content blocks. */
fun contentText(content: JsonElement?): String = when (content) {
    is JsonPrimitive -> content.content
    is JsonArray -> content.mapNotNull { (it as? JsonObject)?.str("text") }.joinToString("\n")
    else -> ""
}

/** One item in AGY's live step checklist (`update_steps`) or Claude Code's `TodoWrite`. */
@kotlinx.serialization.Serializable
data class StepItem(val title: String, val status: String = "pending") {
    val isDone: Boolean get() = status == "done" || status == "completed"
    val isInProgress: Boolean get() = status == "in_progress"
    val isSkipped: Boolean get() = status == "skipped"
    val isFailed: Boolean get() = status == "failed"
    val isTerminal: Boolean get() = isDone || isSkipped || isFailed
}

data class StepCounts(val done: Int, val inProgress: Int, val skipped: Int, val failed: Int, val total: Int) {
    val allFinished: Boolean get() = total > 0 && (done + skipped + failed) >= total
}

data class StepWindow(val items: List<StepItem>, val earlierHidden: Int, val laterHidden: Int)

object StepsText {
    private val validStatuses = setOf("pending", "in_progress", "done", "skipped", "failed")

    fun fromToolInput(name: String, input: JsonObject): List<StepItem>? {
        if (name != "update_steps" && name != "TodoWrite") return null
        val key = if (name == "update_steps") "steps" else "todos"
        val rawEl = input[key] ?: return null
        val arr = when (rawEl) {
            is JsonArray -> rawEl
            is JsonPrimitive -> if (rawEl.isString) runCatching { json.parseToJsonElement(rawEl.content) as? JsonArray }.getOrNull() else null
            else -> null
        } ?: return null

        val out = ArrayList<StepItem>(arr.size.coerceAtMost(24))
        for (el in arr) {
            val obj = el as? JsonObject ?: continue
            val title = (obj.str("title") ?: obj.str("content"))?.trim()?.takeIf { it.isNotEmpty() } ?: continue
            val rawStatus = obj.str("status")?.trim()?.lowercase().orEmpty()
            val status = when {
                rawStatus == "completed" -> "done"
                rawStatus in validStatuses -> rawStatus
                else -> "pending"
            }
            out += StepItem(title.take(160), status)
            if (out.size >= 24) break
        }
        return out
    }

    fun counts(steps: List<StepItem>): StepCounts {
        var done = 0
        var inProgress = 0
        var skipped = 0
        var failed = 0
        for (s in steps) {
            when {
                s.isDone -> done++
                s.isInProgress -> inProgress++
                s.isSkipped -> skipped++
                s.isFailed -> failed++
            }
        }
        return StepCounts(done = done, inProgress = inProgress, skipped = skipped, failed = failed, total = steps.size)
    }

    fun currentStepTitle(steps: List<StepItem>): String? =
        steps.firstOrNull { it.isInProgress }?.title
            ?: steps.firstOrNull { !it.isTerminal }?.title

    fun summaryLine(steps: List<StepItem>): String {
        val c = counts(steps)
        if (c.total == 0) return ""
        return buildList {
            add("${c.done}/${c.total} steps")
            if (c.skipped > 0) add("${c.skipped} skipped")
            if (c.failed > 0) add("${c.failed} failed")
        }.joinToString(" · ")
    }

    fun shortBadge(steps: List<StepItem>): String {
        val c = counts(steps)
        return if (c.total > 0) "${c.done}/${c.total}" else "Working"
    }

    fun window(steps: List<StepItem>, maxVisible: Int = 7): StepWindow {
        if (steps.isEmpty() || maxVisible <= 0) return StepWindow(emptyList(), 0, steps.size)
        if (steps.size <= maxVisible) return StepWindow(steps, 0, 0)
        val focusIdx = steps.indexOfFirst { it.isInProgress }.takeIf { it >= 0 }
            ?: steps.indexOfFirst { !it.isTerminal }.takeIf { it >= 0 }
            ?: (steps.size - 1)
        val start = (focusIdx - 2).coerceIn(0, (steps.size - maxVisible).coerceAtLeast(0))
        val end = (start + maxVisible).coerceAtMost(steps.size)
        return StepWindow(steps.subList(start, end), earlierHidden = start, laterHidden = steps.size - end)
    }

    fun glyph(status: String): String = when (status.lowercase()) {
        "done", "completed" -> "✓"
        "in_progress" -> "▶"
        "skipped" -> "⊘"
        "failed" -> "✕"
        else -> "○"
    }

    fun formatNotificationLines(steps: List<StepItem>, maxVisible: Int = 7): List<String> {
        val w = window(steps, maxVisible)
        return buildList {
            if (w.earlierHidden > 0) add("⋮ ${w.earlierHidden} earlier")
            for (s in w.items) add("${glyph(s.status)} ${s.title}")
            if (w.laterHidden > 0) add("⋮ ${w.laterHidden} more")
        }
    }

    fun formatWorkingBigText(session: SessionSummary, maxVisible: Int = 7): String {
        val steps = session.steps
        if (steps.isEmpty()) return session.lastActivity.ifBlank { "Working…" }
        val c = counts(steps)
        val activity = session.lastActivity.trim()
        val header = if (activity.isNotEmpty() && !activity.startsWith("${c.done}/${c.total}")) {
            "${summaryLine(steps)} · $activity"
        } else {
            summaryLine(steps)
        }
        return (listOf(header) + formatNotificationLines(steps, maxVisible)).joinToString("\n")
    }
}
