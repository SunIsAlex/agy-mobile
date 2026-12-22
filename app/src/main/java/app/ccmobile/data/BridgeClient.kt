package app.ccmobile.data

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import java.io.BufferedInputStream
import java.io.BufferedWriter
import java.io.ByteArrayOutputStream
import java.io.EOFException
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.ConnectException
import java.net.InetSocketAddress
import java.net.Socket
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64

data class BridgeConfig(val host: String, val port: Int, val token: String)

sealed interface ConnState {
    data object Idle : ConnState
    data object Connecting : ConnState
    data class Connected(
        val host: String,
        val engine: String = "v1",
        val transport: String = "ndjson",
    ) : ConnState

    /** [refused]: nothing listens on the port, so the bridge isn't running (see BridgeService). */
    data class Failed(val message: String, val retrying: Boolean, val refused: Boolean = false) : ConnState
}

/** Longest bridge message the app reads; the bridge keeps history well under this. */
private const val MAX_LINE_CHARS = 16_000_000
private const val WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
private const val WS_PING_INTERVAL_MS = 25_000L

/**
 * Connects to the AGY Mobile bridge over RFC 6455 WebSocket (`/ws`, v2 daemon) with automatic
 * transparent fallback to legacy TCP NDJSON (v1 bridge), reconnecting with exponential backoff
 * until [disconnect]. Also provides a raw-socket HTTP helper for binary assets (`/api/v2/images`).
 */
class BridgeClient(private val scope: CoroutineScope) {
    private val _state = MutableStateFlow<ConnState>(ConnState.Idle)
    val state: StateFlow<ConnState> = _state.asStateFlow()

    private val _events = MutableSharedFlow<JsonObject>(extraBufferCapacity = 512)
    val events: SharedFlow<JsonObject> = _events.asSharedFlow()

    private var job: Job? = null
    @Volatile private var socket: Socket? = null
    @Volatile private var wsOutput: OutputStream? = null
    @Volatile private var ndjsonWriter: BufferedWriter? = null
    private val writeLock = Mutex()
    // One at a time and in call order, so a stop can never overtake the message it is meant to stop.
    private val writer = Dispatchers.IO.limitedParallelism(1)
    private val rng = SecureRandom()

    fun connect(config: BridgeConfig) {
        disconnect()
        job = scope.launch(Dispatchers.IO) { runLoop(config) }
    }

    fun disconnect() {
        job?.cancel()
        job = null
        runCatching { socket?.close() }
        _state.value = ConnState.Idle
    }

    suspend fun send(message: JsonObject): Boolean = withContext(writer) {
        writeLock.withLock {
            val wsOut = wsOutput
            if (wsOut != null) {
                return@withLock try {
                    writeMaskedWsFrame(wsOut, 0x1, message.toString().toByteArray(Charsets.UTF_8))
                    true
                } catch (_: IOException) {
                    false
                }
            }
            val w = ndjsonWriter ?: return@withLock false
            try {
                w.write(message.toString())
                w.write("\n")
                w.flush()
                true
            } catch (_: IOException) {
                false
            }
        }
    }

    /**
     * Fetches a binary resource (such as `/api/v2/images/:sid/:ref`) directly from the bridge's
     * HTTP server over a raw TCP socket, avoiding Android's cleartext HttpURLConnection restrictions
     * on loopback and private LAN tunnels.
     */
    suspend fun httpGetBytes(config: BridgeConfig, requestPath: String): ByteArray? = withContext(Dispatchers.IO) {
        val s = Socket()
        try {
            s.connect(InetSocketAddress(config.host, config.port), 5_000)
            s.soTimeout = 10_000
            val hostHeader = if (config.host.contains(':') && !config.host.startsWith('[')) {
                "[${config.host}]:${config.port}"
            } else {
                "${config.host}:${config.port}"
            }
            val req = "GET $requestPath HTTP/1.1\r\nHost: $hostHeader\r\nAuthorization: Bearer ${config.token}\r\nConnection: close\r\n\r\n"
            s.getOutputStream().write(req.toByteArray(Charsets.US_ASCII))
            s.getOutputStream().flush()
            val inp = BufferedInputStream(s.getInputStream())
            val statusLine = readAsciiLine(inp) ?: return@withContext null
            val code = statusLine.split(' ').getOrNull(1)?.toIntOrNull() ?: return@withContext null
            var contentLength = -1
            while (true) {
                val h = readAsciiLine(inp) ?: break
                if (h.isEmpty()) break
                val colon = h.indexOf(':')
                if (colon > 0 && h.substring(0, colon).trim().equals("Content-Length", ignoreCase = true)) {
                    contentLength = h.substring(colon + 1).trim().toIntOrNull() ?: -1
                }
            }
            if (code != 200) return@withContext null
            if (contentLength in 0..MAX_LINE_CHARS) {
                val out = ByteArray(contentLength)
                readExactly(inp, out)
                out
            } else {
                inp.readBytes()
            }
        } catch (_: IOException) {
            null
        } finally {
            runCatching { s.close() }
        }
    }

