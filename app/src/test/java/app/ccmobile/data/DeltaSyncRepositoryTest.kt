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
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.BufferedReader
import java.io.BufferedWriter
import java.io.InputStreamReader
import java.io.OutputStreamWriter
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList

class DeltaSyncRepositoryTest {

    internal class InMemoryPrefs : SharedPreferences {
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

    private fun assistantMsg(text: String, seq: Long? = null): JsonObject {
        val base = mutableMapOf<String, kotlinx.serialization.json.JsonElement>(
            "type" to JsonPrimitive("assistant"),
            "message" to JsonObject(
                mapOf(
                    "role" to JsonPrimitive("assistant"),
                    "content" to JsonArray(
                        listOf(
                            JsonObject(
                                mapOf(
                                    "type" to JsonPrimitive("text"),
                                    "text" to JsonPrimitive(text),
                                )
                            )
                        )
                    ),
                )
            ),
        )
        if (seq != null) base["seq"] = JsonPrimitive(seq)
        return JsonObject(base)
    }

    private fun userMsg(text: String, seq: Long? = null): JsonObject {
        val base = mutableMapOf<String, kotlinx.serialization.json.JsonElement>(
            "type" to JsonPrimitive("user"),
            "message" to JsonObject(
                mapOf(
                    "role" to JsonPrimitive("user"),
                    "content" to JsonPrimitive(text),
                )
            ),
        )
        if (seq != null) base["seq"] = JsonPrimitive(seq)
        return JsonObject(base)
    }

    private fun sessionSummaryJson(sid: String = "s1", title: String = "Delta"): JsonObject = JsonObject(
        mapOf(
            "id" to JsonPrimitive(sid),
            "cwd" to JsonPrimitive("/tmp"),
            "title" to JsonPrimitive(title),
        )
    )

    private fun acceptNdjsonClient(
        server: ServerSocket,
    ): Triple<Socket, BufferedReader, BufferedWriter> {
        while (true) {
            val sock = server.accept()
            val reader = BufferedReader(InputStreamReader(sock.getInputStream(), Charsets.UTF_8))
            val writer = BufferedWriter(OutputStreamWriter(sock.getOutputStream(), Charsets.UTF_8))
            val firstLine = reader.readLine()
            if (firstLine == null) {
                runCatching { sock.close() }
                continue
            }
            if (firstLine.startsWith("GET ")) {
                while (true) {
                    val h = reader.readLine()
                    if (h.isNullOrEmpty()) break
                }
                writer.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n")
                writer.flush()
                runCatching { sock.close() }
                continue
            }
            val obj = json.parseToJsonElement(firstLine).jsonObject
            if (obj.str("op") == "hello") {
                return Triple(sock, reader, writer)
            }
            runCatching { sock.close() }
        }
    }

    private fun sendJson(writer: BufferedWriter, obj: JsonObject) {
        synchronized(writer) {
            writer.write(obj.toString())
            writer.write("\n")
            writer.flush()
        }
    }

    private suspend fun awaitUntil(timeoutMs: Long = 10_000, check: () -> Boolean) {
        withTimeout(timeoutMs) {
            while (!check()) delay(20)
        }
    }

