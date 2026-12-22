package app.ccmobile.data

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import java.util.Base64
import java.util.TimeZone
import java.util.UUID
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.snapshots.SnapshotStateList
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.coroutines.yield

private class ByteLruCache(private val maxBytes: Int) {
    private val map = LinkedHashMap<String, ByteArray>(16, 0.75f, true)
    private var totalBytes = 0

    @Synchronized
    fun get(key: String): ByteArray? = map[key]

    @Synchronized
    fun put(key: String, value: ByteArray) {
        map.put(key, value)?.let { totalBytes -= it.size }
        totalBytes += value.size
        val iter = map.entries.iterator()
        while (totalBytes > maxBytes && iter.hasNext()) {
            totalBytes -= iter.next().value.size
            iter.remove()
        }
    }
}

data class DiffState(
    val loading: Boolean = false,
    val files: List<FileDiff> = emptyList(),
    val truncated: Boolean = false,
    val branch: String? = null,
)

data class SwarmBoardState(
    val loading: Boolean = false,
    val swarm: SwarmSummary? = null,
    val messages: List<SwarmBoardMessage> = emptyList(),
)

/**
 * App-wide state backed by the bridge. Lives for the whole process (held by CcApp) so the
 * notification service and the UI share one connection. Call from the main thread.
 */
private const val OUTDATED_BRIDGE = "This bridge is too old to log in from the app. Restart it to update it."

/** How long events may hold the main thread before other work gets a turn. */
private const val EVENT_SLICE_NS = 4_000_000L

class Repository(private val scope: CoroutineScope, val settings: Settings) {
    val client = BridgeClient(scope)
    /** Dictation through Claude's speech-to-text on the bridge. */
    val voice = VoiceInput(scope, send = { op, fields -> send(op, *fields) }, open = { fields ->
        val reply = call("voice_start", quiet = true, *fields)
        when {
            reply == null -> "The bridge didn't answer."
            reply.str("ev") != "error" -> null
            reply.str("message")?.startsWith("Unknown op") == true -> "This bridge is too old for voice. Restart it to update it."
            else -> reply.str("message") ?: "Couldn't start voice."
        }
    })

    private val _sessions = MutableStateFlow<List<SessionSummary>>(emptyList())
    val sessions: StateFlow<List<SessionSummary>> = _sessions.asStateFlow()
    private val _repos = MutableStateFlow<List<Repo>>(emptyList())
    val repos: StateFlow<List<Repo>> = _repos.asStateFlow()
    private val _skills = MutableStateFlow<List<SkillInfo>>(emptyList())
    val skills: StateFlow<List<SkillInfo>> = _skills.asStateFlow()
    private val _models = MutableStateFlow<List<ModelInfo>>(loadCachedModels())
    val models: StateFlow<List<ModelInfo>> = _models.asStateFlow()
    private val _efforts = MutableStateFlow<List<EffortOption>>(loadCachedEfforts())
    val efforts: StateFlow<List<EffortOption>> = _efforts.asStateFlow()
    private val _roots = MutableStateFlow<List<String>>(emptyList())
    /** The folders the bridge scans for repos (its --roots); new folders go in one of these. */
    val roots: StateFlow<List<String>> = _roots.asStateFlow()
    private val _claudeSessions = MutableStateFlow<List<ClaudeSession>?>(null)
    /** Sessions from Claude Code elsewhere that can be resumed here; null until loaded. */
    val claudeSessions: StateFlow<List<ClaudeSession>?> = _claudeSessions.asStateFlow()
    private val _limits = MutableStateFlow<Limits?>(null)
    /** Plan limits as of Claude's last reply; null until the bridge has seen one. */
    val limits: StateFlow<Limits?> = _limits.asStateFlow()
    private val _auth = MutableStateFlow<AuthStatus?>(null)
    /** Live Google / API authentication and auto-renewal status pushed or fetched from the bridge. */
    val auth: StateFlow<AuthStatus?> = _auth.asStateFlow()
    private val _usageTick = MutableStateFlow(0L)
    /** Bumped whenever token usage or plan limits change on the bridge. */
    val usageTick: StateFlow<Long> = _usageTick.asStateFlow()
    private val _approvals = MutableStateFlow<List<Approval>>(emptyList())
    val approvals: StateFlow<List<Approval>> = _approvals.asStateFlow()
    private val _items = MutableStateFlow<Map<String, List<Item>>>(emptyMap())
    val items: StateFlow<Map<String, List<Item>>> = _items.asStateFlow()
    private val _diffs = MutableStateFlow<Map<String, DiffState>>(emptyMap())
    val diffs: StateFlow<Map<String, DiffState>> = _diffs.asStateFlow()
    private val _swarmBoards = MutableStateFlow<Map<String, SwarmBoardState>>(emptyMap())
    val swarmBoards: StateFlow<Map<String, SwarmBoardState>> = _swarmBoards.asStateFlow()
    private val _steps = MutableStateFlow<Map<String, List<StepItem>>>(emptyMap())
    val steps: StateFlow<Map<String, List<StepItem>>> = _steps.asStateFlow()
    private val _errors = MutableSharedFlow<String>(extraBufferCapacity = 8)
    val errors: SharedFlow<String> = _errors
    private val _bridgeStartEvents = MutableSharedFlow<BridgeStartOutcome>(extraBufferCapacity = 8)
    val bridgeStartEvents: SharedFlow<BridgeStartOutcome> = _bridgeStartEvents

