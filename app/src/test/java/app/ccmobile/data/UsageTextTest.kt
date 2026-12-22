package app.ccmobile.data

import app.ccmobile.ui.effortLabel
import app.ccmobile.ui.effortsForModel
import app.ccmobile.ui.modelLabel
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class UsageTextTest {
    @Test fun compactNumbers() {
        assertEquals("940", UsageText.compact(940))
        assertEquals("1k", UsageText.compact(1_000))
        assertEquals("12.3k", UsageText.compact(12_345))
        assertEquals("654k", UsageText.compact(653_676))
        assertEquals("1M", UsageText.compact(999_600))
        assertEquals("1.24M", UsageText.compact(1_240_000))
        assertEquals("30.2M", UsageText.compact(30_224_135))
    }

    @Test fun modelNames() {
        val sampleCatalog = listOf(
            ModelInfo(
                id = "gemini-4-neon",
                label = "Gemini 4 Neon",
                shortLabel = "4 Neon",
                efforts = listOf(EffortOption("low", "Low"), EffortOption("medium", "Medium"), EffortOption("high", "High"), EffortOption("xhigh", "XHigh")),
            ),
            ModelInfo(
                id = "gemini-helium",
                label = "Gemini Helium",
                shortLabel = "Helium",
                efforts = listOf(EffortOption("low", "Low"), EffortOption("medium", "Medium"), EffortOption("high", "High"), EffortOption("xhigh", "XHigh")),
            ),
            ModelInfo(
                id = "gemini-pro-orchestrator-g1-pro",
                label = "Orchestrator (Argon)",
                shortLabel = "Orch (Argon)",
                efforts = emptyList(),
            ),
            ModelInfo(
                id = "gemini-5-quartz",
                label = "Gemini 5 Quartz",
                shortLabel = "5 Quartz",
                efforts = listOf(EffortOption("low", "Low"), EffortOption("ultra", "Ultra")),
            ),
            ModelInfo(
                id = "gpt-oss-120b",
                label = "GPT-OSS 120B",
                shortLabel = "GPT-OSS",
            ),
        )
        assertEquals("Opus 5.5", UsageText.modelName("claude-opus-5-5"))
        assertEquals("Haiku 4.5", UsageText.modelName("claude-haiku-4-5-20251001"))
        assertEquals("Sonnet 5", UsageText.modelName("claude-sonnet-5"))
        assertEquals("Haiku 5.5", UsageText.modelName("claude-haiku-5-5"))
        assertEquals("Gemini 4 Hydrogen", UsageText.modelName("gemini-4-hydrogen"))
        assertEquals("Gemini 4 Neon", UsageText.modelName("gemini-4-neon", sampleCatalog))
        assertEquals("Orchestrator (Neon)", UsageText.modelName("gemini-pro-orchestrator-neon"))
        assertEquals("Orchestrator (Argon)", UsageText.modelName("gemini-pro-orchestrator-g1-pro", sampleCatalog))
        assertEquals("Gemini 4 Carbon", UsageText.modelName("gemini-4-carbon"))
        assertEquals("Gemini 4 Argon", UsageText.modelName("gemini-4-argon"))
        assertEquals("Gemini 3.8 Flash", UsageText.modelName("gemini-3.8-flash"))
        assertEquals("Gemini 3.7 Flash", UsageText.modelName("gemini-3.7-flash"))
        assertEquals("Gemini 3.1 Pro", UsageText.modelName("gemini-3.1-pro"))
        assertEquals("GPT-OSS 120B", UsageText.modelName("gpt-oss-120b", sampleCatalog))
        assertEquals("GPT OSS 120B", UsageText.modelName("gpt-oss-120b"))
        assertEquals("Gemini 5 Quartz", UsageText.modelName("gemini-5-quartz", sampleCatalog))
        assertEquals("Gemini 5 Quartz", UsageText.modelName("gemini-5-quartz"))
        assertEquals("unknown", UsageText.modelName("unknown"))

        assertEquals("4 Neon", modelLabel("gemini-4-neon", sampleCatalog))
        assertEquals("4 Neon", modelLabel("gemini-4-neon-xhigh", sampleCatalog))
        assertEquals("Helium", modelLabel("gemini-helium", sampleCatalog))
        assertEquals("Helium", modelLabel("gemini-helium-xhigh", sampleCatalog))
        assertEquals("Helium", modelLabel("gemini-4-helium", sampleCatalog))
        assertEquals("Gemini Helium", UsageText.modelName("gemini-4-helium", sampleCatalog))
        assertEquals("Orch (Neon)", modelLabel("gemini-pro-orchestrator-neon"))
        assertEquals("5 Quartz", modelLabel("gemini-5-quartz", sampleCatalog))

        val globalEfforts = listOf(EffortOption("low", "Low"), EffortOption("high", "High"), EffortOption("xhigh", "XHigh"))
        assertEquals(4, effortsForModel("gemini-4-neon", sampleCatalog, globalEfforts).size)
        assertEquals(4, effortsForModel("gemini-4-helium", sampleCatalog, globalEfforts).size)
        assertEquals(listOf("low", "ultra"), effortsForModel("gemini-5-quartz", sampleCatalog, globalEfforts).map { it.id })
        assertTrue(effortsForModel("gemini-pro-orchestrator-g1-pro", sampleCatalog, globalEfforts).isEmpty())
        assertEquals(globalEfforts, effortsForModel("", sampleCatalog, globalEfforts))
        assertEquals("XHigh", effortLabel("xhigh"))
        assertEquals("Ultra Max", effortLabel("ultra_max"))
    }

    @Test fun windowLabels() {
        assertEquals("Gemini" to "5-hour window", UsageText.windowLabel("gemini-5h"))
        assertEquals("Gemini 4 Neon" to "7-day WTU window", UsageText.windowLabel("gemini-neon-wtu-weekly"))
        assertEquals("Gemini 4 Carbon" to "7-day WTU window", UsageText.windowLabel("gemini-carbon-wtu-weekly"))
        assertEquals("Gemini 4 Argon" to "7-day WTU window", UsageText.windowLabel("gemini-argon-wtu-weekly"))
        assertEquals("Gemini Helium" to "7-day WTU window", UsageText.windowLabel("gemini-helium-wtu-weekly"))
        assertEquals("Claude & GPT" to "5-hour window", UsageText.windowLabel("3p-5h"))
    }

    @Test fun durations() {
        assertEquals("in 1m", UsageText.until(5_000))
        assertEquals("in 2h 10m", UsageText.until((2 * 60 + 10) * 60_000L))
        assertEquals("in 3d 4h", UsageText.until(((3 * 24 + 4) * 60) * 60_000L))
    }

    @Test fun percentagesAndAgo() {
        assertEquals("0%", UsageText.percent(0.0))
        assertEquals("<0.1%", UsageText.percent(0.0002))
        assertEquals("3.1%", UsageText.percent(0.031))
        assertEquals("12.8%", UsageText.percent(0.128))
        assertEquals("85%", UsageText.percent(0.85))
        assertEquals("100%", UsageText.percent(1.0))

        assertEquals("just now", UsageText.ago(500))
        assertEquals("4s ago", UsageText.ago(4_200))
        assertEquals("1m 12s ago", UsageText.ago(72_000))
    }

    @Test fun windowForModelSelectsMatchingQuotaFamily() {
        val windows = listOf(
            LimitWindow("gemini-5h", 0.031, 1000L),
            LimitWindow("gemini-weekly", 0.004, 2000L),
            LimitWindow("3p-5h", 0.0, 0L, disabled = true),
            LimitWindow("3p-weekly", 1.0, 3000L),
            LimitWindow("gemini-argon-wtu-weekly", 0.128, 4000L),
            LimitWindow("gemini-carbon-wtu-weekly", 0.256, 5000L),
        )
        assertEquals("gemini-5h", UsageText.windowForModel("gemini-3.8-flash", windows)?.id)
        assertEquals("gemini-5h", UsageText.windowForModel("gemini-4-neon", windows)?.id)
        assertEquals("gemini-5h", UsageText.windowForModel("gemini-pro-orchestrator-neon", windows)?.id)
        assertEquals("gemini-carbon-wtu-weekly", UsageText.windowForModel("gemini-4-carbon", windows)?.id)
        assertEquals("gemini-argon-wtu-weekly", UsageText.windowForModel("gemini-4-argon", windows)?.id)
        assertEquals("3p-weekly", UsageText.windowForModel("claude-opus-5-5", windows)?.id)
        assertEquals("3p-weekly", UsageText.windowForModel("gpt-oss-120b", windows)?.id)
        assertEquals("gemini-5h", UsageText.windowForModel(null, windows)?.id)

        val windowsWithNeon = windows + LimitWindow("gemini-neon-wtu-weekly", 0.512, 6000L)
        assertEquals("gemini-neon-wtu-weekly", UsageText.windowForModel("gemini-4-neon", windowsWithNeon)?.id)
        assertEquals("gemini-5h", UsageText.windowForModel("gemini-3.8-flash", windowsWithNeon)?.id)
        assertEquals("gemini-5h", UsageText.windowForModel("gemini-helium", windowsWithNeon)?.id)

        val windowsWithHelium = windowsWithNeon + LimitWindow("gemini-helium-wtu-weekly", 0.64, 7000L)
        assertEquals("gemini-helium-wtu-weekly", UsageText.windowForModel("gemini-helium", windowsWithHelium)?.id)
        assertEquals("gemini-helium-wtu-weekly", UsageText.windowForModel("gemini-4-helium", windowsWithHelium)?.id)
        assertEquals("gemini-5h", UsageText.windowForModel("gemini-3.8-flash", windowsWithHelium)?.id)
    }
}