    @Test
    fun eventsDeltaUnwrapsLegacySeqMsgAndReadsToSeq() = runBlocking {
        val server = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        val afterSeqs = CopyOnWriteArrayList<Long?>()
        var activeSocket: Socket? = null

        val serverJob = scope.launch {
            val (sock, reader, writer) = acceptNdjsonClient(server)
            activeSocket = sock
            sendJson(
                writer,
                JsonObject(
                    mapOf(
                        "ev" to JsonPrimitive("hello"),
                        "version" to JsonPrimitive(2),
                        "engine" to JsonPrimitive("v2"),
                        "host" to JsonPrimitive("mock"),
                        "roots" to JsonArray(listOf(JsonPrimitive("/tmp"))),
                    )
                ),
            )
            sendJson(
                writer,
                JsonObject(
                    mapOf(
                        "ev" to JsonPrimitive("sessions"),
                        "sessions" to JsonArray(listOf(sessionSummaryJson())),
                    )
                ),
            )

            while (true) {
                val line = reader.readLine() ?: break
                val msg = runCatching { json.parseToJsonElement(line).jsonObject }.getOrNull() ?: continue
                when (msg.str("op")) {
                    "subscribe" -> {
                        val after = msg.num("afterSeq")?.toLong()
                        afterSeqs.add(after)
                        when (after) {
                            null -> sendJson(
                                writer,
                                JsonObject(
                                    mapOf(
                                        "ev" to JsonPrimitive("history"),
                                        "sid" to JsonPrimitive("s1"),
                                        "seq" to JsonPrimitive(2),
                                        "session" to sessionSummaryJson(),
                                        "events" to JsonArray(listOf(userMsg("hello"), assistantMsg("turn 1"))),
                                    )
                                ),
                            )
                            2L -> {
                                val wrapped = JsonObject(
                                    mapOf(
                                        "seq" to JsonPrimitive(3),
                                        "msg" to assistantMsg("recovered legacy delta"),
                                    )
                                )
                                sendJson(
                                    writer,
                                    JsonObject(
                                        mapOf(
                                            "ev" to JsonPrimitive("events_delta"),
                                            "sid" to JsonPrimitive("s1"),
                                            "toSeq" to JsonPrimitive(3),
                                            "session" to sessionSummaryJson(),
                                            "events" to JsonArray(listOf(wrapped)),
                                        )
                                    ),
                                )
                            }
                            else -> sendJson(
                                writer,
                                JsonObject(
                                    mapOf(
                                        "ev" to JsonPrimitive("events_delta"),
                                        "sid" to JsonPrimitive("s1"),
                                        "toSeq" to JsonPrimitive(after),
                                        "session" to sessionSummaryJson(),
                                        "events" to JsonArray(emptyList()),
                                    )
                                ),
                            )
                        }
                    }
                }
            }
        }

        try {
            val settings = Settings(InMemoryPrefs(), InMemoryPrefs())
            val repo = Repository(scope, settings)
            repo.pair("127.0.0.1", server.localPort, "tok")
            withTimeout(5_000) { repo.client.state.first { it is ConnState.Connected } }
            awaitUntil { repo.sessions.value.any { it.id == "s1" } }

            repo.open("s1")
            awaitUntil {
                repo.items.value["s1"].orEmpty().filterIsInstance<AssistantItem>().any { it.text == "turn 1" }
            }

            repo.close("s1")
            delay(50)
            repo.open("s1")
            awaitUntil {
                repo.items.value["s1"].orEmpty().filterIsInstance<AssistantItem>().any { it.text == "recovered legacy delta" }
            }

            repo.close("s1")
            delay(50)
            repo.open("s1")
            awaitUntil { afterSeqs.size >= 3 }

            assertEquals(listOf(null, 2L, 3L), afterSeqs.toList())
            val assistantTexts = repo.items.value["s1"].orEmpty().filterIsInstance<AssistantItem>().map { it.text }
            assertEquals(listOf("turn 1", "recovered legacy delta"), assistantTexts)

            repo.client.disconnect()
        } finally {
            serverJob.cancel()
            scope.cancel()
            runCatching { activeSocket?.close() }
            runCatching { server.close() }
        }
    }