    private suspend fun runLoop(config: BridgeConfig) {
        var backoff = 1_000L
        while (currentCoroutineContext().isActive) {
            _state.value = ConnState.Connecting
            try {
                val upgraded = tryWebSocketUpgrade(config)
                when (upgraded) {
                    is UpgradeOutcome.WebSocket -> {
                        backoff = 1_000L
                        val stopReason = runWebSocketSession(upgraded.sock, upgraded.input, upgraded.output, config)
                        if (stopReason == SessionEnd.Unauthorized) return
                        _state.value = ConnState.Failed("The bridge closed the connection.", retrying = true)
                    }
                    UpgradeOutcome.Unauthorized -> {
                        _state.value = ConnState.Failed("The bridge rejected the token. Pair again.", retrying = false)
                        return
                    }
                    is UpgradeOutcome.ReuseAsNdjson -> {
                        val stopReason = runNdjsonSession(
                            config = config,
                            existingSocket = upgraded.sock,
                            existingInput = upgraded.input,
                            existingOutput = upgraded.output,
                            firstLine = upgraded.firstLine,
                        ) { backoff = 1_000L }
                        if (stopReason == SessionEnd.Unauthorized) return
                        _state.value = ConnState.Failed("The bridge closed the connection.", retrying = true)
                    }
                    UpgradeOutcome.FallbackNdjson -> {
                        val stopReason = runNdjsonSession(config = config) { backoff = 1_000L }
                        if (stopReason == SessionEnd.Unauthorized) return
                        _state.value = ConnState.Failed("The bridge closed the connection.", retrying = true)
                    }
                }
            } catch (e: IOException) {
                if (!currentCoroutineContext().isActive) return
                _state.value = ConnState.Failed(describe(e, config), retrying = true, refused = e is ConnectException)
            } finally {
                wsOutput = null
                ndjsonWriter = null
                runCatching { socket?.close() }
            }
            delay(backoff)
            backoff = (backoff * 2).coerceAtMost(15_000L)
        }
    }

    private enum class SessionEnd { Closed, Unauthorized }

    private sealed interface UpgradeOutcome {
        data class WebSocket(val sock: Socket, val input: BufferedInputStream, val output: OutputStream) : UpgradeOutcome
        data class ReuseAsNdjson(
            val sock: Socket,
            val input: BufferedInputStream,
            val output: OutputStream,
            val firstLine: String,
        ) : UpgradeOutcome
        data object FallbackNdjson : UpgradeOutcome
        data object Unauthorized : UpgradeOutcome
    }

