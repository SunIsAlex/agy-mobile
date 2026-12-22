package app.ccmobile.data

import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import androidx.core.content.ContextCompat
import app.ccmobile.notify.BridgeService
import app.ccmobile.notify.Notifier
import app.ccmobile.repository
import java.net.URI
import java.net.URLDecoder

/** The two bridges that can run on this phone; both are started through Termux. */
enum class BridgeKind(val label: String, val port: Int, val command: String, val detail: String) {
    Termux(
        "Termux", 8765,
        "DIR=$( [ -d ~/agy-mobile ] && echo ~/agy-mobile || echo ~/claude-code-mobile ); node \$DIR/bridge/ccm-bridge.mjs --pair",
        "Runs in Termux. Works on any phone.",
    ),
    Chroot(
        "Debian chroot", 8766,
        "DIR=$( [ -d ~/agy-mobile ] && echo ~/agy-mobile || echo ~/claude-code-mobile ); sh \$DIR/chroot/ccm-chroot start && sh \$DIR/chroot/ccm-chroot pair",
        "Rooted phones, after ccm-chroot install. Antigravity CLI (agy) and apt tools; keeps running without Termux.",
    ),
}

data class PairLink(val host: String, val port: Int, val token: String)

data class BridgeStartOutcome(val kind: BridgeKind, val ok: Boolean)

/**
 * Starts a bridge with Termux's RUN_COMMAND service (Android apps can't run Termux's programs
 * themselves). Needs Termux's allow-external-apps = true and this app's RUN_COMMAND permission.
 *
 * Pairing credentials are returned directly through Termux's result PendingIntent broadcast
 * ([BridgeStartReceiver]) rather than `am start` from the background, because Android 10+
 * blocks background activity launches (BAL) from Termux when it isn't on screen.
 */
object BridgeLauncher {
    const val PERMISSION = "com.termux.permission.RUN_COMMAND"
    private const val TERMUX = "com.termux"
    private const val HOME = "/data/data/com.termux/files/home"
    private val PAIR_URL_RE = Regex("""(?:agymobile|ccmobile)://pair\?[^\s'"]+""")

    fun termuxInstalled(context: Context): Boolean =
        runCatching { context.packageManager.getPackageInfo(TERMUX, 0) }.isSuccess

    fun permitted(context: Context): Boolean =
        context.checkSelfPermission(PERMISSION) == PackageManager.PERMISSION_GRANTED

    /**
     * What Termux runs: ensures the bridge is running and listening on its loopback port, and
     * when [pair] is true prints its pairing URL to stdout for [BridgeStartReceiver] to consume.
     */
    internal fun script(kind: BridgeKind, pair: Boolean): String = when (kind) {
        BridgeKind.Termux -> buildString {
            append("export PATH=\"\$HOME/.local/bin:/data/data/com.termux/files/usr/bin:\$PATH\"; ")
            append("DIR=\$([ -d ~/agy-mobile ] && echo ~/agy-mobile || echo ~/claude-code-mobile); ")
            append("BRIDGE=\"\$DIR/bridge/ccm-bridge.mjs\"; ")
            append("STATE=\"\${XDG_STATE_HOME:-\$HOME/.local/state}/ccm-bridge\"; ")
            append("[ -f \"\$BRIDGE\" ] || { echo \"Bridge script not found: \$BRIDGE\" >&2; exit 1; }; ")
            append("command -v node >/dev/null 2>&1 || { echo \"node is not installed in Termux (pkg install nodejs)\" >&2; exit 1; }; ")
            append("mkdir -p \"\$STATE\"; ")
            append("running() { [ -f \"\$STATE/bridge.pid\" ] || return 1; local p; p=\$(tr -d '[:space:]' < \"\$STATE/bridge.pid\" 2>/dev/null) || return 1; [ -n \"\$p\" ] && grep -qa ccm-bridge \"/proc/\$p/cmdline\" 2>/dev/null; }; ")
            append("listening() { (exec 3<>/dev/tcp/127.0.0.1/${kind.port}) 2>/dev/null; }; ")
            append("if ! listening; then ")
            append("pid=\"\"; ")
            append("if ! running; then setsid nohup node \"\$BRIDGE\" >> \"\$STATE/bridge.log\" 2>&1 < /dev/null & pid=\$!; fi; ")
            append("ok=0; ")
            append("for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do ")
            append("if listening; then ok=1; break; fi; ")
            append("if [ -n \"\$pid\" ] && ! kill -0 \"\$pid\" 2>/dev/null && ! running; then break; fi; ")
            append("sleep 0.5; ")
            append("done; ")
            append("if [ \"\$ok\" != 1 ]; then ")
            append("last=\$(tail -n 5 \"\$STATE/bridge.log\" 2>/dev/null | grep -v '^[[:space:]]*\$' | tail -n 1); ")
            append("echo \"\${last:-Termux bridge did not start listening on 127.0.0.1:${kind.port}.}\" >&2; ")
            append("exit 1; ")
            append("fi; ")
            append("fi")
            if (pair) {
                append("; TOK=\$(tr -d '[:space:]' < \"\$STATE/token\" 2>/dev/null); ")
                append("[ -n \"\$TOK\" ] || { echo \"Bridge started, but token file is missing: \$STATE/token\" >&2; exit 1; }; ")
                append("printf 'Pair link: agymobile://pair?host=127.0.0.1&port=${kind.port}&token=%s\\n' \"\$TOK\"")
            }
        }
        BridgeKind.Chroot -> buildString {
            append("DIR=\$([ -d ~/agy-mobile ] && echo ~/agy-mobile || echo ~/claude-code-mobile); ")
            append("sh \"\$DIR/chroot/ccm-chroot\" start || exit 1")
            if (pair) {
                append("; TOK=\$(tr -d '[:space:]' < /data/ccm/home/.local/state/ccm-bridge/token 2>/dev/null); ")
                append("if [ -n \"\$TOK\" ]; then ")
                append("printf 'Pair link: agymobile://pair?host=127.0.0.1&port=${kind.port}&token=%s\\n' \"\$TOK\"; ")
                append("else sh \"\$DIR/chroot/ccm-chroot\" pair --print; fi")
            }
        }
    }