    @Test
    fun liveCliSequenceGapTriggersAutomaticDeltaResync() = runBlocking {
        val server = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        val afterSeqs = CopyOnWriteArrayList<Long?>()
        var writerRef: BufferedWriter? = null
        var activeSocket: Socket? = null
        val respondToResync = kotlinx.coroutines.CompletableDeferred<Long>()

        val serverJob = scope.launch {
            val (sock, reader, writer) = acceptNdjsonClient(server)
            activeSocket = sock
            writerRef = writer
            sendJson(
                writer,
                JsonObject(
                    mapOf(
                        "ev" to JsonPrimitive("hello"),
                        "version" to JsonPrimitive(2),
                        "engine" to JsonPrimitive("v2"),
                        "host" to JsonPrimitive("mock"),
                        "roots" to JsonArray(listOf(JsonPrimitive("/tmp"))),
                    )
                ),
            )
            sendJson(
                writer,
                JsonObject(
                    mapOf(
                        "ev" to JsonPrimitive("sessions"),
                        "sessions" to JsonArray(listOf(sessionSummaryJson())),
                    )
                ),
            )

            while (true) {
                val line = reader.readLine() ?: break
                val msg = runCatching { json.parseToJsonElement(line).jsonObject }.getOrNull() ?: continue
                when (msg.str("op")) {
                    "subscribe" -> {
                        val after = msg.num("afterSeq")?.toLong()
                        afterSeqs.add(after)
                        if (after == null) {
                            sendJson(
                                writer,
                                JsonObject(
                                    mapOf(
                                        "ev" to JsonPrimitive("history"),
                                        "sid" to JsonPrimitive("s1"),
                                        "lastSeq" to JsonPrimitive(2),
                                        "session" to sessionSummaryJson(),
                                        "events" to JsonArray(listOf(userMsg("user 1"), assistantMsg("msg 2"))),
                                    )
                                ),
                            )
                        } else {
                            respondToResync.complete(after)
                        }
                    }
                }
            }
        }

        try {
            val settings = Settings(InMemoryPrefs(), InMemoryPrefs())
            val repo = Repository(scope, settings)
            repo.pair("127.0.0.1", server.localPort, "tok")
            withTimeout(5_000) { repo.client.state.first { it is ConnState.Connected } }
            awaitUntil { repo.sessions.value.any { it.id == "s1" } }

            repo.open("s1")
            awaitUntil {
                repo.items.value["s1"].orEmpty().filterIsInstance<AssistantItem>().any { it.text == "msg 2" }
            }

            // Simulate a dropped frame (seq 3 skipped, seq 4 arrives out of order)
            sendJson(
                writerRef!!,
                JsonObject(
                    mapOf(
                        "ev" to JsonPrimitive("cli"),
                        "sid" to JsonPrimitive("s1"),
                        "seq" to JsonPrimitive(4),
                        "msg" to assistantMsg("msg 4"),
                    )
                ),
            )

            val resyncAfter = withTimeout(5_000) { respondToResync.await() }
            assertEquals(2L, resyncAfter)
            delay(60)
            assertFalse(
                "Out-of-order seq 4 must wait for delta resync instead of leaving a hole",
                repo.items.value["s1"].orEmpty().filterIsInstance<AssistantItem>().any { it.text == "msg 4" },
            )

            sendJson(
                writerRef!!,
                JsonObject(
                    mapOf(
                        "ev" to JsonPrimitive("events_delta"),
                        "sid" to JsonPrimitive("s1"),
                        "lastSeq" to JsonPrimitive(4),
                        "session" to sessionSummaryJson(),
                        "events" to JsonArray(listOf(assistantMsg("msg 3", seq = 3), assistantMsg("msg 4", seq = 4))),
                    )
                ),
            )

            awaitUntil {
                repo.items.value["s1"].orEmpty().filterIsInstance<AssistantItem>().any { it.text == "msg 4" }
            }
            assertEquals(
                listOf("msg 2", "msg 3", "msg 4"),
                repo.items.value["s1"].orEmpty().filterIsInstance<AssistantItem>().map { it.text },
            )

            // Subsequent live cli event (seq 5) applies cleanly in order
            sendJson(
                writerRef!!,
                JsonObject(
                    mapOf(
                        "ev" to JsonPrimitive("cli"),
                        "sid" to JsonPrimitive("s1"),
                        "seq" to JsonPrimitive(5),
                        "msg" to assistantMsg("msg 5"),
                    )
                ),
            )
            awaitUntil {
                repo.items.value["s1"].orEmpty().filterIsInstance<AssistantItem>().any { it.text == "msg 5" }
            }
            assertEquals(
                listOf("msg 2", "msg 3", "msg 4", "msg 5"),
                repo.items.value["s1"].orEmpty().filterIsInstance<AssistantItem>().map { it.text },
            )
            assertEquals(listOf(null, 2L), afterSeqs.toList())

            repo.client.disconnect()
        } finally {
            serverJob.cancel()
            scope.cancel()
            runCatching { activeSocket?.close() }
            runCatching { server.close() }
        }
    }
}
