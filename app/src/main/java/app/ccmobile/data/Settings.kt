package app.ccmobile.data

import android.content.Context
import android.content.SharedPreferences
import androidx.core.content.edit

class Settings(
    private val prefs: SharedPreferences,
    private val drafts: SharedPreferences,
) {
    constructor(context: Context) : this(
        context.getSharedPreferences("settings", Context.MODE_PRIVATE),
        context.getSharedPreferences("drafts", Context.MODE_PRIVATE),
    )

    var host: String
        get() = prefs.getString("host", "127.0.0.1")!!
        set(v) = prefs.edit { putString("host", v) }
    var port: Int
        get() = prefs.getInt("port", 8765)
        set(v) = prefs.edit { putInt("port", v) }
    var token: String
        get() = prefs.getString("token", "")!!
        set(v) = prefs.edit { putString("token", v) }

    /** AGY permission mode for new tasks: default | acceptEdits | plan | bypassPermissions (YOLO). */
    var mode: String
        get() = prefs.getString("mode", "bypassPermissions")!!
        set(v) = prefs.edit { putString("mode", v) }

    /** Google Gemini API key when using Hybrid or Gemini API mode. */
    var geminiApiKey: String
        get() = prefs.getString("geminiApiKey", "")!!
        set(v) = prefs.edit { putString("geminiApiKey", v) }

    /** Optional daily Gemini API spend cap in USD for Hybrid spillover (blank = unlimited). */
    var dailyApiLimitUsd: String
        get() = prefs.getString("dailyApiLimitUsd", "")!!
        set(v) = prefs.edit { putString("dailyApiLimitUsd", v) }

    /** Outbound proxy mode for AGY: "auto", "http", or "direct". */
    var proxyMode: String
        get() = prefs.getString("proxyMode", "auto")!!
        set(v) = prefs.edit { putString("proxyMode", v) }

    /** Explicit HTTP/SOCKS proxy URL when proxyMode == "http" (e.g. http://127.0.0.1:10808). */
    var proxyUrl: String
        get() = prefs.getString("proxyUrl", "")!!
        set(v) = prefs.edit { putString("proxyUrl", v) }

    /** Comma-separated bypass hosts passed via NO_PROXY (loopback is always included). */
    var noProxy: String
        get() = prefs.getString("noProxy", "")!!
        set(v) = prefs.edit { putString("noProxy", v) }

    /** Model ID passed to `--model`, or blank for the CLI's default. */
    var model: String
        get() = prefs.getString("model", "")!!
        set(v) = prefs.edit { putString("model", v) }
    /** Reasoning effort passed to `--effort`, or blank for the model's default. */
    var effort: String
        get() = prefs.getString("effort", "")!!
        set(v) = prefs.edit { putString("effort", v) }
    /** Cached JSON array of discovered [ModelInfo] entries from the bridge. */
    var cachedModelsJson: String
        get() = prefs.getString("cachedModelsJson", "")!!
        set(v) = prefs.edit { putString("cachedModelsJson", v) }
    /** Cached JSON array of discovered [EffortOption] entries from the bridge. */
    var cachedEffortsJson: String
        get() = prefs.getString("cachedEffortsJson", "")!!
        set(v) = prefs.edit { putString("cachedEffortsJson", v) }
    /** Whether new tasks continue by themselves once a usage limit resets. */
    var autoContinue: Boolean
        get() = prefs.getBoolean("autoContinue", false)
        set(v) = prefs.edit { putBoolean("autoContinue", v) }
    /**
     * When to hold a wake lock while Claude works: "never", "charging" or "always". Long renders
     * keep the CPU busy for hours, so on battery the default lets the phone sleep (pausing them).
     */
    var keepAwake: String
        get() = prefs.getString("keepAwake", "charging")!!
        set(v) = prefs.edit { putString("keepAwake", v) }
    /** Start this phone's bridge again through Termux when it stops (Android kills background processes). */
    var reviveBridge: Boolean
        get() = prefs.getBoolean("reviveBridge", true)
        set(v) = prefs.edit { putBoolean("reviveBridge", v) }
    /** "system", "light" or "dark". */
    var theme: String
        get() = prefs.getString("theme", "system")!!
        set(v) = prefs.edit { putString("theme", v) }
    /** Text size in the Terminal screen. */
    var terminalFont: Int
        get() = prefs.getInt("terminalFont", 13)
        set(v) = prefs.edit { putInt("terminalFont", v) }
    var notify: Boolean
        get() = prefs.getBoolean("notify", true)
        set(v) = prefs.edit { putBoolean("notify", v) }
    var lastRepo: String
        get() = prefs.getString("lastRepo", "")!!
        set(v) = prefs.edit { putString("lastRepo", v) }

    /**
     * Unsent message text, by task id ("" for the new-task box). Saved as it's typed so it
     * survives leaving the screen, and Android killing the app while it's in the background.
     */
    fun draft(key: String): String = drafts.getString(key, "")!!
    fun setDraft(key: String, text: String) = drafts.edit { if (text.isEmpty()) remove(key) else putString(key, text) }

    fun config(): BridgeConfig? = if (token.isBlank()) null else BridgeConfig(host, port, token)
}
