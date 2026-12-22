package app.ccmobile.ui

import androidx.compose.ui.platform.LocalContext

import android.net.Uri

import android.content.Intent

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TextField
import androidx.compose.material3.TextFieldDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.snapshots.SnapshotStateList
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import app.ccmobile.R
import app.ccmobile.data.VoiceInput
import app.ccmobile.data.ClaudeSession
import app.ccmobile.data.ConnState
import app.ccmobile.data.EffortOption
import app.ccmobile.data.ModelInfo
import app.ccmobile.data.PendingAttachment
import app.ccmobile.data.Repo
import app.ccmobile.data.Repository
import app.ccmobile.data.SessionSummary
import app.ccmobile.data.UsageText
import kotlinx.coroutines.launch

@Composable
fun TasksScreen(
    repository: Repository, onOpen: (String) -> Unit, onSearch: () -> Unit, onSettings: () -> Unit, onUsage: () -> Unit,
    onProcesses: () -> Unit, onTerminal: () -> Unit,
) {
    val sessions by repository.sessions.collectAsStateWithLifecycle()
    val repos by repository.repos.collectAsStateWithLifecycle()
    val conn by repository.client.state.collectAsStateWithLifecycle()
    val claudeSessions by repository.claudeSessions.collectAsStateWithLifecycle()
    val roots by repository.roots.collectAsStateWithLifecycle()
    val limits by repository.limits.collectAsStateWithLifecycle()
    val auth by repository.auth.collectAsStateWithLifecycle()
    val models by repository.models.collectAsStateWithLifecycle()
    val efforts by repository.efforts.collectAsStateWithLifecycle()
    val settings = repository.settings

    var repoPath by rememberSaveable { mutableStateOf(settings.lastRepo) }
    val selectedPath = repoPath.ifBlank { repos.firstOrNull()?.path.orEmpty() }.ifBlank { null }
    val repo = repos.firstOrNull { it.path == selectedPath }
    var prompt by remember { mutableStateOf(settings.draft("")) }
    var mode by rememberSaveable(settings.mode) { mutableStateOf(settings.mode) }
    var model by rememberSaveable(settings.model) { mutableStateOf(settings.model) }
    var effort by rememberSaveable(settings.effort) { mutableStateOf(settings.effort) }
    var swarm by rememberSaveable { mutableStateOf(false) }
    var skill by rememberSaveable { mutableStateOf("") }
    var skillPickerOpen by remember { mutableStateOf(false) }
    var skillsLoading by remember { mutableStateOf(false) }
    val skills by repository.skills.collectAsStateWithLifecycle()
    var tab by rememberSaveable { mutableIntStateOf(0) }
    var starting by remember { mutableStateOf(false) }
    var resuming by remember { mutableStateOf<String?>(null) }
    var newFolder by rememberSaveable { mutableStateOf(false) }
    var browseFolder by rememberSaveable { mutableStateOf(false) }
    val attachments = repository.draftAttachments("")
    val scope = rememberCoroutineScope()

    val active = sessions.filter { it.isOpen }
    val done = sessions.filterNot { it.isOpen }
    val shown = if (tab == 0) active else done

    LaunchedEffect(tab, conn is ConnState.Connected) {
        if (tab == 2 && conn is ConnState.Connected) repository.refreshClaudeSessions()
    }
    val cwd = selectedPath
    val canStart = (prompt.isNotBlank() || attachments.isNotEmpty()) && cwd != null && conn is ConnState.Connected && !starting

    fun openSkillPicker() {
        skillPickerOpen = true
        if (conn is ConnState.Connected) {
            scope.launch {
                skillsLoading = true
                runCatching { repository.loadSkills(cwd = selectedPath) }
                skillsLoading = false
            }
        }
    }

    fun start() {
        val target = cwd ?: return
        starting = true
        scope.launch {
            val sid = repository.start(
                target,
                prompt.trim(),
                mode,
                model.ifBlank { null },
                effort.ifBlank { null },
                attachments.toList(),
                swarm = swarm,
                skill = skill.ifBlank { null },
            )
            starting = false
            if (sid != null) {
                prompt = ""
                settings.setDraft("", "")
                attachments.clear()
                swarm = false
                skill = ""
                onOpen(sid)
            }
        }
    }

    fun resume(id: String) {
        if (resuming != null) return
        resuming = id
        scope.launch {
            val sid = repository.resume(id)
            resuming = null
            if (sid != null) onOpen(sid)
        }
    }

    Column(Modifier.fillMaxSize().background(C.Bg).safeDrawingPadding().imePadding()) {
        Row(Modifier.padding(start = 16.dp, end = 8.dp, top = 12.dp, bottom = 8.dp), verticalAlignment = Alignment.CenterVertically) {
            RepoPicker(
                repos = repos,
                selectedPath = selectedPath,
                selectedRepo = repo,
                onPick = {
                    repoPath = it.path
                    settings.lastRepo = it.path
                },
                onRefresh = repository::refreshRepos,
                onBrowseFolders = { browseFolder = true }.takeIf { conn is ConnState.Connected },
                onNewFolder = { newFolder = true }.takeIf { conn is ConnState.Connected && roots.isNotEmpty() },
                modifier = Modifier.weight(1f),
            )
            IconBtn(R.drawable.ic_search, "Search sessions", onSearch)
            // Tinted when the selected model's plan limit is nearly used, so it shows before a task stalls on it.
            val now = System.currentTimeMillis()
            val activeWindows = limits?.windows?.filter { it.resetsAt <= 0 || it.resetsAt > now }.orEmpty()
            val modelWin = UsageText.windowForModel(model.ifBlank { active.firstOrNull()?.model }, activeWindows)
            val peak = modelWin?.utilization ?: 0.0
            IconBtn(
                R.drawable.ic_gauge, if (peak >= 0.8) "Usage, ${UsageText.percent(peak)} of limit used" else "Usage", onUsage,
                tint = if (peak >= 1.0) C.Red else if (peak >= 0.8) C.Amber else C.Text,
            )
            IconBtn(R.drawable.ic_terminal, "Debian terminal", onTerminal)
            IconBtn(R.drawable.ic_list, "Processes", onProcesses)
            IconBtn(R.drawable.ic_settings, "Settings", onSettings)
        }
        ConnectionBanner(conn, onSettings)
        if (conn is ConnState.Connected && auth?.needsRelogin == true) {
            Row(
                Modifier
                    .fillMaxWidth()
                    .background(C.Surface2)
                    .clickable(onClick = onSettings)
                    .padding(horizontal = 16.dp, vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    "Google login expired — tap to sign in again",
                    color = C.Red,
                    fontSize = 13.sp,
                    fontWeight = FontWeight.Medium,
                    modifier = Modifier.weight(1f),
                )
                Text("Sign in", color = C.ClayText, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
            }
        }

        LazyColumn(Modifier.weight(1f)) {
            item {
                Column(Modifier.padding(start = 16.dp, end = 16.dp, top = 8.dp, bottom = 16.dp)) {
                    Text(
                        "What should we build?", fontFamily = Serif, fontSize = 30.sp, lineHeight = 35.sp,
                        color = C.Text, modifier = Modifier.padding(bottom = 12.dp),
                    )
                    Composer(
                        prompt = prompt, onPrompt = { prompt = it; settings.setDraft("", it) },
                        mode = mode, onMode = { mode = it },
                        model = model, onModel = { picked ->
                            model = picked
                            val nextEfforts = effortsForModel(picked, models, efforts)
                            if (effort.isNotEmpty() && nextEfforts.none { it.id.equals(effort, ignoreCase = true) }) {
                                effort = ""
                            }
                        },
                        effort = effort, onEffort = { effort = it },
                        models = models, efforts = efforts,
                        onRefreshModels = { if (conn is ConnState.Connected) scope.launch { repository.refreshModels() } },
                        swarm = swarm, onSwarm = { swarm = it },
                        skill = skill, onSkillPicker = ::openSkillPicker,
                        canStart = canStart, starting = starting, onStart = ::start,
                        attachments = attachments, onError = repository::reportError, voice = repository.voice,
                    )
                }
            }
            item {
                Row(Modifier.padding(horizontal = 16.dp)) {
                    TabLabel("Active · ${active.size}", tab == 0) { tab = 0 }
                    TabLabel("Finished · ${done.size}", tab == 1) { tab = 1 }
                    TabLabel("Resume", tab == 2) { tab = 2 }
                }
                HorizontalDivider(color = C.Surface2)
            }
            if (tab == 2) {
                val list = claudeSessions
                if (list.isNullOrEmpty()) {
                    item {
                        Text(
                            if (list == null) "Loading AGY sessions…"
                            else "No other AGY sessions on the bridge's machine. Sessions you start with agy in a terminal show up here.",
                            color = C.Faint, fontSize = 14.sp, modifier = Modifier.padding(24.dp),
                        )
                    }
                }
                items(list.orEmpty(), key = { it.id }) { s ->
                    ClaudeSessionRow(s, resuming = resuming == s.id, onClick = { resume(s.id) })
                }
                return@LazyColumn
            }
            if (shown.isEmpty()) {
                item {
                    Text(
                        if (tab == 0) "No tasks running. Describe one above." else "Finished tasks show up here.",
                        color = C.Faint, fontSize = 14.sp, modifier = Modifier.padding(24.dp),
                    )
                }
            }
            items(shown, key = { it.id }) { s ->
                TaskRow(s, settings.host, onClick = { onOpen(s.id) }, onArchive = { repository.archive(s.id) })
            }
        }
    }
    if (browseFolder) {
        FolderBrowserDialog(
            initialPath = selectedPath ?: roots.firstOrNull(),
            roots = roots,
            onListDir = repository::listDir,
            onCreateFolder = { parent, name, git ->
                repository.createFolder(name = name, parent = parent, git = git)
            },
            onSelect = { chosen ->
                repoPath = chosen
                settings.lastRepo = chosen
                browseFolder = false
            },
            onDismiss = { browseFolder = false },
        )
    }
    if (skillPickerOpen) {
        SkillPickerDialog(
            skills = skills,
            selected = skill.ifBlank { null },
            loading = skillsLoading,
            onSelect = { skill = it; skillPickerOpen = false },
            onDismiss = { skillPickerOpen = false },
        )
    }
    if (newFolder) {
        NewFolderDialog(
            roots = roots,
            onCreate = { root, name, git -> repository.createFolder(root = root, name = name, git = git) },
            onCreated = { repoPath = it; newFolder = false },
            onDismiss = { newFolder = false },
        )
    }
}

@Composable
private fun NewFolderDialog(
    roots: List<String>,
    onCreate: suspend (root: String, name: String, git: Boolean) -> Result<String>,
    onCreated: (String) -> Unit,
    onDismiss: () -> Unit,
) {
    var root by rememberSaveable { mutableStateOf(roots.first()) }
    var name by rememberSaveable { mutableStateOf("") }
    var initGit by rememberSaveable { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var creating by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    fun create() {
        if (name.isBlank() || creating) return
        creating = true
        error = null
        scope.launch {
            onCreate(root, name.trim(), initGit).onSuccess(onCreated).onFailure { error = it.message }
            creating = false
        }
    }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("New folder") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                if (roots.size > 1) {
                    var menu by remember { mutableStateOf(false) }
                    Box {
                        Chip(shortPath(root), onClick = { menu = true }, icon = R.drawable.ic_folder)
                        DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
                            roots.forEach { r ->
                                DropdownMenuItem(text = { Text(shortPath(r), fontFamily = Mono) }, onClick = { root = r; menu = false })
                            }
                        }
                    }
                }
                OutlinedTextField(
                    value = name, onValueChange = { name = it; error = null },
                    label = { Text("Name") }, placeholder = { Text("my-app") },
                    prefix = { Text(shortPath(root).trimEnd('/') + "/", color = C.Muted, fontFamily = Mono) },
                    singleLine = true, isError = error != null,
                    supportingText = {
                        Text(error ?: if (initGit) "Creates a new git repository." else "Creates a new working folder.")
                    },
                    keyboardOptions = KeyboardOptions(autoCorrectEnabled = false, imeAction = ImeAction.Done),
                    keyboardActions = KeyboardActions(onDone = { create() }),
                )
                Row(
                    Modifier.fillMaxWidth().clip(RoundedCornerShape(8.dp)).clickable { initGit = !initGit }.padding(vertical = 2.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Checkbox(checked = initGit, onCheckedChange = { initGit = it })
                    Spacer(Modifier.size(4.dp))
                    Text("Initialize git repository", color = C.Text, fontSize = 14.sp)
                }
            }
        },
        confirmButton = {
            TextButton(enabled = name.isNotBlank() && !creating, onClick = ::create) { Text(if (creating) "Creating…" else "Create") }
        },
        dismissButton = { TextButton(onClick = onDismiss) { Text("Cancel") } },
    )
}

