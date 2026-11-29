package io.legado.desktop.cli

import io.legado.app.constant.PreferKey
import io.legado.app.help.config.PreferenceProvider
import java.io.File

/**
 * 纯命令行模式参数解析 (桌面端与 GUI 共用同一个产物与主类)。
 *
 * 模式由 argv 表达而不是 `-D` 系统属性: 重启链 ([io.legado.desktop.help.launchRestartProcess])
 * 复现的只有主类名 + 启动参数, JVM 参数不在其中 —— 用系统属性承载模式会在切换语言、
 * 正则回溯失控等重启场景下静默落回 GUI。
 */
const val SERVER_MODE_FLAG = "--server"

/** 数据目录覆盖参数 (仅命令行模式); GUI 的数据根由便携标记 / 安装类型决定。 */
private const val DATA_DIR_ARG_PREFIX = "--data-dir="
private const val WEBDAV_URL_ARG_PREFIX = "--webdav-url="
private const val WEBDAV_ACCOUNT_ARG_PREFIX = "--webdav-account="
private const val WEBDAV_PASSWORD_ARG_PREFIX = "--webdav-password="
private const val WEBDAV_DIR_ARG_PREFIX = "--webdav-dir="
private const val SYNC_PROGRESS_ARG_PREFIX = "--sync-book-progress="
private const val SYNC_PROGRESS_PLUS_ARG_PREFIX = "--sync-book-progress-plus="

private const val ENV_WEBDAV_URL = "LEGADO_WEBDAV_URL"
private const val ENV_WEBDAV_ACCOUNT = "LEGADO_WEBDAV_ACCOUNT"
private const val ENV_WEBDAV_PASSWORD = "LEGADO_WEBDAV_PASSWORD"
private const val ENV_WEBDAV_DIR = "LEGADO_WEBDAV_DIR"
private const val ENV_SYNC_PROGRESS = "LEGADO_SYNC_BOOK_PROGRESS"
private const val ENV_SYNC_PROGRESS_PLUS = "LEGADO_SYNC_BOOK_PROGRESS_PLUS"

/** 启动参数是否要求纯命令行模式。 */
fun isServerMode(args: Array<String>): Boolean = args.any { it == SERVER_MODE_FLAG }

/**
 * 命令行模式的显式数据目录: `--data-dir=<path>` 优先, 其次 `-Dlegado.data.dir`。
 *
 * 返回 null 表示不覆盖 —— 交由 [io.legado.desktop.DesktopCore.initRuntimeEnvironment] 按
 * 便携标记 (`portable.txt`) 与安装类型解析, 与桌面 GUI 走同一条路径。
 */
fun resolveExplicitDataDir(args: Array<String>): File? {
    args.firstOrNull { it.startsWith(DATA_DIR_ARG_PREFIX) }
        ?.substringAfter(DATA_DIR_ARG_PREFIX)
        ?.takeIf { it.isNotBlank() }
        ?.let { return File(it) }
    return System.getProperty("legado.data.dir")
        ?.takeIf { it.isNotBlank() }
        ?.let { File(it) }
}

/**
 * 将命令行参数或环境变量中的 WebDAV 配置写入 [prefs]（CLI 参数优先于环境变量）。
 *
 * 仅覆盖显式传入的非空项，未提供的键保持 `pref_config.json` 原值；密码请优先走环境变量
 * `LEGADO_WEBDAV_PASSWORD`，避免暴露在进程命令行中。
 *
 * @return 本次实际发生变更的偏好键名列表（不含任何凭据值，可安全记录日志）。
 */
fun applyServerWebDavOverrides(
    args: Array<String>,
    prefs: PreferenceProvider,
    env: Map<String, String> = System.getenv(),
): List<String> {
    val updatedKeys = mutableListOf<String>()

    fun putStringIfChanged(key: String, raw: String?, trim: Boolean = true) {
        val value = (if (trim) raw?.trim() else raw)?.takeIf { it.isNotEmpty() } ?: return
        if (!prefs.contains(key) || prefs.getString(key, "") != value) {
            prefs.putString(key, value)
            updatedKeys.add(key)
        }
    }

    fun putBooleanIfChanged(key: String, raw: String?, default: Boolean) {
        val value = raw?.trim()?.lowercase()?.toBooleanStrictOrNull() ?: return
        if (!prefs.contains(key) || prefs.getBoolean(key, default) != value) {
            prefs.putBoolean(key, value)
            updatedKeys.add(key)
        }
    }

    fun resolve(prefix: String, envKey: String): String? =
        args.lastOrNull { it.startsWith(prefix) }?.substringAfter(prefix) ?: env[envKey]

    putStringIfChanged(PreferKey.webDavUrl, resolve(WEBDAV_URL_ARG_PREFIX, ENV_WEBDAV_URL))
    putStringIfChanged(PreferKey.webDavAccount, resolve(WEBDAV_ACCOUNT_ARG_PREFIX, ENV_WEBDAV_ACCOUNT))
    putStringIfChanged(
        PreferKey.webDavPassword,
        resolve(WEBDAV_PASSWORD_ARG_PREFIX, ENV_WEBDAV_PASSWORD),
        trim = false,
    )
    putStringIfChanged(PreferKey.webDavDir, resolve(WEBDAV_DIR_ARG_PREFIX, ENV_WEBDAV_DIR))
    putBooleanIfChanged(
        PreferKey.syncBookProgress,
        resolve(SYNC_PROGRESS_ARG_PREFIX, ENV_SYNC_PROGRESS),
        default = true,
    )
    putBooleanIfChanged(
        PreferKey.syncBookProgressPlus,
        resolve(SYNC_PROGRESS_PLUS_ARG_PREFIX, ENV_SYNC_PROGRESS_PLUS),
        default = false,
    )
    return updatedKeys
}
