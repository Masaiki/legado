package io.legado.app.api.controller

import io.legado.app.api.ReturnData
import io.legado.app.api.controller.BookController.getImg
import io.legado.app.api.controller.ReadBookStateProviders.getOrNull
import io.legado.app.constant.AppLog
import io.legado.app.constant.BookType
import io.legado.app.data.AppDbProviders
import io.legado.app.data.entities.Book
import io.legado.app.data.entities.BookChapter
import io.legado.app.data.entities.BookProgress
import io.legado.app.data.entities.BookSource
import io.legado.app.exception.InvalidBooksDirException
import io.legado.app.help.AppWebDavShared
import io.legado.app.help.CacheManager
import io.legado.app.help.JsExtensionsPlatform
import io.legado.app.help.book.BookChapterLoader
import io.legado.app.help.book.BookHelpProviders
import io.legado.app.help.book.BookStorageProviders
import io.legado.app.help.book.ContentProcessorProviders
import io.legado.app.help.book.LocalBookLocators
import io.legado.app.help.book.addType
import io.legado.app.help.book.isLocal
import io.legado.app.help.book.removeType
import io.legado.app.help.config.AppConfigProviders
import io.legado.app.help.coroutine.printStackTraceOnDebug
import io.legado.app.model.fileBook.FileBook
import io.legado.app.model.fileBook.FileBookProviders
import io.legado.app.model.webBook.WebBook
import io.legado.app.utils.GSON
import io.legado.app.utils.cnCompare
import io.legado.app.utils.fromJsonObject
import io.legado.app.utils.isSecurityException
import io.legado.app.utils.stackTraceStr
import io.legado.app.utils.systemCurrentTimeMillis
import kotlinx.atomicfu.locks.SynchronizedObject
import kotlinx.atomicfu.locks.synchronized
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.longOrNull
import kotlin.collections.getOrNull
import kotlin.concurrent.Volatile
import kotlin.math.abs
import kotlin.text.getOrNull

/**
 * 书籍 Web 接口 (shared commonMain 下沉版)。
 *
 * 原 app 端实现 13 个方法, 其中 11 个纯业务方法下沉本文件, 2 个图片方法
 * (getCover/getImg) 依赖 android.graphics.Bitmap + Glide/ImageProvider (Android-only),
 * 通过 [ImageControllerProvider] 接口注入, 由 app 端注册 actual 实现, shared 端仅做委托。
 *
 * 下沉模式参考 [BookSourceController]:
 * - `appDb.bookDao` / `appDb.bookGroupDao` / `appDb.bookChapterDao` / `appDb.bookSourceDao`
 *   → `AppDbProviders.get().bookDao` 等 (DAO 已下沉 commonMain)
 * - `AppConfig.bookshelfSort` → `AppConfigProviders.get().bookshelfSort`
 * - `BookHelp.getContent` → `BookHelpProviders.get().getContent`
 * - `ContentProcessor.get(name, origin).getContent(..., includeTitle = false)`
 *   → `ContentProcessorProviders.get().getContent(book, chapter, content, includeTitle, useReplace)`
 *   (ContentProcessorAccessor 新增 includeTitle 重载, 由各平台 actual 透传)
 * - `AppWebDav.uploadBookProgress` → `AppWebDavShared.uploadBookProgress`
 * - `FileBook.getChapterList` / `FileBook.importLocalFile` → 直接调用 (object FileBook 已下沉)
 * - `FileBook.saveBookFile(File(fileData).inputStream(), fileName)`
 *   → `FileBookProviders.get().saveBookFileFromPath(fileData, fileName)`
 *   (FileBookAccessor 新增 saveBookFileFromPath 重载, commonMain 无法直接 File.inputStream())
 * - `WebBook.getBookInfoAwait` / `getChapterListAwait` / `getContentAwait` → 直接调用 (已下沉)
 * - `CacheManager.put/delete/get` → 直接调用 (已下沉)
 * - `String.cnCompare` → 直接调用 (已下沉 commonMain, expect/actual 分派 ICU)
 * - `book.save()` / `book.delete()` 扩展 (app 端 BookExtensions.kt, 依赖 appDb/ReadBook)
 *   → 内联展开为 AppDbProviders.get().bookDao 操作 + ReadBookStateProvider (ReadBook 单例未下沉)
 * - `ReadBook.book` / `ReadBook.webBookProgress` → [ReadBookStateProvider] 注入
 *   (ReadBook 单例未下沉 commonMain, 通过 provider 桥接; desktop/iOS/鸿蒙未注册时跳过同步)
 * - `System.currentTimeMillis()` → `systemCurrentTimeMillis()` (expect/actual)
 *
 * 行为与原 app 端逐字等价, 仅多一层 provider 间接。消费方 import 不变。
 */
object BookController {

    /** 目录/书源切换串行化，防止同一 bookUrl 的并发请求交叉覆盖 Book 与 chapters。 */
    private val catalogMutationMutex = Mutex()

    /** 云端进度拉取抽象，默认委托 [AppWebDavShared]，测试可替换为内存桩。 */
    internal interface CloudProgressSyncPort {
        fun isEnabled(): Boolean
        suspend fun syncAllShelfProgress()
        suspend fun fetchBookProgress(book: Book): BookProgress?
        fun currentTimeMillis(): Long
        suspend fun fetchBookProgressForWrite(book: Book): BookProgress? = fetchBookProgress(book)
        suspend fun uploadBookProgress(progress: BookProgress): Boolean
    }

    private object DefaultCloudProgressSyncPort : CloudProgressSyncPort {
        override fun isEnabled(): Boolean =
            AppConfigProviders.get().syncBookProgress && AppWebDavShared.isOk

        override suspend fun syncAllShelfProgress() {
            AppWebDavShared.downloadAllBookProgress()
        }

        override suspend fun fetchBookProgress(book: Book): BookProgress? =
            AppWebDavShared.getBookProgress(book)

        override suspend fun fetchBookProgressForWrite(book: Book): BookProgress? =
            AppWebDavShared.getBookProgressForWrite(book)

        override suspend fun uploadBookProgress(progress: BookProgress): Boolean {
            var uploaded = false
            AppWebDavShared.uploadBookProgress(progress) { uploaded = true }
            return uploaded
        }

        override fun currentTimeMillis(): Long = systemCurrentTimeMillis()
    }

    internal const val PROGRESS_SYNC_THROTTLE_MS = 15_000L
    private const val MAX_BOOK_SYNC_CACHE_SIZE = 256
    private const val MAX_TEMP_BOOK_CATALOGS = 16

