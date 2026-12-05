package io.legado.app.help.file

import io.legado.app.utils.File

/**
 * iOS / 鸿蒙的本地文件**存储引用**归一 (口径与桌面端 [desktopStoredLocalRef] /
 * [desktopResolveStoredRef] 一致, 实现各自独立: 桌面用 java.io.File + URI, 这里用
 * [io.legado.app.utils.File])。
 *
 * # 为什么不能存绝对路径
 * iOS 的数据容器路径形如 `.../Containers/Data/Application/<UUID>/Documents`, **每次覆盖安装
 * UUID 都会变**, 容器内容虽然保留, 之前落库的绝对 `file://` 地址却全部失效, 打开本地书报
 * 「没有访问权限」。鸿蒙的 `filesDir` 同理随应用更新变化。
 *
 * # 归一规则
 * - 文件在 [AppFilesDir.filesDir] 下 (应用自管的 `books/` 等目录) → 存正斜杠相对引用,
 *   如 `books/x.txt`; 容器搬家后仍能解析。
 * - 其余 (用户选定的外部目录) → 存 `file:` URI; 外部路径不随应用更新移动, 原样保留。
 */
fun nativeStoredLocalRef(path: String): String {
    val abs = File(path).absolutePath
    val rootPrefix = File(AppFilesDirs.get().filesDir).absolutePath.trimEnd('/') + "/"
    if (abs.startsWith(rootPrefix)) {
        return abs.substring(rootPrefix.length)
    }
    return "file://$abs"
}

/**
 * 解析存储引用为本地绝对路径 ([nativeStoredLocalRef] 的逆, 兼容旧数据):
 * - 相对引用 (不带 scheme, 不以 `/` 开头) → [AppFilesDir.filesDir] 下解析
 * - `file:` URI → 剥 scheme (含 `file://host/path` 形态)
 * - 绝对路径 → 原样 (旧数据)
 * - `http(s):` → null (网络书源, 非本地)
 */
fun nativeResolveStoredRef(ref: String): String? = when {
    ref.startsWith("http:") || ref.startsWith("https:") -> null
    ref.startsWith("file:") -> {
        // "file:///a/b.txt" -> "/a/b.txt"; "file://localhost/a/b.txt" -> "/a/b.txt"
        val afterScheme = ref.substringAfter("file://")
        val slashIdx = afterScheme.indexOf('/')
        if (slashIdx > 0) afterScheme.substring(slashIdx) else afterScheme
    }

    ref.startsWith('/') -> ref
    ref.isEmpty() -> null
    else -> File(AppFilesDirs.get().filesDir, ref).absolutePath
}
