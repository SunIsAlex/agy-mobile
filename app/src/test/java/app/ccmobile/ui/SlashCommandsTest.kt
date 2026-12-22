package app.ccmobile.ui

import app.ccmobile.data.SkillInfo
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class SlashCommandsTest {

    @Test
    fun suggestSlashCommandsMatchesMcpAndSubcommands() {
        val top = suggestSlashCommands("/")
        assertTrue(top.any { it.command == "/mcp" })
        assertTrue(top.any { it.command == "/plugin" })

        val mc = suggestSlashCommands("/mc")
        assertEquals(listOf("/mcp"), mc.map { it.command })

        val mcpSubs = suggestSlashCommands("/mcp ")
        assertTrue(mcpSubs.map { it.command }.containsAll(listOf("/mcp list", "/mcp add", "/mcp enable", "/mcp disable", "/mcp remove")))

        val mcpAdd = suggestSlashCommands("/mcp a")
        assertEquals(listOf("/mcp add"), mcpAdd.map { it.command })

        // Stops once the user starts typing arguments after the subcommand.
        assertTrue(suggestSlashCommands("/mcp add myserver").isEmpty())
    }

    @Test
    fun suggestSlashCommandsIncludesSkillsAndIgnoresPlainOrMultilineText() {
        val skills = listOf(
            SkillInfo(name = "video-shotcraft", description = "Create product videos", scope = "global"),
            SkillInfo(name = "mcp", description = "Duplicate should not shadow builtin", scope = "global"),
        )
        val matched = suggestSlashCommands("/vid", skills)
        assertEquals(listOf("/video-shotcraft"), matched.map { it.command })
        assertEquals("/video-shotcraft ", matched.first().insertText)

        assertTrue(suggestSlashCommands("hello /mcp", skills).isEmpty())
        assertTrue(suggestSlashCommands("/mcp\nline2", skills).isEmpty())
    }
}