    private data class TempBookCatalog(
        val book: Book,
        val chapters: List<BookChapter>,
    )

    @Volatile
    internal var cloudProgressSyncPort: CloudProgressSyncPort = DefaultCloudProgressSyncPort

    private val shelfProgressMutex = Mutex()

    @Volatile
    private var lastShelfProgressSyncAt: Long = Long.MIN_VALUE

    private val bookSyncMapLock = SynchronizedObject()
    private val lastBookProgressSyncAt = HashMap<String, Long>()
    private val tempBookCatalogsLock = SynchronizedObject()
    private val tempBookCatalogs = LinkedHashMap<String, TempBookCatalog>()

    private fun getTempBookCatalog(bookUrl: String): TempBookCatalog? =
        synchronized(tempBookCatalogsLock) {
            tempBookCatalogs[bookUrl]
        }

    private fun putTempBookCatalog(book: Book, chapters: List<BookChapter>) {
        synchronized(tempBookCatalogsLock) {
            tempBookCatalogs.remove(book.bookUrl)
            if (tempBookCatalogs.size >= MAX_TEMP_BOOK_CATALOGS) {
                tempBookCatalogs.keys.firstOrNull()?.let { tempBookCatalogs.remove(it) }
            }
            tempBookCatalogs[book.bookUrl] = TempBookCatalog(book, chapters)
        }
    }

    private fun removeTempBookCatalog(bookUrl: String): TempBookCatalog? =
        synchronized(tempBookCatalogsLock) {
            tempBookCatalogs.remove(bookUrl)
        }

    private fun isSameReadingPosition(a: BookProgress, b: BookProgress): Boolean =
        a.durChapterIndex == b.durChapterIndex &&
            abs(a.durChapterPos.toLong()) == abs(b.durChapterPos.toLong())

    internal fun resetProgressSyncStateForTest(
        port: CloudProgressSyncPort = DefaultCloudProgressSyncPort,
    ) {
        cloudProgressSyncPort = port
        lastShelfProgressSyncAt = Long.MIN_VALUE
        synchronized(bookSyncMapLock) {
            lastBookProgressSyncAt.clear()
        }
        synchronized(tempBookCatalogsLock) {
            tempBookCatalogs.clear()
        }
    }

    /**
     * 书架接口节流拉取全部云端进度（单飞 + 短窗口缓存，避免切分组/频繁刷新反复打 WebDAV）。
     */
    private suspend fun syncShelfProgressIfDue() {
        val port = cloudProgressSyncPort
        if (!port.isEnabled()) return
        val now = port.currentTimeMillis()
        if (lastShelfProgressSyncAt != Long.MIN_VALUE &&
            now - lastShelfProgressSyncAt < PROGRESS_SYNC_THROTTLE_MS
        ) {
            return
        }
        shelfProgressMutex.withLock {
            val lockedNow = port.currentTimeMillis()
            if (lastShelfProgressSyncAt != Long.MIN_VALUE &&
                lockedNow - lastShelfProgressSyncAt < PROGRESS_SYNC_THROTTLE_MS
            ) {
                return
            }
            lastShelfProgressSyncAt = lockedNow
            runCatching { port.syncAllShelfProgress() }.onFailure {
                currentCoroutineContext().ensureActive()
                AppLog.putDebug("BookController: syncShelfProgress failed: ${it.message}")
            }
        }
    }

    /**
     * 打开目录或获取正文时按单本书拉取云端进度，仅当云端 durChapterTime 严格更新且书籍在书架时写回 DB。
     */
    private suspend fun syncBookProgressIfDue(bookUrl: String) {
        val port = cloudProgressSyncPort
        if (!port.isEnabled()) return
        val now = port.currentTimeMillis()
        val recentlySynced = synchronized(bookSyncMapLock) {
            val prev = lastBookProgressSyncAt[bookUrl]
            if (prev != null && now - prev < PROGRESS_SYNC_THROTTLE_MS) {
                true
            } else {
                if (lastBookProgressSyncAt.size >= MAX_BOOK_SYNC_CACHE_SIZE) {
                    lastBookProgressSyncAt.entries.removeAll {
                        now - it.value >= PROGRESS_SYNC_THROTTLE_MS
                    }
                    if (lastBookProgressSyncAt.size >= MAX_BOOK_SYNC_CACHE_SIZE) {
                        lastBookProgressSyncAt.clear()
                    }
                }
                lastBookProgressSyncAt[bookUrl] = now
                false
            }
        }
        if (recentlySynced) return

        val bookDao = AppDbProviders.get().bookDao
        val book = bookDao.getBook(bookUrl) ?: return
        if ((book.type and BookType.notShelf) > 0) return

        val progress = runCatching { port.fetchBookProgress(book) }
            .onFailure {
                currentCoroutineContext().ensureActive()
                AppLog.putDebug("BookController: fetchBookProgress failed: ${it.message}")
            }
            .getOrNull() ?: return
        if (progress.durChapterTime <= book.durChapterTime) return

        withProgressLock(book.name, book.author) {
            // 跨网络期间可能已有本地 saveBookProgress 写入，重查最新行再按进度列 PATCH
            val latest = bookDao.getBook(bookUrl) ?: return@withProgressLock
            if ((latest.type and BookType.notShelf) > 0) return@withProgressLock
            if (progress.durChapterTime <= latest.durChapterTime) return@withProgressLock
            bookDao.updateProgress(
                bookUrl = latest.bookUrl,
                durChapterIndex = progress.durChapterIndex,
                durChapterPos = progress.durChapterPos,
                durChapterTime = progress.durChapterTime,
                durChapterTitle = progress.durChapterTitle,
            )
            bookDao.upSyncTime(latest.bookUrl, port.currentTimeMillis())
        }
    }

    private fun markBookProgressSynced(bookUrl: String) {
        val now = cloudProgressSyncPort.currentTimeMillis()
        synchronized(bookSyncMapLock) {
            lastBookProgressSyncAt[bookUrl] = now
        }
    }

    /*
    * 分组号及名称
     */
    suspend fun groups(): ReturnData {
        val returnData = ReturnData()
        return returnData.setData(AppDbProviders.get().bookGroupDao.all())
    }

