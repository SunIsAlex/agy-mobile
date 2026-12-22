package app.ccmobile.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Text
import androidx.compose.material3.TextField
import androidx.compose.material3.TextFieldDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import app.ccmobile.R
import app.ccmobile.data.AssistantItem
import app.ccmobile.data.ConnState
import app.ccmobile.data.Item
import app.ccmobile.data.NoteItem
import app.ccmobile.data.Repository
import app.ccmobile.data.SearchSessionHit
import app.ccmobile.data.SearchSnippet
import app.ccmobile.data.SessionSummary
import app.ccmobile.data.ToolItem
import app.ccmobile.data.UserItem
import kotlinx.coroutines.delay
import java.util.Locale

object SessionSearchHelper {
    fun tokenize(query: String): List<String> =
        query.trim().lowercase(Locale.US).split(Regex("\\s+")).filter { it.isNotEmpty() }.distinct().take(8)

    fun localFilter(
        sessions: List<SessionSummary>,
        query: String,
        scope: String = "all",
    ): List<SearchSessionHit> {
        val terms = tokenize(query)
        if (terms.isEmpty()) return emptyList()
        return sessions
            .asSequence()
            .filter { s ->
                when (scope) {
                    "active" -> s.isOpen
                    "finished" -> !s.isOpen
                    else -> true
                }
            }
            .mapNotNull { s ->
                val titleLow = s.title.lowercase(Locale.US)
                val meta = "${s.title} ${s.repoName} ${s.cwd} ${s.model.orEmpty()} ${s.lastActivity}".lowercase(Locale.US)
                if (!terms.all { meta.contains(it) }) return@mapNotNull null
                val titleMatched = terms.any { titleLow.contains(it) }
                SearchSessionHit(
                    sid = s.id,
                    title = s.title,
                    cwd = s.cwd,
                    repoName = s.repoName,
                    status = s.status,
                    updatedAt = s.updatedAt,
                    model = s.model,
                    titleMatched = titleMatched,
                    matchCount = if (titleMatched) 1 else 0,
                    matches = emptyList(),
                )
            }
            .sortedByDescending { it.updatedAt }
            .toList()
    }

    fun itemSearchableText(item: Item): String = when (item) {
        is UserItem -> item.text
        is AssistantItem -> item.text
        is ToolItem -> listOf(item.name, item.summary, item.output.orEmpty()).filter { it.isNotBlank() }.joinToString("\n")
        is NoteItem -> item.text
        else -> ""
    }

    fun findMatchingItemIndices(items: List<Item>, query: String): List<Int> {
        val terms = tokenize(query)
        if (terms.isEmpty() || items.isEmpty()) return emptyList()
        val exact = mutableListOf<Int>()
        val partial = mutableListOf<Int>()
        items.forEachIndexed { idx, item ->
            val text = itemSearchableText(item).lowercase(Locale.US)
            if (text.isEmpty()) return@forEachIndexed
            if (terms.all { text.contains(it) }) exact.add(idx)
            else if (terms.any { text.contains(it) }) partial.add(idx)
        }
        return if (exact.isNotEmpty()) exact else partial
    }

    fun bestInitialMatchPosition(items: List<Item>, matchingIndices: List<Int>, focusSnippet: String?): Int {
        if (matchingIndices.isEmpty()) return -1
        val needle = focusSnippet
            ?.trim()
            ?.removePrefix("…")
            ?.removeSuffix("…")
            ?.replace(Regex("\\s+"), " ")
            ?.trim()
            ?.lowercase(Locale.US)
            ?.take(60)
            ?.takeIf { it.length >= 6 }
        if (needle != null) {
            val hitPos = matchingIndices.indexOfFirst { idx ->
                val flat = itemSearchableText(items[idx]).replace(Regex("\\s+"), " ").lowercase(Locale.US)
                flat.contains(needle)
            }
            if (hitPos >= 0) return hitPos
        }
        return matchingIndices.lastIndex
    }

