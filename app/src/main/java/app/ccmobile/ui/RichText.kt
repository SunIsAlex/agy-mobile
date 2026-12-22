package app.ccmobile.ui

import android.content.ClipData
import android.content.ClipboardManager
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.InlineTextContent
import androidx.compose.foundation.text.appendInlineContent
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.IconButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.ccmobile.R
import com.hrm.latex.renderer.Latex
import com.hrm.latex.renderer.measure.LatexMeasurerState
import com.hrm.latex.renderer.measure.rememberLatexMeasurer
import com.hrm.latex.renderer.model.LatexConfig
import com.hrm.latex.renderer.model.LatexTheme
import kotlinx.coroutines.delay

internal enum class TableAlign { Start, Center, End }
internal sealed interface Block
internal data class Prose(val text: String) : Block
internal data class Fence(val code: String) : Block
internal data class Heading(val text: String) : Block
internal data class LatexBlock(val formula: String) : Block
internal data class TableBlock(
    val headers: List<String>,
    val alignments: List<TableAlign>,
    val rows: List<List<String>>,
) : Block

/** Just enough Markdown for replies: fenced code, math formulas, tables, headings, `code`, **bold**, *italic*, and [links](url). */
@Composable
fun RichText(text: String, modifier: Modifier = Modifier, color: Color = Color_Body) {
    val blocks = remember(text) { parseBlocks(text) }
    val isDark = C.palette.dark
    val latexConfig = remember(isDark, color) {
        LatexConfig(
            fontSize = 15.sp,
            theme = if (isDark) LatexTheme.dark(color, Color.Transparent) else LatexTheme.light(color, Color.Transparent),
        )
    }
    val headingLatexConfig = remember(isDark) {
        LatexConfig(
            fontSize = 16.sp,
            theme = if (isDark) LatexTheme.dark(C.Text, Color.Transparent) else LatexTheme.light(C.Text, Color.Transparent),
        )
    }
    val tableLatexConfig = remember(isDark, color) {
        LatexConfig(
            fontSize = 13.5.sp,
            theme = if (isDark) LatexTheme.dark(color, Color.Transparent) else LatexTheme.light(color, Color.Transparent),
        )
    }
    val measurer = rememberLatexMeasurer(latexConfig)
    val headingMeasurer = rememberLatexMeasurer(headingLatexConfig)
    val tableMeasurer = rememberLatexMeasurer(tableLatexConfig)

    SelectionContainer(modifier) {
        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            for (block in blocks) when (block) {
                is Fence -> CodeBlock(block.code)
                is LatexBlock -> LatexMathBlock(block.formula)
                is TableBlock -> MarkdownTable(block, color, tableMeasurer, tableLatexConfig)
                is Heading -> {
                    val (annotated, inlineMap) = remember(block.text, headingLatexConfig) {
                        val map = mutableMapOf<String, InlineTextContent>()
                        val str = inlineText(block.text, headingMeasurer, headingLatexConfig, map)
                        str to map
                    }
                    Text(
                        text = annotated,
                        inlineContent = inlineMap,
                        color = C.Text,
                        fontSize = 16.sp,
                        fontWeight = FontWeight.SemiBold,
                    )
                }
                is Prose -> {
                    val (annotated, inlineMap) = remember(block.text, latexConfig) {
                        val map = mutableMapOf<String, InlineTextContent>()
                        val str = inlineText(block.text, measurer, latexConfig, map)
                        str to map
                    }
                    Text(
                        text = annotated,
                        inlineContent = inlineMap,
                        color = color,
                        fontSize = 15.sp,
                        lineHeight = 22.sp,
                    )
                }
            }
        }
    }
}

private class TableMetrics(
    var colWidths: IntArray = IntArray(0),
    var rowHeights: IntArray = IntArray(0),
)