    /**
     * 通过group id获取书籍
     *
     * 空分组返回空数组而非 setErrorMsg: 「这个分组一本书都没有」不是错误, 报错会让 web 端
     * 弹红色 toast 并停在上一个分组的列表上 (原 app 端返回 "未找到", 前端只好去 includes 匹配文案)。
     */
    suspend fun getBooks(parameters: Map<String, List<String>>): ReturnData {
        syncShelfProgressIfDue()
        val groupId = parameters["groupId"]?.firstOrNull()?.toLong()
        val books = if (groupId == null) {
            AppDbProviders.get().bookDao.all().filterNot { (it.type and BookType.notShelf) > 0 }
        } else {
            AppDbProviders.get().bookDao.flowByGroup(groupId).first()
        }
        val data = when (AppConfigProviders.get().bookshelfSort) {
            1 -> books.sortedByDescending { it.latestChapterTime }
            2 -> books.sortedWith { o1, o2 ->
                o1.name.cnCompare(o2.name)
            }

            3 -> books.sortedBy { it.order }
            else -> books.sortedByDescending { it.durChapterTime }
        }
        return ReturnData().setData(data)
    }

    /**
     * 获取封面
     *
     * 依赖 android.graphics.Bitmap + Glide (ImageLoader.loadBitmap), 通过
     * [ImageControllerProvider] 注入由 app 端 actual 实现, 本方法仅做参数解析与委托。
     *
     * 原版失败时回退默认封面并 setData 成功 (web 端封面加载失败也能显示默认图);
     * 默认封面位图经 [ImageControllerProvider.defaultCoverBytes] 取内置兜底封面字节。
     */
    suspend fun getCover(parameters: Map<String, List<String>>): ReturnData {
        val returnData = ReturnData()
        val coverPath = parameters["path"]?.firstOrNull()
        val bytes = ImageControllerProviders.get().getCover(coverPath)
            ?.takeIf(::isValidCoverImageBytes)
        if (bytes != null) {
            returnData.setData(bytes)
        } else {
            // 原版 BookController.getCover 失败时回退默认封面 (对照 archive:76-95, 失败分支
            // 试 defaultCoverBitmap/内置图后 setData 成功); 默认封面字节经 provider 注入
            // (composeResources 归 :ui, 见 ImageControllerProvider.defaultCoverBytes)
            val defaultBytes = try {
                ImageControllerProviders.get().defaultCoverBytes()
            } catch (e: Exception) {
                null
            }
            if (defaultBytes != null) {
                returnData.setData(defaultBytes)
            } else {
                returnData.setErrorMsg("getCover error")
            }
        }
        return returnData
    }

    /**
     * 校验封面字节流是否为浏览器可解码的图片格式（过滤 HTML 错误页/空包等非图片 HTTP 200 响应），
     * 避免直接回传导致浏览器触发破图图标而不走默认封面兜底。
     *
     * SVG 有意不放行: 字节响应一律按 `image/png` 发出, 浏览器不会把它当 SVG 渲染; 而改成原样按
     * `image/svg+xml` 回传的话, 书源给的 SVG 在用户直接打开 `/cover` 地址时可在 Web 服务同源下执行脚本。
     */
    private fun isValidCoverImageBytes(bytes: ByteArray): Boolean {
        if (bytes.size < 4) return false
        val b0 = bytes[0].toInt() and 0xFF
        val b1 = bytes[1].toInt() and 0xFF
        val b2 = bytes[2].toInt() and 0xFF
        val b3 = bytes[3].toInt() and 0xFF
        // JPEG: FF D8 FF
        if (b0 == 0xFF && b1 == 0xD8 && b2 == 0xFF) return true
        // PNG: 89 50 4E 47
        if (b0 == 0x89 && b1 == 0x50 && b2 == 0x4E && b3 == 0x47) return true
        // GIF: GIF8
        if (b0 == 0x47 && b1 == 0x49 && b2 == 0x46 && b3 == 0x38) return true
        // BMP: BM
        if (b0 == 0x42 && b1 == 0x4D) return true
        // ICO: 00 00 01 00
        if (b0 == 0x00 && b1 == 0x00 && b2 == 0x01 && b3 == 0x00) return true
        // WebP: RIFF....WEBP
        if (bytes.size >= 12 &&
            b0 == 0x52 && b1 == 0x49 && b2 == 0x46 && b3 == 0x46 &&
            bytes[8] == 'W'.code.toByte() && bytes[9] == 'E'.code.toByte() &&
            bytes[10] == 'B'.code.toByte() && bytes[11] == 'P'.code.toByte()
        ) return true
        // AVIF / HEIC / HEIF: ....ftyp
        if (bytes.size >= 12 &&
            bytes[4] == 'f'.code.toByte() && bytes[5] == 't'.code.toByte() &&
            bytes[6] == 'y'.code.toByte() && bytes[7] == 'p'.code.toByte()
        ) return true
        return false
    }

    /**
     * 获取正文图片
     *
     * 依赖 android.graphics.Bitmap + ImageProvider, 通过 [ImageControllerProvider]
     * 注入由 app 端 actual 实现 (内部缓存 book/bookSource 状态, 与原 app 端 getImg 一致)。
     */
    suspend fun getImg(parameters: Map<String, List<String>>): ReturnData {
        val returnData = ReturnData()
        val bookUrl = parameters["url"]?.firstOrNull()
            ?: return returnData.setErrorMsg("bookUrl为空")
        val src = parameters["path"]?.firstOrNull()
            ?: return returnData.setErrorMsg("图片链接为空")
        val width = parameters["width"]?.firstOrNull()?.toInt() ?: 640
        // provider 接口无法区分"查无此书"与"取图失败", 这里按原版口径先校验一次;
        // 与原版一样只在 bookUrl 变化时查库, 稳态无额外查询。
        if (lastImgBookUrl != bookUrl) {
            val exists = AppDbProviders.get().bookDao.getBook(bookUrl) != null ||
                getTempBookCatalog(bookUrl) != null
            if (!exists) return returnData.setErrorMsg("bookUrl不对")
            lastImgBookUrl = bookUrl
        }
        val bytes = ImageControllerProviders.get().getImg(bookUrl, src, width)
        return if (bytes != null) {
            returnData.setData(bytes)
        } else {
            returnData.setErrorMsg("getImg error")
        }
    }

    /** [getImg] 上次校验通过的 bookUrl (对齐原版 BookController 的 bookUrl 缓存, 避免每张图查库)。 */
    private var lastImgBookUrl: String = ""

