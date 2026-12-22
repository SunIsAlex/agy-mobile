package app.ccmobile.data

import android.content.SharedPreferences
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test
import java.io.File
import java.net.InetAddress
import java.net.ServerSocket
import java.nio.file.Files
import java.util.Base64
import java.util.concurrent.ConcurrentHashMap

/**
 * Full Android -> Bridge v2 -> ACP end-to-end integration test:
 * Real Android [Repository] + [BridgeClient] (RFC 6455 WebSocket + HTTP binary images + afterSeq delta sync)
 * <-> real Node `ccm-bridge.mjs` / `agy-daemon.mjs` (v2 ACP + SQLite WAL)
 * <-> `fake-acp.mjs` (`agy acp` JSON-RPC 2.0).
 */
class V2WebSocketEndToEndTest {

    private class InMemoryPrefs : SharedPreferences {
        private val data = ConcurrentHashMap<String, Any>()
        private val listeners = ConcurrentHashMap.newKeySet<SharedPreferences.OnSharedPreferenceChangeListener>()

        override fun getAll(): MutableMap<String, *> = HashMap(data)
        override fun getString(key: String?, defValue: String?): String? = (data[key] as? String) ?: defValue
        @Suppress("UNCHECKED_CAST")
        override fun getStringSet(key: String?, defValues: MutableSet<String>?): MutableSet<String>? =
            (data[key] as? Set<String>)?.toMutableSet() ?: defValues
        override fun getInt(key: String?, defValue: Int): Int = (data[key] as? Int) ?: defValue
        override fun getLong(key: String?, defValue: Long): Long = (data[key] as? Long) ?: defValue
        override fun getFloat(key: String?, defValue: Float): Float = (data[key] as? Float) ?: defValue
        override fun getBoolean(key: String?, defValue: Boolean): Boolean = (data[key] as? Boolean) ?: defValue
        override fun contains(key: String?): Boolean = key != null && data.containsKey(key)

        override fun edit(): SharedPreferences.Editor = object : SharedPreferences.Editor {
            private val staged = HashMap<String, Any?>()
            private var clearAll = false

            override fun putString(key: String, value: String?) = apply { staged[key] = value }
            override fun putStringSet(key: String, values: MutableSet<String>?) = apply { staged[key] = values?.toSet() }
            override fun putInt(key: String, value: Int) = apply { staged[key] = value }
            override fun putLong(key: String, value: Long) = apply { staged[key] = value }
            override fun putFloat(key: String, value: Float) = apply { staged[key] = value }
            override fun putBoolean(key: String, value: Boolean) = apply { staged[key] = value }
            override fun remove(key: String) = apply { staged[key] = null }
            override fun clear() = apply { clearAll = true }
            override fun commit(): Boolean { applyChanges(); return true }
            override fun apply() { applyChanges() }

            private fun applyChanges() {
                if (clearAll) data.clear()
                for ((k, v) in staged) {
                    if (v == null) data.remove(k) else data[k] = v
                    listeners.forEach { it.onSharedPreferenceChanged(this@InMemoryPrefs, k) }
                }
            }
        }

        override fun registerOnSharedPreferenceChangeListener(listener: SharedPreferences.OnSharedPreferenceChangeListener) {
            listeners.add(listener)
        }

        override fun unregisterOnSharedPreferenceChangeListener(listener: SharedPreferences.OnSharedPreferenceChangeListener) {
            listeners.remove(listener)
        }
    }

    private fun findExecutable(vararg candidates: String): String? =
        candidates.firstOrNull { File(it).canExecute() }

    private fun runGit(cwd: File, vararg args: String) {
        val git = findExecutable(
            "/data/data/com.termux/files/usr/bin/git",
            "/usr/bin/git",
            "/usr/local/bin/git",
            "/opt/homebrew/bin/git",
        ) ?: error("git executable not found")
        val proc = ProcessBuilder(listOf(git) + args)
            .directory(cwd)
            .redirectErrorStream(true)
            .start()
        val out = proc.inputStream.bufferedReader().readText()
        check(proc.waitFor() == 0) { "git ${args.joinToString(" ")} failed: $out" }
    }

    private suspend fun awaitUntil(timeoutMs: Long = 12_000, check: () -> Boolean) {
        withTimeout(timeoutMs) {
            while (!check()) delay(25)
        }
    }