private fun shortPath(path: String) = path.replace(Regex("^/data/data/com.termux/files/home"), "~")

@Composable
private fun Composer(
    prompt: String, onPrompt: (String) -> Unit,
    mode: String, onMode: (String) -> Unit,
    model: String, onModel: (String) -> Unit,
    effort: String, onEffort: (String) -> Unit,
    models: List<ModelInfo>, efforts: List<EffortOption>,
    onRefreshModels: () -> Unit,
    swarm: Boolean, onSwarm: (Boolean) -> Unit,
    skill: String, onSkillPicker: () -> Unit,
    canStart: Boolean, starting: Boolean, onStart: () -> Unit,
    attachments: SnapshotStateList<PendingAttachment>, onError: (String) -> Unit, voice: VoiceInput,
) {
    Column(
        Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(20.dp))
            .background(C.Surface)
            .border(1.dp, C.BorderStrong, RoundedCornerShape(20.dp))
            .padding(start = 4.dp, end = 10.dp, top = 4.dp, bottom = 10.dp),
    ) {
        TextField(
            value = prompt, onValueChange = onPrompt,
            placeholder = { Text("Describe a task, paste an error…", color = C.Faint) },
            minLines = 3, maxLines = 10,
            modifier = Modifier.fillMaxWidth().semantics { contentDescription = "Describe a task" },
            textStyle = androidx.compose.ui.text.TextStyle(fontSize = 16.sp, lineHeight = 23.sp, color = C.Text),
            colors = TextFieldDefaults.colors(
                focusedContainerColor = Color.Transparent, unfocusedContainerColor = Color.Transparent,
                focusedIndicatorColor = Color.Transparent, unfocusedIndicatorColor = Color.Transparent,
                cursorColor = C.Clay,
            ),
        )
        AttachmentChips(attachments, Modifier.padding(start = 10.dp, bottom = 8.dp))
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
          // The chips scroll sideways when they don't fit, so the start button always stays in view.
          Row(
            Modifier.weight(1f).horizontalScroll(rememberScrollState()),
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp),
          ) {
            AttachButton(attachments, onError)
            MicButton(voice, owner = "new-task", sid = null, text = prompt, onText = onPrompt, onError = onError, size = 36.dp)
            var modeMenu by remember { mutableStateOf(false) }
            Box {
                Chip(modeLabel(mode), onClick = { modeMenu = true }, icon = R.drawable.ic_shield, warn = mode == YOLO)
                DropdownMenu(expanded = modeMenu, onDismissRequest = { modeMenu = false }) {
                    modeLabels.forEach { (value, label) ->
                        DropdownMenuItem(
                            text = {
                                Column(Modifier.padding(vertical = 4.dp)) {
                                    Text(label, fontWeight = FontWeight.Medium, color = if (value == YOLO) C.Red else Color.Unspecified)
                                    Text(modeDescription(value), fontSize = 12.sp, lineHeight = 16.sp, color = C.Muted)
                                }
                            },
                            onClick = { onMode(value); modeMenu = false },
                        )
                    }
                }
            }
            var menu by remember { mutableStateOf(false) }
            val modelEfforts = remember(model, models, efforts) { effortsForModel(model, models, efforts) }
            Box {
                // One chip for model and effort keeps the composer row short: "4 Neon · XHigh".
                val modelText = modelLabel(model, models)
                val showEff = effort.isNotEmpty() && (modelEfforts.isNotEmpty() || model.isEmpty())
                Chip(if (!showEff) modelText else "$modelText · ${effortLabel(effort, modelEfforts)}", onClick = { menu = true })
                DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
                    MenuHeading("Model")
                    ModelItems(model, models, onRefresh = { menu = false; onRefreshModels() }) { onModel(it); menu = false }
                    if (modelEfforts.isNotEmpty() || effort.isNotEmpty()) {
                        HorizontalDivider(color = C.Border)
                        MenuHeading("Reasoning effort")
                        EffortItems(effort, modelEfforts) { onEffort(it); menu = false }
                    } else if (model.isNotEmpty() && models.isNotEmpty()) {
                        HorizontalDivider(color = C.Border)
                        Text(
                            "Fixed reasoning effort",
                            color = C.Muted,
                            fontSize = 12.sp,
                            modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
                        )
                    }
                }
            }
            Chip(
                skill.ifEmpty { "Skill" },
                onClick = onSkillPicker,
                on = skill.isNotEmpty(),
                icon = R.drawable.ic_file,
                maxWidth = 160.dp,
            )
            Chip("Swarm", onClick = { onSwarm(!swarm) }, on = swarm, icon = R.drawable.ic_swarm)
          }
            Box(
                Modifier
                    .size(44.dp)
                    .clip(RoundedCornerShape(14.dp))
                    .background(if (canStart) C.Clay else C.Surface2)
                    .clickable(enabled = canStart, role = Role.Button, onClick = onStart)
                    .semantics { contentDescription = "Start task" },
                contentAlignment = Alignment.Center,
            ) {
                if (starting) CircularProgressIndicator(Modifier.size(18.dp), color = C.OnClay, strokeWidth = 2.dp)
                else CcIcon(R.drawable.ic_send, if (canStart) C.OnClay else C.Faint)
            }
        }
    }
}