    private fun tryWebSocketUpgrade(config: BridgeConfig): UpgradeOutcome {
        val s = Socket()
        socket = s
        s.connect(InetSocketAddress(config.host, config.port), 5_000)
        s.keepAlive = true
        s.tcpNoDelay = true // a tap on Stop must not wait for the last message's ACK
        s.soTimeout = 5_000

        val nonce = ByteArray(16).also { rng.nextBytes(it) }
        val wsKey = Base64.getEncoder().encodeToString(nonce)
        val expectedAccept = Base64.getEncoder().encodeToString(
            MessageDigest.getInstance("SHA-1").digest((wsKey + WS_GUID).toByteArray(Charsets.US_ASCII)),
        )
        val hostHeader = if (config.host.contains(':') && !config.host.startsWith('[')) {
            "[${config.host}]:${config.port}"
        } else {
            "${config.host}:${config.port}"
        }
        val handshake = buildString {
            append("GET /ws HTTP/1.1\r\n")
            append("Host: ").append(hostHeader).append("\r\n")
            append("Upgrade: websocket\r\n")
            append("Connection: Upgrade\r\n")
            append("Sec-WebSocket-Key: ").append(wsKey).append("\r\n")
            append("Sec-WebSocket-Version: 13\r\n")
            append("Authorization: Bearer ").append(config.token).append("\r\n\r\n")
        }
        val out = s.getOutputStream()
        out.write(handshake.toByteArray(Charsets.US_ASCII))
        out.flush()

        val inp = BufferedInputStream(s.getInputStream())
        val statusLine = readAsciiLine(inp)
        if (statusLine == null) {
            runCatching { s.close() }
            return UpgradeOutcome.FallbackNdjson
        }
        if (!statusLine.startsWith("HTTP/")) {
            s.soTimeout = 0
            return UpgradeOutcome.ReuseAsNdjson(s, inp, out, statusLine)
        }
        val code = statusLine.split(' ').getOrNull(1)?.toIntOrNull() ?: 0
        var acceptHeader: String? = null
        while (true) {
            val line = readAsciiLine(inp) ?: break
            if (line.isEmpty()) break
            val colon = line.indexOf(':')
            if (colon > 0 && line.substring(0, colon).trim().equals("Sec-WebSocket-Accept", ignoreCase = true)) {
                acceptHeader = line.substring(colon + 1).trim()
            }
        }
        if (code == 401) {
            runCatching { s.close() }
            return UpgradeOutcome.Unauthorized
        }
        if (code != 101 || acceptHeader != expectedAccept) {
            runCatching { s.close() }
            return UpgradeOutcome.FallbackNdjson
        }
        s.soTimeout = 70_000
        return UpgradeOutcome.WebSocket(s, inp, out)
    }

