package app.ccmobile.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.ccmobile.R
import app.ccmobile.data.DirEntry
import app.ccmobile.data.DirListing
import kotlinx.coroutines.launch

/** In-app filesystem browser for choosing a working folder on the bridge machine. */
@Composable
fun FolderBrowserDialog(
    initialPath: String?,
    roots: List<String>,
    onListDir: suspend (path: String?, showHidden: Boolean) -> Result<DirListing>,
    onCreateFolder: (suspend (parent: String, name: String, git: Boolean) -> Result<String>)? = null,
    onSelect: (String) -> Unit,
    onDismiss: () -> Unit,
) {
    var currentPath by rememberSaveable { mutableStateOf(initialPath?.takeIf { it.isNotBlank() }) }
    var showHidden by rememberSaveable { mutableStateOf(false) }
    var listing by remember { mutableStateOf<DirListing?>(null) }
    var loading by remember { mutableStateOf(true) }
    var error by remember { mutableStateOf<String?>(null) }
    var newSubfolderOpen by rememberSaveable { mutableStateOf(false) }
    val scope = rememberCoroutineScope()

    suspend fun load(target: String?, hidden: Boolean, fallbackToDefault: Boolean = false) {
        loading = true
        error = null
        val result = onListDir(target, hidden)
        if (result.isSuccess) {
            val dir = result.getOrThrow()
            listing = dir
            currentPath = dir.path
            loading = false
        } else if (fallbackToDefault && target != null) {
            val fallback = onListDir(null, hidden)
            if (fallback.isSuccess) {
                val dir = fallback.getOrThrow()
                listing = dir
                currentPath = dir.path
            } else {
                error = fallback.exceptionOrNull()?.message ?: "Couldn't open folder."
            }
            loading = false
        } else {
            error = result.exceptionOrNull()?.message ?: "Couldn't open folder."
            loading = false
        }
    }

    LaunchedEffect(Unit) {
        load(currentPath, showHidden, fallbackToDefault = true)
    }

    fun navigate(target: String?, hidden: Boolean = showHidden) {
        scope.launch { load(target, hidden) }
    }

    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("Choose folder") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                val activeListing = listing
                val quickTargets = buildList {
                    val home = activeListing?.home
                    if (!home.isNullOrBlank()) add("~" to home)
                    val allRoots = (activeListing?.roots ?: emptyList()).ifEmpty { roots }
                    allRoots.forEach { r ->
                        if (r != home) {
                            val label = if (r == "/data/ccm/home") "Chroot home" else shortDisplayPath(r)
                            add(label to r)
                        }
                    }
                    val rootfs = activeListing?.chrootRootfs
                    if (!rootfs.isNullOrBlank() && allRoots.none { it == rootfs }) {
                        add("Chroot /" to rootfs)
                    }
                }
                Row(
                    Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    if (activeListing?.parent != null) {
                        Chip("Up", onClick = { navigate(activeListing.parent) }, icon = R.drawable.ic_back)
                    }
                    quickTargets.forEach { (label, target) ->
                        Chip(
                            label,
                            onClick = { navigate(target) },
                            icon = R.drawable.ic_folder,
                            on = activeListing?.path == target,
                        )
                    }
                    Chip(
                        if (showHidden) "Hidden: On" else "Hidden",
                        onClick = {
                            val next = !showHidden
                            showHidden = next
                            navigate(activeListing?.path ?: currentPath, next)
                        },
                        on = showHidden,
                    )
                    if (onCreateFolder != null && activeListing != null) {
                        Chip("+ Folder", onClick = { newSubfolderOpen = true })
                    }
                }

                Box(
                    Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(10.dp))
                        .background(C.Surface2)
                        .border(1.dp, C.Border, RoundedCornerShape(10.dp))
                        .padding(horizontal = 10.dp, vertical = 8.dp),
                ) {
                    Text(
                        shortDisplayPath(activeListing?.path ?: currentPath ?: "Loading…"),
                        color = C.Text,
                        fontFamily = Mono,
                        fontSize = 12.sp,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                }

                Box(
                    Modifier
                        .fillMaxWidth()
                        .heightIn(min = 220.dp, max = 360.dp)
                        .clip(RoundedCornerShape(12.dp))
                        .border(1.dp, C.Border, RoundedCornerShape(12.dp)),
                ) {
                    when {
                        loading && activeListing == null -> {
                            Box(Modifier.fillMaxWidth().padding(32.dp), contentAlignment = Alignment.Center) {
                                CircularProgressIndicator(Modifier.size(24.dp), color = C.Clay, strokeWidth = 2.dp)
                            }
                        }
                        error != null && activeListing == null -> {
                            Column(
                                Modifier.fillMaxWidth().padding(16.dp),
                                verticalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                Text(error!!, color = C.Red, fontSize = 13.sp)
                                TextButton(onClick = { navigate(null) }) { Text("Go to default root") }
                            }
                        }
                        activeListing != null -> {
                            Column {
                                if (error != null) {
                                    Text(
                                        error!!,
                                        color = C.Red,
                                        fontSize = 12.sp,
                                        modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
                                    )
                                    HorizontalDivider(color = C.Border)
                                }
                                if (activeListing.entries.isEmpty()) {
                                    Box(Modifier.fillMaxWidth().padding(28.dp), contentAlignment = Alignment.Center) {
                                        Text("Empty folder", color = C.Faint, fontSize = 13.sp)
                                    }
                                } else {
                                    LazyColumn(Modifier.fillMaxWidth()) {
                                        items(activeListing.entries, key = { it.path }) { entry ->
                                            BrowserEntryRow(
                                                entry = entry,
                                                enabled = !loading && entry.isDir,
                                                onClick = { if (entry.isDir) navigate(entry.path) },
                                            )
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        },
        confirmButton = {
            val chosen = listing?.path ?: currentPath
            TextButton(
                enabled = !chosen.isNullOrBlank(),
                onClick = { chosen?.let(onSelect) },
            ) { Text("Select this folder") }
        },
        dismissButton = { TextButton(onClick = onDismiss) { Text("Cancel") } },
    )

    val parentDir = listing?.path
    if (newSubfolderOpen && onCreateFolder != null && parentDir != null) {
        CreateSubfolderDialog(
            parentPath = parentDir,
            onCreate = { name, git -> onCreateFolder(parentDir, name, git) },
            onCreated = { created ->
                newSubfolderOpen = false
                navigate(created)
            },
            onDismiss = { newSubfolderOpen = false },
        )
    }
}

@Composable
private fun BrowserEntryRow(entry: DirEntry, enabled: Boolean, onClick: () -> Unit) {
    Row(
        Modifier
            .fillMaxWidth()
            .let { m -> if (enabled) m.clickable(role = Role.Button, onClick = onClick) else m }
            .padding(horizontal = 12.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        CcIcon(
            if (entry.isDir) R.drawable.ic_folder else R.drawable.ic_file,
            tint = when {
                !entry.isDir -> C.Faint
                entry.isGit -> C.Clay
                else -> C.Muted
            },
            size = 18.dp,
        )
        Text(
            entry.name,
            color = if (entry.isDir) C.Text else C.Faint,
            fontSize = 14.sp,
            fontWeight = if (entry.isDir) FontWeight.Medium else FontWeight.Normal,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f),
        )
        if (entry.isDir && entry.isGit) {
            Text("git", color = C.ClayText, fontFamily = Mono, fontSize = 11.sp)
        }
        if (entry.isDir) {
            CcIcon(R.drawable.ic_chevron_right, C.Faint, 16.dp)
        }
    }
}

@Composable
private fun CreateSubfolderDialog(
    parentPath: String,
    onCreate: suspend (name: String, git: Boolean) -> Result<String>,
    onCreated: (String) -> Unit,
    onDismiss: () -> Unit,
) {
    var name by rememberSaveable { mutableStateOf("") }
    var initGit by rememberSaveable { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var creating by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()

    fun submit() {
        if (name.isBlank() || creating) return
        creating = true
        error = null
        scope.launch {
            onCreate(name.trim(), initGit).onSuccess(onCreated).onFailure { error = it.message }
            creating = false
        }
    }

    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("New folder") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                OutlinedTextField(
                    value = name,
                    onValueChange = { name = it; error = null },
                    label = { Text("Name") },
                    placeholder = { Text("my-project") },
                    prefix = { Text(shortDisplayPath(parentPath).trimEnd('/') + "/", color = C.Muted, fontFamily = Mono) },
                    singleLine = true,
                    isError = error != null,
                    supportingText = {
                        Text(error ?: if (initGit) "Creates a new git repository." else "Creates a new folder.")
                    },
                    keyboardOptions = KeyboardOptions(autoCorrectEnabled = false, imeAction = ImeAction.Done),
                    keyboardActions = KeyboardActions(onDone = { submit() }),
                )
                Row(
                    Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(8.dp))
                        .clickable { initGit = !initGit }
                        .padding(vertical = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Checkbox(checked = initGit, onCheckedChange = { initGit = it })
                    Spacer(Modifier.size(4.dp))
                    Text("Initialize git repository", color = C.Text, fontSize = 14.sp)
                }
            }
        },
        confirmButton = {
            TextButton(enabled = name.isNotBlank() && !creating, onClick = ::submit) {
                Text(if (creating) "Creating…" else "Create")
            }
        },
        dismissButton = { TextButton(onClick = onDismiss) { Text("Cancel") } },
    )
}

private fun shortDisplayPath(path: String) = path.replace(Regex("^/data/data/com\\.termux/files/home"), "~")