@Composable
private fun MarkdownTable(
    table: TableBlock,
    bodyColor: Color,
    measurer: LatexMeasurerState,
    latexConfig: LatexConfig,
) {
    val colCount = table.headers.size
    if (colCount == 0) return
    val allRows = remember(table) { listOf(table.headers) + table.rows }
    val rowCount = allRows.size

    val headerBg = C.Surface
    val altRowBg = C.Surface.copy(alpha = if (C.palette.dark) 0.35f else 0.45f)
    val gridColor = C.Border
    val headerBorderColor = C.BorderStrong
    val density = LocalDensity.current

    BoxWithConstraints(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(10.dp))
            .background(C.Card)
            .border(1.dp, C.Border, RoundedCornerShape(10.dp)),
    ) {
        val minTableWidthPx = with(density) { maxWidth.roundToPx() }
        val minColWidthPx = with(density) { 64.dp.roundToPx() }
        val maxColWidthPx = with(density) { 260.dp.roundToPx() }
        val strokePx = with(density) { 1.dp.toPx() }
        val metrics = remember(table, minTableWidthPx) { TableMetrics() }

        Box(modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState())) {
            Layout(
                content = {
                    allRows.forEachIndexed { r, row ->
                        val isHeader = r == 0
                        for (c in 0 until colCount) {
                            val cellText = row.getOrElse(c) { "" }
                            val align = table.alignments.getOrElse(c) { TableAlign.Start }
                            val textAlign = when (align) {
                                TableAlign.Start -> TextAlign.Start
                                TableAlign.Center -> TextAlign.Center
                                TableAlign.End -> TextAlign.End
                            }
                            val boxAlign = when (align) {
                                TableAlign.Start -> Alignment.CenterStart
                                TableAlign.Center -> Alignment.Center
                                TableAlign.End -> Alignment.CenterEnd
                            }
                            val (annotated, inlineMap) = remember(cellText, latexConfig) {
                                val map = mutableMapOf<String, InlineTextContent>()
                                val str = inlineText(cellText, measurer, latexConfig, map)
                                str to map
                            }
                            Box(
                                modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
                                contentAlignment = boxAlign,
                            ) {
                                Text(
                                    text = annotated,
                                    inlineContent = inlineMap,
                                    color = if (isHeader) C.Text else bodyColor,
                                    fontSize = 13.5.sp,
                                    lineHeight = 19.sp,
                                    fontWeight = if (isHeader) FontWeight.SemiBold else FontWeight.Normal,
                                    textAlign = textAlign,
                                )
                            }
                        }
                    }
                },
                modifier = Modifier.drawBehind {
                    val colW = metrics.colWidths
                    val rowH = metrics.rowHeights
                    if (colW.isEmpty() || rowH.isEmpty()) return@drawBehind
                    var y = 0f
                    for (r in rowH.indices) {
                        val h = rowH[r].toFloat()
                        if (r == 0) {
                            drawRect(color = headerBg, topLeft = Offset(0f, y), size = Size(size.width, h))
                        } else if (r % 2 == 0) {
                            drawRect(color = altRowBg, topLeft = Offset(0f, y), size = Size(size.width, h))
                        }
                        y += h
                        if (r < rowH.lastIndex) {
                            drawLine(
                                color = if (r == 0) headerBorderColor else gridColor,
                                start = Offset(0f, y),
                                end = Offset(size.width, y),
                                strokeWidth = strokePx,
                            )
                        }
                    }
                    var x = 0f
                    for (c in 0 until colW.lastIndex) {
                        x += colW[c].toFloat()
                        drawLine(
                            color = gridColor,
                            start = Offset(x, 0f),
                            end = Offset(x, size.height),
                            strokeWidth = strokePx,
                        )
                    }
                },
            ) { measurables, _ ->
                val colWidths = IntArray(colCount) { minColWidthPx }
                for (r in 0 until rowCount) {
                    for (c in 0 until colCount) {
                        val idx = r * colCount + c
                        if (idx < measurables.size) {
                            val intrinsic = measurables[idx].maxIntrinsicWidth(Constraints.Infinity)
                            colWidths[c] = maxOf(colWidths[c], intrinsic.coerceIn(minColWidthPx, maxColWidthPx))
                        }
                    }
                }
                val naturalTotal = colWidths.sum()
                if (naturalTotal in 1 until minTableWidthPx) {
                    val extra = minTableWidthPx - naturalTotal
                    var distributed = 0
                    for (c in 0 until colCount) {
                        val share = if (c == colCount - 1) extra - distributed else (extra.toLong() * colWidths[c] / naturalTotal).toInt()
                        colWidths[c] += share
                        distributed += share
                    }
                }

                val placeables = Array(rowCount) { r ->
                    Array(colCount) { c ->
                        val idx = r * colCount + c
                        measurables[idx].measure(
                            Constraints(minWidth = colWidths[c], maxWidth = colWidths[c], minHeight = 0, maxHeight = Constraints.Infinity),
                        )
                    }
                }
                val rowHeights = IntArray(rowCount) { r ->
                    placeables[r].maxOfOrNull { it.height } ?: 0
                }
                metrics.colWidths = colWidths
                metrics.rowHeights = rowHeights

                val totalWidth = colWidths.sum()
                val totalHeight = rowHeights.sum()
                layout(totalWidth, totalHeight) {
                    var y = 0
                    for (r in 0 until rowCount) {
                        var x = 0
                        val rh = rowHeights[r]
                        for (c in 0 until colCount) {
                            val p = placeables[r][c]
                            val yOffset = (rh - p.height) / 2
                            p.placeRelative(x, y + yOffset)
                            x += colWidths[c]
                        }
                        y += rh
                    }
                }
            }
        }
    }
}