    /** True while an activity is visible; approval notifications are held back then. */
    val foreground = MutableStateFlow(false)

    private val _terminal = MutableSharedFlow<JsonObject>(extraBufferCapacity = 4096)
    /** term_output, term_exit and term_link events for the Terminal screen. */
    val terminal: SharedFlow<JsonObject> = _terminal
    // Keystrokes go out one at a time, in order (separate coroutines could reorder fast typing).
    private val termInputs = Channel<Pair<String, String>>(Channel.UNLIMITED)

    private val transcripts = HashMap<String, Transcript>()
    private val lastSeqs = HashMap<String, Long>()
    private val gapResyncing: MutableSet<String> = java.util.Collections.synchronizedSet(HashSet())
    private var activeConfig: BridgeConfig? = null
    @Volatile private var bridgeCapabilities: Set<String> = emptySet()
    // Images are about a megabyte each; keep the recent ones so scrolling back doesn't refetch.
    private val imageCache = ByteLruCache(32 * 1024 * 1024)
    private val open = mutableSetOf<String>()
    // Picked but unsent attachments, by task id like Settings.draft; memory only, as they can be megabytes.
    private val draftAttachments = HashMap<String, SnapshotStateList<PendingAttachment>>()
    private val stops = StopTracker()
    /** Tasks the user has just stopped, before the bridge has said so. See also SessionSummary.stopping. */
    val stopping: StateFlow<Set<String>> = stops.stopping
    private var nextRef = 1
    private val waiting = HashMap<Int, CompletableDeferred<JsonObject?>>()
    private val quietRefs = mutableSetOf<Int>()

    init {
        scope.launch { for ((id, data) in termInputs) send("term_input", "id" to id, "data" to data) }
        // Subscribed before any connection exists: the bridge sends its task list right after hello,
        // and an event emitted before anyone collects is lost (that left the task list nearly empty).
        scope.launch(start = CoroutineStart.UNDISPATCHED) {
            // collect() doesn't give up the thread while events are waiting, so a burst of output would
            // keep taps (Stop, above all) and frames waiting until it had all been handled.
            var sliceStart = System.nanoTime()
            client.events.collect { ev ->
                onEvent(ev)
                if (System.nanoTime() - sliceStart > EVENT_SLICE_NS) {
                    yield()
                    sliceStart = System.nanoTime()
                }
            }
        }
        scope.launch {
            client.state.collect { state ->
                when (state) {
                    is ConnState.Connected -> {
                        val toResubscribe = open.toList()
                        send("sessions") // also sent unasked on connect; asking again can't hurt
                        toResubscribe.forEach { subscribeSession(it) }
                        send("repos")
                        send("skills")
                        send("models")
                        send("auth")
                    }
                    is ConnState.Failed, ConnState.Idle -> {
                        gapResyncing.clear()
                        stops.clearAll()
                        _auth.value = null
                        val pending = waiting.values.toList()
                        waiting.clear()
                        quietRefs.clear()
                        pending.forEach { it.complete(null) }
                    }
                    ConnState.Connecting -> {}
                }
            }
        }
    }

    fun connect() {
        settings.config()?.let { cfg ->
            activeConfig = cfg
            client.connect(cfg)
        }
    }

    private var expectedPairing: Pair<Int, Long>? = null

    /** The user just asked to start the bridge on [port]; its pairing link may skip the confirmation. */
    fun expectPairing(port: Int) { expectedPairing = port to System.currentTimeMillis() + 60_000 }

    /** True (once) for a pairing link from the bridge the user just started on this phone. */
    fun isExpectedPairing(host: String, port: Int): Boolean {
        val (p, until) = expectedPairing ?: return false
        val ok = p == port && System.currentTimeMillis() < until && (host == "127.0.0.1" || host == "localhost")
        if (ok) expectedPairing = null
        return ok
    }

    fun pair(host: String, port: Int, token: String) {
        settings.host = host
        settings.port = port
        settings.token = token
        connect()
    }

    // ---- actions ----

    /** Starts a task and returns its session id, or null if the bridge refused or didn't answer. */
    suspend fun start(
        cwd: String, prompt: String, mode: String, model: String?, effort: String?,
        attachments: List<PendingAttachment> = emptyList(),
        autoContinue: Boolean = settings.autoContinue,
        swarm: Boolean = false,
        skill: String? = null,
    ): String? {
        settings.lastRepo = cwd
        val reply = request(
            "start", "cwd" to cwd, "prompt" to prompt, "mode" to mode, "model" to model, "effort" to effort,
            "autoContinue" to autoContinue.takeIf { it }, "swarm" to swarm.takeIf { it },
            "skill" to skill?.ifBlank { null },
            "attachments" to attachmentsJson(attachments),
            "clientMsgId" to UUID.randomUUID().toString(),
        )
        val session = reply?.obj("session") ?: return null
        val summary = json.decodeFromJsonElement(SessionSummary.serializer(), session)
        upsertSession(summary)
        open(summary.id)
        return summary.id
    }

