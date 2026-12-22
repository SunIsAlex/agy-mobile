package app.ccmobile

import android.Manifest
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.activity.viewModels
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Snackbar
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.lifecycle.ViewModel
import app.ccmobile.data.ConnState
import app.ccmobile.data.Repository
import app.ccmobile.notify.BridgeService
import app.ccmobile.notify.Notifier
import app.ccmobile.ui.C
import app.ccmobile.ui.CcTheme
import app.ccmobile.ui.PredictiveNavHost
import app.ccmobile.ui.applyTheme

sealed interface Screen {
    data object Tasks : Screen
    data object Search : Screen
    data class Session(
        val sid: String,
        val searchQuery: String? = null,
        val searchSnippet: String? = null,
    ) : Screen
    data class Diff(val sid: String) : Screen
    data object Settings : Screen
    data object Usage : Screen
    data object Processes : Screen
    data object Terminal : Screen
    data object Login : Screen
}

class Nav : ViewModel() {
    val stack = mutableStateListOf<Screen>(Screen.Tasks)
    var pushHandler: ((Screen) -> Unit)? = null
    var popHandler: (() -> Unit)? = null
    var resetHandler: ((Screen) -> Unit)? = null

    fun push(screen: Screen) {
        if (stack.lastOrNull() != screen) {
            pushHandler?.invoke(screen) ?: stack.add(screen)
        }
    }

    fun pop() {
        if (stack.size > 1) {
            popHandler?.invoke() ?: stack.removeAt(stack.lastIndex)
        }
    }

    fun reset(root: Screen) {
        resetHandler?.invoke(root) ?: run {
            stack.clear()
            stack.add(root)
        }
    }

    fun rawPush(screen: Screen) {
        if (stack.lastOrNull() != screen) stack.add(screen)
    }

    fun rawPop() {
        if (stack.size > 1) stack.removeAt(stack.lastIndex)
    }
}

const val EXTRA_SCREEN = "screen"

data class PairRequest(val host: String, val port: Int, val token: String)

class MainActivity : ComponentActivity() {
    private val nav: Nav by viewModels()
    private var pairRequest by mutableStateOf<PairRequest?>(null)
    private val notificationPermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        repository.settings.notify = granted
        if (granted) BridgeService.start(this)
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        // "System" follows the phone; a change there recreates the activity, so this runs again.
        applyTheme(repository.settings.theme, resources.configuration)
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        val repository = this.repository
        if (savedInstanceState == null) {
            if (repository.settings.config() == null) nav.push(Screen.Settings)
            handleIntent(intent)
        }
        if (savedInstanceState == null) startNotifications()

        setContent {
            // Status and navigation bar icons follow the app's theme, not only the phone's.
            val dark = C.palette.dark
            LaunchedEffect(dark) {
                val bars = if (dark) SystemBarStyle.dark(android.graphics.Color.TRANSPARENT)
                else SystemBarStyle.light(android.graphics.Color.TRANSPARENT, android.graphics.Color.TRANSPARENT)
                enableEdgeToEdge(statusBarStyle = bars, navigationBarStyle = bars)
            }
            CcTheme {
                AppRoot(repository, nav)
                pairRequest?.let { req ->
                    AlertDialog(
                        onDismissRequest = { pairRequest = null },
                        title = { Text("Connect to this bridge?") },
                        text = { Text("${req.host}:${req.port}\n\nOnly accept if you just ran ccm-bridge --pair yourself.") },
                        confirmButton = {
                            TextButton(onClick = {
                                repository.pair(req.host, req.port, req.token)
                                pairRequest = null
                                startNotifications()
                                nav.reset(Screen.Tasks)
                            }) { Text("Connect") }
                        },
                        dismissButton = { TextButton(onClick = { pairRequest = null }) { Text("Cancel") } },
                    )
                }
            }
        }
    }

    /**
     * Notifications are on by default, but Android 13+ needs the permission first. Asks once;
     * a denial turns the setting off, so the app doesn't ask again on every launch.
     */
    private fun startNotifications() {
        val settings = repository.settings
        if (!settings.notify || settings.config() == null) return
        if (Notifier.canPost(this)) BridgeService.start(this)
        else if (Build.VERSION.SDK_INT >= 33) notificationPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
        else settings.notify = false
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handleIntent(intent)
    }

    override fun onStart() {
        super.onStart()
        repository.foreground.value = true
        if (repository.client.state.value is ConnState.Failed) repository.connect()
    }

    override fun onStop() {
        repository.foreground.value = false
        super.onStop()
    }

    private fun handleIntent(intent: Intent?) {
        intent?.getStringExtra(Notifier.EXTRA_SID)?.let { nav.push(Screen.Session(it)) }
        // The "Debian terminal" launcher shortcut (res/xml/shortcuts.xml).
        if (intent?.getStringExtra(EXTRA_SCREEN) == "terminal") nav.push(Screen.Terminal)
        val uri: Uri = intent?.data ?: return
        if ((uri.scheme == "agymobile" || uri.scheme == "ccmobile") && uri.host == "pair") {
            val host = uri.getQueryParameter("host")
            val port = uri.getQueryParameter("port")?.toIntOrNull()
            val token = uri.getQueryParameter("token")
            if (host.isNullOrBlank() || port == null || token.isNullOrBlank()) return
            if (repository.isExpectedPairing(host, port)) {
                // Started from the Start button a moment ago: connect without asking again.
                repository.pair(host, port, token)
                startNotifications()
                nav.reset(Screen.Tasks)
            } else {
                pairRequest = PairRequest(host, port, token)
            }
        }
    }
}

@Composable
private fun AppRoot(repository: Repository, nav: Nav) {
    val snackbar = remember { SnackbarHostState() }
    LaunchedEffect(Unit) { repository.errors.collect { snackbar.showSnackbar(it) } }

    Box(Modifier.fillMaxSize()) {
        PredictiveNavHost(nav, repository)
        SnackbarHost(snackbar, Modifier.align(Alignment.BottomCenter).navigationBarsPadding().padding(bottom = 80.dp)) {
            Snackbar(it, containerColor = C.Surface3, contentColor = C.Text)
        }
    }
}