    fun highlightText(text: String, query: String, highlightColor: Color, highlightBg: Color): AnnotatedString {
        val terms = tokenize(query).sortedByDescending { it.length }
        if (terms.isEmpty() || text.isEmpty()) return AnnotatedString(text)
        val lower = text.lowercase(Locale.US)
        val ranges = mutableListOf<IntRange>()
        for (term in terms) {
            var pos = 0
            while (pos < lower.length) {
                val found = lower.indexOf(term, pos)
                if (found < 0) break
                ranges.add(found until (found + term.length))
                pos = found + term.length
            }
        }
        if (ranges.isEmpty()) return AnnotatedString(text)
        ranges.sortBy { it.first }
        val merged = mutableListOf<IntRange>()
        for (r in ranges) {
            val prev = merged.lastOrNull()
            if (prev != null && r.first <= prev.last + 1) {
                merged[merged.lastIndex] = prev.first..maxOf(prev.last, r.last)
            } else {
                merged.add(r)
            }
        }
        return buildAnnotatedString {
            append(text)
            for (r in merged) {
                addStyle(
                    SpanStyle(color = highlightColor, fontWeight = FontWeight.SemiBold, background = highlightBg),
                    start = r.first,
                    end = (r.last + 1).coerceAtMost(text.length),
                )
            }
        }
    }
}