    /** Discovers available skills for [cwd] / [sid] and updates [skills]. */
    suspend fun loadSkills(cwd: String? = null, sid: String? = null): List<SkillInfo> {
        val fields = buildList {
            cwd?.takeIf { it.isNotBlank() }?.let { add("cwd" to it) }
            sid?.takeIf { it.isNotBlank() }?.let { add("sid" to it) }
        }
        val reply = call("skills", quiet = true, *fields.toTypedArray()) ?: return _skills.value
        val arr = reply.arr("skills") ?: return _skills.value
        val parsed = runCatching { json.decodeFromJsonElement(ListSerializer(SkillInfo.serializer()), arr) }.getOrNull()
            ?: return _skills.value
        _skills.value = parsed
        return parsed
    }

    /** Refreshes the available models & supported effort levels from the bridge CLI. */
    suspend fun refreshModels(): Boolean {
        val reply = call("models", quiet = true, "refresh" to true, timeoutMs = 30_000) ?: return false
        if (reply.str("ev") != "models") return false
        applyModelsEvent(reply)
        return true
    }

    /** Full-text search across all saved sessions and their transcripts on the bridge. */
    suspend fun searchSessions(
        query: String,
        scope: String = "all",
        limit: Int = 40,
    ): Result<List<SearchSessionHit>> {
        val clean = query.trim()
        if (clean.isEmpty()) return Result.success(emptyList())
        val reply = call(
            "search_sessions",
            quiet = true,
            "query" to clean,
            "scope" to scope,
            "limit" to limit,
            timeoutMs = 15_000,
        ) ?: return Result.failure(Exception("The bridge didn't answer."))
        if (reply.str("ev") == "error") {
            return Result.failure(Exception(reply.str("message") ?: "Search failed."))
        }
        val arr = reply.arr("results") ?: return Result.success(emptyList())
        val parsed = runCatching {
            arr.map { json.decodeFromJsonElement(SearchSessionHit.serializer(), it) }
        }
        return parsed
    }

    private fun loadCachedModels(): List<ModelInfo> {
        val raw = settings.cachedModelsJson.takeIf { it.isNotBlank() } ?: return emptyList()
        return runCatching { json.decodeFromString(ListSerializer(ModelInfo.serializer()), raw) }.getOrDefault(emptyList())
    }

    private fun loadCachedEfforts(): List<EffortOption> {
        val raw = settings.cachedEffortsJson.takeIf { it.isNotBlank() } ?: return emptyList()
        return runCatching { json.decodeFromString(ListSerializer(EffortOption.serializer()), raw) }.getOrDefault(emptyList())
    }

    private fun applyModelsEvent(ev: JsonObject) {
        val parsedModels = ev.arr("models")?.let { arr ->
            runCatching { json.decodeFromJsonElement(ListSerializer(ModelInfo.serializer()), arr) }.getOrNull()
        }
        val parsedEfforts = ev.arr("efforts")?.let { arr ->
            runCatching { json.decodeFromJsonElement(ListSerializer(EffortOption.serializer()), arr) }.getOrNull()
        }
        if (parsedModels != null && parsedModels.isNotEmpty()) {
            _models.value = parsedModels
            settings.cachedModelsJson = json.encodeToString(ListSerializer(ModelInfo.serializer()), parsedModels)
        }
        if (parsedEfforts != null && parsedEfforts.isNotEmpty()) {
            _efforts.value = parsedEfforts
            settings.cachedEffortsJson = json.encodeToString(ListSerializer(EffortOption.serializer()), parsedEfforts)
        }
    }

    /** Brings a Claude Code session started elsewhere into the bridge and returns its id (the same session id). */
    suspend fun resume(id: String): String? {
        val reply = request("resume", "id" to id) ?: return null
        val summary = json.decodeFromJsonElement(SessionSummary.serializer(), reply.obj("session") ?: return null)
        upsertSession(summary)
        _claudeSessions.update { list -> list?.filterNot { it.id == id } }
        open(summary.id)
        return summary.id
    }

    /** Lists subdirectories and files at [path] (defaults to the bridge's first root) for the folder browser. */
    suspend fun listDir(path: String? = null, showHidden: Boolean = false): Result<DirListing> {
        val reply = call("ls", quiet = true, "path" to path, "showHidden" to showHidden.takeIf { it })
            ?: return Result.failure(Exception("The bridge didn't answer."))
        if (reply.str("ev") == "error") {
            return Result.failure(Exception(reply.str("message") ?: "Couldn't open that folder."))
        }
        return Result.success(json.decodeFromJsonElement(DirListing.serializer(), reply))
    }

    /** Creates a folder named [name] under [root] (or inside [parent]); git repo init is opt-in via [git]. */
    suspend fun createFolder(
        root: String? = null,
        name: String,
        parent: String? = null,
        git: Boolean = false,
    ): Result<String> {
        val reply = call(
            "mkdir",
            quiet = true,
            "root" to root,
            "name" to name,
            "parent" to parent,
            "git" to git.takeIf { it },
        ) ?: return Result.failure(Exception("The bridge didn't answer."))
        val path = reply.str("created") ?: return Result.failure(Exception(reply.str("message") ?: "Couldn't create the folder."))
        settings.lastRepo = path
        return Result.success(path)
    }

    /** Token use over the last [days] days, bucketed by this phone's calendar days. */
    suspend fun loadUsage(days: Int, quiet: Boolean = false): Usage? {
        val tzOffsetMin = TimeZone.getDefault().getOffset(System.currentTimeMillis()) / 60_000
        val reply = call("usage", quiet = quiet, "days" to days, "tzOffsetMin" to tzOffsetMin)
            ?.takeUnless { it.str("ev") == "error" } ?: return null
        reply.obj("limits")?.let { _limits.value = json.decodeFromJsonElement(Limits.serializer(), it) }
        return json.decodeFromJsonElement(Usage.serializer(), reply)
    }

