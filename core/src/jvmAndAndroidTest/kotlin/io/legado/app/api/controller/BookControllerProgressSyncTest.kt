package io.legado.app.api.controller

import io.legado.app.constant.BookType
import io.legado.app.data.AppDatabase
import io.legado.app.data.AppDbAccessor
import io.legado.app.data.AppDbProviders
import io.legado.app.data.BundledDatabaseDriver
import io.legado.app.data.entities.Book
import io.legado.app.data.entities.BookChapter
import io.legado.app.data.entities.BookProgress
import io.legado.app.data.entities.BookSource
import io.legado.app.help.book.BookHelpAccessor
import io.legado.app.help.book.BookHelpProviders
import io.legado.app.help.book.ContentProcessorAccessor
import io.legado.app.help.book.ContentProcessorProviders
import io.legado.app.help.config.AppConfigAccessor
import io.legado.app.help.config.AppConfigProviders
import io.legado.app.utils.GSON
import io.legado.app.utils.toJson
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.File
import java.lang.reflect.Proxy

/**
 * [BookController] Web API 云端阅读进度拉取与节流缓存回归测试 (真实 Room 库, 不联网)。
 */
class BookControllerProgressSyncTest {

    private lateinit var dbPath: String
    private lateinit var driver: BundledDatabaseDriver
    private lateinit var db: AppDatabase
    private lateinit var fakePort: FakeCloudProgressSyncPort

    @Before
    fun setUp() {
        dbPath = File.createTempFile("legado-web-progress-test", ".db")
            .apply { delete() }.absolutePath
        driver = BundledDatabaseDriver(dbPath)
        db = driver.appDatabase
        AppDbProviders.register(TestDbAccessor(db))
        AppConfigProviders.register(proxyConfig())
        BookHelpProviders.register(proxyBookHelp("正文内容"))
        ContentProcessorProviders.register(proxyContentProcessor())
        fakePort = FakeCloudProgressSyncPort(db)
        BookController.resetProgressSyncStateForTest(fakePort)
    }

    @After
    fun tearDown() {
        BookController.resetProgressSyncStateForTest()
        driver.close()
        AppDbProviders.unregister()
        listOf(dbPath, "$dbPath-wal", "$dbPath-shm").forEach { runCatching { File(it).delete() } }
    }

    @Test
    fun `getBooks pulls shelf progress once within throttle window and refreshes after expiry`() =
        runBlocking {
            val bookUrl = "https://src.example/book/1"
            db.bookDao.insert(shelfBook(bookUrl, index = 2, pos = 10, time = 1_000L, title = "第三章"))
            fakePort.shelfUpdate = BookProgress(
                name = "测试书",
                author = "测试作者",
                durChapterIndex = 5,
                durChapterPos = 222,
                durChapterTime = 2_000L,
                durChapterTitle = "第六章",
            )

            // 第一次调用触发全量同步
            val first = BookController.getBooks(emptyMap())
            assertTrue(first.isSuccess)
            assertEquals(1, fakePort.shelfSyncCalls)
            @Suppress("UNCHECKED_CAST")
            val firstBooks = first.data as List<Book>
            assertEquals(5, firstBooks.single().durChapterIndex)
            assertEquals(222, firstBooks.single().durChapterPos)

            // 节流窗口内再次调用不重复触发网络同步
            fakePort.now += BookController.PROGRESS_SYNC_THROTTLE_MS - 1
            fakePort.shelfUpdate = BookProgress(
                name = "测试书",
                author = "测试作者",
                durChapterIndex = 7,
                durChapterPos = 333,
                durChapterTime = 3_000L,
                durChapterTitle = "第八章",
            )
            val throttled = BookController.getBooks(emptyMap())
            assertTrue(throttled.isSuccess)
            assertEquals(1, fakePort.shelfSyncCalls)
            @Suppress("UNCHECKED_CAST")
            assertEquals(5, (throttled.data as List<Book>).single().durChapterIndex)

            // 超过节流窗口后再次拉取最新云端进度
            fakePort.now += 1
            val refreshed = BookController.getBooks(emptyMap())
            assertTrue(refreshed.isSuccess)
            assertEquals(2, fakePort.shelfSyncCalls)
            @Suppress("UNCHECKED_CAST")
            val refreshedBook = (refreshed.data as List<Book>).single()
            assertEquals(7, refreshedBook.durChapterIndex)
            assertEquals(333, refreshedBook.durChapterPos)
            assertEquals("第八章", refreshedBook.durChapterTitle)
        }

    @Test
    fun `getBooks skips cloud sync when disabled`() = runBlocking {
        fakePort.enabled = false
        val bookUrl = "https://src.example/book/1"
        db.bookDao.insert(shelfBook(bookUrl, index = 1, pos = 0, time = 1_000L, title = "第二章"))

        val res = BookController.getBooks(emptyMap())
        assertTrue(res.isSuccess)
        assertEquals(0, fakePort.shelfSyncCalls)
    }