    /**
     * 更新目录
     */
    suspend fun refreshToc(parameters: Map<String, List<String>>): ReturnData =
        catalogMutationMutex.withLock {
            val returnData = ReturnData()
            try {
                val bookUrl = parameters["url"]?.firstOrNull()
                    ?: return@withLock returnData.setErrorMsg("参数url不能为空，请指定书籍地址")
                val bookDao = AppDbProviders.get().bookDao
                val oldBook = bookDao.getBook(bookUrl)
                val requestedOrigin =
                    parameters["origin"]?.firstOrNull()?.takeIf { it.isNotBlank() }
                val source = when {
                    oldBook?.isLocal == true -> null
                    requestedOrigin != null -> AppDbProviders.get().bookSourceDao.getBookSource(
                        requestedOrigin
                    )

                    oldBook != null -> AppDbProviders.get().bookSourceDao.getBookSource(oldBook.origin)
                    else -> resolveSourceByUniqueLongestPrefix(bookUrl).getOrElse {
                        return@withLock returnData.setErrorMsg(it.message ?: "无法唯一确定书源")
                    }
                }
                if (oldBook?.isLocal != true && source == null) {
                    return@withLock returnData.setErrorMsg("未找到对应书源,请换源")
                }

                val sourceChanged =
                    oldBook != null && source != null && oldBook.origin != source.bookSourceUrl
                val book = if (oldBook == null) {
                    Book(
                        bookUrl = bookUrl,
                        origin = source!!.bookSourceUrl,
                        originName = parameters["originName"]?.firstOrNull()
                            ?: source.bookSourceName,
                        name = parameters["name"]?.firstOrNull().orEmpty(),
                        author = parameters["author"]?.firstOrNull().orEmpty(),
                        tocUrl = parameters["tocUrl"]?.firstOrNull().orEmpty(),
                        type = parameters["type"]?.firstOrNull()?.toIntOrNull() ?: BookType.text,
                        coverUrl = parameters["coverUrl"]?.firstOrNull(),
                        intro = parameters["intro"]?.firstOrNull(),
                        kind = parameters["kind"]?.firstOrNull(),
                        wordCount = parameters["wordCount"]?.firstOrNull(),
                        variable = parameters["variable"]?.firstOrNull(),
                    ).apply { addType(BookType.notShelf) }
                } else if (sourceChanged) {
                    val previous = oldBook
                    previous.copy(
                        origin = source.bookSourceUrl,
                        originName = parameters["originName"]?.firstOrNull()
                            ?: source.bookSourceName,
                        tocUrl = parameters["tocUrl"]?.firstOrNull().orEmpty(),
                        coverUrl = parameters["coverUrl"]?.firstOrNull() ?: previous.coverUrl,
                        intro = parameters["intro"]?.firstOrNull() ?: previous.intro,
                        kind = parameters["kind"]?.firstOrNull() ?: previous.kind,
                        wordCount = parameters["wordCount"]?.firstOrNull() ?: previous.wordCount,
                        variable = parameters["variable"]?.firstOrNull() ?: previous.variable,
                    )
                } else {
                    oldBook
                }

                if (source != null && book.tocUrl.isBlank()) {
                    WebBook.getBookInfoAwait(source, book)
                    // Web API 以请求 url 为稳定主键；书源详情规则不得在本次请求中悄然换主键。
                    book.bookUrl = bookUrl
                }
                val keepNotShelf = oldBook == null || (oldBook.type and BookType.notShelf) > 0
                // 禁止复用的 Loader 在网络返回后先行写入半套 Book/chapters；由本临界区统一发布。
                book.addType(BookType.notShelf)
                val toc = BookChapterLoader.fetchFromSource(book, source)
                if (!keepNotShelf) book.removeType(BookType.notShelf)
                if (sourceChanged) BookStorageProviders.get().delContent(oldBook)

                val conflictByName = if (oldBook == null) {
                    bookDao.getBook(book.name, book.author)?.takeIf { it.bookUrl != book.bookUrl }
                } else {
                    null
                }
                if (conflictByName != null) {
                    // 书库已有同名同作者的另一书源书籍：临时书目录仅放内存缓存，避免 unique(name, author) REPLACE 删掉原书
                    putTempBookCatalog(book, toc)
                } else {
                    removeTempBookCatalog(book.bookUrl)
                    // 发布顺序为「删旧目录 → 更新 Book/origin → 插入新目录」；任何单步失败最多留下空目录，
                    // 不会留下 B Book + A chapters。Web 正文/目录读取由同一锁隔离发布窗口。
                    val chapterDao = AppDbProviders.get().bookChapterDao
                    chapterDao.delByBook(book.bookUrl)
                    if (bookDao.has(book.bookUrl)) bookDao.update(book) else bookDao.insert(book)
                    if (toc.isNotEmpty()) chapterDao.insert(*toc.toTypedArray())
                }
                return@withLock returnData.setData(toc)
            } catch (e: Exception) {
                return@withLock returnData.setErrorMsg(e.message ?: "refresh toc error")
            }
        }

    private suspend fun resolveSourceByUniqueLongestPrefix(bookUrl: String): Result<BookSource> {
        val matches = AppDbProviders.get().bookSourceDao.all()
            .filter { it.bookSourceUrl.isNotEmpty() && bookUrl.startsWith(it.bookSourceUrl) }
        if (matches.isEmpty()) return Result.failure(IllegalStateException("无法根据书籍地址确定书源，请传 origin"))
        val longest = matches.maxOf { it.bookSourceUrl.length }
        val best = matches.filter { it.bookSourceUrl.length == longest }
        return if (best.size == 1) Result.success(best.single())
        else Result.failure(IllegalStateException("书籍地址匹配到多个同长度书源，请明确传 origin"))
    }

    /**
     * 获取目录
     */
    suspend fun getChapterList(parameters: Map<String, List<String>>): ReturnData {
        val bookUrl = parameters["url"]?.firstOrNull()
        val returnData = ReturnData()
        if (bookUrl.isNullOrEmpty()) {
            return returnData.setErrorMsg("参数url不能为空，请指定书籍地址")
        }
        syncBookProgressIfDue(bookUrl)
        val requestedOrigin = parameters["origin"]?.firstOrNull()?.takeIf { it.isNotBlank() }
        val cached = catalogMutationMutex.withLock {
            val book = AppDbProviders.get().bookDao.getBook(bookUrl)
            if (book != null) {
                if (requestedOrigin != null && book.origin != requestedOrigin) {
                    null
                } else {
                    AppDbProviders.get().bookChapterDao.getChapterList(bookUrl)
                        .takeIf { it.isNotEmpty() }
                }
            } else {
                val temp = getTempBookCatalog(bookUrl)
                if (temp != null && (requestedOrigin == null || temp.book.origin == requestedOrigin)) {
                    temp.chapters.takeIf { it.isNotEmpty() }
                } else {
                    null
                }
            }
        }
        return if (cached != null) returnData.setData(cached) else refreshToc(parameters)
    }