    /** An image Claude looked at in session [sid], fetched from the bridge (see Transcript.imagesIn). */
    suspend fun image(sid: String, ref: String): ByteArray? {
        imageCache.get(ref)?.let { return it }
        val cfg = activeConfig
        if (cfg != null && bridgeCapabilities.contains("http_images")) {
            val httpBytes = client.httpGetBytes(cfg, "/api/v2/images/$sid/$ref")
            if (httpBytes != null && httpBytes.isNotEmpty()) {
                imageCache.put(ref, httpBytes)
                return httpBytes
            }
        }
        val reply = call("image", quiet = true, "sid" to sid, "image" to ref) ?: return null
        val data = reply.str("data") ?: return null
        val bytes = withContext(Dispatchers.Default) { Base64.getMimeDecoder().decode(data) }
        imageCache.put(ref, bytes)
        return bytes
    }

    /** Asks the bridge to continue tasks whose usage limit has reset (see ResumeAlarm). */
    suspend fun tick(): Boolean = send("tick")

    /** The bridge user's processes, or null if the bridge didn't answer. */
    suspend fun processes(): List<ProcInfo>? = call("processes", quiet = true)?.let(::processList)

    /** Sends [signal] (SIGTERM, SIGKILL, SIGSTOP, SIGCONT) and returns the new list, or the bridge's error. */
    suspend fun signal(pid: Int, signal: String): Result<List<ProcInfo>> =
        processReply(call("signal", quiet = true, "pid" to pid, "signal" to signal))

    /** Stops [pid] and runs its command again; returns the new list, or the bridge's error. */
    suspend fun restartProcess(pid: Int): Result<List<ProcInfo>> =
        processReply(call("restart_process", quiet = true, "pid" to pid))

    private fun processList(reply: JsonObject): List<ProcInfo>? =
        reply.arr("processes")?.let { json.decodeFromJsonElement(ListSerializer(ProcInfo.serializer()), it) }

    private fun processReply(reply: JsonObject?): Result<List<ProcInfo>> = when {
        reply == null -> Result.failure(Exception("The bridge didn't answer."))
        reply.str("ev") == "error" -> Result.failure(Exception(reply.str("message") ?: "Failed"))
        else -> processList(reply)?.let { Result.success(it) } ?: Result.failure(Exception("Bad reply"))
    }

    /**
     * Opens (or attaches to) the Debian terminal, or with [login] a `claude auth login` on the bridge;
     * returns it or the bridge's error.
     */
    suspend fun termOpen(cols: Int, rows: Int, id: String?, fresh: Boolean = false, login: Boolean = false): Result<TermOpened> {
        val reply = call(
            "term_open", quiet = true, "cols" to cols, "rows" to rows, "id" to id, "fresh" to fresh.takeIf { it },
            "kind" to "login".takeIf { login },
        ) ?: return Result.failure(Exception("The bridge didn't answer."))
        if (reply.str("ev") == "error") return Result.failure(Exception(reply.str("message") ?: "Couldn't open the terminal."))
        // A bridge from before logins ignores the kind and hands back its shell.
        if (login && reply.str("kind") != "login") return Result.failure(Exception(OUTDATED_BRIDGE))
        val links = reply.arr("links")?.let { json.decodeFromJsonElement(ListSerializer(TermLink.serializer()), it) }.orEmpty()
        return Result.success(TermOpened(reply.str("id") ?: "", reply.str("data") ?: "", links))
    }

    /** Who Claude Code on the bridge is signed in as. */
    suspend fun authStatus(): Result<AuthStatus> {
        val reply = call("auth", quiet = true) ?: return Result.failure(Exception("The bridge didn't answer."))
        if (reply.str("ev") == "error") {
            val message = reply.str("message")
            return Result.failure(Exception(if (message?.startsWith("Unknown op") == true) OUTDATED_BRIDGE else message ?: "Couldn't check the AGY login."))
        }
        return runCatching { json.decodeFromJsonElement(AuthStatus.serializer(), reply.obj("auth")!!) }
            .onSuccess { _auth.value = it }
    }

    /** Sets the auth provider ("google", "hybrid", or "gemini"), optional API key, daily API cap (USD), and auto-renewal flag. */
    suspend fun setAuth(
        provider: String,
        apiKey: String? = null,
        dailyApiLimitUsd: Double? = null,
        autoRenew: Boolean? = null,
    ): Result<AuthStatus> {
        val reply = call(
            "set_auth",
            quiet = true,
            "provider" to provider,
            "apiKey" to apiKey,
            "dailyApiLimitUsd" to dailyApiLimitUsd,
            "autoRenew" to autoRenew,
        ) ?: return Result.failure(Exception("The bridge didn't answer."))
        if (reply.str("ev") == "error") {
            return Result.failure(Exception(reply.str("message") ?: "Failed to update authentication."))
        }
        val status = runCatching { json.decodeFromJsonElement(AuthStatus.serializer(), reply.obj("auth")!!) }
        status.getOrNull()?.let { _auth.value = it }
        if (status.isSuccess) {
            if (!apiKey.isNullOrBlank()) settings.geminiApiKey = apiKey
            if (dailyApiLimitUsd != null) {
                settings.dailyApiLimitUsd = if (dailyApiLimitUsd > 0) String.format(java.util.Locale.US, "%.2f", dailyApiLimitUsd) else ""
            }
        }
        return status
    }

