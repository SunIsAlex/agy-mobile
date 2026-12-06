package app.ccmobile.ui

import androidx.annotation.DrawableRes
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.ccmobile.R
import app.ccmobile.data.ConnState
import app.ccmobile.data.EffortOption
import app.ccmobile.data.ModelInfo
import app.ccmobile.data.SkillInfo
import app.ccmobile.data.UsageText
import java.util.Locale

@Composable
fun CcIcon(@DrawableRes res: Int, tint: Color = C.Text, size: Dp = 20.dp, contentDescription: String? = null) {
    Icon(painterResource(res), contentDescription, tint = tint, modifier = Modifier.size(size))
}

@Composable
fun IconBtn(@DrawableRes res: Int, label: String, onClick: () -> Unit, tint: Color = C.Text, enabled: Boolean = true) {
    IconButton(onClick = onClick, enabled = enabled, modifier = Modifier.size(48.dp)) {
        CcIcon(res, if (enabled) tint else C.Faint, contentDescription = label)
    }
}

@Composable
fun PrimaryButton(text: String, onClick: () -> Unit, modifier: Modifier = Modifier, enabled: Boolean = true) {
    Button(
        onClick = onClick, enabled = enabled, modifier = modifier.height(50.dp),
        shape = RoundedCornerShape(16.dp),
        colors = ButtonDefaults.buttonColors(containerColor = C.Clay, contentColor = C.OnClay, disabledContainerColor = C.Surface2),
    ) { Text(text, fontWeight = FontWeight.SemiBold, fontSize = 15.sp, maxLines = 1, overflow = TextOverflow.Ellipsis) }
}

@Composable
fun SecondaryButton(text: String, onClick: () -> Unit, modifier: Modifier = Modifier, enabled: Boolean = true) {
    OutlinedButton(
        onClick = onClick, enabled = enabled, modifier = modifier.height(50.dp),
        shape = RoundedCornerShape(16.dp), border = BorderStroke(1.dp, C.BorderStrong),
        colors = ButtonDefaults.outlinedButtonColors(contentColor = C.Text),
    ) { Text(text, fontWeight = FontWeight.Medium, fontSize = 15.sp, maxLines = 1, overflow = TextOverflow.Ellipsis) }
}