    /** Extracts the first `agymobile://pair?...` (or `ccmobile://pair?...`) link from Termux command output. */
    internal fun parsePairLink(output: String?): PairLink? {
        if (output.isNullOrBlank()) return null
        val match = PAIR_URL_RE.find(output) ?: return null
        val uri = runCatching { URI(match.value) }.getOrNull() ?: return null
        if (uri.scheme != "agymobile" && uri.scheme != "ccmobile") return null
        if (uri.host != "pair") return null
        val params = uri.rawQuery.orEmpty()
            .split('&')
            .mapNotNull { part ->
                val idx = part.indexOf('=')
                if (idx <= 0) null
                else runCatching {
                    URLDecoder.decode(part.substring(0, idx), "UTF-8") to
                        URLDecoder.decode(part.substring(idx + 1), "UTF-8")
                }.getOrNull()
            }
            .toMap()
        val host = params["host"]?.takeIf { it.isNotBlank() } ?: return null
        val port = params["port"]?.toIntOrNull()?.takeIf { it in 1..65535 } ?: return null
        val token = params["token"]?.takeIf { it.isNotBlank() } ?: return null
        return PairLink(host, port, token)
    }

    internal fun extractErrorMessage(errmsg: String?, stderr: String?, stdout: String?, exitCode: Int): String =
        listOf(errmsg, stderr, stdout)
            .firstOrNull { !it.isNullOrBlank() }
            ?.trim()
            ?.lines()
            ?.lastOrNull { it.isNotBlank() }
            ?.trim()
            ?: "exit code $exitCode"

    /** The bridge this app is set up for, if it's one of this phone's. */
    fun localKind(settings: Settings): BridgeKind? =
        BridgeKind.entries.firstOrNull { it.port == settings.port }?.takeIf { settings.host == "127.0.0.1" || settings.host == "localhost" }

    /** Asks Termux to start [kind] (and pair this app with it, unless not [pair]); throws if Termux can't be reached. */
    fun start(context: Context, kind: BridgeKind, pair: Boolean = true) {
        val result = PendingIntent.getBroadcast(
            context, kind.ordinal,
            Intent(context, BridgeStartReceiver::class.java)
                .putExtra(EXTRA_KIND, kind.name)
                .putExtra(EXTRA_PAIR, pair),
            // Termux fills in the result, so it must be mutable.
            PendingIntent.FLAG_MUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val intent = Intent("com.termux.RUN_COMMAND")
            .setClassName(TERMUX, "com.termux.app.RunCommandService")
            .putExtra("com.termux.RUN_COMMAND_PATH", "/data/data/com.termux/files/usr/bin/bash")
            .putExtra("com.termux.RUN_COMMAND_ARGUMENTS", arrayOf("-lc", script(kind, pair)))
            .putExtra("com.termux.RUN_COMMAND_WORKDIR", HOME)
            .putExtra("com.termux.RUN_COMMAND_BACKGROUND", true)
            .putExtra("com.termux.RUN_COMMAND_PENDING_INTENT", result)
        if (pair) context.repository.expectPairing(kind.port)
        ContextCompat.startForegroundService(context, intent)
    }

    const val EXTRA_KIND = "kind"
    const val EXTRA_PAIR = "pair"
}

/** Termux's report on a start command: pairs directly from stdout on success, or shows the error if it failed. */
class BridgeStartReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val kind = intent.getStringExtra(BridgeLauncher.EXTRA_KIND)?.let { runCatching { BridgeKind.valueOf(it) }.getOrNull() } ?: return
        val wantPair = intent.getBooleanExtra(BridgeLauncher.EXTRA_PAIR, false)
        val result = intent.getBundleExtra("result") ?: return
        val internalError = result.getInt("err", -1) != -1 // -1 is Activity.RESULT_OK
        val exit = result.getInt("exitCode", 0)
        val errmsg = result.getString("errmsg")
        val stderr = result.getString("stderr")
        val stdout = result.getString("stdout")
        val repo = context.repository
        if (internalError || exit != 0) {
            val why = BridgeLauncher.extractErrorMessage(errmsg, stderr, stdout, exit)
            repo.finishBridgeStart(kind, ok = false)
            repo.reportError("Couldn't start the ${kind.label} bridge: $why")
            return
        }
        if (!wantPair) {
            repo.finishBridgeStart(kind, ok = true)
            repo.connect()
            return
        }
        val link = BridgeLauncher.parsePairLink(stdout) ?: BridgeLauncher.parsePairLink(stderr)
        if (link == null) {
            repo.finishBridgeStart(kind, ok = false)
            repo.reportError("Started the ${kind.label} bridge, but Termux didn't return a pairing link.")
            return
        }
        if (link.host !in setOf("127.0.0.1", "localhost") || link.port != kind.port) {
            repo.finishBridgeStart(kind, ok = false)
            repo.reportError("Unexpected pairing address from Termux (${link.host}:${link.port}).")
            return
        }
        repo.isExpectedPairing(link.host, link.port)
        repo.pair(link.host, link.port, link.token)
        if (repo.settings.notify && Notifier.canPost(context)) {
            runCatching { BridgeService.start(context) }
        }
        repo.finishBridgeStart(kind, ok = true)
    }
}