    @Test
    fun fullV2WebSocketAndAcpLifecycle() = runBlocking {
        val node = findExecutable(
            "/data/data/com.termux/files/usr/bin/node",
            "/usr/bin/node",
            "/usr/local/bin/node",
            "/opt/homebrew/bin/node",
        )
        assumeTrue("node not found", node != null)

        val bridgeDir = File("../bridge").canonicalFile
        val tmp = Files.createTempDirectory("ccm-v2-e2e").toFile()
        val reposRoot = File(tmp, "repos").apply { mkdirs() }
        val demoRepo = File(reposRoot, "demo").apply { mkdirs() }
        val stateDir = File(tmp, "state")
        val agyDir = File(tmp, "agy-data").apply { mkdirs() }

        runGit(demoRepo, "init", "-q", "-b", "main")
        runGit(demoRepo, "config", "user.email", "test@agy.dev")
        runGit(demoRepo, "config", "user.name", "AGY Test")
        val pngBytes = Base64.getDecoder().decode(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
        )
        val pngFile = File(demoRepo, "pixel.png").apply { writeBytes(pngBytes) }
        File(demoRepo, "note.txt").writeText("v1\n")
        runGit(demoRepo, "add", "pixel.png", "note.txt")
        runGit(demoRepo, "commit", "-q", "-m", "init")
        File(demoRepo, "note.txt").writeText("v2\n")

        val sh = listOf("/bin/sh", "/system/bin/sh", "/data/data/com.termux/files/usr/bin/sh").first { File(it).exists() }
        val fakeAgy = File(tmp, "agy").apply {
            writeText("#!$sh\nexec \"$node\" \"${File(bridgeDir, "test/fake-acp.mjs")}\" \"$@\"\n")
            setExecutable(true)
        }

        val port = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1")).use { it.localPort }
        val bridgeProc = ProcessBuilder(
            node!!,
            File(bridgeDir, "ccm-bridge.mjs").path,
            "--port", "$port",
            "--roots", reposRoot.path,
            "--state-dir", stateDir.path,
        ).apply {
            val env = environment()
            env.keys.removeAll(
                setOf(
                    "AGY_SESSION_ID",
                    "ANTIGRAVITY_CONVERSATION_ID",
                    "ANTIGRAVITY_SOURCE_METADATA",
                    "GEMINI_API_KEY",
                    "GOOGLE_API_KEY",
                    "AGY_ADC_AUTH",
                    "GOOGLE_APPLICATION_CREDENTIALS",
                    "CCM_LEGACY_PROTO",
                    "FAKE_AGY_STREAM",
                )
            )
            env["CCM_AGY_BIN"] = fakeAgy.path
            env["CCM_ROOT"] = "0"
            env["CCM_DISABLE_WAKELOCK"] = "1"
            env["CCM_AGY_DIR"] = agyDir.path
            env["CLAUDE_CONFIG_DIR"] = File(tmp, "claude-config").path
        }.redirectErrorStream(true).start()

        val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        try {
            val reader = bridgeProc.inputStream.bufferedReader()
            var startupLine: String? = null
            while (true) {
                val line = reader.readLine() ?: break
                if (line.contains("ccm-bridge listening")) {
                    startupLine = line
                    break
                }
            }
            assertNotNull("ccm-bridge exited before listening", startupLine)
            assertTrue("Expected v2 ACP in startup log: $startupLine", startupLine!!.contains("v2 ACP"))
            scope.launch { runCatching { reader.forEachLine { } } }

            val token = File(stateDir, "token").readText().trim()
            val settings = Settings(InMemoryPrefs(), InMemoryPrefs())
            val repo = Repository(scope, settings)

            // 1. Verify WebSocket + v2 handshake
            repo.pair("127.0.0.1", port, token)
            val connected = withTimeout(10_000) {
                repo.client.state.first { it is ConnState.Connected }
            } as ConnState.Connected
            assertEquals("v2", connected.engine)
            assertEquals("ws", connected.transport)
            awaitUntil { repo.roots.value.isNotEmpty() }

            // 2. Folder creation + listing + diff check
            val newDir = repo.createFolder(repo.roots.value.first(), "subwork").getOrThrow()
            assertFalse(File(newDir, ".git").exists())
            val listed = repo.listDir(repo.roots.value.first()).getOrThrow()
            assertTrue(listed.entries.any { it.name == "subwork" && it.isDir })

            // 3. Start interactive session in 'default' mode with READ_IMAGE
            val sid = repo.start(
                cwd = demoRepo.path,
                prompt = "Inspect image READ_IMAGE:${pngFile.path} and run USE_TOOL",
                mode = "default",
                model = "gemini-3.8-flash",
                effort = "low",
            )
            assertNotNull(sid)
            sid!!

            // Wait for approval request and approve it
            awaitUntil { repo.approvals.value.any { it.sid == sid } }
            val approval = repo.approvals.value.first { it.sid == sid }
            assertTrue("Unexpected toolName: ${approval.toolName}", approval.toolName.startsWith("run_command"))
            assertTrue(approval.canAlways)
            repo.answer(approval, allow = true, always = true)

            // Wait for completion + verify tool output, assistant reply, HTTP binary image download, and tokens
            awaitUntil { repo.sessions.value.firstOrNull { it.id == sid }?.let { it.status == "idle" && it.requests == 1 } == true }
            val summary1 = repo.sessions.value.first { it.id == sid }
            assertEquals(120L, summary1.inputTokens)
            assertEquals(55L, summary1.outputTokens)

            val items1 = repo.items.value[sid].orEmpty()
            assertTrue("Initial user message must appear in transcript", items1.filterIsInstance<UserItem>().any { it.text.contains("Inspect image") })
            assertTrue("TurnEndItem must match header outputTokens", items1.filterIsInstance<TurnEndItem>().any { it.text.contains("55 out") })
            val imgTool = items1.filterIsInstance<ToolItem>().firstOrNull { it.images.isNotEmpty() }
            assertNotNull("Expected read_file ToolItem with ImageRef", imgTool)
            val imgRef = imgTool!!.images.first().ref!!
            val downloaded = repo.image(sid, imgRef)
            assertNotNull("Expected HTTP binary image download", downloaded)
            assertArrayEquals(pngBytes, downloaded)

            // Verify git diff
            repo.loadDiff(sid)
            awaitUntil { repo.diffs.value[sid]?.let { !it.loading && it.files.isNotEmpty() } == true }
            assertEquals("main", repo.diffs.value[sid]?.branch)

            // 4. Switch to YOLO + new model/effort (hot in-process), disconnect + reconnect with afterSeq delta sync!
            repo.setMode(sid, "bypassPermissions")
            repo.setModel(sid, "gemini-4-neon")
            repo.setEffort(sid, "medium")
            delay(100)

            repo.client.disconnect()
            withTimeout(5_000) { repo.client.state.first { it is ConnState.Idle } }
            repo.connect()
            val reconnected = withTimeout(10_000) { repo.client.state.first { it is ConnState.Connected } } as ConnState.Connected
            assertEquals("ws", reconnected.transport)

            // Send second message (with USE_TOOL in YOLO mode -> 0ms auto-approval, no ev=approval)
            repo.sendMessage(sid, "Second turn USE_TOOL")
            awaitUntil { repo.sessions.value.firstOrNull { it.id == sid }?.let { it.status == "idle" && it.requests == 2 } == true }
            assertTrue(repo.approvals.value.none { it.sid == sid })

            val summary2 = repo.sessions.value.first { it.id == sid }
            assertEquals(240L, summary2.inputTokens)
            assertEquals(110L, summary2.outputTokens)

            val items2 = repo.items.value[sid].orEmpty()
            val assistantTexts = items2.filterIsInstance<AssistantItem>().map { it.text }
            assertEquals("Must not duplicate assistant items across WS reconnect + delta sync", 2, assistantTexts.size)
            assertTrue(assistantTexts.last().contains("model=gemini-4-neon-medium"))
            assertTrue(assistantTexts.last().contains("mode=accept-edits"))
            assertTrue(assistantTexts.last().contains("thought=medium"))

            // 5. Proxy config + native interrupt
            val savedProxy = repo.setProxy("http", "http://127.0.0.1:10808").getOrThrow()
            assertEquals("http", savedProxy.mode)
            assertEquals("http://127.0.0.1:10808", savedProxy.url)

            repo.sendMessage(sid, "Do SLOW_CANCEL")
            awaitUntil { repo.sessions.value.firstOrNull { it.id == sid }?.status == "working" }
            delay(100)
            repo.interrupt(sid)
            awaitUntil {
                repo.sessions.value.firstOrNull { it.id == sid }?.let {
                    it.status == "idle" && it.lastActivity == "Interrupted"
                } == true
            }

            // Follow-up after interrupt works on recycled worker with updated HTTP_PROXY
            repo.sendMessage(sid, "Final message after cancel")
            awaitUntil { repo.sessions.value.firstOrNull { it.id == sid }?.let { it.status == "idle" && it.requests == 3 } == true }
            val finalAssistant = repo.items.value[sid].orEmpty().filterIsInstance<AssistantItem>().last().text
            assertTrue(finalAssistant.contains("proxy=http://127.0.0.1:10808"))

            repo.client.disconnect()
        } finally {
            scope.cancel()
            bridgeProc.destroyForcibly()
            bridgeProc.waitFor()
            tmp.deleteRecursively()
        }
    }
}