    /**
     * 获取正文
     */
    suspend fun getBookContent(parameters: Map<String, List<String>>): ReturnData {
        parameters["url"]?.firstOrNull()?.takeIf { it.isNotEmpty() }?.let {
            syncBookProgressIfDue(it)
        }
        return catalogMutationMutex.withLock { getBookContentLocked(parameters) }
    }

    private suspend fun getBookContentLocked(parameters: Map<String, List<String>>): ReturnData {
        val bookUrl = parameters["url"]?.firstOrNull()
        val index = parameters["index"]?.firstOrNull()?.toInt()
        val returnData = ReturnData()
        if (bookUrl.isNullOrEmpty()) {
            return returnData.setErrorMsg("参数url不能为空，请指定书籍地址")
        }
        if (index == null) {
            return returnData.setErrorMsg("参数index不能为空, 请指定目录序号")
        }
        val dbBook = AppDbProviders.get().bookDao.getBook(bookUrl)
        val tempEntry = if (dbBook == null) getTempBookCatalog(bookUrl) else null
        val book = dbBook ?: tempEntry?.book
        val requestedOrigin = parameters["origin"]?.firstOrNull()?.takeIf { it.isNotBlank() }
        if (book != null && requestedOrigin != null && book.origin != requestedOrigin) {
            return returnData.setErrorMsg("书籍、目录与请求书源不一致，请重新加载目录")
        }
        val bookChapterDao = AppDbProviders.get().bookChapterDao
        val chapter = if (dbBook != null) {
            bookChapterDao.getChapter(bookUrl, index) ?: withTimeoutOrNull(30_000) {
                bookChapterDao.flowChapter(bookUrl, index).filterNotNull().first()
            }
        } else {
            tempEntry?.chapters?.firstOrNull { it.index == index }
                ?: tempEntry?.chapters?.getOrNull(index)
        }
        if (book == null || chapter == null) {
            return returnData.setErrorMsg("未找到")
        }
        val refresh = parameters["refresh"]?.firstOrNull()?.toBoolean() == true ||
            parameters["reParse"]?.firstOrNull()?.toBoolean() == true
        if (refresh) {
            chapter.resourceUrl = null
            bookChapterDao.upResourceUrl(book.bookUrl, chapter.url, null)
            BookStorageProviders.get().delContent(book, chapter)
        }
        var content: String? = if (refresh) null else BookHelpProviders.get().getContent(book, chapter)
        if (content == null && book.isLocal) {
            // 本地书 (txt/epub/cbz) 正文不经书源: 经 FileBook 处理器从原文件按章节
            // start/end 切读 (缓存层 BookStorage 只存网书缓存, 本地书无缓存条目)
            content = runCatching {
                FileBookProviders.get().getHandler(book).getContent(book, chapter)
            }.getOrElse { null }
        }
        if (content != null) {
            val bookSource = if (!book.isLocal) {
                AppDbProviders.get().bookSourceDao.getBookSource(book.origin)
            } else null
            return returnData.setData(bookContentData(parameters, book, chapter, content, bookSource))
        }
        val bookSource = AppDbProviders.get().bookSourceDao.getBookSource(book.origin)
            ?: return returnData.setErrorMsg("未找到书源")
        try {
            content = WebBook.getContentAwait(bookSource, book, chapter)
            returnData.setData(bookContentData(parameters, book, chapter, content, bookSource))
        } catch (e: Exception) {
            returnData.setErrorMsg(e.stackTraceStr)
        }
        return returnData
    }

    private suspend fun bookContentData(
        parameters: Map<String, List<String>>,
        book: Book,
        chapter: BookChapter,
        content: String,
        source: BookSource?,
    ): Any {
        val processor = ContentProcessorProviders.get()
        if (parameters["offsetMap"]?.firstOrNull() != "v1") {
            val body = processor.getContent(book, chapter, content, includeTitle = false, useReplace = true)
            return transformProxyImagesIfNeeded(body.toString(), book, source)
        }
        val body = processor.getBookContent(book, chapter, content, includeTitle = false, useReplace = true)
        val webContent = transformProxyImagesIfNeeded(body.toString(), book, source)
        val displayTitle = chapter.getDisplayTitle(processor.getTitleReplaceRules(book), book.getUseReplaceRule())
        return BookOffsetMap.response(book, chapter.url, displayTitle, body, webContent)
    }

    private val imgTagRegex = Regex("""<img[^>]*\ssrc=['"]([^'"]*(?:['"][^>]+\})?)['"][^>]*>""", RegexOption.IGNORE_CASE)
    private val mdImgRegex = Regex("""(!\[[^\]]*\]\()([^\)\s]+)(\))""")
    private val legadoUrlParamRegex = Regex(""",\s*\{""")

    /**
     * 在输出给 Web 前端前，动态转换需要解密或中转的图片为相对代理路径 `/image?path=...&url=...`。
     * 底层数据库和文件缓存仍保持纯净原始文本，不污染持久化缓存。
     */
    private fun transformProxyImagesIfNeeded(
        content: String,
        book: Book,
        bookSource: BookSource?,
    ): String {
        if (content.isBlank()) return content

        val hasImageDecode = !bookSource?.contentRule?.imageDecode.isNullOrBlank()
        val hasLegadoUrl = content.contains(",{") || content.contains(", {")

        if (!hasImageDecode && !hasLegadoUrl) {
            return content
        }

        fun toProxyUrl(rawUrl: String): String {
            val trimmed = rawUrl.trim()
            if (trimmed.startsWith("/image?") ||
                trimmed.startsWith("data:") ||
                trimmed.startsWith("blob:")
            ) {
                return trimmed
            }
            val isLegado = legadoUrlParamRegex.containsMatchIn(trimmed)
            if (!hasImageDecode && !isLegado) {
                return trimmed
            }
            val encodedPath = JsExtensionsPlatform.urlEncode(trimmed, "UTF-8")
            val encodedUrl = JsExtensionsPlatform.urlEncode(book.bookUrl, "UTF-8")
            return "/image?path=$encodedPath&url=$encodedUrl"
        }

        // 1. 处理 HTML <img ... src="..."> 标签
        var result = imgTagRegex.replace(content) { matchResult ->
            val fullTag = matchResult.value
            val src = matchResult.groupValues[1]
            val proxySrc = toProxyUrl(src)
            if (proxySrc != src) {
                fullTag.replace(src, proxySrc)
            } else {
                fullTag
            }
        }

        // 2. 处理 Markdown ![alt](url) 语法
        result = mdImgRegex.replace(result) { matchResult ->
            val prefix = matchResult.groupValues[1]
            val src = matchResult.groupValues[2]
            val suffix = matchResult.groupValues[3]
            val proxySrc = toProxyUrl(src)
            "$prefix$proxySrc$suffix"
        }

        // 3. 处理漫画纯图片 URL 行
        result = result.lines().joinToString("\n") { line ->
            val trimmed = line.trim()
            if (isImageOrHttpLine(trimmed)) {
                toProxyUrl(trimmed)
            } else {
                line
            }
        }

        return result
    }