    @Test
    fun `getChapterList pulls newer durChapterTime including backward chapter jump and throttles`() =
        runBlocking {
            val bookUrl = "https://src.example/book/2"
            db.bookDao.insert(shelfBook(bookUrl, index = 8, pos = 100, time = 2_000L, title = "第九章"))
            insertChapters(bookUrl, 10)
            // 云端时间更新但章节更靠前（用户在手机端回翻重读）
            fakePort.remoteByBookUrl[bookUrl] = BookProgress(
                name = "测试书",
                author = "测试作者",
                durChapterIndex = 3,
                durChapterPos = 55,
                durChapterTime = 3_000L,
                durChapterTitle = "第四章",
            )

            val res = BookController.getChapterList(mapOf("url" to listOf(bookUrl)))
            assertTrue(res.isSuccess)
            assertEquals(1, fakePort.bookFetchCalls)
            val updated = db.bookDao.getBook(bookUrl)!!
            assertEquals(3, updated.durChapterIndex)
            assertEquals(55, updated.durChapterPos)
            assertEquals(3_000L, updated.durChapterTime)
            assertEquals("第四章", updated.durChapterTitle)

            // 窗口内请求正文不再重复打云端
            val contentRes = BookController.getBookContent(
                mapOf("url" to listOf(bookUrl), "index" to listOf("3"))
            )
            assertTrue(contentRes.isSuccess)
            assertEquals("正文内容", contentRes.data)
            assertEquals(1, fakePort.bookFetchCalls)
        }

    @Test
    fun `getBookContent ignores older cloud durChapterTime and survives fetch error`() =
        runBlocking {
            val bookUrl = "https://src.example/book/3"
            db.bookDao.insert(shelfBook(bookUrl, index = 5, pos = 50, time = 5_000L, title = "第六章"))
            insertChapters(bookUrl, 8)
            fakePort.remoteByBookUrl[bookUrl] = BookProgress(
                name = "测试书",
                author = "测试作者",
                durChapterIndex = 9,
                durChapterPos = 99,
                durChapterTime = 4_000L,
                durChapterTitle = "第十章",
            )

            val res1 = BookController.getBookContent(
                mapOf("url" to listOf(bookUrl), "index" to listOf("5"))
            )
            assertTrue(res1.isSuccess)
            assertEquals(1, fakePort.bookFetchCalls)
            assertEquals(5, db.bookDao.getBook(bookUrl)!!.durChapterIndex)
            assertEquals(5_000L, db.bookDao.getBook(bookUrl)!!.durChapterTime)

            // 窗口到期后若云端抛异常，正文接口仍正常返回
            fakePort.now += BookController.PROGRESS_SYNC_THROTTLE_MS
            fakePort.throwOnBookFetch = true
            val res2 = BookController.getBookContent(
                mapOf("url" to listOf(bookUrl), "index" to listOf("5"))
            )
            assertTrue(res2.isSuccess)
            assertEquals(2, fakePort.bookFetchCalls)
            assertEquals("正文内容", res2.data)
        }

    @Test
    fun `getChapterList skips cloud pull for notShelf book and saveBookProgress refreshes throttle`() =
        runBlocking {
            val notShelfUrl = "https://src.example/book/temp"
            db.bookDao.insert(
                shelfBook(notShelfUrl, index = 0, pos = 0, time = 1_000L, title = "第一章").apply {
                    type = type or BookType.notShelf
                }
            )
            insertChapters(notShelfUrl, 2)
            assertTrue(BookController.getChapterList(mapOf("url" to listOf(notShelfUrl))).isSuccess)
            assertEquals(0, fakePort.bookFetchCalls)

            val shelfUrl = "https://src.example/book/saved"
            db.bookDao.insert(shelfBook(shelfUrl, index = 1, pos = 10, time = 1_000L, title = "第二章"))
            insertChapters(shelfUrl, 4)
            val saveJson = GSON.toJson(
                BookProgress(
                    name = "测试书",
                    author = "测试作者",
                    durChapterIndex = 2,
                    durChapterPos = 80,
                    durChapterTime = 6_000L,
                    durChapterTitle = "第三章",
                )
            )
            assertTrue(BookController.saveBookProgress(saveJson).isSuccess)
            // saveBookProgress 后窗口期内直接读正文不再触发回拉
            assertTrue(
                BookController.getBookContent(
                    mapOf("url" to listOf(shelfUrl), "index" to listOf("2"))
                ).isSuccess
            )
            assertEquals(0, fakePort.bookFetchCalls)
        }

    private fun shelfBook(
        bookUrl: String,
        index: Int,
        pos: Int,
        time: Long,
        title: String,
    ) = Book(
        bookUrl = bookUrl,
        origin = "https://src.example",
        name = "测试书",
        author = "测试作者",
        durChapterIndex = index,
        durChapterPos = pos,
        durChapterTime = time,
        durChapterTitle = title,
        totalChapterNum = 10,
    )