@Composable
private fun RepoPicker(
    repos: List<Repo>,
    selectedPath: String?,
    selectedRepo: Repo?,
    onPick: (Repo) -> Unit,
    onRefresh: () -> Unit,
    onBrowseFolders: (() -> Unit)?,
    onNewFolder: (() -> Unit)?,
    modifier: Modifier = Modifier,
) {
    var open by remember { mutableStateOf(false) }
    val displayTitle = selectedRepo?.name
        ?: selectedPath?.trimEnd('/')?.substringAfterLast('/')?.ifEmpty { selectedPath }
        ?: "Choose a folder"
    val displaySubtitle = selectedPath?.let { listOfNotNull(selectedRepo?.branch, shortPath(it)).joinToString(" · ") }
        ?: "Browse or pick a working folder"
    Box(modifier) {
        Row(
            Modifier
                .fillMaxWidth()
                .height(52.dp)
                .clip(RoundedCornerShape(14.dp))
                .background(C.Surface)
                .border(BorderStroke(1.dp, C.Surface3), RoundedCornerShape(14.dp))
                .clickable(role = Role.Button) { onRefresh(); open = true }
                .padding(horizontal = 12.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            CcIcon(R.drawable.ic_folder, C.Clay)
            Column(Modifier.weight(1f)) {
                Text(displayTitle, color = C.Text, fontSize = 15.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Text(
                    displaySubtitle,
                    color = C.Muted, fontSize = 12.sp, fontFamily = Mono, maxLines = 1, overflow = TextOverflow.Ellipsis,
                )
            }
            CcIcon(R.drawable.ic_chevron_down, C.Muted, 18.dp)
        }
        DropdownMenu(expanded = open, onDismissRequest = { open = false }) {
            if (onBrowseFolders != null) {
                DropdownMenuItem(
                    text = { Text("Browse folders…", color = C.Clay, fontWeight = FontWeight.Medium) },
                    leadingIcon = { CcIcon(R.drawable.ic_folder, C.Clay, 18.dp) },
                    onClick = { open = false; onBrowseFolders() },
                )
                HorizontalDivider(color = C.Surface2)
            }
            if (repos.isEmpty()) DropdownMenuItem(text = { Text("No git repositories found") }, onClick = { open = false })
            repos.forEach { r ->
                DropdownMenuItem(
                    text = {
                        Column {
                            Text(r.name, fontWeight = FontWeight.Medium)
                            r.branch?.let { Text(it, fontFamily = Mono, fontSize = 12.sp, color = C.Muted) }
                        }
                    },
                    onClick = { onPick(r); open = false },
                )
            }
            if (onNewFolder != null) {
                HorizontalDivider(color = C.Surface2)
                DropdownMenuItem(
                    text = { Text("New folder…", color = C.Clay, fontWeight = FontWeight.Medium) },
                    leadingIcon = { CcIcon(R.drawable.ic_folder, C.Clay, 18.dp) },
                    onClick = { open = false; onNewFolder() },
                )
            }
        }
    }
}

@Composable
private fun TabLabel(text: String, selected: Boolean, onClick: () -> Unit) {
    Column(
        Modifier
            .height(46.dp)
            .width(IntrinsicSize.Max)
            .semantics { this.selected = selected }
            .clickable(role = Role.Tab, onClick = onClick)
            .padding(horizontal = 12.dp),
        verticalArrangement = Arrangement.Bottom,
    ) {
        Text(
            text, color = if (selected) C.Text else C.Muted, fontSize = 14.sp,
            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
            modifier = Modifier.padding(bottom = 11.dp),
        )
        Box(Modifier.fillMaxWidth().height(2.dp).background(if (selected) C.Clay else Color.Transparent))
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun TaskRow(s: SessionSummary, host: String, onClick: () -> Unit, onArchive: () -> Unit) {
    var menu by remember { mutableStateOf(false) }
    Box {
        Column(
            Modifier
                .fillMaxWidth()
                .combinedClickable(onClick = onClick, onLongClick = { menu = true }, onLongClickLabel = "Task options")
                .padding(horizontal = 16.dp, vertical = 14.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                StatusPill(s.status)
                Text(relativeTime(s.updatedAt), color = C.Faint, fontSize = 12.sp)
                if (s.outputTokens > 0) {
                    Text("· ${UsageText.compact(s.outputTokens)} out", color = C.Faint, fontSize = 12.sp, fontFamily = Mono)
                }
                if (s.billing == "api") {
                    Text("· API", color = C.ClayText, fontSize = 11.5.sp, fontFamily = Mono, fontWeight = FontWeight.Medium)
                }
                s.swarm?.takeIf { it.members.isNotEmpty() }?.let { sw ->
                    val label = if (sw.working > 0) "· Swarm ${sw.working} working" else "· Swarm (${sw.members.size})"
                    Text(label, color = if (sw.working > 0) C.ClayText else C.Muted, fontSize = 11.5.sp, fontFamily = Mono, fontWeight = FontWeight.Medium)
                }
                s.steps.takeIf { it.isNotEmpty() }?.let { st ->
                    val c = app.ccmobile.data.StepsText.counts(st)
                    Text(
                        "· ${app.ccmobile.data.StepsText.summaryLine(st)}",
                        color = if (c.failed > 0) C.Red else if (c.allFinished) C.GreenPill else C.ClayText,
                        fontSize = 11.5.sp, fontFamily = Mono, fontWeight = FontWeight.Medium,
                    )
                }
                Spacer(Modifier.weight(1f))
                s.ports.forEach { PortChip(it, host) }
            }
            Text(s.title, color = C.Text, fontSize = 15.sp, fontWeight = FontWeight.Medium, lineHeight = 20.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
            Text(
                listOf(s.repoName, s.lastActivity).filter { it.isNotBlank() }.joinToString(" · "),
                color = C.Muted, fontSize = 12.sp, fontFamily = Mono, maxLines = 1, overflow = TextOverflow.Ellipsis,
            )
        }
        HorizontalDivider(Modifier.align(Alignment.BottomCenter).padding(horizontal = 16.dp), color = C.Divider)
        DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
            DropdownMenuItem(text = { Text("Open") }, onClick = { menu = false; onClick() })
            DropdownMenuItem(text = { Text("Archive (stops it and deletes the bridge's copy)") }, onClick = { menu = false; onArchive() })
        }
    }
}

@Composable
private fun ClaudeSessionRow(s: ClaudeSession, resuming: Boolean, onClick: () -> Unit) {
    Box {
        Row(
            Modifier
                .fillMaxWidth()
                .clickable(role = Role.Button, onClickLabel = "Resume", onClick = onClick)
                .padding(horizontal = 16.dp, vertical = 14.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(
                    listOf(s.repoName, relativeTime(s.updatedAt)).joinToString(" · "),
                    color = C.Faint, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis,
                )
                Text(s.title, color = C.Text, fontSize = 15.sp, fontWeight = FontWeight.Medium, lineHeight = 20.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
                if (s.lastPrompt.isNotBlank() && s.lastPrompt != s.title) {
                    Text(s.lastPrompt, color = C.Muted, fontSize = 12.sp, fontFamily = Mono, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            }
            if (resuming) CircularProgressIndicator(Modifier.size(18.dp), color = C.Clay, strokeWidth = 2.dp)
            else CcIcon(R.drawable.ic_chevron_right, C.Muted, 18.dp)
        }
        HorizontalDivider(Modifier.align(Alignment.BottomCenter).padding(horizontal = 16.dp), color = C.Divider)
    }
}

@Composable
fun MenuHeading(text: String) {
    Text(
        text.uppercase(), color = C.Muted, fontSize = 11.sp, fontWeight = FontWeight.SemiBold, letterSpacing = 0.8.sp,
        modifier = Modifier.padding(start = 12.dp, end = 12.dp, top = 8.dp, bottom = 4.dp),
    )
}

/** Models as menu items; [selected] is ticked. */
@Composable
fun ModelItems(
    selected: String,
    models: List<ModelInfo>,
    onRefresh: (() -> Unit)? = null,
    onSelect: (String) -> Unit,
) {
    val entries = buildList {
        add("" to "Default model")
        models.forEach { m ->
            add(m.id to m.shortLabel.ifBlank { m.label.ifBlank { m.id } })
        }
        if (selected.isNotBlank() && UsageText.findModel(selected, models) == null) {
            add(selected to modelLabel(selected, models))
        }
    }
    entries.forEach { (value, label) ->
        val isSelected = if (value.isEmpty()) selected.isEmpty()
        else value == selected || (value == UsageText.findModel(selected, models)?.id)
        DropdownMenuItem(
            text = { Text(label, fontWeight = FontWeight.Medium) },
            onClick = { onSelect(value) },
            trailingIcon = { if (isSelected) CcIcon(R.drawable.ic_check, C.ClayText, 16.dp) },
        )
    }
    if (models.isEmpty()) {
        Text(
            "Connect to load available models",
            color = C.Muted,
            fontSize = 12.sp,
            modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
        )
    }
    if (onRefresh != null) {
        DropdownMenuItem(
            text = { Text("Refresh models", color = C.ClayText, fontSize = 13.sp, fontWeight = FontWeight.Medium) },
            onClick = onRefresh,
        )
    }
}

/** Effort levels as menu items, with what each one means; [selected] is ticked. */
@Composable
fun EffortItems(
    selected: String,
    efforts: List<EffortOption>,
    onSelect: (String) -> Unit,
) {
    val entries = buildList {
        add(EffortOption("", "Default"))
        addAll(efforts)
        if (selected.isNotBlank() && efforts.none { it.id.equals(selected, ignoreCase = true) }) {
            add(EffortOption(selected, effortLabel(selected, efforts)))
        }
    }
    entries.forEach { eff ->
        val desc = effortDescription(eff.id)
        DropdownMenuItem(
            text = {
                Column(Modifier.padding(vertical = 4.dp)) {
                    Text(eff.label.ifBlank { effortLabel(eff.id) }, fontWeight = FontWeight.Medium)
                    if (desc.isNotBlank()) {
                        Text(desc, fontSize = 12.sp, lineHeight = 16.sp, color = C.Muted)
                    }
                }
            },
            onClick = { onSelect(eff.id) },
            trailingIcon = { if (eff.id.equals(selected, ignoreCase = true) || (eff.id.isEmpty() && selected.isEmpty())) CcIcon(R.drawable.ic_check, C.ClayText, 16.dp) },
        )
    }
}

/** A port the task listens on; opens it in the browser, on the bridge's host. */
@Composable
private fun PortChip(port: Int, host: String) {
    val context = LocalContext.current
    Text(
        ":$port", color = C.GreenPill, fontSize = 12.sp, fontFamily = Mono, fontWeight = FontWeight.Medium,
        modifier = Modifier
            .clip(RoundedCornerShape(6.dp))
            .background(C.GreenBg)
            .clickable(role = Role.Button, onClickLabel = "Open in browser") {
                runCatching { context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse("http://$host:$port"))) }
            }
            .semantics { contentDescription = "Listening on port $port" }
            .padding(horizontal = 6.dp, vertical = 2.dp),
    )
}