    private fun isImageOrHttpLine(line: String): Boolean {
        if (line.isBlank()) return false
        if (line.startsWith("/image?")) return false
        if (line.startsWith("http://", ignoreCase = true) ||
            line.startsWith("https://", ignoreCase = true) ||
            line.startsWith("//")
        ) {
            return true
        }
        val clean = line.substringBefore(",{").trim()
        return clean.endsWith(".jpg", ignoreCase = true) ||
               clean.endsWith(".jpeg", ignoreCase = true) ||
               clean.endsWith(".png", ignoreCase = true) ||
               clean.endsWith(".gif", ignoreCase = true) ||
               clean.endsWith(".webp", ignoreCase = true) ||
               clean.endsWith(".bmp", ignoreCase = true) ||
               clean.endsWith(".avif", ignoreCase = true)
    }

    /**
     * 保存书籍
     */
    suspend fun saveBook(postData: String?): ReturnData {
        val returnData = ReturnData()
        val book = GSON.fromJsonObject<Book>(postData).getOrNull()
            ?: return returnData.setErrorMsg("格式不对")
        if (book.bookUrl.isBlank()) {
            return returnData.setErrorMsg("格式不对")
        }
        val fields = GSON.fromJsonObject<JsonObject>(postData).getOrNull()
        val hasProgressFields = fields != null && (
            fields.containsKey("durChapterIndex") ||
                fields.containsKey("durChapterPos") ||
                fields.containsKey("durChapterTime") ||
                fields.containsKey("durChapterTitle")
            )
        val bookDao = AppDbProviders.get().bookDao
        val existing = bookDao.getBook(book.bookUrl)
        val existingNotShelf = existing?.takeIf { (it.type and BookType.notShelf) > 0 }

        // D3: 书架已有同名同作者但 bookUrl 不同的书时拒绝，避免 unique(name, author) REPLACE 删掉原书
        val nameForCheck = book.name.ifBlank { existingNotShelf?.name ?: "" }
        val authorForCheck = book.author.ifBlank { existingNotShelf?.author ?: "" }
        val conflictByName = if (existing == null) {
            bookDao.getBook(nameForCheck, authorForCheck)?.takeIf { it.bookUrl != book.bookUrl }
        } else {
            null
        }
        if (conflictByName != null && (conflictByName.type and BookType.notShelf) == 0) {
            return returnData.setErrorMsg("书架已有同名书，请先换源或移出")
        }

        val saved = when {
            existingNotShelf != null -> {
                // Web 搜索对象可能是稀疏 JSON；以已抓取的 notShelf 记录为底，仅合并有效元数据。
                existingNotShelf.copy(
                    name = book.name.ifBlank { existingNotShelf.name },
                    author = book.author.ifBlank { existingNotShelf.author },
                    origin = book.origin.ifBlank { existingNotShelf.origin },
                    originName = book.originName.ifBlank { existingNotShelf.originName },
                    tocUrl = book.tocUrl.ifBlank { existingNotShelf.tocUrl },
                    kind = book.kind ?: existingNotShelf.kind,
                    coverUrl = book.coverUrl ?: existingNotShelf.coverUrl,
                    intro = book.intro ?: existingNotShelf.intro,
                    wordCount = book.wordCount ?: existingNotShelf.wordCount,
                    variable = book.variable ?: existingNotShelf.variable,
                    latestChapterTitle = book.latestChapterTitle
                        ?: existingNotShelf.latestChapterTitle,
                    originOrder = if (book.originOrder != 0) book.originOrder else existingNotShelf.originOrder,
                    type = existingNotShelf.type,
                ).apply {
                    if (hasProgressFields) {
                        durChapterIndex = book.durChapterIndex
                        durChapterPos = book.durChapterPos
                        durChapterTitle = book.durChapterTitle ?: durChapterTitle
                        durChapterTime = book.durChapterTime
                    }
                    removeType(BookType.notShelf)
                }
            }
            existing != null -> {
                // 已在书架的书被稀疏 JSON 再次调 saveBook 时，保留已有阅读进度，避免洗成 0/0
                existing.copy(
                    name = book.name.ifBlank { existing.name },
                    author = book.author.ifBlank { existing.author },
                    origin = book.origin.ifBlank { existing.origin },
                    originName = book.originName.ifBlank { existing.originName },
                    tocUrl = book.tocUrl.ifBlank { existing.tocUrl },
                    kind = book.kind ?: existing.kind,
                    coverUrl = book.coverUrl ?: existing.coverUrl,
                    intro = book.intro ?: existing.intro,
                    wordCount = book.wordCount ?: existing.wordCount,
                    variable = book.variable ?: existing.variable,
                    latestChapterTitle = book.latestChapterTitle ?: existing.latestChapterTitle,
                    originOrder = if (book.originOrder != 0) book.originOrder else existing.originOrder,
                ).apply {
                    if (hasProgressFields) {
                        durChapterIndex = book.durChapterIndex
                        durChapterPos = book.durChapterPos
                        durChapterTitle = book.durChapterTitle ?: durChapterTitle
                        durChapterTime = book.durChapterTime
                    }
                    removeType(BookType.notShelf)
                }
            }
            else -> book.apply { removeType(BookType.notShelf) }
        }

        // C5 + D1: 新加入的未读书（0/0）若云端已有同名同作者进度，直接采用云端进度；
        // 不再无条件上传 0/0，云端读取失败时也不上传覆盖。
        val isAddingToShelf = existing == null || existingNotShelf != null
        val isUnread = saved.durChapterIndex == 0 && abs(saved.durChapterPos.toLong()) == 0L
        val port = cloudProgressSyncPort
        var adoptedCloud = false
        if (isAddingToShelf && isUnread && port.isEnabled()) {
            val remote = runCatching { port.fetchBookProgressForWrite(saved) }
            currentCoroutineContext().ensureActive()
            val cloud = remote.getOrNull()
            if (cloud != null) {
                saved.durChapterIndex = cloud.durChapterIndex
                saved.durChapterPos = cloud.durChapterPos
                saved.durChapterTime = cloud.durChapterTime
                saved.durChapterTitle = cloud.durChapterTitle
                saved.syncTime = port.currentTimeMillis()
                adoptedCloud = true
                markBookProgressSynced(saved.bookUrl)
            }
        }
        if (isAddingToShelf && !hasProgressFields && !adoptedCloud && existingNotShelf == null) {
            saved.durChapterTime = port.currentTimeMillis()
        }

        if (conflictByName != null) {
            // 同名同作者但此前仅作 notShelf 缓存存在：显式清理旧临时行再写入
            bookDao.delete(conflictByName)
        }
        val cachedTemp = removeTempBookCatalog(saved.bookUrl)
        if (existing != null) {
            bookDao.update(saved)
        } else {
            bookDao.insert(saved)
            if (cachedTemp != null && cachedTemp.chapters.isNotEmpty()) {
                val chapterDao = AppDbProviders.get().bookChapterDao
                chapterDao.delByBook(saved.bookUrl)
                chapterDao.insert(*cachedTemp.chapters.toTypedArray())
            }
        }
        return returnData.setData("")
    }