    /** Toggles automatic Google OAuth token renewal on the bridge. */
    suspend fun setAutoRenew(enabled: Boolean): Result<AuthStatus> {
        val reply = call("set_auth", quiet = true, "autoRenew" to enabled)
            ?: return Result.failure(Exception("The bridge didn't answer."))
        if (reply.str("ev") == "error") {
            return Result.failure(Exception(reply.str("message") ?: "Failed to update auto-renewal setting."))
        }
        return runCatching { json.decodeFromJsonElement(AuthStatus.serializer(), reply.obj("auth")!!) }
            .onSuccess { _auth.value = it }
    }

    /** Forces an immediate Google OAuth token renewal on the bridge. */
    suspend fun renewAuth(): Result<AuthStatus> {
        val reply = call("renew_auth", quiet = true, timeoutMs = 30_000)
            ?: return Result.failure(Exception("The bridge didn't answer."))
        if (reply.str("ev") == "error") {
            val message = reply.str("message")
            return Result.failure(Exception(if (message?.startsWith("Unknown op") == true) OUTDATED_BRIDGE else message ?: "Failed to renew Google login."))
        }
        val parsed = reply.obj("auth")?.let {
            runCatching { json.decodeFromJsonElement(AuthStatus.serializer(), it) }.getOrNull()
        }
        if (parsed != null) _auth.value = parsed
        if (reply.bool("ok") == false) {
            return Result.failure(Exception(reply.str("error") ?: parsed?.renewalError ?: "Google login renewal failed."))
        }
        return parsed?.let { Result.success(it) } ?: Result.failure(Exception("Bad auth reply"))
    }

    /** Outbound proxy configuration stored on the bridge. */
    suspend fun proxyConfig(): Result<ProxyConfig> {
        val reply = call("proxy", quiet = true) ?: return Result.failure(Exception("The bridge didn't answer."))
        if (reply.str("ev") == "error") {
            val message = reply.str("message")
            return Result.failure(Exception(if (message?.startsWith("Unknown op") == true) OUTDATED_BRIDGE else message ?: "Couldn't load proxy settings."))
        }
        val parsed = runCatching { json.decodeFromJsonElement(ProxyConfig.serializer(), reply.obj("proxy")!!) }
        parsed.getOrNull()?.let { cfg ->
            settings.proxyMode = cfg.mode
            if (cfg.url.isNotBlank()) settings.proxyUrl = cfg.url
            settings.noProxy = cfg.noProxy
        }
        return parsed
    }

    /** Updates outbound proxy mode ("auto", "http", or "direct"), URL, and NO_PROXY bypass hosts on the bridge. */
    suspend fun setProxy(mode: String, url: String = "", noProxy: String = ""): Result<ProxyConfig> {
        val reply = call(
            "set_proxy",
            quiet = true,
            "mode" to mode,
            "url" to url,
            "noProxy" to noProxy,
        ) ?: return Result.failure(Exception("The bridge didn't answer."))
        if (reply.str("ev") == "error") {
            val message = reply.str("message")
            return Result.failure(Exception(if (message?.startsWith("Unknown op") == true) OUTDATED_BRIDGE else message ?: "Failed to update proxy settings."))
        }
        val parsed = runCatching { json.decodeFromJsonElement(ProxyConfig.serializer(), reply.obj("proxy")!!) }
        parsed.getOrNull()?.let { cfg ->
            settings.proxyMode = cfg.mode
            if (cfg.url.isNotBlank()) settings.proxyUrl = cfg.url
            settings.noProxy = cfg.noProxy
        }
        return parsed
    }

    /** Tests connectivity and latency through the selected proxy mode/URL from the bridge. */
    suspend fun testProxy(mode: String, url: String = ""): Result<ProxyTestResult> {
        val reply = call(
            "test_proxy",
            quiet = true,
            "mode" to mode,
            "url" to url,
        ) ?: return Result.failure(Exception("The bridge didn't answer."))
        if (reply.str("ev") == "error") {
            val message = reply.str("message")
            return Result.failure(Exception(if (message?.startsWith("Unknown op") == true) OUTDATED_BRIDGE else message ?: "Failed to test proxy."))
        }
        return runCatching { json.decodeFromJsonElement(ProxyTestResult.serializer(), reply.obj("result")!!) }
    }

    fun termInput(id: String, base64: String) { termInputs.trySend(id to base64) }
    fun termResize(id: String, cols: Int, rows: Int) = fire("term_resize", "id" to id, "cols" to cols, "rows" to rows)
    fun termDetach(id: String) { scope.launch { send("term_detach", "id" to id) } }
    fun termClose(id: String) = fire("term_close", "id" to id)

    /** Moves task [sid] to working folder [cwd]; Claude carries on there from the next message. */
    suspend fun moveTask(sid: String, cwd: String): Result<Unit> {
        val reply = call("cwd", quiet = true, "sid" to sid, "cwd" to cwd)
            ?: return Result.failure(Exception("The bridge didn't answer."))
        if (reply.str("ev") == "error") return Result.failure(Exception(reply.str("message") ?: "Couldn't change the folder."))
        reply.obj("session")?.let { upsertSession(json.decodeFromJsonElement(SessionSummary.serializer(), it)) }
        return Result.success(Unit)
    }

