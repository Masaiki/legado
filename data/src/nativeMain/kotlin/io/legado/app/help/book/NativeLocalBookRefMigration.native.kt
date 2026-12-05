package io.legado.app.help.book

import io.legado.app.constant.AppLog
import io.legado.app.data.AppDbProviders
import io.legado.app.data.entities.Book
import io.legado.app.help.coroutine.IoDispatcher
import io.legado.app.help.file.nativeResolveStoredRef
import io.legado.app.help.file.nativeStoredLocalRef
import io.legado.app.help.file.storedRefRoot
import io.legado.app.model.fileBook.FileBookProviders
import io.legado.app.model.fileBook.resolveStoredLocalPath
import io.legado.app.utils.File
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.runBlocking

/**
 * 旧数据迁移: 把落库的容器内绝对路径 (bookUrl / origin / 章节地址 / coverUrl) 改成
 * [nativeStoredLocalRef] 的存储引用。
 *
 * iOS 的数据容器 `.../Containers/Data/Application/<UUID>` 每次覆盖安装换 UUID, 老版本按绝对路径
 * 落库的本地书升级后一律打不开 (「没有访问权限」), 封面也随之失效。
 *
 * # 哪些行会改
 * 绝对路径引用 (`file:` 或 `/` 开头) 能对应到当前容器内的文件时才改: 本就在当前存储根下的直接归一;
 * 指向旧容器 (`/Containers/Data/Application/<UUID>/…`) 的, 把余下的相对部分接到当前存储根上,
 * 且该文件确实存在。用户选定的外部目录不在容器内, 保持绝对地址不动 —— 外部路径不随应用更新移动。
 *
 * # 不需要版本号与开关
 * 没有表结构变化, 所以不是 Room Migration; 判据本身幂等 (改完的引用不再是绝对路径), 每次启动跑一遍,
 * 没有待迁移数据时只是一次查询加几次字符串判断 (外部目录的书每次都会被取出, 判定后跳过)。
 *
 * # 为什么同步跑
 * 迁移按启动时的整行快照换行; 若与书架加载/阅读并发, 期间写入的进度会被快照覆盖, 读到旧地址的界面
 * 也会打开失败。所以在启动注册链里跑完再放行界面。
 */
fun runNativeLocalBookRefMigration() {
    runBlocking(IoDispatcher) {
        try {
            migrateNativeLocalBookRefs()
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            AppLog.put("本地书地址迁移失败\n${e.message}", e)
        }
    }
}

/** 见 [runNativeLocalBookRefMigration]。单本失败只记日志, 不影响其余书。 */
suspend fun migrateNativeLocalBookRefs() {
    for (book in AppDbProviders.get().bookDao.booksWithAbsoluteLocalRefs()) {
        try {
            migrateBook(book)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            AppLog.put("本地书地址迁移失败: ${book.name}\n${e.message}", e)
        }
    }
}

private suspend fun migrateBook(book: Book) {
    val db = AppDbProviders.get()
    val oldRef = book.bookUrl
    val newRef = migratedFileRef(oldRef) ?: oldRef
    // 现有封面文件 (当前容器内的实际位置): 绝对路径的按容器换算, 已是派生引用的随地址改名
    val oldCoverFile = book.coverUrl?.let { cover ->
        containerFilePath(cover)
            ?: resolveStoredLocalPath(cover).takeIf { newRef != oldRef && cover == coverRefOf(oldRef) }
    }
    if (newRef == oldRef && oldCoverFile == null) return
    // 新地址已被另一行占着 (旧版遗留的重复导入): 换行会经 REPLACE 连带删掉那行的章节, 留给用户自己删
    if (newRef != oldRef && db.bookDao.has(newRef)) return
    val newCoverRef = if (oldCoverFile != null) coverRefOf(newRef) else book.coverUrl
    val newBook = book.copy(
        bookUrl = newRef,
        // 本地书 origin 与 bookUrl 同值 (见 FileBookLocalImportShared.importLocalFile); 被书源地址占用时不动
        origin = if (book.origin == oldRef) newRef else book.origin,
        coverUrl = newCoverRef,
    )
    if (newRef == oldRef) {
        db.bookDao.update(newBook)
    } else {
        // `books` 上有 UNIQUE(name, author), 新旧两行同名同作者: 插入新行会经 REPLACE 先删旧行,
        // `chapters.bookUrl` 外键 ON DELETE CASCADE 随即删掉旧章节。所以章节先读进内存, 换行后写回;
        // 目录书/音视频书的章节地址本身也是文件引用, 一并换算
        val chapters = db.bookChapterDao.getChapterList(oldRef)
        db.runInTransactionSuspending {
            db.bookDao.replace(book, newBook)
            if (chapters.isNotEmpty()) {
                db.bookChapterDao.insert(
                    *chapters.map {
                        it.copy(bookUrl = newRef, url = migratedFileRef(it.url) ?: it.url)
                    }.toTypedArray()
                )
            }
        }
    }
    // 封面文件名由 md5(bookUrl) 派生: 库已提交后再改名。改名失败只是封面缺失 (打开书时会重新提取),
    // 不会出现库里指着旧名、文件却已挪走的错位
    if (oldCoverFile != null && newCoverRef != null) {
        val target = resolveStoredLocalPath(newCoverRef)
        if (target != oldCoverFile && File(oldCoverFile).exists()) {
            File(target).parentFile?.mkdirs()
            File(oldCoverFile).renameTo(File(target))
        }
    }
}

private fun coverRefOf(bookUrl: String): String = FileBookProviders.get().getCoverPath(bookUrl)

/** 绝对路径引用 → 新的存储引用; 不在容器内 (外部目录) 或文件已不在时 null。 */
private fun migratedFileRef(ref: String): String? {
    val path = containerFilePath(ref) ?: return null
    if (!File(path).exists()) return null
    return nativeStoredLocalRef(path).takeUnless { it.startsWith("file:") }
}

/**
 * 绝对路径引用 → 当前容器内对应的路径: 本就在当前存储根下的原样返回; 指向旧容器的把余下部分
 * 接到当前存储根上; 其余 (外部目录、非绝对路径引用) 返回 null。
 */
private fun containerFilePath(ref: String): String? {
    if (!ref.startsWith("file:") && !ref.startsWith('/')) return null
    val path = nativeResolveStoredRef(ref) ?: return null
    if (!nativeStoredLocalRef(path).startsWith("file:")) return path
    val container = LEGACY_CONTAINER.find(path) ?: return null
    return storedRefRoot() + "/" + path.substring(container.range.last + 1)
}

/** iOS 数据容器根: `/Containers/Data/Application/<UUID>/` (模拟器与真机同形)。 */
private val LEGACY_CONTAINER = Regex("/Containers/Data/Application/[0-9A-Fa-f-]{36}/")
