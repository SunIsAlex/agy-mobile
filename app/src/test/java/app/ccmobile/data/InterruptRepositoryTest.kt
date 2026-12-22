package app.ccmobile.data

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

/** Stop, from the tap to what a bridge receives. One thread stands in for Android's main thread. */
class InterruptRepositoryTest {
    private val main = Executors.newSingleThreadExecutor()
    private val scope = CoroutineScope(SupervisorJob() + main.asCoroutineDispatcher())
    private val server = ServerSocket(0, 5, InetAddress.getByName("127.0.0.1"))
    private val received = LinkedBlockingQueue<JsonObject>()
    @Volatile private var client: Socket? = null
    private lateinit var repo: Repository

    @Before fun connect() = runBlocking {
        thread(isDaemon = true) { runCatching { while (true) serve(server.accept()) } }
        repo = Repository(scope, Settings(DeltaSyncRepositoryTest.InMemoryPrefs(), DeltaSyncRepositoryTest.InMemoryPrefs()))
        repo.pair("127.0.0.1", server.localPort, "tok")
        withTimeout(10_000) { repo.client.state.first { it is ConnState.Connected } }
        session("working")
        withTimeout(5_000) { repo.sessions.first { it.isNotEmpty() } }
        Unit
    }

    @After fun close() {
        scope.cancel()
        runCatching { client?.close() }
        server.close()
        main.shutdownNow()
    }

    private fun serve(sock: Socket) {
        val reader = sock.getInputStream().bufferedReader()
        val first = reader.readLine() ?: return sock.close()
        if (first.startsWith("GET ")) {
            while (!reader.readLine().isNullOrEmpty()) Unit
            sock.getOutputStream().write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n".toByteArray())
            return sock.close()
        }
        client = sock
        emit("""{"ev":"hello","version":"0.2.0","host":"t"}""")
        runCatching {
            while (true) {
                val msg = Json.parseToJsonElement(reader.readLine() ?: break).jsonObject
                if (msg.str("op") in setOf("interrupt", "send")) received.add(msg)
            }
        }
    }

    private fun emit(line: String) = client!!.getOutputStream().write("$line\n".toByteArray())

    private fun session(status: String, stopping: Boolean? = null) = emit(
        """{"ev":"session","session":{"id":"a","cwd":"/","title":"t","status":"$status"""" +
            (stopping?.let { ""","stopping":$it""" } ?: "") + "}}",
    )

    private fun next() = received.poll(5, TimeUnit.SECONDS) ?: error("nothing arrived")

    private fun awaitShown(vararg sids: String) = runBlocking {
        withTimeout(10_000) { repo.stopping.first { it == sids.toSet() } }
    }

    @Test fun stopThenForce() {
        repo.interrupt("a")
        assertEquals(setOf("a"), repo.stopping.value) // before any reply
        repo.interrupt("a") // a double tap
        val stop = next()
        assertEquals("interrupt", stop.str("op"))
        assertFalse("force" in stop) // what older bridges have always been sent

        Thread.sleep(StopTracker.DOUBLE_TAP_MS + 50)
        repo.interrupt("a")
        assertEquals("true", next()["force"].toString())
        assertTrue(received.isEmpty())

        session("idle", stopping = false)
        awaitShown()
    }

    @Test fun reachesTheBridgeWhileTheMainThreadIsBusy() {
        val busy = CountDownLatch(1)
        main.execute { busy.await() }
        try {
            val start = System.nanoTime()
            repo.interrupt("a")
            assertEquals("interrupt", next().str("op"))
            println("stop latency with main thread blocked: ${(System.nanoTime() - start) / 1000} us")
        } finally {
            busy.countDown()
        }
    }

    @Test fun neverOvertakesTheMessageItStops() {
        repeat(30) { i ->
            repo.sendMessage("a", "$i " + "x".repeat(20_000))
            repo.interrupt("a")
            assertEquals("send", next().str("op"))
            assertEquals("interrupt", next().str("op"))
        }
    }

    @Test fun aBridgeThatNeverConfirmsGivesTheButtonBack() {
        repo.interrupt("a")
        next()
        session("working") // no "stopping" field
        Thread.sleep(200)
        assertEquals(setOf("a"), repo.stopping.value)
        awaitShown() // after CONFIRM_MS
    }

    @Test fun losingTheConnectionClearsIt() {
        repo.interrupt("a")
        next()
        client!!.close()
        awaitShown()
    }
}
