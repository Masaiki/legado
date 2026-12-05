package io.legado.app.help.book

import io.legado.app.data.AppDbProviders
import io.legado.app.data.entities.Book
import io.legado.app.help.coroutine.IoDispatcher
import io.legado.app.help.file.AppFilesDirs
import io.legado.app.help.file.nativeResolveStoredRef
import io.legado.app.help.file.nativeStoredLocalRef
import io.legado.app.model.fileBook.FileBookProviders
import io.legado.app.utils.File
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch

/**
 * 旧数据迁移: 把沙盒内本地书的绝对 `file://` 地址改成 [nativeStoredLocalRef] 的相对引用。
 *
 * iOS 的数据容器 `.../Application/<UUID>/Documents` 每次覆盖安装换 UUID, 老版本按绝对路径落库的
 * 本地书升级后一律打不开 (「没有访问权限」); 鸿蒙 `filesDir` 同理。迁移后地址与容器无关。
 *
 * # 只改能证明是沙盒副本的行
 * 判据三条同时成立: 存储引用的文件名 == [Book.originName]、其父目录名为 `books`、
 * 且 `{filesDir}/books/{originName}` 确实存在。用户选定的外部目录里的书不满足第三条,
 * 保持绝对地址不动 —— 外部路径不随应用更新移动, 改成相对反而会错。
 *
 * # 不需要版本号与开关
 * 没有表结构变化, 所以不是 Room Migration; 判据本身幂等 (改完的行不再以 `file:` 开头),
 * 没有可迁移的行时只是一次带索引的空查询, 每次启动跑一遍即可, 也能顺带修好由旧版本写入的新行。
 *
 * # 为什么不是 update
 * `bookUrl` 是 `books` 主键, 不能原地改; 换行时章节也得跟着搬, 细节见 [rebindBookRef]。
 */
/** 启动链调用一次 (非 suspend 入口): 在 IO 上跑 [migrateNativeLocalBookRefs], 失败不影响启动。 */
fun launchNativeLocalBookRefMigration() {
    migrationScope.launch { migrateNativeLocalBookRefs() }
}

private val migrationScope = CoroutineScope(SupervisorJob() + IoDispatcher)

/** 见 [launchNativeLocalBookRefMigration]; 直接调用供测试与宿主自行编排启动顺序时用。 */
suspend fun migrateNativeLocalBookRefs() {
    val bookDao = AppDbProviders.get().bookDao
    val candidates = runCatching { bookDao.localBooksWithPathRef() }.getOrNull() ?: return
    if (candidates.isEmpty()) return
    val booksDir = File(AppFilesDirs.get().filesDir, "books")
    for (book in candidates) {
        val newRef = sandboxRelativeRef(book, booksDir) ?: continue
        if (newRef == book.bookUrl) continue
        // 新地址已被另一行占着 (旧版遗留的重复导入): 插入是 REPLACE, 会连带级联删掉那行的章节,
        // 宁可把这条旧行留着不动, 交给用户自己删
        if (bookDao.has(newRef)) continue
        runCatching { rebindBookRef(book, newRef) }
    }
}

/**
 * 该书在沙盒 `books/` 下的相对引用; 不是沙盒副本 (或副本已不在) 时返回 null。
 */
private fun sandboxRelativeRef(book: Book, booksDir: File): String? {
    val originName = book.originName
    if (originName.isEmpty()) return null
    val storedPath = nativeResolveStoredRef(book.bookUrl) ?: return null
    val stored = File(storedPath)
    if (stored.name != originName) return null
    if (File(stored.parent ?: return null).name != "books") return null
    val sandboxCopy = File(booksDir, originName)
    if (!sandboxCopy.exists()) return null
    return nativeStoredLocalRef(sandboxCopy.absolutePath)
}

/**
 * 换地址: 章节先取出来, 旧行连同其章节一起让位, 再把章节按新地址写回 —— 同一事务。
 *
 * `books` 上有 `UNIQUE(name, author)`: 新旧两行是同一本书, 名字作者相同, 所以 `@Insert(REPLACE)`
 * 会先删掉旧行来解冲突, `chapters.bookUrl` 外键 `ON DELETE CASCADE` 随即把旧章节一并删掉 ——
 * 原地 `update chapters set bookUrl` 来不及执行。所以章节必须先读进内存, 换完地址再写回。
 *
 * [Book.origin] 对本地书与 bookUrl 同值 (见 `FileBookLocalImportShared.importLocalFile`), 一并换;
 * 被书源地址占用时 (非本地书走到这里) 不动。封面文件名由 `md5(bookUrl)` 派生, 地址变了名字也变,
 * 所以存在旧封面就改名过去, 并把 [Book.coverUrl] 一并归一成相对引用。
 */
private suspend fun rebindBookRef(book: Book, newRef: String) {
    val oldRef = book.bookUrl
    val newCoverUrl = migrateCover(book, newRef)
    val newBook = book.copy(
        bookUrl = newRef,
        origin = if (book.origin == oldRef) newRef else book.origin,
        coverUrl = newCoverUrl,
    )
    val db = AppDbProviders.get()
    val chapters = db.bookChapterDao.getChapterList(oldRef)
    db.runInTransactionSuspending {
        // 删旧行 + 插新行 (旧行的章节随级联一并清掉, 已在 chapters 里备着)
        db.bookDao.replace(book, newBook)
        if (chapters.isNotEmpty()) {
            db.bookChapterDao.insert(
                *chapters.map { it.copy(bookUrl = newRef) }.toTypedArray()
            )
        }
    }
}

/**
 * 旧封面文件改名到新地址派生的文件名, 返回归一后的 [Book.coverUrl];
 * 没有封面或封面不在沙盒内时原样返回。
 */
private fun migrateCover(book: Book, newRef: String): String? {
    val coverUrl = book.coverUrl
    if (coverUrl.isNullOrEmpty()) return coverUrl
    val oldPath = nativeResolveStoredRef(coverUrl) ?: return coverUrl
    val oldFile = File(oldPath)
    if (!oldFile.exists()) return coverUrl
    val newPath = runCatching { FileBookProviders.get().getCoverPath(newRef) }.getOrNull()
        ?: return nativeStoredLocalRef(oldPath)
    if (newPath != oldPath) {
        // 改名失败 (权限/同名占用) 时照旧指向老文件, 只把引用归一成相对
        if (!runCatching { oldFile.renameTo(File(newPath)) }.getOrDefault(false)) {
            return nativeStoredLocalRef(oldPath)
        }
    }
    return nativeStoredLocalRef(newPath)
}
