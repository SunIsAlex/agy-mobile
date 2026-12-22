package app.ccmobile.data

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class BridgeLauncherTest {

    @Test
    fun parsePairLinkExtractsAgymobileUrlFromMultilineOutput() {
        val out = """
            ccm-bridge is already running (pid 9721).
            Pair link: agymobile://pair?host=127.0.0.1&port=8765&token=abc_123-XYZ
        """.trimIndent()
        assertEquals(
            PairLink("127.0.0.1", 8765, "abc_123-XYZ"),
            BridgeLauncher.parsePairLink(out),
        )
    }

    @Test
    fun parsePairLinkAcceptsLegacyCcmobileSchemeAndUrlEncodedValues() {
        val out = "ccmobile://pair?host=127.0.0.1&port=8766&token=tok%2B1%2F2%3D"
        assertEquals(
            PairLink("127.0.0.1", 8766, "tok+1/2="),
            BridgeLauncher.parsePairLink(out),
        )
    }

    @Test
    fun parsePairLinkRejectsInvalidOrIncompleteLinks() {
        assertNull(BridgeLauncher.parsePairLink(null))
        assertNull(BridgeLauncher.parsePairLink(""))
        assertNull(BridgeLauncher.parsePairLink("no link here"))
        assertNull(BridgeLauncher.parsePairLink("https://pair?host=127.0.0.1&port=8765&token=abc"))
        assertNull(BridgeLauncher.parsePairLink("agymobile://other?host=127.0.0.1&port=8765&token=abc"))
        assertNull(BridgeLauncher.parsePairLink("agymobile://pair?host=127.0.0.1&port=0&token=abc"))
        assertNull(BridgeLauncher.parsePairLink("agymobile://pair?host=127.0.0.1&port=8765&token="))
    }

    @Test
    fun termuxScriptDoesNotUseAmStartAndEmitsPairLinkOnlyWhenRequested() {
        val withPair = BridgeLauncher.script(BridgeKind.Termux, pair = true)
        assertTrue(withPair.contains("/dev/tcp/127.0.0.1/8765"))
        assertTrue(withPair.contains("Pair link: agymobile://pair?host=127.0.0.1&port=8765&token=%s"))
        assertFalse(withPair.contains("am start"))
        assertFalse(withPair.contains("--pair"))

        val withoutPair = BridgeLauncher.script(BridgeKind.Termux, pair = false)
        assertTrue(withoutPair.contains("/dev/tcp/127.0.0.1/8765"))
        assertFalse(withoutPair.contains("Pair link:"))
        assertFalse(withoutPair.contains("--pair"))
    }

    @Test
    fun chrootScriptEmitsPairLinkWhenRequested() {
        val withPair = BridgeLauncher.script(BridgeKind.Chroot, pair = true)
        assertTrue(withPair.contains("ccm-chroot\" start"))
        assertTrue(withPair.contains("Pair link: agymobile://pair?host=127.0.0.1&port=8766&token=%s"))
        assertTrue(withPair.contains("pair --print"))

        val withoutPair = BridgeLauncher.script(BridgeKind.Chroot, pair = false)
        assertTrue(withoutPair.contains("ccm-chroot\" start"))
        assertFalse(withoutPair.contains("Pair link:"))
    }

    @Test
    fun extractErrorMessagePrefersNonBlankLastLine() {
        assertEquals(
            "node is not installed",
            BridgeLauncher.extractErrorMessage(null, "warn\nnode is not installed\n\n", "stdout", 1),
        )
        assertEquals(
            "Permission denied",
            BridgeLauncher.extractErrorMessage("Permission denied", "stderr", "stdout", 1),
        )
        assertEquals(
            "exit code 127",
            BridgeLauncher.extractErrorMessage("", "  ", null, 127),
        )
    }
}