    /**
     * 删除书籍
     */
    suspend fun deleteBook(postData: String?): ReturnData {
        val returnData = ReturnData()
        GSON.fromJsonObject<Book>(postData).getOrNull()?.let { book ->
            // 删除当前阅读书时清空 ReadBook.book (单例经 provider 解耦), 再 delete + addType(notShelf)
            val readBookProvider = ReadBookStateProviders.getOrNull()
            if (readBookProvider != null && readBookProvider.currentBookUrl == book.bookUrl) {
                readBookProvider.clearCurrentBook()
            }
            val bookDao = AppDbProviders.get().bookDao
            val stored = bookDao.getBook(book.bookUrl)
            bookDao.delete(book)
            removeTempBookCatalog(book.bookUrl)
            book.addType(BookType.notShelf)
            // 本地书与原生下架同口径: 清路径记忆与应用私有的章节缓存/封面, 不删源文件。
            // 否则同名重新导入 (bookUrl 不变) 会读到旧文件留下的章节缓存。
            // 取库中记录而非请求体: 封面路径会被删除, 不能用客户端传来的值
            stored?.takeIf { it.isLocal }?.let {
                LocalBookLocators.get().removeLocalPathCache(it)
                FileBook.deleteBook(it, false)
            }
            return returnData.setData("")
        }
        return returnData.setErrorMsg("格式不对")
    }

    /**
     * 保存进度
     */
    suspend fun saveBookProgress(postData: String?): ReturnData {
        val response = ReturnData()
        val progress = GSON.fromJsonObject<BookProgress>(postData)
            .onFailure { it.printStackTraceOnDebug() }
            .getOrNull() ?: return response.setErrorMsg("格式不对")
        val fields = GSON.fromJsonObject<JsonObject>(postData).getOrNull()
        val baseField = fields?.get("baseDurChapterTime")
        val base = (baseField as? JsonPrimitive)?.takeUnless { it.isString }?.longOrNull
        val force = (fields?.get("writeMode") as? JsonPrimitive)?.content == "force"
        if (baseField != null && (base == null || base < 0)) {
            return response.setErrorMsg("baseDurChapterTime 格式不对")
        }
        return withProgressLock(progress.name, progress.author) {
            val dao = AppDbProviders.get().bookDao
            val book = dao.getBook(progress.name, progress.author)
                ?: return@withProgressLock response.setErrorMsg("格式不对")
            if (base == null) {
                // Keep the legacy write order and response.
                book.durChapterIndex = progress.durChapterIndex
                book.durChapterPos = progress.durChapterPos
                book.durChapterTitle = progress.durChapterTitle
                book.durChapterTime = progress.durChapterTime
                AppWebDavShared.uploadBookProgress(progress) { book.syncTime = systemCurrentTimeMillis() }
                dao.update(book)
                markBookProgressSynced(book.bookUrl)
                publishWebProgress(progress)
                return@withProgressLock response.setData("")
            }

            val port = cloudProgressSyncPort
            val enabled = port.isEnabled()
            val remote = if (enabled) runCatching { port.fetchBookProgressForWrite(book) } else null
            currentCoroutineContext().ensureActive()
            val cloud = remote?.getOrNull()
            // A native reader can update the row during the cloud GET.
            val latest = dao.getBook(book.bookUrl)
                ?: return@withProgressLock response.setErrorMsg("未找到书籍")
            val local = BookProgress(latest)
            val observed = listOfNotNull(local, cloud)
            val cloudStatus = if (enabled) "skipped" else "disabled"
            if (!force && observed.any {
                    it.durChapterTime > base && !isSameReadingPosition(it, progress)
                }
            ) {
                return@withProgressLock response.setData(
                    mapOf("status" to "conflict", "progress" to observed.maxBy { it.durChapterTime }, "cloud" to cloudStatus)
                )
            }

            dao.updateProgress(
                bookUrl = latest.bookUrl,
                durChapterIndex = progress.durChapterIndex,
                durChapterPos = progress.durChapterPos,
                durChapterTime = progress.durChapterTime,
                durChapterTitle = progress.durChapterTitle,
            )
            val uploadStatus = when {
                !enabled || remote?.isFailure == true -> cloudStatus
                port.uploadBookProgress(progress) -> {
                    dao.upSyncTime(latest.bookUrl, port.currentTimeMillis())
                    markBookProgressSynced(latest.bookUrl)
                    "uploaded"
                }
                else -> "failed"
            }
            publishWebProgress(progress)
            response.setData(mapOf("status" to "saved", "progress" to progress, "cloud" to uploadStatus))
        }
    }

    private class ProgressLock(val mutex: Mutex = Mutex(), var users: Int = 0)

    private val progressLocksMonitor = SynchronizedObject()
    private val progressLocks = mutableMapOf<Pair<String, String>, ProgressLock>()

