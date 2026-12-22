package app.ccmobile.ui

import android.Manifest
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.os.Build
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import kotlinx.coroutines.launch
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import app.ccmobile.R
import app.ccmobile.data.AuthStatus
import app.ccmobile.data.BridgeKind
import app.ccmobile.data.BridgeLauncher
import app.ccmobile.data.ConnState
import app.ccmobile.data.ProxyConfig
import app.ccmobile.data.ProxyTestResult
import app.ccmobile.data.Repository
import app.ccmobile.data.UsageText
import app.ccmobile.notify.BridgeService
import app.ccmobile.notify.Notifier


@Composable
fun SettingsScreen(repository: Repository, onBack: (() -> Unit)?, onLogin: () -> Unit) {
    val settings = repository.settings
    val context = LocalContext.current
    val conn by repository.client.state.collectAsStateWithLifecycle()

    var host by remember { mutableStateOf(settings.host) }
    var port by remember { mutableStateOf(settings.port.toString()) }
    var token by remember { mutableStateOf(settings.token) }
    var mode by remember { mutableStateOf(settings.mode) }
    var model by remember { mutableStateOf(settings.model) }
    var effort by remember { mutableStateOf(settings.effort) }
    var autoContinue by remember { mutableStateOf(settings.autoContinue) }
    var reviveBridge by remember { mutableStateOf(settings.reviveBridge) }
    var keepAwake by remember { mutableStateOf(settings.keepAwake) }
    var theme by remember { mutableStateOf(settings.theme) }
    var starting by remember { mutableStateOf<BridgeKind?>(null) }
    var waitingFor by remember { mutableStateOf<BridgeKind?>(null) }
    fun launch(kind: BridgeKind) {
        starting = kind
        runCatching { BridgeLauncher.start(context, kind) }.onFailure {
            starting = null
            repository.reportError("Couldn't reach Termux: ${it.message}")
        }
    }
    val termuxPermission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        val kind = waitingFor ?: return@rememberLauncherForActivityResult
        waitingFor = null
        if (granted) launch(kind)
        else repository.reportError("AGY Mobile needs permission to run commands in Termux (App info › Permissions).")
    }
    fun start(kind: BridgeKind) {
        when {
            !BridgeLauncher.termuxInstalled(context) -> repository.reportError("Termux isn't installed.")
            BridgeLauncher.permitted(context) -> launch(kind)
            else -> { waitingFor = kind; termuxPermission.launch(BridgeLauncher.PERMISSION) }
        }
    }
    // Starting ends once the app connects, Termux reports completion/failure, or it times out.
    LaunchedEffect(Unit) {
        repository.bridgeStartEvents.collect { outcome ->
            host = settings.host
            port = settings.port.toString()
            token = settings.token
            if (!outcome.ok && starting == outcome.kind) starting = null
        }
    }
    LaunchedEffect(starting, conn) {
        if (starting != null && conn is ConnState.Connected && settings.port == starting?.port && settings.host in setOf("127.0.0.1", "localhost")) {
            host = settings.host
            port = settings.port.toString()
            token = settings.token
            starting = null
        } else if (starting != null) {
            kotlinx.coroutines.delay(25_000)
            if (starting != null) {
                starting = null
                repository.reportError("Timed out waiting for Termux. Check allow-external-apps = true in ~/.termux/termux.properties.")
            }
        }
    }
    var notify by remember { mutableStateOf(settings.notify && Notifier.canPost(context)) }
    // Who AGY on the connected bridge is signed in as; checked again after logging in or returning from browser.
    val liveAuth by repository.auth.collectAsStateWithLifecycle()
    val models by repository.models.collectAsStateWithLifecycle()
    val efforts by repository.efforts.collectAsStateWithLifecycle()
    var refreshingModels by remember { mutableStateOf(false) }
    var auth by remember { mutableStateOf<Result<AuthStatus>?>(null) }
    var proxy by remember { mutableStateOf<Result<ProxyConfig>?>(null) }
    val scope = rememberCoroutineScope()
    LaunchedEffect(conn) {
        if (conn is ConnState.Connected) {
            auth = repository.authStatus()
            proxy = repository.proxyConfig()
        } else {
            auth = null
            proxy = null
        }
    }
    LifecycleEventEffect(Lifecycle.Event.ON_RESUME) {
        if (conn is ConnState.Connected) {
            scope.launch {
                auth = repository.authStatus()
                proxy = repository.proxyConfig()
            }
        }
    }

    var geminiApiKeyInput by remember { mutableStateOf(settings.geminiApiKey) }
    var dailyApiLimitInput by remember { mutableStateOf(settings.dailyApiLimitUsd) }
    var selectedProvider by remember { mutableStateOf("google") }
    var isSavingAuth by remember { mutableStateOf(false) }
    var isRenewingAuth by remember { mutableStateOf(false) }
    LaunchedEffect(auth, liveAuth) {
        val st = liveAuth ?: auth?.getOrNull() ?: return@LaunchedEffect
        st.provider?.let { selectedProvider = it }
        if (st.dailyApiLimitUsd > 0 && dailyApiLimitInput.isBlank()) {
            dailyApiLimitInput = String.format(java.util.Locale.US, "%.2f", st.dailyApiLimitUsd)
        }
    }

    var proxyMode by remember { mutableStateOf(settings.proxyMode) }
    var proxyUrlInput by remember { mutableStateOf(settings.proxyUrl) }
    var noProxyInput by remember { mutableStateOf(settings.noProxy) }
    var isSavingProxy by remember { mutableStateOf(false) }
    var isTestingProxy by remember { mutableStateOf(false) }
    var proxyTest by remember { mutableStateOf<ProxyTestResult?>(null) }
    LaunchedEffect(proxy) {
        val cfg = proxy?.getOrNull() ?: return@LaunchedEffect
        proxyMode = cfg.mode
        if (cfg.url.isNotBlank()) proxyUrlInput = cfg.url
        if (cfg.noProxy.isNotBlank()) noProxyInput = cfg.noProxy
    }

    val notificationPermission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        notify = granted
        settings.notify = granted
        if (granted) BridgeService.start(context)
    }

    Column(
        Modifier.fillMaxSize().background(C.Bg).safeDrawingPadding().imePadding().verticalScroll(rememberScrollState()),
    ) {
        if (onBack != null) Row(Modifier.padding(start = 4.dp, top = 8.dp)) { IconBtn(R.drawable.ic_back, "Back", onBack) }
        Column(Modifier.padding(horizontal = 16.dp, vertical = 12.dp), verticalArrangement = Arrangement.spacedBy(20.dp)) {
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text("Where AGY runs", fontFamily = Serif, fontSize = 30.sp, lineHeight = 35.sp, color = C.Text)
                Text(
                    "This app is a front end. Antigravity CLI (agy) runs in a small bridge on the machine that has your code: this phone (in Termux) or a computer you can reach.",
                    color = C.Muted, fontSize = 14.sp, lineHeight = 20.sp,
                )
            }

            Section("Start a bridge on this phone") {
                Text("Tap Start, or run the command in Termux. Either way the bridge pairs with this app.", color = C.TextSoft, fontSize = 14.sp)
                BridgeKind.entries.forEach { kind ->
                    val active = conn is ConnState.Connected && settings.port == kind.port && settings.host in setOf("127.0.0.1", "localhost")
                    BridgeCard(kind, active, starting = starting == kind, onCopy = { copy(context, kind.command) }, onStart = { start(kind) })
                }
            }

            SwitchRow(
                "Restart the bridge if it stops",
                "Android sometimes kills background processes. When this phone's bridge stops answering, start it again through Termux.",
                reviveBridge,
            ) { reviveBridge = it; settings.reviveBridge = it }

            Section("Connect") {
                ConnectionLine(conn)
                Field("Host", host, { host = it })
                Field("Port", port, { port = it.filter(Char::isDigit).take(5) }, keyboard = KeyboardType.Number)
                Field("Token", token, { token = it.trim() }, secret = true)
                PrimaryButton(
                    "Connect",
                    enabled = host.isNotBlank() && port.isNotBlank() && token.isNotBlank(),
                    onClick = {
                        repository.pair(host.trim(), port.toInt(), token)
                        if (settings.notify) {
                            if (Notifier.canPost(context)) BridgeService.start(context)
                            else if (Build.VERSION.SDK_INT >= 33) notificationPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
                        }
                    },
                    modifier = Modifier.fillMaxWidth(),
                )
                Text(
                    "Using a computer instead? Run the bridge there with --host set to a private address (for example your Tailscale IP) and enter it here. The connection is not encrypted, so keep it on a private network.",
                    color = C.Faint, fontSize = 12.sp, lineHeight = 17.sp,
                )
            }

            Section("Proxy") {
                val proxyCfg = proxy?.getOrNull()
                Text(
                    when {
                        conn !is ConnState.Connected -> "Connect to a bridge to configure AGY's outbound proxy."
                        proxy == null -> "Checking…"
                        proxyCfg == null -> proxy?.exceptionOrNull()?.message ?: "Couldn't load proxy settings."
                        proxyCfg.mode == "http" -> "Explicit proxy · ${proxyCfg.effectiveUrl}"
                        proxyCfg.mode == "direct" -> "Direct connection (bypassing HTTP proxy)"
                        proxyCfg.effectiveUrl.isNotBlank() -> "Auto · using ${proxyCfg.effectiveUrl}"
                        else -> "Auto · bridge / wrapper default"
                    },
                    color = when {
                        conn is ConnState.Connected && proxy != null && proxyCfg == null -> C.Red
                        proxyCfg?.mode == "http" -> C.GreenPill
                        else -> C.TextSoft
                    },
                    fontSize = 14.sp,
                )

                Segmented(
                    options = listOf(
                        "auto" to "Auto",
                        "http" to "HTTP Proxy",
                        "direct" to "Direct",
                    ),
                    selected = proxyMode,
                    onSelect = { next ->
                        proxyMode = next
                        proxyTest = null
                        val canSaveNow = conn is ConnState.Connected && !isSavingProxy &&
                            (next != "http" || proxyUrlInput.isNotBlank())
                        if (canSaveNow) {
                            scope.launch {
                                isSavingProxy = true
                                val res = repository.setProxy(
                                    next,
                                    if (next == "http") proxyUrlInput.trim() else "",
                                    noProxyInput.trim(),
                                )
                                if (res.isSuccess) proxy = res
                                else repository.reportError(res.exceptionOrNull()?.message ?: "Failed to update proxy mode.")
                                isSavingProxy = false
                            }
                        }
                    },
                )

                if (proxyMode == "http") {
                    Row(
                        Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        listOf(
                            "v2rayNG :10808" to "http://127.0.0.1:10808",
                            "gproxy :8080" to "http://127.0.0.1:8080",
                            "Clash :7890" to "http://127.0.0.1:7890",
                        ).forEach { (label, presetUrl) ->
                            Chip(
                                text = label,
                                on = proxyUrlInput.trim() == presetUrl,
                                onClick = { proxyUrlInput = presetUrl; proxyTest = null },
                            )
                        }
                    }
                    Field(
                        "Proxy URL (e.g. http://127.0.0.1:10808)",
                        proxyUrlInput,
                        { proxyUrlInput = it; proxyTest = null },
                        keyboard = KeyboardType.Uri,
                    )
                    Field(
                        "Bypass hosts (NO_PROXY, optional)",
                        noProxyInput,
                        { noProxyInput = it },
                    )
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        SecondaryButton(
                            if (isTestingProxy) "Testing…" else "Test",
                            onClick = {
                                scope.launch {
                                    isTestingProxy = true
                                    val res = repository.testProxy("http", proxyUrlInput.trim())
                                    if (res.isSuccess) proxyTest = res.getOrNull()
                                    else repository.reportError(res.exceptionOrNull()?.message ?: "Proxy test failed.")
                                    isTestingProxy = false
                                }
                            },
                            modifier = Modifier.weight(1f),
                            enabled = !isTestingProxy && conn is ConnState.Connected && proxyUrlInput.isNotBlank(),
                        )
                        PrimaryButton(
                            if (isSavingProxy) "Saving…" else "Save proxy",
                            onClick = {
                                scope.launch {
                                    isSavingProxy = true
                                    val res = repository.setProxy("http", proxyUrlInput.trim(), noProxyInput.trim())
                                    if (res.isSuccess) proxy = res
                                    else repository.reportError(res.exceptionOrNull()?.message ?: "Failed to save proxy.")
                                    isSavingProxy = false
                                }
                            },
                            modifier = Modifier.weight(1f),
                            enabled = !isSavingProxy && conn is ConnState.Connected && proxyUrlInput.isNotBlank(),
                        )
                    }
                } else {
                    SecondaryButton(
                        if (isTestingProxy) "Testing…" else "Test connection",
                        onClick = {
                            scope.launch {
                                isTestingProxy = true
                                val res = repository.testProxy(proxyMode, "")
                                if (res.isSuccess) proxyTest = res.getOrNull()
                                else repository.reportError(res.exceptionOrNull()?.message ?: "Connection test failed.")
                                isTestingProxy = false
                            }
                        },
                        modifier = Modifier.fillMaxWidth(),
                        enabled = !isTestingProxy && conn is ConnState.Connected,
                    )
                }

                proxyTest?.let { r ->
                    Text(
                        if (r.ok) {
                            "Reachable · ${r.latencyMs} ms" + (r.statusCode?.let { " (HTTP $it)" } ?: "")
                        } else {
                            "Failed (${r.latencyMs} ms): ${r.error ?: "Unable to connect"}"
                        },
                        color = if (r.ok) C.GreenPill else C.Red,
                        fontSize = 13.sp,
                    )
                }

                Text(
                    when (proxyMode) {
                        "http" -> "Sets HTTP_PROXY and HTTPS_PROXY for AGY to avoid Android TUN buffering. Loopback addresses always bypass; applies from the next turn."
                        "direct" -> "Strips HTTP proxy environment variables so AGY connects directly via system routing; applies from the next turn."
                        else -> "Uses the bridge environment and local agy wrapper default proxy if active."
                    },
                    color = C.Faint, fontSize = 12.sp, lineHeight = 17.sp,
                )
            }

            Section("AGY account") {
                val status = liveAuth ?: auth?.getOrNull()
                val activeProvider = status?.provider ?: selectedProvider
                val capNumber = dailyApiLimitInput.trim().toDoubleOrNull() ?: 0.0
                val expirySuffix = status?.tokenExpiresAt?.takeIf { it > 0 && !status.needsRelogin }?.let { exp ->
                    val timeFmt = java.text.DateFormat.getTimeInstance(java.text.DateFormat.SHORT).format(java.util.Date(exp))
                    if (status.autoRenew) " · Session until $timeFmt (auto-renews)" else " · Session until $timeFmt"
                }.orEmpty()
                Text(
                    when {
                        conn !is ConnState.Connected -> "Connect to a bridge to see which account AGY uses."
                        auth == null && liveAuth == null -> "Checking…"
                        status == null -> auth?.exceptionOrNull()?.message ?: "Couldn't check the login."
                        status.needsRelogin -> "Google login expired — sign in again" +
                            (status.renewalError?.let { " ($it)" } ?: "")
                        activeProvider == "hybrid" -> buildString {
                            append("Hybrid (Sub + API)")
                            val googleLabel = status.email ?: if (status.authMethod == "hybrid") "Google signed in" else null
                            append(googleLabel?.let { " · $it" } ?: " · Google account not signed in")
                            if (status.todayApiUsd > 0 || status.dailyApiLimitUsd > 0) {
                                append(" · ${UsageText.formatUsd(status.todayApiUsd)}")
                                if (status.dailyApiLimitUsd > 0) {
                                    append(" / $${String.format(java.util.Locale.US, "%.2f", status.dailyApiLimitUsd)} API today")
                                } else {
                                    append(" API today")
                                }
                            }
                            if (googleLabel != null) append(expirySuffix)
                        }
                        !status.loggedIn -> "Not signed in. Connect your Google account or provide a Gemini API key."
                        activeProvider == "gemini" -> "Signed in with Gemini API" + (status.orgName?.let { " · $it" } ?: "")
                        else -> "Signed in" + (status.email?.let { " as $it" } ?: "") +
                            (status.subscriptionType?.let { " · ${it.replaceFirstChar(Char::uppercase)}" }
                                ?: if (status.authMethod == "google") "" else " · ${status.authMethod}") +
                            expirySuffix
                    },
                    color = if (status?.loggedIn == false || status?.needsRelogin == true) C.Red else C.TextSoft,
                    fontSize = 14.sp,
                )

                Segmented(
                    options = listOf(
                        "google" to "Google",
                        "hybrid" to "Hybrid (Save $)",
                        "gemini" to "Gemini API",
                    ),
                    selected = selectedProvider,
                    onSelect = { next ->
                        selectedProvider = next
                        val canSwitchNow = conn is ConnState.Connected && !isSavingAuth &&
                            (next == "google" || status?.hasGeminiKey == true || geminiApiKeyInput.isNotBlank())
                        if (canSwitchNow) {
                            scope.launch {
                                isSavingAuth = true
                                val res = repository.setAuth(
                                    next,
                                    geminiApiKeyInput.trim().ifBlank { null },
                                    if (next == "hybrid") capNumber else null,
                                )
                                if (res.isSuccess) auth = res
                                else repository.reportError(res.exceptionOrNull()?.message ?: "Failed to switch mode.")
                                isSavingAuth = false
                            }
                        }
                    },
                )

                if (selectedProvider == "google" || selectedProvider == "hybrid") {
                    val hasGoogleLogin = status?.email != null || status?.authMethod == "hybrid" ||
                        (status?.loggedIn == true && status.provider == "google")
                    if (hasGoogleLogin && !status.needsRelogin) {
                        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            SecondaryButton(
                                if (isRenewingAuth) "Renewing…" else "Renew login",
                                onClick = {
                                    scope.launch {
                                        isRenewingAuth = true
                                        val res = repository.renewAuth()
                                        if (res.isSuccess) auth = res
                                        else repository.reportError(res.exceptionOrNull()?.message ?: "Failed to renew login.")
                                        isRenewingAuth = false
                                    }
                                },
                                modifier = Modifier.weight(1f),
                                enabled = !isRenewingAuth && conn is ConnState.Connected,
                            )
                            SecondaryButton("Switch account", onLogin, modifier = Modifier.weight(1f))
                        }
                    } else {
                        PrimaryButton("Log in to Google subscription", onLogin, modifier = Modifier.fillMaxWidth(), enabled = conn is ConnState.Connected)
                    }
                    SwitchRow(
                        "Auto-renew Google login",
                        "Proactively refreshes your Google OAuth token before expiry and retries turns that hit a token expiry error.",
                        status?.autoRenew ?: true,
                    ) { next ->
                        if (conn !is ConnState.Connected || isSavingAuth) return@SwitchRow
                        scope.launch {
                            isSavingAuth = true
                            val res = repository.setAutoRenew(next)
                            if (res.isSuccess) auth = res
                            else repository.reportError(res.exceptionOrNull()?.message ?: "Failed to update auto-renewal.")
                            isSavingAuth = false
                        }
                    }
                    Text(
                        "Opens Google sign-in in your browser so AGY can authenticate your subscription.",
                        color = C.Faint, fontSize = 12.sp, lineHeight = 17.sp,
                    )
                }

                if (selectedProvider == "hybrid" || selectedProvider == "gemini") {
                    val keyLabel = if (status?.hasGeminiKey == true && geminiApiKeyInput.isBlank()) {
                        "Gemini API Key (${status.maskedGeminiKey ?: "saved"} on bridge)"
                    } else {
                        "Gemini API Key"
                    }
                    Field(keyLabel, geminiApiKeyInput, { geminiApiKeyInput = it }, secret = true)
                    if (selectedProvider == "hybrid") {
                        Field(
                            "Daily API cap in USD (optional, 0 = no cap)",
                            dailyApiLimitInput,
                            { dailyApiLimitInput = it.filter { ch -> ch.isDigit() || ch == '.' }.take(8) },
                            keyboard = KeyboardType.Decimal,
                        )
                    }
                    SecondaryButton(
                        when {
                            isSavingAuth -> "Saving…"
                            selectedProvider == "hybrid" -> "Save Hybrid settings"
                            else -> "Save Gemini API key"
                        },
                        {
                            scope.launch {
                                isSavingAuth = true
                                val res = repository.setAuth(
                                    selectedProvider,
                                    geminiApiKeyInput.trim().ifBlank { null },
                                    if (selectedProvider == "hybrid") capNumber else null,
                                )
                                if (res.isSuccess) auth = res
                                else repository.reportError(res.exceptionOrNull()?.message ?: "Failed to update authentication.")
                                isSavingAuth = false
                            }
                        },
                        modifier = Modifier.fillMaxWidth(),
                        enabled = !isSavingAuth && conn is ConnState.Connected &&
                            (geminiApiKeyInput.isNotBlank() || status?.hasGeminiKey == true),
                    )
                }

                Text(
                    when (selectedProvider) {
                        "hybrid" -> "Uses your Google subscription first ($0 marginal cost). When subscription quota is full, automatically spills over to Gemini 4 Hydrogen on the Gemini API and switches back once your subscription resets."
                        "gemini" -> "Tasks run against Google's Gemini API directly using your API key."
                        else -> "Uses your Google subscription only. Tasks pause when your plan's quota window is full."
                    },
                    color = C.Faint, fontSize = 12.sp, lineHeight = 17.sp,
                )
            }

            Section("Default agent mode") {
                Segmented(modeLabels, mode, { mode = it; settings.mode = it })
                Text(modeDescription(mode), color = if (mode == YOLO) C.Red else C.Muted, fontSize = 13.sp)
            }

            Section("Appearance") {
                val config = LocalConfiguration.current
                Segmented(themeLabels, theme, { theme = it; settings.theme = it; applyTheme(it, config) })
            }

            Section("Default model") {
                val modelOptions = remember(models, model) {
                    buildList {
                        add("" to "Default")
                        models.forEach { m ->
                            add(m.id to m.shortLabel.ifBlank { m.label.ifBlank { m.id } })
                        }
                        if (model.isNotBlank() && UsageText.findModel(model, models) == null) {
                            add(model to modelLabel(model, models))
                        }
                    }
                }
                Segmented(modelOptions, model, { picked ->
                    model = picked
                    settings.model = picked
                    val nextEfforts = effortsForModel(picked, models, efforts)
                    if (effort.isNotEmpty() && nextEfforts.none { it.id.equals(effort, ignoreCase = true) }) {
                        effort = ""
                        settings.effort = ""
                    }
                })
                Row(
                    Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        if (models.isEmpty()) "Connect to the bridge to load models."
                        else "${models.size} model${if (models.size == 1) "" else "s"} discovered from AGY.",
                        color = C.Muted,
                        fontSize = 12.sp,
                    )
                    if (conn is ConnState.Connected) {
                        Text(
                            if (refreshingModels) "Refreshing…" else "Refresh",
                            color = if (refreshingModels) C.Muted else C.ClayText,
                            fontSize = 12.5.sp,
                            fontWeight = FontWeight.Medium,
                            modifier = Modifier
                                .clip(RoundedCornerShape(8.dp))
                                .clickable(enabled = !refreshingModels, role = Role.Button) {
                                    scope.launch {
                                        refreshingModels = true
                                        repository.refreshModels()
                                        refreshingModels = false
                                    }
                                }
                                .padding(horizontal = 8.dp, vertical = 4.dp),
                        )
                    }
                }
            }

            Section("Default reasoning effort") {
                val availableEfforts = remember(model, models, efforts) { effortsForModel(model, models, efforts) }
                val catalogedModel = remember(model, models) { model.isNotBlank() && UsageText.findModel(model, models) != null }
                if (catalogedModel && availableEfforts.isEmpty()) {
                    Text(
                        "${modelLabel(model, models)} uses a fixed reasoning effort.",
                        color = C.Muted,
                        fontSize = 13.sp,
                    )
                } else {
                    val effortOptions = remember(availableEfforts, effort) {
                        buildList {
                            add("" to "Default")
                            availableEfforts.forEach { e -> add(e.id to effortLabel(e.id, availableEfforts)) }
                            if (effort.isNotBlank() && availableEfforts.none { it.id.equals(effort, ignoreCase = true) }) {
                                add(effort to effortLabel(effort, availableEfforts))
                            }
                        }
                    }
                    Segmented(effortOptions, effort, { effort = it; settings.effort = it })
                    val desc = effortDescription(effort)
                    if (desc.isNotBlank()) {
                        Text(desc, color = C.Muted, fontSize = 13.sp)
                    }
                }
            }

            Section("Keep phone awake while AGY works") {
                Segmented(
                    listOf("never" to "Never", "charging" to "Charging", "always" to "Always"), keepAwake,
                    { keepAwake = it; settings.keepAwake = it },
                )
                Text(
                    when (keepAwake) {
                        "always" -> "Tasks keep running with the screen off, even on battery. Long renders or encodes can use a lot of battery."
                        "never" -> "When the screen is off, Android pauses tasks until the phone wakes."
                        else -> "Tasks keep running with the screen off while the phone charges. On battery, Android pauses them until the phone wakes."
                    },
                    color = C.Muted, fontSize = 13.sp,
                )
            }

            SwitchRow(
                "Continue after usage limits reset",
                "When a task hits your plan's limit, AGY picks it up again once the limit resets. You can change this per task.",
                autoContinue,
            ) { autoContinue = it; settings.autoContinue = it }

            Row(
                Modifier
                    .fillMaxWidth()
                    .heightIn(min = 56.dp)
                    .clip(RoundedCornerShape(14.dp))
                    .background(C.Card)
                    .border(1.dp, C.Border, RoundedCornerShape(14.dp))
                    .clickable(role = Role.Switch) {
                        val on = !notify
                        if (on && Build.VERSION.SDK_INT >= 33) {
                            notificationPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
                        } else {
                            notify = on
                            settings.notify = on
                            if (on) BridgeService.start(context) else BridgeService.stop(context)
                        }
                    }
                    .padding(horizontal = 14.dp, vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Column(Modifier.weight(1f)) {
                    Text("Notify when AGY needs me", color = C.Text, fontSize = 15.sp, fontWeight = FontWeight.Medium)
                    Text("Keeps a connection open in the background. Approve or deny from the notification.", color = C.Muted, fontSize = 12.sp)
                }
                Switch(
                    checked = notify, onCheckedChange = null,
                    colors = SwitchDefaults.colors(checkedTrackColor = C.Clay, checkedThumbColor = C.OnClay),
                )
            }
        }
    }
}

