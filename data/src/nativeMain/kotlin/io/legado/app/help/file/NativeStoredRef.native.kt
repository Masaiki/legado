package io.legado.app.help.file

import io.legado.app.help.config.LEGACY_COVER_CACHE_REF_SEGMENT
import io.legado.app.help.config.OLD_COVERS_REF_SEGMENT
import io.legado.app.help.config.resolveImagePath
import io.legado.app.utils.File

/**
 * iOS / 鸿蒙的本地文件**存储引用**归一 (约定与桌面端 [desktopStoredLocalRef] /
 * [desktopResolveStoredRef] 一致, 实现各自独立: 桌面用 java.io.File + URI, 这里用
 * [io.legado.app.utils.File])。落库字段: Book.bookUrl / Book.origin / Book.coverUrl / BookChapter.url。
 *
 * # 为什么不能存绝对路径
 * iOS 的数据容器路径形如 `.../Containers/Data/Application/<UUID>`, **每次覆盖安装 UUID 都会变**,
 * 容器内容虽然保留, 之前落库的绝对 `file://` 地址却全部失效, 打开本地书报「没有访问权限」。
 *
 * # 归一规则
 * - 封面目录 [AppFilesDir.coversDir] 下 → `oldCovers/<name>` (与桌面端同一封面命名空间,
 *   展示端经 [resolveImagePath] 解析; `covers/` 是自定义封面图集的保留段, 不可复用)
 * - 存储根 [storedRefRoot] 下 → 正斜杠相对引用, 如 `Documents/books/x.txt`、
 *   `Library/Application Support/ShareImports/x.epub`; 容器搬家后仍能解析
 * - 其余 (用户选定的外部目录) → `file:` URI; 外部路径不随应用更新移动, 原样保留
 */
fun nativeStoredLocalRef(path: String): String {
    val abs = File(path).absolutePath
    val covers = AppFilesDirs.get().coversDir
    if (covers != null) {
        relativeTo(abs, covers)?.let { return "$OLD_COVERS_REF_SEGMENT/$it" }
    }
    relativeTo(abs, storedRefRoot())?.let { return it }
    return "file://$abs"
}

/**
 * 解析存储引用为本地绝对路径 ([nativeStoredLocalRef] 的逆, 兼容旧数据):
 * - `file:` URI → 剥 scheme (含 `file://host/path` 形态)
 * - 绝对路径 → 原样 (旧数据)
 * - `oldCovers/` (兼容 `coverCache/`) → 封面目录下
 * - 其余相对引用 → [storedRefRoot] 下; 含 `..` 段的拒绝
 * - 其它 scheme (`http(s):`、`webDav::`、`content:` 等) 与空串 → null (不是本地文件)
 */
fun nativeResolveStoredRef(ref: String): String? {
    if (ref.startsWith("file:")) {
        // "file:///a/b.txt" -> "/a/b.txt"; "file://localhost/a/b.txt" -> "/a/b.txt"
        val afterScheme = ref.substringAfter("file://")
        val slashIdx = afterScheme.indexOf('/')
        return if (slashIdx > 0) afterScheme.substring(slashIdx) else afterScheme
    }
    if (ref.startsWith('/')) return ref
    if (ref.isEmpty() || SCHEME.containsMatchIn(ref)) return null
    val segments = ref.split('/').filter { it.isNotEmpty() && it != "." }
    if (segments.isEmpty() || ".." in segments) return null
    val first = segments.first()
    if (first == OLD_COVERS_REF_SEGMENT || first == LEGACY_COVER_CACHE_REF_SEGMENT) {
        return resolveImagePath(ref)
    }
    return storedRefRoot() + "/" + segments.joinToString("/")
}

/**
 * 存储引用的根: [AppFilesDir.filesDir] 的上级目录。iOS 上 filesDir 是 `Documents`, 上级即
 * 数据容器根 `.../Application/<UUID>` (`Library/`、`tmp/` 与 `Documents/` 同在其下);
 * 鸿蒙为 hap 沙盒目录 (`files/`、`cache/` 同在其下)。
 */
internal fun storedRefRoot(): String {
    val files = AppFilesDirs.get().filesDir.trimEnd('/')
    return files.substringBeforeLast('/', files)
}

/**
 * [path] 在 [dir] 下时返回正斜杠相对路径, 否则 null。
 *
 * 两侧都按原样与规范化 (`/var` → `/private/var` 等符号链接展开) 各比一次:
 * [File.absolutePath] 只对已存在的文件规范化, 而目标文件可能尚未落盘 (如封面写入前取引用)。
 */
private fun relativeTo(path: String, dir: String): String? {
    val rawDir = dir.trimEnd('/')
    val canonicalDir = File(rawDir).absolutePath.trimEnd('/')
    for (prefix in setOf(rawDir, canonicalDir)) {
        if (path.startsWith("$prefix/")) {
            return path.substring(prefix.length + 1).takeIf { it.isNotEmpty() }
        }
    }
    return null
}

/** URI scheme 前缀 (`http:`、`content:`、`webDav::` 等); `file:` 已先行处理。 */
private val SCHEME = Regex("^[A-Za-z][A-Za-z0-9+.-]*:")
