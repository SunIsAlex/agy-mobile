package app.ccmobile.ui

import android.content.res.Configuration
import androidx.compose.foundation.text.selection.LocalTextSelectionColors
import androidx.compose.foundation.text.selection.TextSelectionColors
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontFamily

/** Every color the UI uses, so light and dark are two values of one shape. */
data class Palette(
    val dark: Boolean,
    val bg: Color, val surface: Color, val surface2: Color, val surface3: Color, val card: Color, val code: Color,
    val border: Color, val borderStrong: Color, val divider: Color,
    val text: Color, val textSoft: Color, val muted: Color, val faint: Color,
    val clay: Color, val onClay: Color, val clayText: Color, val clayBg: Color, val clayPill: Color,
    val permBg: Color, val permBorder: Color,
    val green: Color, val greenBg: Color, val greenPill: Color, val red: Color, val amber: Color, val amberBg: Color,
    val addBg: Color, val addText: Color, val addMark: Color, val delBg: Color, val delText: Color, val delMark: Color,
    val hunkBg: Color, val contextMark: Color,
)

/** Google Antigravity Desktop dark palette: deep cool charcoal ground (#121317), elevated #18191D surfaces, Antigravity blue accent. */
val DarkPalette = Palette(
    dark = true,
    bg = Color(0xFF121317), surface = Color(0xFF18191D), surface2 = Color(0xFF212329), surface3 = Color(0xFF2D3038),
    card = Color(0xFF16171B), code = Color(0xFF0D0E11),
    border = Color(0xFF262830), borderStrong = Color(0xFF3A3E4A), divider = Color(0xFF20222A),
    text = Color(0xFFF0F2F7), textSoft = Color(0xFFD2D6DF), muted = Color(0xFF969CA8), faint = Color(0xFF707684),
    clay = Color(0xFF4C8DF6), onClay = Color(0xFF0C121E), clayText = Color(0xFF8AB4F8), clayBg = Color(0xFF1C2B45), clayPill = Color(0xFFA8C7FA),
    permBg = Color(0xFF171C27), permBorder = Color(0xFF2E446E),
    green = Color(0xFF6DD58C), greenBg = Color(0xFF152A1D), greenPill = Color(0xFF9DE6B1),
    red = Color(0xFFF28B82), amber = Color(0xFFFDD663), amberBg = Color(0xFF2E2614),
    addBg = Color(0xFF142A1B), addText = Color(0xFFC4EED0), addMark = Color(0xFF6DD58C),
    delBg = Color(0xFF321A1B), delText = Color(0xFFF9DEDC), delMark = Color(0xFFF28B82),
    hunkBg = Color(0xFF171920), contextMark = Color(0xFF687080),
)

/**
 * Google Antigravity Desktop light palette: cool white canvas (#F8F9FC), crisp #FFFFFF cards,
 * #121317 midnight ink, and Google Antigravity blue accents.
 */
val LightPalette = Palette(
    dark = false,
    bg = Color(0xFFF8F9FC), surface = Color(0xFFF0F2F7), surface2 = Color(0xFFE1E6EC), surface3 = Color(0xFFCDD4DC),
    card = Color(0xFFFFFFFF), code = Color(0xFFF1F4F8),
    border = Color(0xFFE1E6EC), borderStrong = Color(0xFFBDC5D0), divider = Color(0xFFE6EAF0),
    text = Color(0xFF121317), textSoft = Color(0xFF2E3036), muted = Color(0xFF45474D), faint = Color(0xFF6A707C),
    clay = Color(0xFF1A73E8), onClay = Color(0xFFFFFFFF), clayText = Color(0xFF1A73E8), clayBg = Color(0xFFE8F0FE), clayPill = Color(0xFF174EA6),
    permBg = Color(0xFFF3F7FE), permBorder = Color(0xFFBFD4FA),
    green = Color(0xFF188038), greenBg = Color(0xFFE6F4EA), greenPill = Color(0xFF137333),
    red = Color(0xFFC5221F), amber = Color(0xFFB06000), amberBg = Color(0xFFFEF7E0),
    addBg = Color(0xFFE6F4EA), addText = Color(0xFF0D652D), addMark = Color(0xFF34A853),
    delBg = Color(0xFFFCE8E6), delText = Color(0xFFA50E0E), delMark = Color(0xFFEA4335),
    hunkBg = Color(0xFFEDF1F7), contextMark = Color(0xFF8C93A0),
)