    private suspend fun insertChapters(bookUrl: String, count: Int) {
        db.bookChapterDao.insert(
            *Array(count) { i ->
                BookChapter(
                    bookUrl = bookUrl,
                    title = "第${i + 1}章",
                    index = i,
                    url = "$bookUrl/ch/$i",
                )
            }
        )
    }

    private class FakeCloudProgressSyncPort(
        private val db: AppDatabase,
    ) : BookController.CloudProgressSyncPort {
        var enabled: Boolean = true
        var now: Long = 100_000L
        var shelfSyncCalls: Int = 0
        var bookFetchCalls: Int = 0
        var throwOnBookFetch: Boolean = false
        var shelfUpdate: BookProgress? = null
        val remoteByBookUrl = mutableMapOf<String, BookProgress>()

        override fun isEnabled(): Boolean = enabled

        override suspend fun syncAllShelfProgress() {
            shelfSyncCalls++
            val update = shelfUpdate ?: return
            db.bookDao.getBook(update.name, update.author)?.let { book ->
                if (update.durChapterTime > book.durChapterTime) {
                    db.bookDao.updateProgress(
                        bookUrl = book.bookUrl,
                        durChapterIndex = update.durChapterIndex,
                        durChapterPos = update.durChapterPos,
                        durChapterTime = update.durChapterTime,
                        durChapterTitle = update.durChapterTitle,
                    )
                    db.bookDao.upSyncTime(book.bookUrl, now)
                }
            }
        }

        override suspend fun fetchBookProgress(book: Book): BookProgress? {
            bookFetchCalls++
            if (throwOnBookFetch) error("simulated network error")
            return remoteByBookUrl[book.bookUrl]
        }

        override fun currentTimeMillis(): Long = now
    }

    private fun proxyConfig(): AppConfigAccessor = Proxy.newProxyInstance(
        AppConfigAccessor::class.java.classLoader,
        arrayOf(AppConfigAccessor::class.java),
    ) { _, method, _ ->
        when (method.name) {
            "getBookshelfSort" -> 0
            "getSyncBookProgress" -> true
            else -> defaultReturn(method.returnType)
        }
    } as AppConfigAccessor

    private fun proxyBookHelp(content: String): BookHelpAccessor = Proxy.newProxyInstance(
        BookHelpAccessor::class.java.classLoader,
        arrayOf(BookHelpAccessor::class.java),
    ) { _, method, _ ->
        when (method.name) {
            "getContent" -> content
            else -> defaultReturn(method.returnType)
        }
    } as BookHelpAccessor

    private fun proxyContentProcessor(): ContentProcessorAccessor = Proxy.newProxyInstance(
        ContentProcessorAccessor::class.java.classLoader,
        arrayOf(ContentProcessorAccessor::class.java),
    ) { _, method, args ->
        when (method.name) {
            "getContent" -> args?.getOrNull(2)?.toString() ?: ""
            else -> defaultReturn(method.returnType)
        }
    } as ContentProcessorAccessor

    private fun defaultReturn(type: Class<*>): Any? = when (type) {
        Boolean::class.javaPrimitiveType -> false
        Int::class.javaPrimitiveType -> 0
        Long::class.javaPrimitiveType -> 0L
        Float::class.javaPrimitiveType -> 0f
        Double::class.javaPrimitiveType -> 0.0
        String::class.java -> ""
        CharSequence::class.java -> ""
        else -> null
    }
}

private class TestDbAccessor(private val db: AppDatabase) : AppDbAccessor {
    override val bookDao get() = db.bookDao
    override val bookSourceDao get() = db.bookSourceDao
    override val bookChapterDao get() = db.bookChapterDao
    override val bookGroupDao get() = db.bookGroupDao
    override val keywordHighlightDao get() = db.keywordHighlightDao
    override val replaceRuleDao get() = db.replaceRuleDao
    override val readRecordDao get() = db.readRecordDao
    override val serverDao get() = db.serverDao
    override val txtTocRuleDao get() = db.txtTocRuleDao
    override val dictRuleDao get() = db.dictRuleDao
    override val sourceFilterRuleDao get() = db.sourceFilterRuleDao
    override val httpTTSDao get() = db.httpTTSDao
    override val cacheDao get() = db.cacheDao
    override val cookieDao get() = db.cookieDao
    override val ruleSubDao get() = db.ruleSubDao
    override val bookmarkDao get() = db.bookmarkDao
    override val searchKeywordDao get() = db.searchKeywordDao
    override val keyboardAssistsDao get() = db.keyboardAssistsDao
    override suspend fun <R> runInTransactionSuspending(block: suspend () -> R): R = block()

    override suspend fun <R> runInTransactionSuspending(
        onCommitted: () -> Unit,
        block: suspend () -> R,
    ): R = block().also { onCommitted() }
}