    private suspend fun runWebSocketSession(
        s: Socket,
        inp: BufferedInputStream,
        out: OutputStream,
        config: BridgeConfig,
    ): SessionEnd {
        wsOutput = out
        val pingJob = scope.launch(Dispatchers.IO) {
            while (currentCoroutineContext().isActive && !s.isClosed) {
                delay(WS_PING_INTERVAL_MS)
                writeLock.withLock {
                    if (wsOutput === out && !s.isClosed) {
                        runCatching { writeMaskedWsFrame(out, 0x9, ByteArray(0)) }
                    }
                }
            }
        }
        try {
            send(JsonObject(mapOf("op" to JsonPrimitive("hello"), "token" to JsonPrimitive(config.token))))
            var fragOpcode = 0
            val fragBuf = ByteArrayOutputStream()
            while (currentCoroutineContext().isActive) {
                val b0 = inp.read()
                if (b0 < 0) break
                val b1 = inp.read()
                if (b1 < 0) break
                val fin = (b0 and 0x80) != 0
                val opcode = b0 and 0x0F
                val masked = (b1 and 0x80) != 0
                var len = (b1 and 0x7F).toLong()
                if (len == 126L) {
                    val hi = inp.read()
                    val lo = inp.read()
                    if (hi < 0 || lo < 0) break
                    len = ((hi shl 8) or lo).toLong()
                } else if (len == 127L) {
                    val b = ByteArray(8)
                    readExactly(inp, b)
                    len = 0L
                    for (i in 0 until 8) len = (len shl 8) or (b[i].toLong() and 0xFFL)
                }
                val mask = if (masked) ByteArray(4).also { readExactly(inp, it) } else null
                if (len > MAX_LINE_CHARS) {
                    skipExactly(inp, len)
                    fragOpcode = 0
                    fragBuf.reset()
                    val mb = "%.0f".format(len / 1e6)
                    _events.emit(
                        JsonObject(
                            mapOf(
                                "ev" to JsonPrimitive("error"),
                                "message" to JsonPrimitive("Skipped a $mb MB message from the bridge: too large for this phone."),
                            ),
                        ),
                    )
                    continue
                }
                val payload = ByteArray(len.toInt())
                readExactly(inp, payload)
                if (mask != null) {
                    for (i in payload.indices) payload[i] = (payload[i].toInt() xor mask[i and 3].toInt()).toByte()
                }
                when (opcode) {
                    0x8 -> { // Close
                        writeLock.withLock {
                            if (wsOutput === out && !s.isClosed) {
                                runCatching { writeMaskedWsFrame(out, 0x8, ByteArray(0)) }
                            }
                        }
                        return SessionEnd.Closed
                    }
                    0x9 -> { // Ping -> Pong
                        writeLock.withLock {
                            if (wsOutput === out && !s.isClosed) {
                                writeMaskedWsFrame(out, 0xA, payload)
                            }
                        }
                    }
                    0xA -> {} // Pong
                    0x0 -> { // Continuation
                        if (fragOpcode != 0) {
                            if (fragBuf.size() + payload.size > MAX_LINE_CHARS) {
                                fragOpcode = 0
                                fragBuf.reset()
                            } else {
                                fragBuf.write(payload)
                                if (fin) {
                                    val text = fragBuf.toString(Charsets.UTF_8.name())
                                    fragOpcode = 0
                                    fragBuf.reset()
                                    if (dispatchIncomingJson(text, config, "ws") == SessionEnd.Unauthorized) {
                                        return SessionEnd.Unauthorized
                                    }
                                }
                            }
                        }
                    }
                    0x1, 0x2 -> {
                        if (fin) {
                            val text = String(payload, Charsets.UTF_8)
                            if (dispatchIncomingJson(text, config, "ws") == SessionEnd.Unauthorized) {
                                return SessionEnd.Unauthorized
                            }
                        } else {
                            fragOpcode = opcode
                            fragBuf.reset()
                            fragBuf.write(payload)
                        }
                    }
                }
            }
            return SessionEnd.Closed
        } finally {
            pingJob.cancel()
            wsOutput = null
            runCatching { s.close() }
        }
    }

    private suspend fun runNdjsonSession(
        config: BridgeConfig,
        existingSocket: Socket? = null,
        existingInput: BufferedInputStream? = null,
        existingOutput: OutputStream? = null,
        firstLine: String? = null,
        onConnected: () -> Unit,
    ): SessionEnd {
        val s = existingSocket ?: Socket()
        socket = s
        var seenHello = false
        try {
            if (existingSocket == null) {
                s.connect(InetSocketAddress(config.host, config.port), 5_000)
                s.keepAlive = true
                s.tcpNoDelay = true
            }
            val inp = existingInput ?: BufferedInputStream(s.getInputStream())
            val reader = LineReader(inp.reader(Charsets.UTF_8), MAX_LINE_CHARS)
            ndjsonWriter = (existingOutput ?: s.getOutputStream()).bufferedWriter()
            if (firstLine != null) {
                val obj = runCatching { json.parseToJsonElement(firstLine).jsonObject }.getOrNull()
                if (obj != null && !(obj.str("ev") == "error" && obj.str("message") == "Bad JSON")) {
                    if (obj.str("ev") == "hello") seenHello = true
                    val end = dispatchIncomingJson(firstLine, config, "ndjson", onConnected)
                    if (end == SessionEnd.Unauthorized) return SessionEnd.Unauthorized
                }
            }
            send(JsonObject(mapOf("op" to JsonPrimitive("hello"), "token" to JsonPrimitive(config.token))))
            while (currentCoroutineContext().isActive) {
                val line = when (val l = reader.next() ?: break) {
                    is LineReader.Line.Text -> l.text
                    is LineReader.Line.TooLong -> {
                        val mb = "%.0f".format(l.chars / 1e6)
                        _events.emit(
                            JsonObject(
                                mapOf(
                                    "ev" to JsonPrimitive("error"),
                                    "message" to JsonPrimitive("Skipped a $mb MB message from the bridge: too large for this phone."),
                                ),
                            ),
                        )
                        continue
                    }
                }
                val parsed = runCatching { json.parseToJsonElement(line).jsonObject }.getOrNull()
                if (!seenHello && parsed?.str("ev") == "error" && parsed.str("message") == "Bad JSON") {
                    continue
                }
                if (parsed?.str("ev") == "hello") seenHello = true
                val end = dispatchIncomingJson(line, config, "ndjson", onConnected)
                if (end == SessionEnd.Unauthorized) return SessionEnd.Unauthorized
            }
            return SessionEnd.Closed
        } finally {
            ndjsonWriter = null
            runCatching { s.close() }
        }
    }