/**
 * The current palette. Each color reads Compose state, so switching the theme recomposes
 * everything that uses one; set it with [applyTheme].
 */
object C {
    var palette by mutableStateOf(DarkPalette)
    val Bg get() = palette.bg
    val Surface get() = palette.surface
    val Surface2 get() = palette.surface2
    val Surface3 get() = palette.surface3
    val Card get() = palette.card
    val Code get() = palette.code
    val Border get() = palette.border
    val BorderStrong get() = palette.borderStrong
    val Divider get() = palette.divider
    val Text get() = palette.text
    val TextSoft get() = palette.textSoft
    val Muted get() = palette.muted
    val Faint get() = palette.faint
    val Clay get() = palette.clay
    /** Text and icons on clay (buttons). */
    val OnClay get() = palette.onClay
    val ClayText get() = palette.clayText
    val ClayBg get() = palette.clayBg
    val ClayPill get() = palette.clayPill
    val PermBg get() = palette.permBg
    val PermBorder get() = palette.permBorder
    val Green get() = palette.green
    val GreenBg get() = palette.greenBg
    val GreenPill get() = palette.greenPill
    val Red get() = palette.red
    val Amber get() = palette.amber
    val AmberBg get() = palette.amberBg
    val AddBg get() = palette.addBg
    val AddText get() = palette.addText
    val AddMark get() = palette.addMark
    val DelBg get() = palette.delBg
    val DelText get() = palette.delText
    val DelMark get() = palette.delMark
    val HunkBg get() = palette.hunkBg
    val ContextMark get() = palette.contextMark
}

/** Settings.theme values and labels. */
val themeLabels = listOf("system" to "System", "light" to "Light", "dark" to "Dark")

/** Picks the palette for [theme] ("system", "light" or "dark"); "system" follows [configuration]. */
fun applyTheme(theme: String, configuration: Configuration) {
    val systemDark = configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK == Configuration.UI_MODE_NIGHT_YES
    C.palette = when (theme) {
        "light" -> LightPalette
        "dark" -> DarkPalette
        else -> if (systemDark) DarkPalette else LightPalette
    }
}

val Serif = FontFamily.SansSerif
val Mono = FontFamily.Monospace

@Composable
fun CcTheme(content: @Composable () -> Unit) {
    val p = C.palette
    val scheme = if (p.dark) {
        darkColorScheme(
            primary = p.clay, onPrimary = p.onClay, secondary = p.clayText,
            background = p.bg, onBackground = p.text, surface = p.bg, onSurface = p.text,
            surfaceVariant = p.surface, onSurfaceVariant = p.muted,
            surfaceContainer = p.surface, surfaceContainerHigh = p.surface2, surfaceContainerHighest = p.surface3,
            outline = p.borderStrong, outlineVariant = p.border, error = p.red,
        )
    } else {
        lightColorScheme(
            primary = p.clay, onPrimary = p.onClay, secondary = p.clayText,
            background = p.bg, onBackground = p.text, surface = p.bg, onSurface = p.text,
            surfaceVariant = p.surface, onSurfaceVariant = p.muted,
            surfaceContainer = p.card, surfaceContainerHigh = p.card, surfaceContainerHighest = p.surface2,
            outline = p.borderStrong, outlineVariant = p.border, error = p.red,
        )
    }
    val selectionColors = remember(p) {
        TextSelectionColors(
            handleColor = p.clay,
            backgroundColor = p.clay.copy(alpha = if (p.dark) 0.42f else 0.34f),
        )
    }
    MaterialTheme(colorScheme = scheme) {
        CompositionLocalProvider(LocalTextSelectionColors provides selectionColors, content = content)
    }
}