/** A small rounded chip button, as in the composer row. */
@Composable
fun Chip(
    text: String,
    onClick: () -> Unit,
    @DrawableRes icon: Int? = null,
    warn: Boolean = false,
    on: Boolean = false,
    maxWidth: Dp = Dp.Unspecified,
) {
    val fg = if (warn) C.Red else if (on) C.ClayText else C.TextSoft
    Row(
        Modifier
            .then(if (maxWidth != Dp.Unspecified) Modifier.widthIn(max = maxWidth) else Modifier)
            .height(36.dp)
            .clip(RoundedCornerShape(10.dp))
            .background(if (warn) C.DelBg else if (on) C.ClayBg else C.Surface2)
            .clickable(role = Role.Button, onClick = onClick)
            .padding(horizontal = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        icon?.let { CcIcon(it, fg, 14.dp) }
        Text(text, color = fg, fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
}

/** Modal picker for pinning or clearing an AGY skill (e.g. science-explainer-video). */
@Composable
fun SkillPickerDialog(
    skills: List<SkillInfo>,
    selected: String?,
    loading: Boolean = false,
    onSelect: (String) -> Unit,
    onDismiss: () -> Unit,
) {
    var query by remember { mutableStateOf("") }
    val needle = query.trim().lowercase()
    val filtered = remember(skills, needle) {
        if (needle.isEmpty()) skills
        else skills.filter {
            it.name.lowercase().contains(needle) || it.description.lowercase().contains(needle)
        }
    }
    val sections = remember(filtered) {
        listOf(
            "Workspace" to filtered.filter { it.scope == "workspace" },
            "Personal" to filtered.filter { it.scope == "global" },
            "Built-in" to filtered.filter { it.scope == "builtin" },
        ).filter { it.second.isNotEmpty() }
    }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = {
            Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text("Select Skill")
                Text(
                    "Pin a skill for this session (overrides auto-selection).",
                    color = C.Muted,
                    fontSize = 12.sp,
                    lineHeight = 16.sp,
                )
            }
        },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                if (skills.size > 4) {
                    OutlinedTextField(
                        value = query,
                        onValueChange = { query = it },
                        placeholder = { Text("Filter skills…") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
                Column(
                    Modifier
                        .fillMaxWidth()
                        .heightIn(max = 380.dp)
                        .verticalScroll(rememberScrollState()),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    val autoSelected = selected.isNullOrBlank()
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(10.dp))
                            .background(if (autoSelected) C.ClayBg else C.Surface2)
                            .border(1.dp, if (autoSelected) C.Clay else C.Border, RoundedCornerShape(10.dp))
                            .clickable(role = Role.Button) { onSelect("") }
                            .padding(horizontal = 12.dp, vertical = 10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                            Text(
                                "Auto (let AGY decide)",
                                color = if (autoSelected) C.ClayText else C.Text,
                                fontSize = 14.sp,
                                fontWeight = FontWeight.SemiBold,
                            )
                            Text(
                                "Do not force a specific skill.",
                                color = C.Muted,
                                fontSize = 12.sp,
                            )
                        }
                        if (autoSelected) CcIcon(R.drawable.ic_check, C.ClayText, 16.dp)
                    }
                    if (loading && skills.isEmpty()) {
                        Text("Loading skills…", color = C.Muted, fontSize = 13.sp, modifier = Modifier.padding(vertical = 8.dp))
                    } else if (sections.isEmpty()) {
                        Text(
                            if (needle.isNotEmpty()) "No matching skills." else "No skills found.",
                            color = C.Muted,
                            fontSize = 13.sp,
                            modifier = Modifier.padding(vertical = 8.dp),
                        )
                    } else {
                        sections.forEach { (heading, group) ->
                            Text(
                                heading,
                                color = C.Muted,
                                fontSize = 11.5.sp,
                                fontWeight = FontWeight.SemiBold,
                                modifier = Modifier.padding(top = 6.dp, bottom = 2.dp),
                            )
                            group.forEach { skill ->
                                val isSel = selected == skill.name
                                Row(
                                    Modifier
                                        .fillMaxWidth()
                                        .clip(RoundedCornerShape(10.dp))
                                        .background(if (isSel) C.ClayBg else C.Surface)
                                        .border(1.dp, if (isSel) C.Clay else C.Border, RoundedCornerShape(10.dp))
                                        .clickable(role = Role.Button) { onSelect(skill.name) }
                                        .padding(horizontal = 12.dp, vertical = 10.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                        Text(
                                            skill.name,
                                            color = if (isSel) C.ClayText else C.Text,
                                            fontSize = 14.sp,
                                            fontWeight = FontWeight.SemiBold,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                        if (skill.description.isNotBlank()) {
                                            Text(
                                                skill.description,
                                                color = C.Muted,
                                                fontSize = 12.sp,
                                                lineHeight = 16.sp,
                                                maxLines = 2,
                                                overflow = TextOverflow.Ellipsis,
                                            )
                                        }
                                    }
                                    if (isSel) CcIcon(R.drawable.ic_check, C.ClayText, 16.dp)
                                }
                            }
                        }
                    }
                }
            }
        },
        confirmButton = {},
        dismissButton = { TextButton(onClick = onDismiss) { Text("Close") } },
    )
}

/** Segmented control: mutually exclusive options, wrapping cleanly into rows when there are more than 4. */
@Composable
fun <T> Segmented(options: List<Pair<T, String>>, selected: T, onSelect: (T) -> Unit, modifier: Modifier = Modifier) {
    val rows = if (options.size > 4) options.chunked(4) else listOf(options)
    Column(
        modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(14.dp))
            .background(C.Surface)
            .padding(4.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        rows.forEach { row ->
            Row(
                Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                row.forEach { (value, label) ->
                    val on = value == selected
                    Box(
                        Modifier
                            .weight(1f)
                            .height(40.dp)
                            .clip(RoundedCornerShape(10.dp))
                            .background(if (on) C.Surface3 else Color.Transparent)
                            .padding(horizontal = 4.dp)
                            .semantics { this.selected = on }
                            .clickable(role = Role.Tab) { onSelect(value) },
                        contentAlignment = Alignment.Center,
                    ) {
                        Text(
                            label,
                            color = if (on) C.Text else C.Muted,
                            fontSize = 13.sp,
                            fontWeight = if (on) FontWeight.SemiBold else FontWeight.Normal,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
            }
        }
    }
}

data class StatusStyle(val label: String, val fg: Color, val bg: Color, val dot: Color)

fun statusStyle(status: String): StatusStyle = when (status) {
    "needs_approval" -> StatusStyle("Needs approval", C.ClayPill, C.ClayBg, C.Clay)
    "working" -> StatusStyle("Working", C.TextSoft, C.Surface2, C.TextSoft)
    "idle" -> StatusStyle("Ready to review", C.GreenPill, C.GreenBg, C.Green)
    "error" -> StatusStyle("Error", C.Red, C.DelBg, C.Red)
    "limited" -> StatusStyle("Usage limit", C.Amber, C.AmberBg, C.Amber)
    else -> StatusStyle("Stopped", C.Muted, C.Surface2, C.Faint)
}

@Composable
fun StatusPill(status: String) {
    val s = statusStyle(status)
    Row(
        Modifier
            .height(22.dp)
            .clip(CircleShape)
            .background(s.bg)
            .padding(horizontal = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Box(Modifier.size(7.dp).clip(CircleShape).background(s.dot))
        Text(s.label, color = s.fg, fontSize = 12.sp, fontWeight = FontWeight.Medium)
    }
}

@Composable
fun DeltaText(added: Int, removed: Int) {
    Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
        Text("+$added", color = C.Green, fontFamily = Mono, fontSize = 12.sp)
        Text("−$removed", color = C.Red, fontFamily = Mono, fontSize = 12.sp)
    }
}

/** Shown under headers when the bridge isn't connected. */
@Composable
fun ConnectionBanner(state: ConnState, onFix: () -> Unit) {
    val text = when (state) {
        is ConnState.Connected -> return
        ConnState.Idle -> "Not paired with a bridge yet."
        ConnState.Connecting -> "Connecting to the bridge…"
        is ConnState.Failed -> state.message
    }
    Row(
        Modifier
            .padding(horizontal = 16.dp, vertical = 4.dp)
            .fillMaxWidth()
            .clip(RoundedCornerShape(12.dp))
            .background(C.ClayBg)
            .clickable(role = Role.Button, onClick = onFix)
            .padding(horizontal = 14.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(text, color = C.ClayPill, fontSize = 13.sp, modifier = Modifier.weight(1f))
        Text("Settings", color = C.ClayText, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
    }
}

/** Horizontally scrollable monospace block. */
@Composable
fun CodeBlock(text: String, modifier: Modifier = Modifier, color: Color = C.TextSoft, padding: PaddingValues = PaddingValues(12.dp)) {
    Column(
        modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(10.dp))
            .background(C.Code)
            .horizontalScroll(rememberScrollState())
            .padding(padding),
    ) {
        Text(text, color = color, fontFamily = Mono, fontSize = 12.5.sp, lineHeight = 18.sp, softWrap = false)
    }
}

fun relativeTime(epochMs: Long, now: Long = System.currentTimeMillis()): String {
    val minutes = (now - epochMs) / 60_000
    return when {
        minutes < 1 -> "now"
        minutes < 60 -> "${minutes}m ago"
        minutes < 24 * 60 -> "${minutes / 60}h ago"
        minutes < 48 * 60 -> "yesterday"
        else -> "${minutes / (24 * 60)}d ago"
    }
}

const val YOLO = "bypassPermissions"
val modeLabels = listOf("fast" to "Fast", "plan" to "Planning", "default" to "Ask first", YOLO to "YOLO")

fun modeLabel(mode: String): String = when (mode) {
    "fast", "acceptEdits" -> "Fast"
    "plan" -> "Planning"
    "default" -> "Ask first"
    YOLO -> "YOLO"
    else -> modeLabels.firstOrNull { it.first == mode }?.second ?: mode
}

fun modeDescription(mode: String): String = when (mode) {
    "fast", "acceptEdits" -> "Fast mode: AGY executes edits directly without an upfront plan."
    "plan" -> "Planning mode: AGY analyzes and creates a plan before making changes."
    YOLO -> "YOLO mode: AGY runs commands and edits files without asking (--dangerously-skip-permissions)."
    else -> "AGY asks before editing files or running commands."
}
/**
 * Returns the effort levels available for [modelId] from [catalog].
 * Blank or uncataloged models use [globalEfforts]; cataloged fixed-effort models return an empty list.
 */
fun effortsForModel(
    modelId: String?,
    catalog: List<ModelInfo>,
    globalEfforts: List<EffortOption>,
): List<EffortOption> {
    val clean = modelId?.trim().orEmpty()
    if (clean.isEmpty()) return globalEfforts
    val entry = UsageText.findModel(clean, catalog)
    return entry?.efforts ?: globalEfforts
}

fun effortLabel(effort: String?, efforts: List<EffortOption> = emptyList()): String {
    val clean = effort?.trim().orEmpty()
    if (clean.isEmpty()) return "Default"
    efforts.firstOrNull { it.id.equals(clean, ignoreCase = true) }?.let {
        if (it.label.isNotBlank()) return it.label
    }
    val lower = clean.lowercase(Locale.US)
    if (lower == "xhigh") return "XHigh"
    return lower.split('-', '_')
        .filter { it.isNotEmpty() }
        .joinToString(" ") { part -> part.replaceFirstChar { it.uppercase(Locale.US) } }
}

fun effortDescription(effort: String): String = when (effort.lowercase(Locale.US)) {
    "none", "off" -> "Disables extended reasoning when supported."
    "minimal", "min" -> "Very brief reasoning for simple lookups."
    "low" -> "Quick answers with little thinking. Fastest, and lightest on your limits."
    "medium" -> "Balanced thinking. A good fit for routine tasks and edits."
    "high" -> "Deep thinking before acting, for complex bugs and architecture."
    "xhigh", "very-high", "extra-high" -> "Maximum extended reasoning before acting on the hardest tasks."
    "max" -> "Highest available reasoning effort for this model."
    "" -> "Uses the model's own default."
    else -> ""
}

fun modelLabel(model: String?, catalog: List<ModelInfo> = emptyList()): String {
    val clean = model?.trim().orEmpty()
    if (clean.isEmpty()) return "Default"
    UsageText.findModel(clean, catalog)?.let { entry ->
        return entry.shortLabel.ifBlank { entry.label.ifBlank { entry.id } }
    }
    val full = UsageText.modelName(clean, catalog)
    return when {
        full.startsWith("Gemini ") && full.length > "Gemini ".length -> full.removePrefix("Gemini ")
        full.startsWith("Claude ") && full.length > "Claude ".length -> full.removePrefix("Claude ")
        full.startsWith("Orchestrator ") -> "Orch " + full.removePrefix("Orchestrator ")
        else -> full
    }
}