    fun refreshClaudeSessions() = fire("claude_sessions")

    private suspend fun subscribeSession(sid: String) {
        val after = if (transcripts.containsKey(sid)) lastSeqs[sid]?.takeIf { it > 0L } else null
        send("subscribe", "sid" to sid, "afterSeq" to after)
    }

    fun open(sid: String) {
        if (open.add(sid)) scope.launch { subscribeSession(sid) }
    }

    fun close(sid: String) {
        gapResyncing.remove(sid)
        if (open.remove(sid)) scope.launch { send("unsubscribe", "sid" to sid) }
    }

    fun draftAttachments(key: String): SnapshotStateList<PendingAttachment> = draftAttachments.getOrPut(key) { mutableStateListOf() }

    fun sendMessage(
        sid: String,
        text: String,
        attachments: List<PendingAttachment> = emptyList(),
        swarm: Boolean = false,
        skill: String? = null,
    ) {
        stops.clear(sid) // the bridge runs this next, so Stop is about a new turn from here
        fire(
            "send",
            "sid" to sid,
            "text" to text,
            "swarm" to swarm.takeIf { it },
            "skill" to skill?.ifBlank { null },
            "attachments" to attachmentsJson(attachments),
            "clientMsgId" to UUID.randomUUID().toString(),
        )
    }

    fun loadSwarmBoard(sid: String) {
        _swarmBoards.update { it + (sid to (it[sid] ?: SwarmBoardState()).copy(loading = true)) }
        scope.launch {
            val reply = call("swarm_board", quiet = true, "sid" to sid)
            val swarm = reply?.obj("swarm")?.let { json.decodeFromJsonElement(SwarmSummary.serializer(), it) }
            val messages = reply?.arr("messages")?.let {
                json.decodeFromJsonElement(ListSerializer(SwarmBoardMessage.serializer()), it)
            }.orEmpty()
            _swarmBoards.update { map ->
                val cur = map[sid]
                map + (sid to SwarmBoardState(
                    loading = false,
                    swarm = swarm ?: cur?.swarm,
                    messages = if (reply != null) messages else cur?.messages.orEmpty(),
                ))
            }
        }
    }
    fun setAutoContinue(sid: String, on: Boolean) = fire("auto_continue", "sid" to sid, "on" to on)
    fun reportError(message: String) { _errors.tryEmit(message) }
    fun finishBridgeStart(kind: BridgeKind, ok: Boolean) { _bridgeStartEvents.tryEmit(BridgeStartOutcome(kind, ok)) }

    /** Stops the current turn; called again while it is still stopping, ends AGY's process by force. */
    fun interrupt(sid: String) {
        val tap = stops.tap(sid, bridgeStopping = _sessions.value.any { it.id == sid && it.stopping })
        if (tap == StopTracker.Tap.Ignore) return
        val force = tap == StopTracker.Tap.Force
        scope.launch(start = CoroutineStart.UNDISPATCHED) {
            // Bridges that don't know "force" ignore it.
            if (!send("interrupt", "sid" to sid, "force" to force.takeIf { it })) {
                stops.clear(sid)
                _errors.tryEmit("Not connected to the bridge.")
            } else if (!force) {
                delay(StopTracker.CONFIRM_MS)
                stops.expire(sid)
            }
        }
    }
    fun setMode(sid: String, mode: String) = fire("mode", "sid" to sid, "mode" to mode)
    /** Changes model from the next turn; blank goes back to the default model. */
    fun setModel(sid: String, model: String) = fire("model", "sid" to sid, "model" to model.ifBlank { null })
    /** Changes effort from the next turn; blank goes back to the model's default. */
    fun setEffort(sid: String, effort: String) = fire("effort", "sid" to sid, "effort" to effort.ifBlank { null })
    /** Pins [skill] for the session from the next turn; blank clears back to Auto. */
    fun setSkill(sid: String, skill: String) = fire("skill", "sid" to sid, "skill" to skill.ifBlank { null })
    fun stop(sid: String) = fire("stop", "sid" to sid)
    fun archive(sid: String) = fire("archive", "sid" to sid)
    fun refreshRepos() = fire("repos")

    fun answer(approval: Approval, allow: Boolean, always: Boolean = false) {
        _approvals.update { list -> list.filterNot { it.requestId == approval.requestId } }
        fire("permission", "sid" to approval.sid, "requestId" to approval.requestId,
            "decision" to if (allow) "allow" else "deny", "always" to always)
    }

    /** Answers Claude's questions: {question text: chosen label(s), or the user's own words}; null skips them. */
    fun answerQuestions(approval: Approval, answers: Map<String, String>?) {
        _approvals.update { list -> list.filterNot { it.requestId == approval.requestId } }
        fire("permission", "sid" to approval.sid, "requestId" to approval.requestId, "decision" to "allow",
            "answers" to answers?.let { JsonObject(it.mapValues { (_, v) -> JsonPrimitive(v) }) })
    }

    fun loadDiff(sid: String) {
        _diffs.update { it + (sid to (it[sid] ?: DiffState()).copy(loading = true)) }
        scope.launch {
            val reply = request("diff", "sid" to sid)
            val files = reply?.str("diff")?.let(DiffParser::parse).orEmpty()
            _diffs.update {
                it + (sid to DiffState(false, files, reply?.bool("truncated") == true, reply?.str("branch")))
            }
        }
    }