@Composable
fun LatexMathBlock(formula: String, modifier: Modifier = Modifier) {
    val context = LocalContext.current
    var copied by remember { mutableStateOf(false) }
    LaunchedEffect(copied) {
        if (copied) {
            delay(1500)
            copied = false
        }
    }
    val config = remember(C.palette.dark) {
        LatexConfig(
            fontSize = 16.5.sp,
            theme = if (C.palette.dark) LatexTheme.dark(C.Text, Color.Transparent) else LatexTheme.light(C.Text, Color.Transparent),
        )
    }

    Box(
        modifier = modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(10.dp))
            .background(C.Code)
            .border(1.dp, C.Border, RoundedCornerShape(10.dp))
            .padding(12.dp),
    ) {
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .horizontalScroll(rememberScrollState())
                .padding(end = 36.dp),
            contentAlignment = Alignment.Center,
        ) {
            Latex(
                latex = formula,
                config = config,
                isDarkTheme = C.palette.dark,
            )
        }
        IconButton(
            onClick = {
                val clipboard = context.getSystemService(ClipboardManager::class.java)
                clipboard?.setPrimaryClip(ClipData.newPlainText("latex", formula))
                copied = true
            },
            modifier = Modifier
                .size(32.dp)
                .align(Alignment.TopEnd),
        ) {
            CcIcon(
                if (copied) R.drawable.ic_check else R.drawable.ic_copy,
                tint = if (copied) C.Green else C.Faint,
                size = 16.dp,
                contentDescription = if (copied) "Copied" else "Copy LaTeX",
            )
        }
    }
}

// A getter, not a value: it must follow the theme when it changes.
private val Color_Body get() = C.Text.copy(alpha = 0.92f)
// Translucent tint so Android's BackgroundColorSpan doesn't paint over Compose's selection highlight.
private val Color_InlineCodeBg get() = C.Text.copy(alpha = if (C.palette.dark) 0.11f else 0.08f)

private val TABLE_SEP_CELL_RE = Regex("^:?-{1,}:?$")