@Composable
private fun BridgeCard(kind: BridgeKind, active: Boolean, starting: Boolean, onCopy: () -> Unit, onStart: () -> Unit) {
    Column(
        Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(14.dp))
            .background(C.Card)
            .border(1.dp, if (active) C.Clay else C.Border, RoundedCornerShape(14.dp))
            .padding(14.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                Text(kind.label, color = C.Text, fontSize = 15.sp, fontWeight = FontWeight.Medium)
                Text("Port ${kind.port}", color = C.Faint, fontSize = 12.sp, fontFamily = Mono)
            }
            if (active) Text("Connected", color = C.GreenPill, fontSize = 12.sp, fontWeight = FontWeight.Medium)
        }
        Text(kind.detail, color = C.Muted, fontSize = 13.sp, lineHeight = 18.sp)
        Row(verticalAlignment = Alignment.CenterVertically) {
            CodeBlock(kind.command, modifier = Modifier.weight(1f))
            IconBtn(R.drawable.ic_copy, "Copy ${kind.label} command", onCopy)
        }
        if (active) SecondaryButton("Pair again", onStart, modifier = Modifier.fillMaxWidth())
        else PrimaryButton(if (starting) "Starting…" else "Start ${kind.label} bridge", onStart, modifier = Modifier.fillMaxWidth(), enabled = !starting)
    }
}