    // ---- wire ----

    /** Hands [op] to the writer before returning, however busy the main thread is, and in call order. */
    private fun fire(op: String, vararg fields: Pair<String, Any?>) {
        scope.launch(start = CoroutineStart.UNDISPATCHED) {
            if (!send(op, *fields)) _errors.tryEmit("Not connected to the bridge.")
        }
    }

    private suspend fun send(op: String, vararg fields: Pair<String, Any?>): Boolean {
        val map = mutableMapOf<String, JsonElement>("op" to JsonPrimitive(op))
        for ((k, v) in fields) when (v) {
            null -> {}
            is String -> map[k] = JsonPrimitive(v)
            is Number -> map[k] = JsonPrimitive(v)
            is Boolean -> map[k] = JsonPrimitive(v)
            is JsonElement -> map[k] = v
            else -> error("Unsupported field type for $k")
        }
        return client.send(JsonObject(map))
    }

    private suspend fun request(op: String, vararg fields: Pair<String, Any?>): JsonObject? =
        call(op, quiet = false, *fields)?.takeUnless { it.str("ev") == "error" }

    /**
     * Sends [op] and waits for the reply with its ref, or an error event with it. Unless [quiet],
     * errors also go to [errors]; a quiet caller shows them itself.
     */
    private suspend fun call(op: String, quiet: Boolean, vararg fields: Pair<String, Any?>, timeoutMs: Long = 20_000): JsonObject? {
        val ref = nextRef++
        val deferred = CompletableDeferred<JsonObject?>()
        waiting[ref] = deferred
        if (quiet) quietRefs += ref
        if (!send(op, *fields, "ref" to ref)) {
            waiting.remove(ref)
            quietRefs -= ref
            _errors.tryEmit("Not connected to the bridge.")
            return null
        }
        return withTimeoutOrNull(timeoutMs) { deferred.await() }.also { waiting.remove(ref); quietRefs -= ref }
    }

    private fun attachmentsJson(list: List<PendingAttachment>): JsonArray? = list.takeIf { it.isNotEmpty() }?.let {
        JsonArray(it.map { a -> JsonObject(mapOf("name" to JsonPrimitive(a.name), "mime" to JsonPrimitive(a.mime), "data" to JsonPrimitive(a.base64))) })
    }