/** Splits a GFM Markdown table row into trimmed cells, preserving escaped pipes (`\|`) and pipes inside inline code. */
internal fun splitTableRow(line: String): List<String> {
    var s = line.trim()
    if (s.startsWith("|")) s = s.substring(1)
    if (s.endsWith("|")) {
        var backslashes = 0
        var idx = s.length - 2
        while (idx >= 0 && s[idx] == '\\') { backslashes++; idx-- }
        if (backslashes % 2 == 0) s = s.substring(0, s.length - 1)
    }
    val cells = mutableListOf<String>()
    val cur = StringBuilder()
    var i = 0
    var codeFenceLen = 0
    while (i < s.length) {
        val ch = s[i]
        if (ch == '\\' && i + 1 < s.length && s[i + 1] == '|') {
            cur.append('|')
            i += 2
            continue
        }
        if (ch == '`') {
            var run = 0
            while (i + run < s.length && s[i + run] == '`') run++
            if (codeFenceLen == 0) codeFenceLen = run
            else if (run == codeFenceLen) codeFenceLen = 0
            repeat(run) { cur.append('`') }
            i += run
            continue
        }
        if (ch == '|' && codeFenceLen == 0) {
            cells.add(cur.toString().trim())
            cur.clear()
            i++
            continue
        }
        cur.append(ch)
        i++
    }
    cells.add(cur.toString().trim())
    return cells
}

/** Parses a GFM table delimiter row (e.g. `| :--- | :---: | ---: |`), or returns null if [line] is not one. */
internal fun parseTableSeparator(line: String): List<TableAlign>? {
    if (!line.contains('|')) return null
    val cells = splitTableRow(line)
    if (cells.isEmpty()) return null
    val aligns = ArrayList<TableAlign>(cells.size)
    for (cell in cells) {
        if (!TABLE_SEP_CELL_RE.matches(cell)) return null
        val left = cell.startsWith(":")
        val right = cell.endsWith(":")
        aligns.add(
            when {
                left && right -> TableAlign.Center
                right -> TableAlign.End
                else -> TableAlign.Start
            },
        )
    }
    return aligns
}