@Composable
fun SearchScreen(
    repository: Repository,
    onBack: () -> Unit,
    onOpen: (sid: String, query: String?, snippet: String?) -> Unit,
) {
    val sessions by repository.sessions.collectAsStateWithLifecycle()
    val conn by repository.client.state.collectAsStateWithLifecycle()
    val keyboard = LocalSoftwareKeyboardController.current
    val focusRequester = remember { FocusRequester() }

    var query by rememberSaveable { mutableStateOf("") }
    var scope by rememberSaveable { mutableStateOf("all") } // "all", "active", "finished"
    var remoteResults by remember { mutableStateOf<List<SearchSessionHit>?>(null) }
    var searching by remember { mutableStateOf(false) }
    var searchNote by remember { mutableStateOf<String?>(null) }

    LaunchedEffect(Unit) {
        if (query.isEmpty()) {
            runCatching { focusRequester.requestFocus() }
        }
    }

    val localHits = remember(sessions, query, scope) {
        SessionSearchHelper.localFilter(sessions, query, scope)
    }

    LaunchedEffect(query, scope, conn is ConnState.Connected) {
        val clean = query.trim()
        if (clean.isEmpty()) {
            remoteResults = null
            searching = false
            searchNote = null
            return@LaunchedEffect
        }
        if (conn !is ConnState.Connected) {
            remoteResults = null
            searching = false
            searchNote = "Offline · searching session titles & repos only"
            return@LaunchedEffect
        }
        searching = true
        searchNote = null
        delay(220)
        val res = repository.searchSessions(clean, scope = scope, limit = 40)
        searching = false
        res.onSuccess { list ->
            remoteResults = list
            searchNote = null
        }.onFailure { err ->
            remoteResults = null
            searchNote = if (err.message?.contains("Unknown op", ignoreCase = true) == true) {
                "Restart bridge for full-transcript search · showing title matches"
            } else {
                "Showing title matches (${err.message ?: "bridge unavailable"})"
            }
        }
    }

    val displayedHits = remoteResults ?: localHits
    val recentSessions = remember(sessions, scope) {
        sessions.filter {
            when (scope) {
                "active" -> it.isOpen
                "finished" -> !it.isOpen
                else -> true
            }
        }.take(20)
    }

    Column(Modifier.fillMaxSize().background(C.Bg).safeDrawingPadding().imePadding()) {
        Row(
            Modifier
                .fillMaxWidth()
                .padding(start = 4.dp, end = 8.dp, top = 8.dp, bottom = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            IconBtn(R.drawable.ic_back, "Back", onBack)
            TextField(
                value = query,
                onValueChange = { query = it },
                placeholder = { Text("Search sessions & messages…", color = C.Faint, fontSize = 15.sp) },
                singleLine = true,
                modifier = Modifier.weight(1f).focusRequester(focusRequester),
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
                keyboardActions = KeyboardActions(onSearch = { keyboard?.hide() }),
                colors = TextFieldDefaults.colors(
                    focusedContainerColor = Color.Transparent,
                    unfocusedContainerColor = Color.Transparent,
                    focusedIndicatorColor = Color.Transparent,
                    unfocusedIndicatorColor = Color.Transparent,
                    cursorColor = C.Clay,
                    focusedTextColor = C.Text,
                    unfocusedTextColor = C.Text,
                ),
            )
            if (searching) {
                CircularProgressIndicator(
                    Modifier.padding(horizontal = 10.dp).size(18.dp),
                    color = C.Clay,
                    strokeWidth = 2.dp,
                )
            } else if (query.isNotEmpty()) {
                IconBtn(R.drawable.ic_x, "Clear search", onClick = { query = "" })
            }
        }
        HorizontalDivider(color = C.Surface2)

        Row(
            Modifier
                .fillMaxWidth()
                .padding(horizontal = 16.dp, vertical = 10.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            ScopeChip("All", scope == "all") { scope = "all" }
            ScopeChip("Active", scope == "active") { scope = "active" }
            ScopeChip("Finished", scope == "finished") { scope = "finished" }
            Spacer(Modifier.weight(1f))
            if (query.isNotBlank() && !searching) {
                val count = displayedHits.size
                Text(
                    "$count ${if (count == 1) "session" else "sessions"}",
                    color = C.Faint,
                    fontSize = 12.sp,
                    fontFamily = Mono,
                )
            }
        }

        if (!searchNote.isNullOrBlank()) {
            Text(
                searchNote!!,
                color = C.Muted,
                fontSize = 12.sp,
                modifier = Modifier.padding(horizontal = 16.dp, vertical = 2.dp),
            )
        }

        LazyColumn(Modifier.weight(1f).fillMaxWidth()) {
            if (query.isBlank()) {
                item {
                    Text(
                        "Search titles, messages, commands, and repos across ${sessions.size} ${if (sessions.size == 1) "session" else "sessions"}.",
                        color = C.Muted,
                        fontSize = 13.sp,
                        modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp),
                    )
                }
                if (recentSessions.isNotEmpty()) {
                    item {
                        Text(
                            "RECENT",
                            color = C.Faint,
                            fontSize = 11.sp,
                            fontWeight = FontWeight.SemiBold,
                            letterSpacing = 0.8.sp,
                            modifier = Modifier.padding(start = 16.dp, end = 16.dp, top = 8.dp, bottom = 4.dp),
                        )
                    }
                    items(recentSessions, key = { it.id }) { s ->
                        RecentSessionRow(s) {
                            keyboard?.hide()
                            onOpen(s.id, null, null)
                        }
                    }
                }
            } else if (displayedHits.isEmpty() && !searching) {
                item {
                    Text(
                        "No sessions matched \"${query.trim()}\".",
                        color = C.Faint,
                        fontSize = 14.sp,
                        modifier = Modifier.padding(24.dp),
                    )
                }
            } else {
                items(displayedHits, key = { it.sid }) { hit ->
                    SearchHitCard(
                        hit = hit,
                        query = query,
                        onOpenSession = { snippet ->
                            keyboard?.hide()
                            onOpen(hit.sid, query.trim(), snippet)
                        },
                    )
                }
            }
        }
    }
}

@Composable
private fun ScopeChip(label: String, selected: Boolean, onClick: () -> Unit) {
    Text(
        label,
        color = if (selected) C.ClayText else C.Muted,
        fontSize = 12.5.sp,
        fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
        modifier = Modifier
            .clip(RoundedCornerShape(999.dp))
            .background(if (selected) C.Clay.copy(alpha = 0.14f) else C.Surface2)
            .border(1.dp, if (selected) C.Clay.copy(alpha = 0.45f) else Color.Transparent, RoundedCornerShape(999.dp))
            .clickable(role = Role.Tab, onClick = onClick)
            .padding(horizontal = 12.dp, vertical = 5.dp),
    )
}

@Composable
private fun RecentSessionRow(s: SessionSummary, onClick: () -> Unit) {
    Box {
        Column(
            Modifier
                .fillMaxWidth()
                .clickable(onClick = onClick)
                .padding(horizontal = 16.dp, vertical = 12.dp),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                StatusPill(s.status)
                Text(relativeTime(s.updatedAt), color = C.Faint, fontSize = 12.sp)
                Text("· ${s.repoName}", color = C.Muted, fontSize = 12.sp, fontFamily = Mono, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
            Text(s.title, color = C.Text, fontSize = 14.5.sp, fontWeight = FontWeight.Medium, maxLines = 2, overflow = TextOverflow.Ellipsis)
        }
        HorizontalDivider(Modifier.align(Alignment.BottomCenter).padding(horizontal = 16.dp), color = C.Divider)
    }
}

@Composable
private fun SearchHitCard(
    hit: SearchSessionHit,
    query: String,
    onOpenSession: (snippet: String?) -> Unit,
) {
    val highlightBg = C.Clay.copy(alpha = 0.16f)
    Box {
        Column(
            Modifier
                .fillMaxWidth()
                .clickable { onOpenSession(hit.matches.firstOrNull()?.snippet) }
                .padding(horizontal = 16.dp, vertical = 14.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                StatusPill(hit.status)
                Text(relativeTime(hit.updatedAt), color = C.Faint, fontSize = 12.sp)
                if (hit.displayRepo.isNotBlank()) {
                    Text(
                        "· ${hit.displayRepo}",
                        color = C.Muted,
                        fontSize = 12.sp,
                        fontFamily = Mono,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f, fill = false),
                    )
                }
                Spacer(Modifier.weight(1f))
                if (hit.matchCount > 0) {
                    Text(
                        "${hit.matchCount} ${if (hit.matchCount == 1) "match" else "matches"}",
                        color = C.ClayText,
                        fontSize = 11.5.sp,
                        fontFamily = Mono,
                        fontWeight = FontWeight.Medium,
                    )
                }
            }
            Text(
                SessionSearchHelper.highlightText(hit.title.ifBlank { "Untitled session" }, query, C.ClayText, highlightBg),
                color = C.Text,
                fontSize = 15.sp,
                fontWeight = FontWeight.Medium,
                lineHeight = 20.sp,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
            hit.matches.forEach { m ->
                SnippetRow(m, query, highlightBg) { onOpenSession(m.snippet) }
            }
        }
        HorizontalDivider(Modifier.align(Alignment.BottomCenter).padding(horizontal = 16.dp), color = C.Divider)
    }
}

@Composable
private fun SnippetRow(
    snippet: SearchSnippet,
    query: String,
    highlightBg: Color,
    onClick: () -> Unit,
) {
    val (roleLabel, roleColor) = when (snippet.role) {
        "user" -> "You" to C.ClayText
        "assistant" -> "AGY" to C.GreenPill
        "tool" -> "Tool" to C.Muted
        else -> "Note" to C.Amber
    }
    Row(
        Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(10.dp))
            .background(C.Card)
            .border(1.dp, C.Border, RoundedCornerShape(10.dp))
            .clickable(onClick = onClick)
            .padding(horizontal = 10.dp, vertical = 8.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalAlignment = Alignment.Top,
    ) {
        Text(
            roleLabel,
            color = roleColor,
            fontSize = 11.sp,
            fontFamily = Mono,
            fontWeight = FontWeight.SemiBold,
            modifier = Modifier.padding(top = 1.dp),
        )
        Text(
            SessionSearchHelper.highlightText(snippet.snippet, query, C.ClayText, highlightBg),
            color = C.TextSoft,
            fontSize = 13.sp,
            lineHeight = 18.sp,
            maxLines = 3,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f),
        )
    }
}
