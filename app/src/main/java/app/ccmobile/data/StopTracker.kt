package app.ccmobile.data

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

/**
 * What a tap on Stop means, and which tasks to show as stopping before the bridge has said so.
 *
 * The first tap asks nicely; a later one, once it can't be a double tap, ends AGY's process by force.
 * An entry lasts until the task is no longer active, the bridge says the stop is over (a new turn is
 * running), or, if the bridge never confirms it (an old one, or a dead connection), [CONFIRM_MS].
 */
class StopTracker(private val now: () -> Long = { System.nanoTime() / 1_000_000 }) {
    enum class Tap { Stop, Force, Ignore }

    private class Entry(val at: Long, var confirmed: Boolean = false)

    private val entries = HashMap<String, Entry>()
    private val _stopping = MutableStateFlow<Set<String>>(emptySet())
    val stopping: StateFlow<Set<String>> = _stopping.asStateFlow()

    /** [bridgeStopping]: the bridge already reports the task as stopping (stopped from elsewhere, say). */
    @Synchronized
    fun tap(sid: String, bridgeStopping: Boolean): Tap {
        val first = entries[sid]
        return when {
            first != null && now() - first.at < DOUBLE_TAP_MS -> Tap.Ignore
            first != null || bridgeStopping -> Tap.Force
            else -> {
                entries[sid] = Entry(now())
                publish()
                Tap.Stop
            }
        }
    }

    @Synchronized
    fun onSession(s: SessionSummary) {
        val entry = entries[s.id] ?: return
        if (!s.isActive || (entry.confirmed && !s.stopping)) clear(s.id)
        else if (s.stopping) entry.confirmed = true
    }

    /** Gives the button back if the bridge hasn't confirmed the stop in time. */
    @Synchronized
    fun expire(sid: String) {
        val entry = entries[sid] ?: return
        if (!entry.confirmed && now() - entry.at >= CONFIRM_MS) clear(sid)
    }

    @Synchronized
    fun clear(sid: String) { if (entries.remove(sid) != null) publish() }

    @Synchronized
    fun clearAll() { entries.clear(); publish() }

    private fun publish() { _stopping.value = entries.keys.toSet() }

    companion object {
        /** Same as the bridge's CCM_CANCEL_REPEAT_MS default. */
        const val DOUBLE_TAP_MS = 600L
        const val CONFIRM_MS = 5_000L
    }
}