internal fun parseBlocks(text: String): List<Block> {
    val blocks = mutableListOf<Block>()
    val prose = StringBuilder()

    fun flushProse() {
        val p = prose.toString().trim('\n')
        prose.clear()
        if (p.isBlank()) return

        val codeRanges = mutableListOf<IntRange>()
        val codeRegex = Regex("""(?<!`)``+([^\n]+?)``+(?!`)|(?<!`)`([^`\n]+)`(?!`)""")
        for (m in codeRegex.findAll(p)) {
            codeRanges.add(m.range)
        }

        val displayMathRegex = Regex("""(?s)(?<!\\)\$\$(.+?)(?<!\\)\$\$|(?<!\\)\\\[(.+?)(?<!\\)\\\]""")
        var last = 0
        for (m in displayMathRegex.findAll(p)) {
            if (codeRanges.any { it.first <= m.range.first && m.range.last <= it.last }) {
                continue
            }
            val before = p.substring(last, m.range.first).trim()
            if (before.isNotBlank()) blocks.add(Prose(before))
            val formula = (m.groupValues[1].ifEmpty { m.groupValues[2] }).trim()
            if (formula.isNotEmpty()) blocks.add(LatexBlock(formula))
            last = m.range.last + 1
        }
        val after = p.substring(last).trim()
        if (after.isNotBlank()) blocks.add(Prose(after))
    }

    val lines = text.lines()
    var i = 0
    while (i < lines.size) {
        val line = lines[i]
        val trimmed = line.trim()
        when {
            line.trimStart().startsWith("```") -> {
                flushProse()
                val lang = line.trimStart().removePrefix("```").trim().lowercase()
                val isLatex = lang == "latex" || lang == "math" || lang == "tex"
                val code = StringBuilder()
                i++
                while (i < lines.size && !lines[i].trimStart().startsWith("```")) code.appendLine(lines[i++])
                val content = code.toString().trimEnd()
                if (isLatex) {
                    blocks.add(LatexBlock(content.trim()))
                } else {
                    blocks.add(Fence(content))
                }
            }
            trimmed.startsWith("$$") -> {
                flushProse()
                if (trimmed.length > 4 && trimmed.endsWith("$$")) {
                    val formula = trimmed.removePrefix("$$").removeSuffix("$$").trim()
                    if (formula.isNotEmpty()) blocks.add(LatexBlock(formula))
                } else {
                    val math = StringBuilder()
                    val rest = trimmed.removePrefix("$$").trim()
                    if (rest.isNotEmpty()) math.appendLine(rest)
                    i++
                    while (i < lines.size && !lines[i].trim().contains("$$")) {
                        math.appendLine(lines[i++])
                    }
                    if (i < lines.size) {
                        val beforeEnd = lines[i].substringBefore("$$").trim()
                        if (beforeEnd.isNotEmpty()) math.appendLine(beforeEnd)
                    }
                    val formula = math.toString().trim()
                    if (formula.isNotEmpty()) blocks.add(LatexBlock(formula))
                }
            }
            trimmed.startsWith("\\[") -> {
                flushProse()
                if (trimmed.length > 4 && trimmed.endsWith("\\]")) {
                    val formula = trimmed.removePrefix("\\[").removeSuffix("\\]").trim()
                    if (formula.isNotEmpty()) blocks.add(LatexBlock(formula))
                } else {
                    val math = StringBuilder()
                    val rest = trimmed.removePrefix("\\[").trim()
                    if (rest.isNotEmpty()) math.appendLine(rest)
                    i++
                    while (i < lines.size && !lines[i].trim().contains("\\]")) {
                        math.appendLine(lines[i++])
                    }
                    if (i < lines.size) {
                        val beforeEnd = lines[i].substringBefore("\\]").trim()
                        if (beforeEnd.isNotEmpty()) math.appendLine(beforeEnd)
                    }
                    val formula = math.toString().trim()
                    if (formula.isNotEmpty()) blocks.add(LatexBlock(formula))
                }
            }
            line.startsWith("#") -> {
                flushProse()
                blocks.add(Heading(line.trimStart('#').trim()))
            }
            line.isBlank() -> flushProse()
            line.contains('|') && i + 1 < lines.size && parseTableSeparator(lines[i + 1])?.let { sep ->
                val headers = splitTableRow(line)
                if (headers.isNotEmpty() && headers.size == sep.size) {
                    flushProse()
                    val colCount = headers.size
                    val rows = mutableListOf<List<String>>()
                    i += 2
                    while (i < lines.size) {
                        val rowLine = lines[i]
                        val rowTrim = rowLine.trim()
                        if (rowLine.isBlank() ||
                            !rowLine.contains('|') ||
                            rowTrim.startsWith("```") ||
                            rowTrim.startsWith("$$") ||
                            rowTrim.startsWith("\\[") ||
                            rowLine.startsWith("#")
                        ) {
                            break
                        }
                        val rawCells = splitTableRow(rowLine)
                        val normalized = List(colCount) { idx -> rawCells.getOrElse(idx) { "" } }
                        rows.add(normalized)
                        i++
                    }
                    blocks.add(TableBlock(headers, sep, rows))
                    i-- // outer loop increments i
                    true
                } else {
                    false
                }
            } == true -> {}
            else -> prose.appendLine(line.replace(Regex("^(\\s*)[-*] "), "$1• "))
        }
        i++
    }
    flushProse()
    return blocks
}