@Composable
private fun SwitchRow(title: String, detail: String, checked: Boolean, onChange: (Boolean) -> Unit) {
    Row(
        Modifier
            .fillMaxWidth()
            .heightIn(min = 56.dp)
            .clip(RoundedCornerShape(14.dp))
            .background(C.Card)
            .border(1.dp, C.Border, RoundedCornerShape(14.dp))
            .clickable(role = Role.Switch) { onChange(!checked) }
            .padding(horizontal = 14.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(Modifier.weight(1f)) {
            Text(title, color = C.Text, fontSize = 15.sp, fontWeight = FontWeight.Medium)
            Text(detail, color = C.Muted, fontSize = 12.sp)
        }
        Switch(checked = checked, onCheckedChange = null, colors = SwitchDefaults.colors(checkedTrackColor = C.Clay, checkedThumbColor = C.OnClay))
    }
}

@Composable
private fun Section(title: String, content: @Composable () -> Unit) {
    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
        Text(title.uppercase(), color = C.Muted, fontSize = 12.sp, fontWeight = FontWeight.SemiBold, letterSpacing = 0.8.sp)
        content()
    }
}

@Composable
private fun ConnectionLine(state: ConnState) {
    val (text, color) = when (state) {
        is ConnState.Connected -> {
            val label = if (state.engine == "v2") {
                "Connected to ${state.host} · v2 ACP (${state.transport.uppercase()})"
            } else {
                "Connected to ${state.host}"
            }
            label to C.GreenPill
        }
        ConnState.Connecting -> "Connecting…" to C.Muted
        ConnState.Idle -> "Not connected" to C.Muted
        is ConnState.Failed -> state.message to C.Red
    }
    Text(text, color = color, fontSize = 13.sp)
}

@Composable
private fun Field(label: String, value: String, onChange: (String) -> Unit, keyboard: KeyboardType = KeyboardType.Text, secret: Boolean = false) {
    OutlinedTextField(
        value = value, onValueChange = onChange, label = { Text(label) }, singleLine = true,
        modifier = Modifier.fillMaxWidth(),
        keyboardOptions = KeyboardOptions(keyboardType = if (secret) KeyboardType.Password else keyboard, autoCorrectEnabled = false),
        visualTransformation = if (secret) PasswordVisualTransformation() else androidx.compose.ui.text.input.VisualTransformation.None,
        shape = RoundedCornerShape(12.dp),
        colors = OutlinedTextFieldDefaults.colors(focusedBorderColor = C.Clay, unfocusedBorderColor = C.Surface3, cursorColor = C.Clay, focusedLabelColor = C.ClayText),
    )
}

private fun copy(context: Context, text: String) {
    context.getSystemService(ClipboardManager::class.java).setPrimaryClip(ClipData.newPlainText("command", text))
}