    private suspend fun dispatchIncomingJson(
        line: String,
        config: BridgeConfig,
        transport: String,
        onConnected: () -> Unit = {},
    ): SessionEnd? {
        val obj = runCatching { json.parseToJsonElement(line).jsonObject }.getOrNull() ?: return null
        when (obj.str("ev")) {
            "hello" -> {
                onConnected()
                _state.value = ConnState.Connected(
                    host = obj.str("host") ?: config.host,
                    engine = obj.str("engine") ?: "v1",
                    transport = obj.str("transport") ?: transport,
                )
            }
            "error" -> if (obj.str("message") == "Unauthorized") {
                _state.value = ConnState.Failed("The bridge rejected the token. Pair again.", retrying = false)
                return SessionEnd.Unauthorized
            }
        }
        _events.emit(obj)
        return null
    }

    private fun writeMaskedWsFrame(out: OutputStream, opcode: Int, payload: ByteArray) {
        val len = payload.size
        // Header and payload go out in one write: as two, the second could be held back for an ACK.
        val header = ByteArrayOutputStream(14 + len)
        header.write(0x80 or (opcode and 0x0F))
        when {
            len < 126 -> header.write(0x80 or len)
            len < 65536 -> {
                header.write(0x80 or 126)
                header.write((len ushr 8) and 0xFF)
                header.write(len and 0xFF)
            }
            else -> {
                header.write(0x80 or 127)
                val l = len.toLong()
                for (shift in 56 downTo 0 step 8) header.write(((l ushr shift) and 0xFFL).toInt())
            }
        }
        val mask = ByteArray(4).also { rng.nextBytes(it) }
        header.write(mask)
        val start = header.size()
        header.write(payload)
        val frame = header.toByteArray()
        for (i in payload.indices) frame[start + i] = (frame[start + i].toInt() xor mask[i and 3].toInt()).toByte()
        out.write(frame)
        out.flush()
    }

    private fun readAsciiLine(inp: InputStream): String? {
        val buf = ByteArrayOutputStream(128)
        var any = false
        while (true) {
            val b = inp.read()
            if (b < 0) return if (any) buf.toString(Charsets.UTF_8.name()) else null
            any = true
            if (b == '\n'.code) break
            if (b != '\r'.code) buf.write(b)
            if (buf.size() > 8192) throw IOException("HTTP header line too long")
        }
        return buf.toString(Charsets.UTF_8.name())
    }

    private fun readExactly(inp: InputStream, dest: ByteArray) {
        var off = 0
        while (off < dest.size) {
            val n = inp.read(dest, off, dest.size - off)
            if (n < 0) throw EOFException("Unexpected end of stream")
            off += n
        }
    }

    private fun skipExactly(inp: InputStream, count: Long) {
        var rem = count
        val scratch = ByteArray(8192)
        while (rem > 0) {
            val n = inp.read(scratch, 0, minOf(rem, scratch.size.toLong()).toInt())
            if (n < 0) throw EOFException("Unexpected end of stream")
            rem -= n
        }
    }

    private fun describe(e: IOException, config: BridgeConfig): String = when (e) {
        is ConnectException -> "Nothing is listening on ${config.host}:${config.port}. Is the bridge running?"
        is SocketTimeoutException -> "Timed out reaching ${config.host}:${config.port}."
        is UnknownHostException -> "Unknown host ${config.host}."
        else -> e.message ?: "Connection failed."
    }
}