internal fun inlineText(
    text: String,
    measurer: LatexMeasurerState? = null,
    config: LatexConfig? = null,
    inlineMap: MutableMap<String, InlineTextContent>? = null,
): AnnotatedString = buildAnnotatedString {
    val codeStyle = SpanStyle(fontFamily = Mono, background = Color_InlineCodeBg, color = C.ClayPill, fontSize = 13.5.sp)
    val mathStyle = SpanStyle(fontStyle = FontStyle.Italic)
    val pattern = Regex(
        "\\[([^\\[\\]\\n]+)]\\(([^)\\s]+)\\)" + // 1: linkLabel, 2: linkUrl
            "|(?<!`)``+([^\\n]+?)``+(?!`)" +        // 3: multiCode
            "|(?<!`)`([^`\\n]+)`(?!`)" +            // 4: singleCode
            "|\\*\\*([^\\n]+?)\\*\\*" +              // 5: bold
            "|(?<!\\\\)\\\\\\((.+?)\\\\\\)" +         // 6: latexParens \( ... \)
            "|(?<![\\\$])\\$(?!\\s)([^$\\n]+?)(?<![\\s\\\\])\\$(?!\\d)" + // 7: latexDollar $ ... $
            "|(?<!\\*)\\*([^\\s*](?:[^\\n*]*?[^\\s*])?)\\*(?!\\*)", // 8: italic
    )
    var last = 0
    var inlineIndex = 0
    for (m in pattern.findAll(text)) {
        append(text.substring(last, m.range.first))
        val linkLabel = m.groupValues[1]
        val linkUrl = m.groupValues[2]
        val multiCode = m.groupValues[3]
        val singleCode = m.groupValues[4]
        val bold = m.groupValues[5]
        val latexParens = m.groupValues[6]
        val latexDollar = m.groupValues[7]
        val italic = m.groupValues[8]
        when {
            linkLabel.isNotEmpty() -> {
                val trimmedLabel = linkLabel.trim()
                val isBackticked = trimmedLabel.startsWith("`") && trimmedLabel.endsWith("`") && trimmedLabel.length >= 2
                val cleanLabel = if (isBackticked) trimmedLabel.trim('`').trim() else linkLabel
                when {
                    linkUrl.startsWith("http://") || linkUrl.startsWith("https://") || linkUrl.startsWith("mailto:") -> {
                        pushLink(LinkAnnotation.Url(linkUrl))
                        pushStyle(
                            SpanStyle(
                                color = if (isBackticked) C.ClayPill else C.ClayText,
                                background = if (isBackticked) Color_InlineCodeBg else Color.Unspecified,
                                fontFamily = if (isBackticked) Mono else null,
                                fontSize = if (isBackticked) 13.5.sp else TextUnit.Unspecified,
                                textDecoration = TextDecoration.Underline,
                            ),
                        )
                        append(cleanLabel)
                        pop()
                        pop()
                    }
                    isBackticked || linkUrl.startsWith("file:") || linkUrl.startsWith("/") || linkUrl.startsWith("#") -> {
                        pushStyle(codeStyle)
                        append(cleanLabel)
                        pop()
                    }
                    else -> {
                        pushStyle(SpanStyle(color = C.ClayText, fontWeight = FontWeight.Medium))
                        append(inlineText(cleanLabel, measurer, config, inlineMap))
                        pop()
                    }
                }
            }
            multiCode.isNotEmpty() -> {
                val cleaned = if (multiCode.length >= 2 && multiCode.startsWith(" ") && multiCode.endsWith(" ")) {
                    multiCode.substring(1, multiCode.length - 1)
                } else {
                    multiCode
                }
                pushStyle(codeStyle)
                append(cleaned)
                pop()
            }
            singleCode.isNotEmpty() -> {
                pushStyle(codeStyle)
                append(singleCode)
                pop()
            }
            bold.isNotEmpty() -> {
                pushStyle(SpanStyle(fontWeight = FontWeight.SemiBold))
                append(inlineText(bold, measurer, config, inlineMap))
                pop()
            }
            latexParens.isNotEmpty() || latexDollar.isNotEmpty() -> {
                val formula = latexParens.ifEmpty { latexDollar }.trim()
                if (formula.isNotEmpty()) {
                    var rendered = false
                    if (measurer != null && config != null && inlineMap != null) {
                        try {
                            val inline = measurer.inlineContent(formula, config)
                            if (inline != null) {
                                val id = "math_${inlineIndex++}_${formula.hashCode()}"
                                inlineMap[id] = inline
                                appendInlineContent(id, formula)
                                rendered = true
                            }
                        } catch (_: Throwable) {
                            // On measuring/parsing exception, fall back to styled text
                        }
                    }
                    if (!rendered) {
                        pushStyle(mathStyle)
                        append(formula)
                        pop()
                    }
                }
            }
            italic.isNotEmpty() -> {
                pushStyle(SpanStyle(fontStyle = FontStyle.Italic))
                append(inlineText(italic, measurer, config, inlineMap))
                pop()
            }
        }
        last = m.range.last + 1
    }
    append(text.substring(last))
}

internal fun inline(text: String): AnnotatedString = inlineText(text, null, null, null)
