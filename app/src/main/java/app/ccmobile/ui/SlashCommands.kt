package app.ccmobile.ui

import app.ccmobile.data.SkillInfo

/** A slash command entry displayed in the composer autocomplete popup. */
data class SlashCommandItem(
    val command: String,
    val insertText: String,
    val description: String,
    val badge: String = "",
)

internal val BUILTIN_SLASH_COMMANDS: List<SlashCommandItem> = listOf(
    SlashCommandItem("/mcp", "/mcp", "Manage MCP servers (list, add, enable, disable, remove)", "CLI"),
    SlashCommandItem("/plugin", "/plugin", "Manage plugins (list, install, enable, disable, uninstall)", "CLI"),
    SlashCommandItem("/hooks", "/hooks", "Show configured tool event hooks", "CLI"),
    SlashCommandItem("/usage", "/usage", "View model quota usage", "CLI"),
    SlashCommandItem("/models", "/models", "List available models & reasoning efforts", "CLI"),
    SlashCommandItem("/model", "/model ", "Switch model (e.g. /model neon)", "CLI"),
    SlashCommandItem("/effort", "/effort ", "Set reasoning effort (low, medium, high, xhigh, auto)", "CLI"),
    SlashCommandItem("/plan", "/plan ", "Switch to Planning mode and plan a task", "Mode"),
    SlashCommandItem("/fast", "/fast", "Toggle Fast mode (accept edits)", "Mode"),
    SlashCommandItem("/yolo", "/yolo", "Toggle YOLO mode (auto-approve tools)", "Mode"),
    SlashCommandItem("/skill", "/skill ", "Pin a skill or list available skills", "Skill"),
    SlashCommandItem("/skills", "/skills", "List available skills", "CLI"),
    SlashCommandItem("/swarm", "/swarm ", "Run parallel swarm agents or view status", "Agent"),
    SlashCommandItem("/compact", "/compact", "Compact conversation history to free context", "Agent"),
    SlashCommandItem("/goal", "/goal ", "Run thoroughly until the goal is achieved", "Agent"),
    SlashCommandItem("/schedule", "/schedule ", "Set a one-time timer or recurring cron job", "Agent"),
    SlashCommandItem("/browser", "/browser ", "Invoke a browser agent for web tasks", "Agent"),
    SlashCommandItem("/grill-me", "/grill-me ", "Interactive interview to align on a plan", "Agent"),
    SlashCommandItem("/teamwork", "/teamwork ", "Invoke a team of agents for large projects", "Agent"),
    SlashCommandItem("/learn", "/learn", "Capture reusable skills or rules from this session", "Agent"),
    SlashCommandItem("/boost", "/boost ", "Invoke Boost multi-agent orchestrator", "Agent"),
    SlashCommandItem("/agents", "/agents", "List available custom agents", "CLI"),
    SlashCommandItem("/permissions", "/permissions", "Show tool permission scopes", "CLI"),
    SlashCommandItem("/settings", "/settings", "Show current AGY CLI settings (/config)", "CLI"),
    SlashCommandItem("/credits", "/credits", "Show remaining G1 credits", "CLI"),
    SlashCommandItem("/changelog", "/changelog", "Show AGY CLI changelog", "CLI"),
    SlashCommandItem("/help", "/help", "List all available slash commands", "CLI"),
)

private val MCP_SUBCOMMANDS: List<SlashCommandItem> = listOf(
    SlashCommandItem("/mcp list", "/mcp list", "List all configured MCP servers", "MCP"),
    SlashCommandItem("/mcp add", "/mcp add ", "Add server: /mcp add <name> <cmd|url> [args...]", "MCP"),
    SlashCommandItem("/mcp enable", "/mcp enable ", "Enable an MCP server by name", "MCP"),
    SlashCommandItem("/mcp disable", "/mcp disable ", "Disable an MCP server by name", "MCP"),
    SlashCommandItem("/mcp remove", "/mcp remove ", "Remove an MCP server by name", "MCP"),
    SlashCommandItem("/mcp help", "/mcp help", "Show MCP command usage & flags", "MCP"),
)

private val PLUGIN_SUBCOMMANDS: List<SlashCommandItem> = listOf(
    SlashCommandItem("/plugin list", "/plugin list", "List installed plugins", "Plugin"),
    SlashCommandItem("/plugin install", "/plugin install ", "Install a plugin (plugin[@marketplace])", "Plugin"),
    SlashCommandItem("/plugin uninstall", "/plugin uninstall ", "Uninstall a plugin by name", "Plugin"),
    SlashCommandItem("/plugin enable", "/plugin enable ", "Enable a plugin by name", "Plugin"),
    SlashCommandItem("/plugin disable", "/plugin disable ", "Disable a plugin by name", "Plugin"),
    SlashCommandItem("/plugin help", "/plugin help", "Show plugin command usage", "Plugin"),
)

/**
 * Returns matching slash command suggestions for the current composer [input],
 * or an empty list if [input] is not an active slash command prefix.
 */
internal fun suggestSlashCommands(
    input: String,
    skills: List<SkillInfo> = emptyList(),
    limit: Int = 8,
): List<SlashCommandItem> {
    if (!input.startsWith("/") || input.contains('\n')) return emptyList()
    val lower = input.lowercase()

    // Subcommand completion for `/mcp ...` and `/plugin ...`
    val subPrefix = when {
        lower.startsWith("/mcp ") -> "/mcp " to MCP_SUBCOMMANDS
        lower.startsWith("/plugin ") -> "/plugin " to PLUGIN_SUBCOMMANDS
        lower.startsWith("/plugins ") -> "/plugins " to PLUGIN_SUBCOMMANDS.map {
            it.copy(
                command = it.command.replaceFirst("/plugin", "/plugins"),
                insertText = it.insertText.replaceFirst("/plugin", "/plugins"),
            )
        }
        else -> null
    }
    if (subPrefix != null) {
        val (prefix, candidates) = subPrefix
        val after = lower.removePrefix(prefix)
        // Once the user has moved past the subcommand token (typed another space), stop popping up.
        if (after.contains(' ')) return emptyList()
        return candidates
            .filter { it.command.lowercase().removePrefix(prefix).startsWith(after) }
            .take(limit)
    }

    // Top-level command completion stops once a space is typed (except subcommands handled above).
    if (input.contains(' ')) return emptyList()

    val query = lower.removePrefix("/")
    val seen = LinkedHashSet<String>()
    val all = ArrayList<SlashCommandItem>(BUILTIN_SLASH_COMMANDS.size + skills.size)
    for (cmd in BUILTIN_SLASH_COMMANDS) {
        if (seen.add(cmd.command.lowercase())) all.add(cmd)
    }
    for (sk in skills) {
        val name = sk.name.trim()
        if (name.isEmpty()) continue
        val cmdName = "/$name"
        if (seen.add(cmdName.lowercase())) {
            all.add(
                SlashCommandItem(
                    command = cmdName,
                    insertText = "$cmdName ",
                    description = sk.description.ifBlank { "Run $name skill" },
                    badge = "Skill",
                ),
            )
        }
    }

    if (query.isEmpty()) return all.take(limit)

    val prefixMatches = all.filter { it.command.lowercase().removePrefix("/").startsWith(query) }
    val containsMatches = all.filter {
        val name = it.command.lowercase().removePrefix("/")
        !name.startsWith(query) && (name.contains(query) || it.description.lowercase().contains(query))
    }
    return (prefixMatches + containsMatches).take(limit)
}
