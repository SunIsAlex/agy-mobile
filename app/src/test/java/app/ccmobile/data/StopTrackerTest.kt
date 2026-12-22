package app.ccmobile.data

import app.ccmobile.data.StopTracker.Tap
import org.junit.Assert.assertEquals
import org.junit.Test

class StopTrackerTest {
    private var t = 10_000L
    private val stops = StopTracker { t }

    private fun session(status: String = "working", stopping: Boolean = false) =
        SessionSummary(id = "a", cwd = "/", title = "t", status = status, stopping = stopping)

    private fun shown() = stops.stopping.value

    @Test fun firstTapStopsAndShowsAtOnce() {
        assertEquals(Tap.Stop, stops.tap("a", false))
        assertEquals(setOf("a"), shown())
    }

    @Test fun doubleTapIsNotAForceButALaterTapIs() {
        stops.tap("a", false)
        t += StopTracker.DOUBLE_TAP_MS - 1
        assertEquals(Tap.Ignore, stops.tap("a", false))
        t += 1
        assertEquals(Tap.Force, stops.tap("a", false))
        assertEquals(Tap.Stop, stops.tap("b", false))
    }

    @Test fun forcesATurnAlreadyStoppedFromElsewhere() {
        assertEquals(Tap.Force, stops.tap("a", bridgeStopping = true))
    }

    @Test fun endsWhenTheTaskIsNoLongerActive() {
        stops.tap("a", false)
        stops.onSession(session("idle"))
        assertEquals(emptySet<String>(), shown())
        assertEquals(Tap.Stop, stops.tap("a", false))
    }

    @Test fun anUpdateSentBeforeTheStopArrivedDoesNotEndItButANewTurnDoes() {
        stops.tap("a", false)
        stops.onSession(session())
        assertEquals(setOf("a"), shown())
        stops.onSession(session(stopping = true))
        stops.onSession(session())
        assertEquals(emptySet<String>(), shown())
    }

    @Test fun expiresOnlyWhenUnconfirmed() {
        stops.tap("a", false)
        stops.expire("a")
        assertEquals(setOf("a"), shown())
        t += StopTracker.CONFIRM_MS
        stops.expire("a")
        assertEquals(emptySet<String>(), shown())

        stops.tap("a", false)
        stops.onSession(session(stopping = true))
        t += StopTracker.CONFIRM_MS
        stops.expire("a")
        assertEquals(setOf("a"), shown())
        stops.clearAll()
        assertEquals(emptySet<String>(), shown())
    }
}