    private suspend fun <T> withProgressLock(name: String, author: String, action: suspend () -> T): T {
        val key = name to author
        val lock = synchronized(progressLocksMonitor) {
            progressLocks.getOrPut(key) { ProgressLock() }.also { it.users++ }
        }
        try {
            return lock.mutex.withLock { action() }
        } finally {
            synchronized(progressLocksMonitor) {
                if (--lock.users == 0) progressLocks.remove(key)
            }
        }
    }

    private fun publishWebProgress(progress: BookProgress) {
        val reader = ReadBookStateProviders.getOrNull()
        if (reader != null && reader.currentBookName == progress.name && reader.currentBookAuthor == progress.author) {
            reader.setWebBookProgress(progress)
        }
    }

    /**
     * 添加本地书籍 (网页"上传本地书籍" / WiFi 传书)。
     *
     * 失败原因直接写进响应体: 请求来自浏览器, 可能不在同一台设备上, 看不到应用的任何界面 ——
     * 响应体里的文字就是用户能拿到的全部信息, 必须直接说清去哪儿做什么。
     */
    fun addLocalBook(
        parameters: Map<String, List<String>>,
        files: Map<String, String>
    ): ReturnData {
        val returnData = ReturnData()
        val fileName = parameters["fileName"]?.firstOrNull()
            ?: return returnData.setErrorMsg("fileName 不能为空")
        val fileData = files["fileData"]
            ?: return returnData.setErrorMsg("fileData 不能为空")
        // 保存通道自身的两种不可用状态分别给可执行原因 (内部异常文字等于没说);
        // 导入阶段的异常仍按写盘失败口径归为一句
        val uri = kotlin.runCatching {
            // FileBook.saveBookFile(File(fileData).inputStream(), fileName) →
            // FileBookProviders.get().saveBookFileFromPath (commonMain 无法直接 File.inputStream())
            FileBookProviders.get().saveBookFileFromPath(fileData, fileName)
        }.getOrElse { e ->
            return returnData.setErrorMsg(
                when {
                    e is InvalidBooksDirException ->
                        "没有设置书籍保存位置，无法上传：请在装有本应用的设备上进入「其它设置 - 书籍保存位置」选定目录后重新上传"

                    e is UnsupportedOperationException ->
                        "本端不支持网页上传本地书籍：请在装有本应用的设备上导入本地书"

                    e.isSecurityException() -> "需重新设置书籍保存位置!"
                    else -> "保存书籍错误\n${e.message}"
                }
            )
        }
        kotlin.runCatching {
            FileBook.importLocalFile(uri)
        }.onFailure {
            return when {
                it.isSecurityException() -> returnData.setErrorMsg("需重新设置书籍保存位置!")
                else -> returnData.setErrorMsg("保存书籍错误\n${it.message}")
            }
        }
        return returnData.setData(true)
    }

    /**
     * 保存web阅读界面配置
     */
    fun saveWebReadConfig(postData: String?): ReturnData {
        val returnData = ReturnData()
        postData?.let {
            CacheManager.put("webReadConfig", postData)
        } ?: CacheManager.delete("webReadConfig")
        return returnData.setData("")
    }

    /**
     * 获取web阅读界面配置
     */
    fun getWebReadConfig(): ReturnData {
        val returnData = ReturnData()
        val data = CacheManager.get("webReadConfig")
            ?: return returnData.setErrorMsg("没有配置")
        return returnData.setData(data)
    }

}

/**
 * 图片 Web 接口跨平台 provider 契约 (getCover/getImg)。
 *
 * 原 app 端 BookController.getCover/getImg 依赖 android.graphics.Bitmap + Glide
 * (ImageLoader.loadBitmap) + ImageProvider, 均为 Android-only, 无法下沉 commonMain。
 * 本接口将这些 Android 专属实现抽象为 commonMain 可用的方法签名, 由 app 端
 * [io.legado.app.api.controller.BookControllerImageProviderImpl] 包装原 app 端逻辑,
 * 在 App.onCreate 经 [ImageControllerProviders.register] 注册。
 *
 * 模式参考 [io.legado.app.data.AppDbProviders] / [io.legado.app.help.book.BookHelpProviders]。
 *
 * app 端实现内部持有原 BookController 的实例状态 (book/bookSource/bookUrl/defaultCoverBitmap),
 * 行为与原 app 端 getCover/getImg 完全一致。
 */
interface ImageControllerProvider {

    /**
     * 获取封面图片字节流 (PNG), 对应原 app 端 BookController.getCover。
     *
     * @param coverPath 封面路径/URL (parameters["path"])
     * @return 图片字节流, null 表示获取失败 (调用方 setErrorMsg)
     */
    fun getCover(coverPath: String?): ByteArray?

    /**
     * 获取正文图片字节流 (PNG), 对应原 app 端 BookController.getImg。
     *
     * 实现内部按 bookUrl 缓存 book/bookSource (与原 app 端 getImg 的 this.book/this.bookSource 一致),
     * 避免重复查库。
     *
     * @param bookUrl 书籍 url (parameters["url"])
     * @param src 图片链接 (parameters["path"])
     * @param width 宽度 (parameters["width"], 默认 640)
     * @return 图片字节流, null 表示获取失败 (调用方 setErrorMsg)
     */
    fun getImg(bookUrl: String, src: String, width: Int): ByteArray?

    /**
     * 默认封面位图字节流 (内置兜底封面)。
     *
     * 原 BookController.getCover 直接经 composeResources 的 Res.readBytes 取内置封面;
     * 切分后 composeResources 归 :ui, :data 不引 compose, 故改为经本 provider 注入,
     * 由持有资源的宿主 (app/desktop) 实现, 未提供时返回 null (调用方 setErrorMsg)。
     */
    fun defaultCoverBytes(): ByteArray? = null
}

/**
 * [ImageControllerProvider] provider 容器。宿主启动早期注册一次。
 *
 * shared 内访问点用 `ImageControllerProviders.get().getCover(...)` 替代
 * 原 app 端 `BookController.getCover(...)` 内的 Glide 逻辑, 行为完全一致,
 * 仅多一层 provider 间接。
 */
object ImageControllerProviders {
    @Volatile
    private var impl: ImageControllerProvider? = null

    /** 宿主启动早期注册一次 (任何 BookController.getCover/getImg 调用之前)。 */
    fun register(impl: ImageControllerProvider) {
        this.impl = impl
    }

    /** 获取已注册实现, 未注册抛出 IllegalStateException。 */
    fun get(): ImageControllerProvider = impl ?: error("ImageControllerProviders not registered")
}
