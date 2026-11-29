package io.legado.desktop.cli

import io.legado.app.constant.PreferKey
import io.legado.app.help.config.PreferenceProvider
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ServerModeArgsTest {

    @Test
    fun `applyServerWebDavOverrides reads env vars and lets cli flags override`() {
        val prefs = InMemoryPreferenceProvider()
        val env = mapOf(
            "LEGADO_WEBDAV_URL" to "https://dav.example.com/dav/",
            "LEGADO_WEBDAV_ACCOUNT" to "env-user",
            "LEGADO_WEBDAV_PASSWORD" to "env-secret",
            "LEGADO_WEBDAV_DIR" to "legado-env",
            "LEGADO_SYNC_BOOK_PROGRESS" to "false",
            "LEGADO_SYNC_BOOK_PROGRESS_PLUS" to "true",
        )
        val args = arrayOf(
            "--server",
            "--webdav-account=cli-user",
            "--webdav-dir=legado-cli",
            "--sync-book-progress=true",
        )

        val updated = applyServerWebDavOverrides(args, prefs, env)

        assertEquals(
            setOf(
                PreferKey.webDavUrl,
                PreferKey.webDavAccount,
                PreferKey.webDavPassword,
                PreferKey.webDavDir,
                PreferKey.syncBookProgress,
                PreferKey.syncBookProgressPlus,
            ),
            updated.toSet(),
        )
        assertEquals("https://dav.example.com/dav/", prefs.getString(PreferKey.webDavUrl, ""))
        assertEquals("cli-user", prefs.getString(PreferKey.webDavAccount, ""))
        assertEquals("env-secret", prefs.getString(PreferKey.webDavPassword, ""))
        assertEquals("legado-cli", prefs.getString(PreferKey.webDavDir, ""))
        assertTrue(prefs.getBoolean(PreferKey.syncBookProgress, false))
        assertTrue(prefs.getBoolean(PreferKey.syncBookProgressPlus, false))

        // 幂等：值未变时不再重复触发写入
        assertTrue(applyServerWebDavOverrides(args, prefs, env).isEmpty())
    }

    @Test
    fun `applyServerWebDavOverrides ignores blank strings and invalid booleans`() {
        val prefs = InMemoryPreferenceProvider().apply {
            putString(PreferKey.webDavUrl, "https://existing.example/dav/")
            putBoolean(PreferKey.syncBookProgress, false)
        }

        val updated = applyServerWebDavOverrides(
            arrayOf("--server", "--webdav-url=   ", "--sync-book-progress=notabool"),
            prefs,
            emptyMap(),
        )

        assertTrue(updated.isEmpty())
        assertEquals("https://existing.example/dav/", prefs.getString(PreferKey.webDavUrl, ""))
        assertFalse(prefs.getBoolean(PreferKey.syncBookProgress, true))
    }

    private class InMemoryPreferenceProvider : PreferenceProvider {
        private val map = linkedMapOf<String, Any>()

        override fun getString(key: String, default: String): String =
            map[key]?.toString() ?: default

        override fun getStringOrNull(key: String): String? = map[key]?.toString()

        override fun getInt(key: String, default: Int): Int =
            (map[key] as? Number)?.toInt() ?: default

        override fun getBoolean(key: String, default: Boolean): Boolean =
            map[key] as? Boolean ?: default

        override fun getLong(key: String, default: Long): Long =
            (map[key] as? Number)?.toLong() ?: default

        override fun getFloat(key: String, default: Float): Float =
            (map[key] as? Number)?.toFloat() ?: default

        override fun putString(key: String, value: String?) {
            if (value == null) map.remove(key) else map[key] = value
        }

        override fun putInt(key: String, value: Int) {
            map[key] = value
        }

        override fun putBoolean(key: String, value: Boolean) {
            map[key] = value
        }

        override fun putLong(key: String, value: Long) {
            map[key] = value
        }

        override fun putFloat(key: String, value: Float) {
            map[key] = value
        }

        override fun remove(key: String) {
            map.remove(key)
        }

        override fun contains(key: String): Boolean = map.containsKey(key)

        override fun getAll(): Map<String, *> = map.toMap()

        override fun addPreferenceChangeListener(listener: (key: String) -> Unit): () -> Unit = {}
    }
}