    private fun onEvent(ev: JsonObject) {
        val ref = (ev["ref"] as? JsonPrimitive)?.content?.toIntOrNull()
        when (ev.str("ev")) {
            "hello" -> {
                _roots.value = ev.arr("roots").orEmpty().mapNotNull { (it as? JsonPrimitive)?.content }
                bridgeCapabilities = ev.arr("capabilities").orEmpty().mapNotNull { (it as? JsonPrimitive)?.content }.toSet()
            }
            "sessions" -> {
                val list = json.decodeFromJsonElement(ListSerializer(SessionSummary.serializer()), ev["sessions"]!!)
                _sessions.value = list.sortedByDescending { it.updatedAt }
                list.forEach(stops::onSession)
            }
            "session" -> ev.obj("session")?.let {
                val s = json.decodeFromJsonElement(SessionSummary.serializer(), it)
                upsertSession(s)
                if (s.pending == 0) _approvals.update { list -> list.filterNot { a -> a.sid == s.id } }
            }
            "removed" -> ev.str("sid")?.let { sid ->
                stops.clear(sid)
                _sessions.update { list -> list.filterNot { it.id == sid } }
                _approvals.update { list -> list.filterNot { it.sid == sid } }
                transcripts.remove(sid)
                lastSeqs.remove(sid)
                gapResyncing.remove(sid)
                _items.update { it - sid }
                _steps.update { it - sid }
                _swarmBoards.update { it - sid }
            }
            "swarm_board" -> {
                val sid = ev.str("sid") ?: return
                val swarm = ev.obj("swarm")?.let { json.decodeFromJsonElement(SwarmSummary.serializer(), it) }
                val messages = ev.arr("messages")?.let {
                    json.decodeFromJsonElement(ListSerializer(SwarmBoardMessage.serializer()), it)
                }.orEmpty()
                _swarmBoards.update { map -> map + (sid to SwarmBoardState(loading = false, swarm = swarm, messages = messages)) }
            }
            "claude_sessions" -> _claudeSessions.value =
                json.decodeFromJsonElement(ListSerializer(ClaudeSession.serializer()), ev["sessions"]!!)
            "term_output", "term_exit", "term_link" -> { _terminal.tryEmit(ev); return }
            "voice" -> { voice.onEvent(ev); return }
            "limits" -> ev.obj("limits")?.let {
                _limits.value = json.decodeFromJsonElement(Limits.serializer(), it)
                _usageTick.value = System.currentTimeMillis()
            }
            "auth" -> ev.obj("auth")?.let {
                runCatching { json.decodeFromJsonElement(AuthStatus.serializer(), it) }.getOrNull()?.let { a -> _auth.value = a }
            }
            "usage_tick" -> {
                _usageTick.value = System.currentTimeMillis()
            }
            "repos" -> _repos.value = json.decodeFromJsonElement(ListSerializer(Repo.serializer()), ev["repos"]!!)
            "models" -> applyModelsEvent(ev)
            "skills" -> ev.arr("skills")?.let {
                _skills.value = json.decodeFromJsonElement(ListSerializer(SkillInfo.serializer()), it)
            }
            "history" -> {
                val sid = ev.str("sid") ?: return
                gapResyncing.remove(sid)
                val transcript = Transcript(sid, titleOf(sid))
                val rawEvents = ev.arr("events").orEmpty().mapNotNull { it as? JsonObject }
                transcript.applyAll(rawEvents.map(::unwrapEventPayload))
                transcripts[sid] = transcript
                val maxItemSeq = rawEvents.mapNotNull { it.num("seq")?.toLong() }.maxOrNull() ?: 0L
                lastSeqs[sid] = ev.num("lastSeq")?.toLong()
                    ?: ev.num("toSeq")?.toLong()
                    ?: ev.num("seq")?.toLong()
                    ?: maxItemSeq
                _items.update { it + (sid to transcript.snapshot()) }
                _steps.update { it + (sid to transcript.currentSteps()) }
                ev.obj("session")?.let { upsertSession(json.decodeFromJsonElement(SessionSummary.serializer(), it)) }
            }
            "events_delta" -> {
                val sid = ev.str("sid") ?: return
                gapResyncing.remove(sid)
                val curSeq = lastSeqs[sid] ?: 0L
                val transcript = transcripts.getOrPut(sid) { Transcript(sid, titleOf(sid)) }
                val rawFresh = ev.arr("events").orEmpty().mapNotNull { it as? JsonObject }.filter { item ->
                    val s = item.num("seq")?.toLong()
                    s == null || s > curSeq
                }
                var highestSeq = curSeq
                var bumpUsage = false
                for (item in rawFresh) {
                    val itemSeq = item.num("seq")?.toLong()
                    if (itemSeq != null && itemSeq > highestSeq) highestSeq = itemSeq
                    val payload = unwrapEventPayload(item)
                    transcript.apply(payload)
                    if (payload.str("type") == "control_cancel_request") {
                        _approvals.update { list -> list.filterNot { it.requestId == payload.str("request_id") } }
                    }
                    if (payload.str("type") == "result" || payload.obj("message")?.obj("usage") != null) {
                        bumpUsage = true
                    }
                }
                if (rawFresh.isNotEmpty()) {
                    if (bumpUsage) _usageTick.value = System.currentTimeMillis()
                    _items.update { it + (sid to transcript.snapshot()) }
                    _steps.update { it + (sid to transcript.currentSteps()) }
                }
                val newLastSeq = ev.num("lastSeq")?.toLong()
                    ?: ev.num("toSeq")?.toLong()
                    ?: ev.num("seq")?.toLong()
                    ?: highestSeq
                val effectiveLastSeq = maxOf(highestSeq, newLastSeq)
                if (effectiveLastSeq > curSeq) {
                    lastSeqs[sid] = effectiveLastSeq
                }
                ev.obj("session")?.let { upsertSession(json.decodeFromJsonElement(SessionSummary.serializer(), it)) }
            }
            "cli" -> {
                val sid = ev.str("sid") ?: return
                val transcript = transcripts[sid] ?: return
                val seq = ev.num("seq")?.toLong()
                if (seq != null) {
                    val prev = lastSeqs[sid] ?: 0L
                    if (seq <= prev) return
                    if (prev > 0L && seq > prev + 1L) {
                        if (sid in open && gapResyncing.add(sid)) {
                            scope.launch { subscribeSession(sid) }
                        }
                        return
                    }
                    lastSeqs[sid] = seq
                }
                val msg = ev.obj("msg") ?: return
                transcript.apply(msg)
                if (msg.str("type") == "control_cancel_request") {
                    _approvals.update { list -> list.filterNot { it.requestId == msg.str("request_id") } }
                }
                if (msg.str("type") == "result" || msg.obj("message")?.obj("usage") != null) {
                    _usageTick.value = System.currentTimeMillis()
                }
                _items.update { it + (sid to transcript.snapshot()) }
                _steps.update { it + (sid to transcript.currentSteps()) }
            }
            "approval" -> {
                val sid = ev.str("sid") ?: return
                val approval = approvalFrom(sid, ev.str("title") ?: titleOf(sid), ev.obj("request") ?: return) ?: return
                _approvals.update { list -> if (list.any { it.requestId == approval.requestId }) list else list + approval }
            }
            "approval_done" -> _approvals.update { list -> list.filterNot { it.requestId == ev.str("requestId") } }
            "error" -> {
                val message = ev.str("message") ?: "Bridge error"
                val quiet = ref != null && quietRefs.remove(ref)
                if (ref != null) waiting.remove(ref)?.complete(ev)
                if (message != "Unauthorized" && !quiet) _errors.tryEmit(message)
                return
            }
        }
        if (ref != null) waiting.remove(ref)?.complete(ev)
    }

    private fun unwrapEventPayload(item: JsonObject): JsonObject =
        if (item.str("type") == null) (item.obj("msg") ?: item) else item

    private fun upsertSession(s: SessionSummary) {
        _sessions.update { list -> (list.filterNot { it.id == s.id } + s).sortedByDescending { it.updatedAt } }
        stops.onSession(s)
    }

    private fun titleOf(sid: String) = _sessions.value.firstOrNull { it.id == sid }?.title ?: "Task"
}
