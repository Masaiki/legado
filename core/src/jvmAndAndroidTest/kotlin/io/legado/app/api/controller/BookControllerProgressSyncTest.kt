package io.legado.app.api.controller

import io.legado.app.constant.BookType
import io.legado.app.data.AppDatabase
import io.legado.app.data.AppDbAccessor
import io.legado.app.data.AppDbProviders
import io.legado.app.data.BundledDatabaseDriver
import io.legado.app.data.dao.BookChapterDao
import io.legado.app.data.entities.Book
import io.legado.app.data.entities.BookChapter
import io.legado.app.data.entities.BookProgress
import io.legado.app.data.entities.BookSource
import io.legado.app.data.runInImmediateTransaction
import io.legado.app.help.book.BookContent
import io.legado.app.help.book.BookHelpAccessor
import io.legado.app.help.book.BookHelpProviders
import io.legado.app.help.book.ContentProcessorAccessor
import io.legado.app.help.book.ContentProcessorProviders
import io.legado.app.help.config.AppConfigAccessor
import io.legado.app.help.config.AppConfigProviders
import io.legado.app.utils.GSON
import io.legado.app.utils.toJson
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.yield
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.File
import java.lang.reflect.InvocationTargetException
import java.lang.reflect.Proxy

/**
 * [BookController] Web API 云端阅读进度拉取与节流缓存回归测试 (真实 Room 库, 不联网)。
 */
class BookControllerProgressSyncTest {

    private lateinit var dbPath: String
    private lateinit var driver: BundledDatabaseDriver
    private lateinit var db: AppDatabase
    private lateinit var dbAccessor: TestDbAccessor
    private lateinit var fakePort: FakeCloudProgressSyncPort

    @Before
    fun setUp() {
        dbPath = File.createTempFile("legado-web-progress-test", ".db")
            .apply { delete() }.absolutePath
        driver = BundledDatabaseDriver(dbPath)
        db = driver.appDatabase
        dbAccessor = TestDbAccessor(db)
        AppDbProviders.register(dbAccessor)
        AppConfigProviders.register(proxyConfig())
        BookHelpProviders.register(proxyBookHelp("正文内容"))
        ContentProcessorProviders.register(proxyContentProcessor())
        fakePort = FakeCloudProgressSyncPort(db)
        BookController.resetProgressSyncStateForTest(fakePort)
    }

    @After
    fun tearDown() {
        BookController.resetProgressSyncStateForTest()
        ImageControllerProviders.resetForTest()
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
            val legacy = BookController.saveBookProgress(saveJson)
            assertTrue(legacy.isSuccess)
            assertEquals("", legacy.data)
            assertEquals(80, db.bookDao.getBook(shelfUrl)?.durChapterPos)
            // saveBookProgress 后窗口期内直接读正文不再触发回拉
            assertTrue(
                BookController.getBookContent(
                    mapOf("url" to listOf(shelfUrl), "index" to listOf("2"))
                ).isSuccess
            )
            assertEquals(0, fakePort.bookFetchCalls)
        }

    @Test
    fun offsetMapKeepsLegacyContentAndBindsRevisionToLayout() = runBlocking {
        val bookUrl = "https://src.example/offset"
        db.bookDao.insert(shelfBook(bookUrl, 0, 0, 100, "第一章"))
        insertChapters(bookUrl, 1)
        val request = mapOf("url" to listOf(bookUrl), "index" to listOf("0"))
        val mappedRequest = request + ("offsetMap" to listOf("v1"))
        try {
            val legacy = BookController.getBookContent(request)
            assertEquals("正文内容", legacy.data)
            val fallback = BookController.getBookContent(mappedRequest).data as Map<*, *>
            assertEquals(legacy.data, fallback["content"])
            assertEquals("第1章", fallback["displayTitle"])
            assertEquals(4, fallback["bodyOffset"])
            assertEquals(false, fallback["exact"])
            assertEquals(16, (fallback["revision"] as String).length)

            BookOffsetMap.register { _, _, _, _ ->
                BookOffsetMap.Layout(0, listOf(BookOffsetParagraph(0, "正文内容", 0, 4, true)), listOf("hidden"))
            }
            val exact = BookController.getBookContent(mappedRequest)
            val data = exact.data as Map<*, *>
            assertEquals(legacy.data, data["content"])
            assertEquals(0, data["bodyOffset"])
            assertEquals(true, data["exact"])
            assertTrue(fallback["revision"] != data["revision"])
            assertTrue(exact.toJsonString().contains(""""nativeStart":0"""))
        } finally {
            BookOffsetMap.register(null)
        }
    }

    @Test
    fun guardedSaveRejectsStaleBaseAndReturnsNewestSide() = runBlocking {
        val book = shelfBook("https://src.example/guarded", 0, 10, 200, "第一章")
        db.bookDao.insert(book)
        fakePort.remoteByBookUrl[book.bookUrl] = BookProgress(book).copy(durChapterPos = 30, durChapterTime = 300)
        val attempted = BookProgress(book).copy(durChapterPos = 5, durChapterTime = 400)
        val result = saveGuarded(attempted, 100)
        assertEquals("conflict", result["status"])
        assertEquals(fakePort.remoteByBookUrl[book.bookUrl], result["progress"])
        assertEquals(10, db.bookDao.getBook(book.bookUrl)?.durChapterPos)
        assertEquals(emptyList<BookProgress>(), fakePort.uploads)
    }

    @Test
    fun forceOverwritesDifferentPositionsAndUploads() = runBlocking {
        val book = shelfBook("https://src.example/force", 0, 10, 200, "第一章")
        db.bookDao.insert(book)
        fakePort.remoteByBookUrl[book.bookUrl] = BookProgress(book).copy(durChapterPos = 30, durChapterTime = 300)
        val attempted = BookProgress(book).copy(durChapterPos = 5, durChapterTime = 400)
        val result = saveGuarded(attempted, 100, "force")
        assertEquals("saved", result["status"])
        assertEquals("uploaded", result["cloud"])
        assertEquals(attempted, BookProgress(db.bookDao.getBook(book.bookUrl)!!))
        assertEquals(listOf(attempted), fakePort.uploads)
    }

    @Test
    fun cloudReadFailurePersistsLocallyWithoutUploading() = runBlocking {
        val book = shelfBook("https://src.example/offline", 0, 10, 200, "第一章")
        db.bookDao.insert(book)
        fakePort.throwOnBookFetch = true
        val attempted = BookProgress(book).copy(durChapterPos = 15, durChapterTime = 400)
        val result = saveGuarded(attempted, 200)
        assertEquals("saved", result["status"])
        assertEquals("failed", result["cloud"])
        assertEquals(attempted, BookProgress(db.bookDao.getBook(book.bookUrl)!!))
        assertEquals(emptyList<BookProgress>(), fakePort.uploads)
    }

    @Test
    fun concurrentWritesForTheSameBookRecheckTheBaseInsideTheLock() = runBlocking {
        withTimeout(5_000) {
            val book = shelfBook("https://src.example/concurrent", 0, 10, 200, "第一章")
            db.bookDao.insert(book)
            val entered = CompletableDeferred<Unit>()
            val release = CompletableDeferred<Unit>()
            fakePort.beforeFetch = {
                entered.complete(Unit)
                release.await()
            }
            val initial = BookProgress(book)
            val first = async { saveGuarded(initial.copy(durChapterPos = 15, durChapterTime = 300), 200) }
            entered.await()
            val second = async(start = CoroutineStart.UNDISPATCHED) {
                saveGuarded(initial.copy(durChapterPos = 20, durChapterTime = 400), 200)
            }
            yield()
            assertEquals(1, fakePort.bookFetchCalls)
            release.complete(Unit)
            assertEquals("saved", first.await()["status"])
            assertEquals("conflict", second.await()["status"])
            assertEquals(15, db.bookDao.getBook(book.bookUrl)?.durChapterPos)
            assertEquals(1, fakePort.uploads.size)
        }
    }

    @Test
    fun saveBookAdoptsExistingCloudProgressWithoutUploadingZero() = runBlocking {
        val bookUrl = "https://src.example/new-cloud-book"
        val cloud = BookProgress(
            name = "云端已有书",
            author = "云端作者",
            durChapterIndex = 18,
            durChapterPos = 420,
            durChapterTime = 8_000L,
            durChapterTitle = "第十九章",
        )
        fakePort.remoteByBookUrl[bookUrl] = cloud

        val sparseSearchJson = """
            {
              "bookUrl": "$bookUrl",
              "name": "云端已有书",
              "author": "云端作者",
              "origin": "https://src.example",
              "originName": "测试源",
              "tocUrl": "$bookUrl/toc"
            }
        """.trimIndent()
        val response = BookController.saveBook(sparseSearchJson)
        assertTrue(response.errorMsg, response.isSuccess)
        assertEquals(emptyList<BookProgress>(), fakePort.uploads)

        val saved = db.bookDao.getBook(bookUrl)
        assertNotNull(saved)
        assertEquals(0, saved!!.type and BookType.notShelf)
        assertEquals(18, saved.durChapterIndex)
        assertEquals(420, saved.durChapterPos)
        assertEquals(8_000L, saved.durChapterTime)
        assertEquals("第十九章", saved.durChapterTitle)
        assertEquals(fakePort.now, saved.syncTime)
    }

    @Test
    fun saveBookDoesNotUploadOnMissingCloudOrReadFailure() = runBlocking {
        val missingUrl = "https://src.example/brand-new"
        val missingRes = BookController.saveBook(
            """{"bookUrl":"$missingUrl","name":"全新书","author":"作者A","origin":"https://src.example"}"""
        )
        assertTrue(missingRes.errorMsg, missingRes.isSuccess)
        assertEquals(emptyList<BookProgress>(), fakePort.uploads)
        val savedMissing = db.bookDao.getBook(missingUrl)!!
        assertEquals(0, savedMissing.durChapterIndex)
        assertEquals(0, savedMissing.durChapterPos)
        assertEquals(fakePort.now, savedMissing.durChapterTime)

        fakePort.throwOnBookFetch = true
        val offlineUrl = "https://src.example/offline-add"
        val offlineRes = BookController.saveBook(
            """{"bookUrl":"$offlineUrl","name":"离线加书","author":"作者B","origin":"https://src.example"}"""
        )
        assertTrue(offlineRes.errorMsg, offlineRes.isSuccess)
        assertEquals(emptyList<BookProgress>(), fakePort.uploads)
        val offlineBook = db.bookDao.getBook(offlineUrl)!!
        assertEquals(0, offlineBook.durChapterIndex)
        assertEquals(0L, offlineBook.durChapterTime)
    }

    @Test
    fun saveBookAfterCloudReadFailureRecoversWhenCloudReturns() = runBlocking {
        val bookUrl = "https://src.example/recover-book"
        val cloud = BookProgress(
            name = "断网后恢复书",
            author = "作者C",
            durChapterIndex = 15,
            durChapterPos = 220,
            durChapterTime = 1_000L,
            durChapterTitle = "第十六章",
        )
        fakePort.remoteByBookUrl[bookUrl] = cloud
        fakePort.throwOnBookFetch = true

        val addRes = BookController.saveBook(
            """{"bookUrl":"$bookUrl","name":"断网后恢复书","author":"作者C","origin":"https://src.example"}"""
        )
        assertTrue(addRes.errorMsg, addRes.isSuccess)
        val storedOffline = db.bookDao.getBook(bookUrl)!!
        assertEquals(0L, storedOffline.durChapterTime)

        // 恢复网络后首次移动写进度，因 base=0 且云端 1000>0 触发冲突保护而不覆盖云端
        fakePort.throwOnBookFetch = false
        val writeResult = saveGuarded(
            BookProgress("断网后恢复书", "作者C", 0, 50, 5_000L, "第一章"),
            0L,
        )
        assertEquals("conflict", writeResult["status"])
        assertEquals(cloud, writeResult["progress"])

        // 恢复网络后拉取目录/单书刷新可自动采用云端第 15 章进度
        insertChapters(bookUrl, 20)
        BookController.getChapterList(mapOf("url" to listOf(bookUrl)))
        val recovered = db.bookDao.getBook(bookUrl)!!
        assertEquals(15, recovered.durChapterIndex)
        assertEquals(220, recovered.durChapterPos)
        assertEquals(1_000L, recovered.durChapterTime)
    }

    @Test
    fun saveBookRejectsSameNameDifferentSourceAndPreservesOriginalShelfBook() = runBlocking {
        val shelfUrl = "https://src-a.example/book/1"
        db.bookDao.insert(shelfBook(shelfUrl, index = 12, pos = 345, time = 9_000L, title = "第十三章"))
        insertChapters(shelfUrl, 15)

        val otherUrl = "https://src-b.example/book/99"
        val response = BookController.saveBook(
            """{"bookUrl":"$otherUrl","name":"测试书","author":"测试作者","origin":"https://src-b.example"}"""
        )
        assertFalse(response.isSuccess)
        assertEquals("书架已有同名书，请先换源或移出", response.errorMsg)
        assertEquals(emptyList<BookProgress>(), fakePort.uploads)

        val original = db.bookDao.getBook(shelfUrl)
        assertNotNull(original)
        assertEquals(12, original!!.durChapterIndex)
        assertEquals(345, original.durChapterPos)
        assertEquals(9_000L, original.durChapterTime)
        assertEquals(15, db.bookChapterDao.getChapterList(shelfUrl).size)
        assertEquals(null, db.bookDao.getBook(otherUrl))
    }

    @Test
    fun saveBookPreservesExistingShelfProgressForSparseJson() = runBlocking {
        val shelfUrl = "https://src.example/existing-shelf"
        db.bookDao.insert(shelfBook(shelfUrl, index = 5, pos = 200, time = 5_000L, title = "第六章"))

        // 1. 仅传 durChapterTitle 且省略 origin/进度字段：不把 origin 洗成 loc_book，也不把索引位置清零
        val partialTitleRes = BookController.saveBook(
            """{"bookUrl":"$shelfUrl","durChapterTitle":"第六章（修订）"}"""
        )
        assertTrue(partialTitleRes.errorMsg, partialTitleRes.isSuccess)
        assertEquals(emptyList<BookProgress>(), fakePort.uploads)
        val afterPartial = db.bookDao.getBook(shelfUrl)!!
        assertEquals("https://src.example", afterPartial.origin)
        assertEquals(5, afterPartial.durChapterIndex)
        assertEquals(200, afterPartial.durChapterPos)
        assertEquals(5_000L, afterPartial.durChapterTime)
        assertEquals("第六章（修订）", afterPartial.durChapterTitle)

        // 2. 完整元数据更新：customCoverUrl、group、customTag 生效且保留已有进度
        val fullUpdateRes = BookController.saveBook(
            """{"bookUrl":"$shelfUrl","name":"测试书","author":"测试作者","customCoverUrl":"https://img/c.jpg","group":4,"customTag":"科幻"}"""
        )
        assertTrue(fullUpdateRes.errorMsg, fullUpdateRes.isSuccess)
        val afterFull = db.bookDao.getBook(shelfUrl)!!
        assertEquals("https://img/c.jpg", afterFull.customCoverUrl)
        assertEquals(4L, afterFull.group)
        assertEquals("科幻", afterFull.customTag)
        assertEquals(5, afterFull.durChapterIndex)
        assertEquals(200, afterFull.durChapterPos)
    }

    @Test
    fun guardedSaveTreatsNegativeAndPositiveChapterEndAsSamePosition() = runBlocking {
        val book = shelfBook("https://src.example/abs-pos", 2, -2500, 200, "第三章")
        db.bookDao.insert(book)
        fakePort.remoteByBookUrl[book.bookUrl] = BookProgress(book).copy(durChapterPos = -2500, durChapterTime = 300)

        // C1/C2: 位置（取绝对值）未变且非 force，不误报冲突、不回退或刷新时间、也不重复上传云端
        val samePosAttempt = BookProgress(book).copy(durChapterPos = 2500, durChapterTime = 400)
        val sameResult = saveGuarded(samePosAttempt, 100)
        assertEquals("saved", sameResult["status"])
        assertEquals("skipped", sameResult["cloud"])
        assertEquals(200L, db.bookDao.getBook(book.bookUrl)!!.durChapterTime)
        assertEquals(emptyList<BookProgress>(), fakePort.uploads)

        // 提交较旧时间且同位置同样不回退时间
        val olderSameAttempt = BookProgress(book).copy(durChapterPos = 2500, durChapterTime = 50)
        val olderResult = saveGuarded(olderSameAttempt, 100)
        assertEquals("saved", olderResult["status"])
        assertEquals(200L, db.bookDao.getBook(book.bookUrl)!!.durChapterTime)
        assertEquals(emptyList<BookProgress>(), fakePort.uploads)

        // 同章但绝对位置不同仍判定为冲突，且返回真正冲突的云端记录
        val diffPosAttempt = BookProgress(book).copy(durChapterPos = 2400, durChapterTime = 500)
        val diffResult = saveGuarded(diffPosAttempt, 100)
        assertEquals("conflict", diffResult["status"])
        assertEquals(fakePort.remoteByBookUrl[book.bookUrl], diffResult["progress"])

        // 真正发生位置移动且基准更新后，写库并上传云端
        val movedAttempt = BookProgress(book).copy(durChapterPos = 2600, durChapterTime = 600)
        val movedResult = saveGuarded(movedAttempt, 300)
        assertEquals("saved", movedResult["status"])
        assertEquals("uploaded", movedResult["cloud"])
        assertEquals(listOf(movedAttempt), fakePort.uploads)
    }

    @Test
    fun conflictSelectionPicksActualConflictingCandidateEvenWhenLocalMatchesPosition() = runBlocking {
        val book = shelfBook("https://src.example/pick-conflict", 2, -2500, 500, "第三章")
        db.bookDao.insert(book)
        val cloud = BookProgress(book).copy(durChapterIndex = 5, durChapterPos = 100, durChapterTime = 400, durChapterTitle = "第六章")
        fakePort.remoteByBookUrl[book.bookUrl] = cloud

        // local=500 同位置（非冲突），cloud=400 不同位置（真正冲突）：必须返回 cloud 而非 local
        val attempt = BookProgress(book).copy(durChapterPos = 2500, durChapterTime = 600)
        val result = saveGuarded(attempt, 100)
        assertEquals("conflict", result["status"])
        assertEquals(cloud, result["progress"])
    }

    @Test
    fun concurrentSaveBookRejectsDuplicateAndPreservesOriginalBookAndChapters() = runBlocking {
        withTimeout(5_000) {
            val urlA = "https://src-a.example/race/a"
            val urlB = "https://src-b.example/race/b"
            val entered = CompletableDeferred<Unit>()
            val release = CompletableDeferred<Unit>()
            fakePort.beforeFetch = {
                if (!entered.isCompleted) {
                    entered.complete(Unit)
                    release.await()
                }
            }

            // B 先发起入架并在云读取处挂起
            val jobB = async {
                BookController.saveBook("""{"bookUrl":"$urlB","name":"竞态书","author":"竞态作者","origin":"https://src-b.example"}""")
            }
            entered.await()

            // 挂起期间 A 入架并插入目录
            val resA = BookController.saveBook("""{"bookUrl":"$urlA","name":"竞态书","author":"竞态作者","origin":"https://src-a.example"}""")
            assertTrue(resA.errorMsg, resA.isSuccess)
            insertChapters(urlA, 5)

            // 放行 B：事务内重新判重后必须拒绝 B，保留 A 与其 5 章目录
            release.complete(Unit)
            val resB = jobB.await()
            assertFalse(resB.isSuccess)
            assertEquals("书架已有同名书，请先换源或移出", resB.errorMsg)
            assertNotNull(db.bookDao.getBook(urlA))
            assertEquals(5, db.bookChapterDao.getChapterList(urlA).size)
            assertEquals(null, db.bookDao.getBook(urlB))
        }
    }

    @Test
    fun concurrentSaveBookDoesNotDeleteRecentlyPromotedShelfBook() = runBlocking {
        withTimeout(5_000) {
            val urlA = "https://src-a.example/promote/a"
            val urlB = "https://src-b.example/promote/b"
            db.bookDao.insert(
                shelfBook(urlA, 0, 0, 100, "第一章").apply {
                    name = "晋升书"
                    author = "晋升作者"
                    type = type or BookType.notShelf
                }
            )
            insertChapters(urlA, 3)

            val entered = CompletableDeferred<Unit>()
            val release = CompletableDeferred<Unit>()
            fakePort.beforeFetch = {
                if (!entered.isCompleted) {
                    entered.complete(Unit)
                    release.await()
                }
            }

            // B 预检时看到 A 是 notShelf，挂起云读取
            val jobB = async {
                BookController.saveBook("""{"bookUrl":"$urlB","name":"晋升书","author":"晋升作者","origin":"https://src-b.example"}""")
            }
            entered.await()

            // 挂起期间 A 被晋升为在架书
            val resA = BookController.saveBook("""{"bookUrl":"$urlA","name":"晋升书","author":"晋升作者","origin":"https://src-a.example"}""")
            assertTrue(resA.errorMsg, resA.isSuccess)
            assertEquals(0, db.bookDao.getBook(urlA)!!.type and BookType.notShelf)

            // 放行 B：不得再删除刚入架的 A
            release.complete(Unit)
            val resB = jobB.await()
            assertFalse(resB.isSuccess)
            assertEquals("书架已有同名书，请先换源或移出", resB.errorMsg)
            assertNotNull(db.bookDao.getBook(urlA))
            assertEquals(3, db.bookChapterDao.getChapterList(urlA).size)
        }
    }

    @Test
    fun tempSameNameSourceServesContentAndProxyImageAndRebuildsAfterEviction() = runBlocking {
        withTimeout(5_000) {
            val base = "https://src-b.example"
            val urlA = "https://src-a.example/same/a"
            val urlB = "$base/book"
            val srcB = BookSource(
                bookSourceUrl = base,
                bookSourceName = "临时测试源B",
                ruleToc = """{"chapterList":"a","chapterName":"text","chapterUrl":"href"}""",
                ruleContent = """{"content":"#c@text"}""",
            )
            db.bookSourceDao.insert(srcB)

            // 捕获传给 ImageControllerProvider 的 Book 与 BookSource
            var imgBook: Book? = null
            var imgSource: BookSource? = null
            try {
                ImageControllerProviders.register(object : ImageControllerProvider {
                    override fun getCover(coverPath: String?): ByteArray? = null
                    override fun getImg(bookUrl: String, src: String, width: Int): ByteArray? = null
                    override fun getImg(book: Book, bookSource: BookSource?, src: String, width: Int): ByteArray {
                        imgBook = book
                        imgSource = bookSource
                        return byteArrayOf(1, 2, 3)
                    }
                })

                val tocEntered = CompletableDeferred<Unit>()
                val tocRelease = CompletableDeferred<Unit>()
                val tempChapters = listOf(
                    BookChapter(url = "$urlB/ch0", title = "第一章", bookUrl = urlB, index = 0),
                    BookChapter(url = "$urlB/ch1", title = "第二章", bookUrl = urlB, index = 1),
                )
                BookController.tocFetchPort = BookController.TocFetchPort { _, _ ->
                    if (!tocEntered.isCompleted) {
                        tocEntered.complete(Unit)
                        tocRelease.await()
                    }
                    tempChapters
                }

                // B 发起 refreshToc 并在拉取目录阶段挂起，期间 A 入架
                val tocJob = async {
                    BookController.getChapterList(
                        mapOf(
                            "url" to listOf(urlB),
                            "origin" to listOf(base),
                            "name" to listOf("并发测试书"),
                            "author" to listOf("同作者"),
                            "tocUrl" to listOf("$base/toc"),
                        )
                    )
                }
                tocEntered.await()
                val saveA = BookController.saveBook(
                    """{"bookUrl":"$urlA","name":"并发测试书","author":"同作者","origin":"https://src-a.example","durChapterIndex":7,"durChapterPos":88,"durChapterTime":4000}"""
                )
                assertTrue(saveA.errorMsg, saveA.isSuccess)
                insertChapters(urlA, 8)
                tocRelease.complete(Unit)

                val tocRes = tocJob.await()
                assertTrue(tocRes.errorMsg, tocRes.isSuccess)
                // A 未被替换，原进度与目录完好
                val bookA = db.bookDao.getBook(urlA)!!
                assertEquals(7, bookA.durChapterIndex)
                assertEquals(8, db.bookChapterDao.getChapterList(urlA).size)
                assertEquals(null, db.bookDao.getBook(urlB))

                // 另一标签调 deleteBook 不得影响仍在阅读的临时书正文；/image 透传 B 的 Book 与 BookSource
                BookController.deleteBook("""{"bookUrl":"$urlB","name":"并发测试书","author":"同作者"}""")
                val contentRes = BookController.getBookContent(
                    mapOf("url" to listOf(urlB), "origin" to listOf(base), "index" to listOf("0"))
                )
                assertTrue(contentRes.errorMsg, contentRes.isSuccess)
                assertEquals("正文内容", contentRes.data)

                val imgRes = BookController.getImg(mapOf("url" to listOf(urlB), "path" to listOf("https://img.test/1.jpg")))
                assertTrue(imgRes.errorMsg, imgRes.isSuccess)
                assertArrayEquals(byteArrayOf(1, 2, 3), imgRes.data as ByteArray)
                assertEquals(urlB, imgBook?.bookUrl)
                assertEquals(base, imgSource?.bookSourceUrl)

                // 模拟进程/缓存淘汰清空后，真实正文请求未带 name 时绝不写入不完整 books 行且返回明确错误
                BookController.resetProgressSyncStateForTest(
                    port = fakePort,
                    tocPort = BookController.TocFetchPort { _, _ -> tempChapters },
                )
                val incompleteContentRes = BookController.getBookContent(
                    mapOf("url" to listOf(urlB), "origin" to listOf(base), "index" to listOf("0"))
                )
                assertFalse(incompleteContentRes.isSuccess)
                assertEquals("临时书目录已失效，请重新打开", incompleteContentRes.errorMsg)
                assertEquals(null, db.bookDao.getBook(urlB))

                // 带完整元数据凭据时，缓存淘汰后可按凭据重建临时目录并返回正文
                val rebuiltContentRes = BookController.getBookContent(
                    mapOf(
                        "url" to listOf(urlB),
                        "origin" to listOf(base),
                        "name" to listOf("并发测试书"),
                        "author" to listOf("同作者"),
                        "tocUrl" to listOf("$base/toc"),
                        "index" to listOf("0"),
                    )
                )
                assertTrue(rebuiltContentRes.errorMsg, rebuiltContentRes.isSuccess)
                assertEquals("正文内容", rebuiltContentRes.data)
            } finally {
                BookController.resetProgressSyncStateForTest(fakePort)
                ImageControllerProviders.resetForTest()
            }
        }
    }

    @Test
    fun getBooksWithBookUrlParamSyncsSingleBook() = runBlocking {
        val bookUrl = "https://src.example/single-sync"
        db.bookDao.insert(shelfBook(bookUrl, 1, 10, 1_000L, "第二章"))
        fakePort.remoteByBookUrl[bookUrl] = BookProgress("测试书", "测试作者", 4, 80, 2_000L, "第五章")

        val res = BookController.getBooks(mapOf("bookUrl" to listOf(bookUrl)))
        assertTrue(res.isSuccess)
        assertEquals(0, fakePort.shelfSyncCalls)
        assertEquals(1, fakePort.bookFetchCalls)
        @Suppress("UNCHECKED_CAST")
        val list = res.data as List<Book>
        assertEquals(1, list.size)
        assertEquals(4, list.single().durChapterIndex)
        assertEquals(80, list.single().durChapterPos)
    }

    @Test
    fun `R2-01 saveBook rolls back conflict deletion and book insert when chapter migration fails`() = runBlocking {
        withTimeout(5_000) {
            val base = "https://src-rb.example"
            val urlA = "$base/book/a"
            val urlB = "$base/book/b"
            val src = BookSource(bookSourceUrl = base, bookSourceName = "回滚源")
            db.bookSourceDao.insert(src)
            // 先让 urlA 作为在架书存在，促使 urlB 缓存临时目录；随后将 urlA 标为 notShelf 成为可清理冲突行
            db.bookDao.insert(
                shelfBook(urlA, 2, 10, 500L, "第三章").apply {
                    name = "回滚测试书"
                    author = "测试作者"
                }
            )
            insertChapters(urlA, 2)
            val tempChapters = listOf(BookChapter(url = "$urlB/ch0", title = "第一章", bookUrl = urlB, index = 0))
            BookController.tocFetchPort = BookController.TocFetchPort { _, _ -> tempChapters }
            try {
                val tocRes = BookController.getChapterList(
                    mapOf(
                        "url" to listOf(urlB),
                        "origin" to listOf(base),
                        "name" to listOf("回滚测试书"),
                        "author" to listOf("测试作者"),
                        "tocUrl" to listOf("$base/toc"),
                    )
                )
                assertTrue(tocRes.errorMsg, tocRes.isSuccess)

                // 将 A 设为 notShelf 临时行，并在事务迁移章节 insert 时注入异常
                db.bookDao.update(db.bookDao.getBook(urlA)!!.apply { type = type or BookType.notShelf })
                dbAccessor.failOnChapterInsert = true
                val result = runCatching {
                    BookController.saveBook(
                        """{"bookUrl":"$urlB","name":"回滚测试书","author":"测试作者","origin":"$base"}"""
                    )
                }
                assertTrue("注入章节写入失败应抛出异常触发真实事务回滚", result.isFailure)
                // 真实 Room immediateTransaction 必须回滚此前对 conflictByName (urlA) 的删除与 urlB 的插入
                assertNotNull("事务回滚后原冲突临时行不得丢失", db.bookDao.getBook(urlA))
                assertEquals("事务回滚后新书不得落库", null, db.bookDao.getBook(urlB))
                assertEquals(2, db.bookChapterDao.getChapterList(urlA).size)
            } finally {
                dbAccessor.failOnChapterInsert = false
                BookController.resetProgressSyncStateForTest(fakePort)
            }
        }
    }

    @Test
    fun `R2-01 saveBook discards pre-fetched cloud progress when name or author changes before commit`() = runBlocking {
        withTimeout(5_000) {
            val url = "https://src.example/identity-shift"
            db.bookDao.insert(
                shelfBook(url, 0, 0, 0L, "第一章").apply {
                    name = "预读旧书名"
                    author = "旧作者"
                    type = type or BookType.notShelf
                }
            )
            fakePort.remoteByBookUrl[url] = BookProgress("预读旧书名", "旧作者", 9, 300, 9_000L, "第十章")
            val entered = CompletableDeferred<Unit>()
            val release = CompletableDeferred<Unit>()
            fakePort.beforeFetch = {
                if (!entered.isCompleted) {
                    entered.complete(Unit)
                    release.await()
                }
            }
            val saveJob = async {
                BookController.saveBook("""{"bookUrl":"$url","durChapterIndex":0,"durChapterPos":0}""")
            }
            entered.await()
            db.bookDao.update(
                db.bookDao.getBook(url)!!.copy(name = "并发改名", author = "新作者")
            )
            release.complete(Unit)
            val res = saveJob.await()
            assertTrue(res.errorMsg, res.isSuccess)
            val stored = db.bookDao.getBook(url)!!
            assertEquals("并发改名", stored.name)
            assertEquals(0, stored.durChapterIndex)
            assertEquals(0, stored.durChapterPos)
        }
    }

    @Test
    fun `R2-02 getImg uses atomic cache and invalidates on source switch and delete`() = runBlocking {
        withTimeout(5_000) {
            val url = "https://src-img.example/book/1"
            val src1 = BookSource(bookSourceUrl = "https://src1.example", bookSourceName = "源一")
            val src2 = BookSource(bookSourceUrl = "https://src2.example", bookSourceName = "源二")
            db.bookSourceDao.insert(src1)
            db.bookSourceDao.insert(src2)
            db.bookDao.insert(shelfBook(url, 0, 0, 100L, "第一章").copy(origin = src1.bookSourceUrl))

            val captured = mutableListOf<Pair<String, String?>>()
            try {
                ImageControllerProviders.register(object : ImageControllerProvider {
                    override fun getCover(coverPath: String?): ByteArray? = null
                    override fun getImg(bookUrl: String, src: String, width: Int): ByteArray? = null
                    override fun getImg(book: Book, bookSource: BookSource?, src: String, width: Int): ByteArray {
                        captured += book.origin to bookSource?.bookSourceUrl
                        return byteArrayOf(7, 8)
                    }
                })
                assertTrue(BookController.getImg(mapOf("url" to listOf(url), "path" to listOf("/1.jpg"))).isSuccess)
                assertEquals(listOf(src1.bookSourceUrl to src1.bookSourceUrl), captured)

                // saveBook 换源后必须同步失效缓存，重新解析新源
                val switchRes = BookController.saveBook(
                    """{"bookUrl":"$url","name":"测试书","author":"测试作者","origin":"${src2.bookSourceUrl}"}"""
                )
                assertTrue(switchRes.errorMsg, switchRes.isSuccess)
                assertTrue(BookController.getImg(mapOf("url" to listOf(url), "path" to listOf("/2.jpg"))).isSuccess)
                assertEquals(src2.bookSourceUrl to src2.bookSourceUrl, captured.last())

                // deleteBook 后缓存同样失效
                assertTrue(BookController.deleteBook("""{"bookUrl":"$url","name":"测试书","author":"测试作者"}""").isSuccess)
                val afterDelete = BookController.getImg(mapOf("url" to listOf(url), "path" to listOf("/3.jpg")))
                assertFalse(afterDelete.isSuccess)
                assertEquals("bookUrl不对", afterDelete.errorMsg)
            } finally {
                ImageControllerProviders.resetForTest()
            }
        }
    }

    @Test
    fun `R2-08 shelved update allows explicit blank clears and concurrent refreshToc preserves metadata`() = runBlocking {
        withTimeout(5_000) {
            val url = "https://src-r208.example/book/1"
            val srcA = BookSource(bookSourceUrl = "https://src-r208-a.example", bookSourceName = "源A")
            val srcB = BookSource(bookSourceUrl = "https://src-r208-b.example", bookSourceName = "源B")
            db.bookSourceDao.insert(srcA)
            db.bookSourceDao.insert(srcB)
            db.bookDao.insert(
                shelfBook(url, 1, 20, 500L, "第二章").copy(
                    origin = srcA.bookSourceUrl,
                    originName = "源A",
                    tocUrl = "https://src-r208-a.example/old-toc",
                    intro = "旧简介",
                )
            )

            // 1. 已在架完整更新允许显式清空 tocUrl 与 originName
            val clearRes = BookController.saveBook(
                """{"bookUrl":"$url","name":"测试书","author":"测试作者","origin":"${srcB.bookSourceUrl}","originName":"","tocUrl":""}"""
            )
            assertTrue(clearRes.errorMsg, clearRes.isSuccess)
            val afterClear = db.bookDao.getBook(url)!!
            assertEquals(srcB.bookSourceUrl, afterClear.origin)
            assertEquals("", afterClear.originName)
            assertEquals("", afterClear.tocUrl)

            // 先填入非空 tocUrl 让 refreshToc 跳过 info 规则，再测试目录请求挂起期间并发改元数据
            db.bookDao.update(afterClear.copy(tocUrl = "https://src-r208-b.example/toc"))
            val entered = CompletableDeferred<Unit>()
            val release = CompletableDeferred<Unit>()
            BookController.tocFetchPort = BookController.TocFetchPort { _, _ ->
                if (!entered.isCompleted) {
                    entered.complete(Unit)
                    release.await()
                }
                listOf(
                    BookChapter(url = "$url/c0", title = "第一章", bookUrl = url, index = 0),
                    BookChapter(url = "$url/c1", title = "第二章", bookUrl = url, index = 1),
                    BookChapter(url = "$url/c2", title = "最新第三章", bookUrl = url, index = 2),
                )
            }
            try {
                val tocJob = async { BookController.refreshToc(mapOf("url" to listOf(url))) }
                entered.await()

                val editRes = BookController.saveBook(
                    """{"bookUrl":"$url","name":"测试书","author":"测试作者","customCoverUrl":"https://img/new.jpg","customTag":"悬疑","intro":"并发保存简介","group":9}"""
                )
                assertTrue(editRes.errorMsg, editRes.isSuccess)
                release.complete(Unit)
                val tocRes = tocJob.await()
                assertTrue(tocRes.errorMsg, tocRes.isSuccess)

                val merged = db.bookDao.getBook(url)!!
                assertEquals("https://img/new.jpg", merged.customCoverUrl)
                assertEquals("悬疑", merged.customTag)
                assertEquals("并发保存简介", merged.intro)
                assertEquals(9L, merged.group)
                assertEquals(3, merged.totalChapterNum)
                assertEquals("最新第三章", merged.latestChapterTitle)
            } finally {
                BookController.resetProgressSyncStateForTest(fakePort)
            }
        }
    }

    @Test
    fun `refreshToc persists charset tocUrl and wordCount detected by local loader`() = runBlocking {
        withTimeout(5_000) {
            val url = "local-gbk.txt"
            // 本地 TXT 导入时编码与章节规则都未知 (TextFile.upBookInfo 为空实现)
            db.bookDao.insert(
                shelfBook(url, 0, 0, 100L, "第一章").copy(
                    origin = BookType.localTag,
                    type = BookType.text or BookType.local,
                    charset = null,
                    tocUrl = "",
                    wordCount = null,
                )
            )
            BookController.tocFetchPort = BookController.TocFetchPort { book, _ ->
                // 与 TextFileCore.getChapterList 一致: 在传入的 Book 上写检测结果
                book.charset = "GB18030"
                book.tocUrl = "^第.+章"
                book.wordCount = "1.2万字"
                listOf(
                    BookChapter(url = "$url#0", title = "第一章", bookUrl = url, index = 0),
                    BookChapter(url = "$url#1", title = "第二章", bookUrl = url, index = 1),
                )
            }
            try {
                val res = BookController.refreshToc(mapOf("url" to listOf(url)))
                assertTrue(res.errorMsg, res.isSuccess)
                val saved = db.bookDao.getBook(url)!!
                assertEquals("GB18030", saved.charset)
                assertEquals("^第.+章", saved.tocUrl)
                assertEquals("1.2万字", saved.wordCount)
                assertEquals(2, saved.totalChapterNum)
            } finally {
                BookController.resetProgressSyncStateForTest(fakePort)
            }
        }
    }

    @Test
    fun `R2-09 oversized temp catalog does not evict existing valid temp catalogs`() = runBlocking {
        withTimeout(5_000) {
            val base = "https://src-budget.example"
            db.bookSourceDao.insert(BookSource(bookSourceUrl = base, bookSourceName = "预算源"))
            db.bookDao.insert(
                shelfBook("https://other.example/shelf", 0, 0, 100L, "第一章").apply {
                    name = "预算测试书"
                    author = "作者"
                }
            )
            val normalUrl = "$base/normal"
            val giantUrl = "$base/giant"
            var currentChapters: List<BookChapter> = listOf(
                BookChapter(url = "$normalUrl/c0", title = "正常章", bookUrl = normalUrl, index = 0)
            )
            BookController.tocFetchPort = BookController.TocFetchPort { _, _ -> currentChapters }
            try {
                assertTrue(
                    BookController.getChapterList(
                        mapOf(
                            "url" to listOf(normalUrl),
                            "origin" to listOf(base),
                            "name" to listOf("预算测试书"),
                            "author" to listOf("作者"),
                            "tocUrl" to listOf("$normalUrl/toc"),
                        )
                    ).isSuccess
                )
                currentChapters = List(50_001) { idx ->
                    BookChapter(url = "$giantUrl/c$idx", title = "第${idx}章", bookUrl = giantUrl, index = idx)
                }
                assertTrue(
                    BookController.getChapterList(
                        mapOf(
                            "url" to listOf(giantUrl),
                            "origin" to listOf(base),
                            "name" to listOf("预算测试书"),
                            "author" to listOf("作者"),
                            "tocUrl" to listOf("$giantUrl/toc"),
                        )
                    ).isSuccess
                )
                // 原有效缓存必须完好保留，未被巨型目录驱逐
                val contentRes = BookController.getBookContent(
                    mapOf("url" to listOf(normalUrl), "origin" to listOf(base), "index" to listOf("0"))
                )
                assertTrue(contentRes.errorMsg, contentRes.isSuccess)
                assertEquals("正文内容", contentRes.data)
            } finally {
                BookController.resetProgressSyncStateForTest(fakePort)
            }
        }
    }

    @Test
    fun `R2-05 R2-07 R2-12 force retry idempotency bookUrl guard auto time advance and unread explicit time`() = runBlocking {
        withTimeout(5_000) {
            val url = "https://src.example/r205-server"
            // 1. R2-12: 完整 0/0 请求携带占位 durChapterTime，在离线/无云读确认时仍必须保持 0L
            fakePort.throwOnBookFetch = true
            assertTrue(
                BookController.saveBook(
                    """{"bookUrl":"$url","name":"完整未读","author":"作者D","durChapterIndex":0,"durChapterPos":0,"durChapterTime":999999}"""
                ).isSuccess
            )
            assertEquals(0L, db.bookDao.getBook(url)!!.durChapterTime)

            // 2. R2-07: auto 接受真实移动时时间必须严格前进（至少 local + 1）
            fakePort.throwOnBookFetch = false
            fakePort.remoteByBookUrl[url] = BookProgress("完整未读", "作者D", 0, 0, 0L, "第一章")
            val staleClockMove = BookProgress("完整未读", "作者D", 0, 50, 0L, "第一章")
            val autoRes = saveGuarded(staleClockMove, base = 0L, mode = "auto")
            assertEquals("saved", autoRes["status"])
            assertEquals(1L, db.bookDao.getBook(url)!!.durChapterTime)

            // 3. R2-05: force 重试位置未变时不继续累加本地时间（幂等）
            fakePort.remoteByBookUrl[url] = BookProgress("完整未读", "作者D", 2, 100, 300L, "第三章")
            val forced = BookProgress("完整未读", "作者D", 0, 50, 400L, "第一章")
            val firstForce = saveGuarded(forced, base = 1L, mode = "force")
            assertEquals("saved", firstForce["status"])
            assertEquals(400L, db.bookDao.getBook(url)!!.durChapterTime)
            val retryForce = saveGuarded(forced, base = 400L, mode = "force")
            assertEquals("saved", retryForce["status"])
            assertEquals(400L, db.bookDao.getBook(url)!!.durChapterTime)

            // 4. R2-05: guarded 请求校验 bookUrl，换源书拒绝旧书源写入
            val wrongSourceBody = """{"name":"完整未读","author":"作者D","bookUrl":"https://other-source/book","durChapterIndex":1,"durChapterPos":10,"durChapterTime":500,"baseDurChapterTime":400,"writeMode":"force"}"""
            val mismatchRes = BookController.saveBookProgress(wrongSourceBody)
            assertFalse(mismatchRes.isSuccess)
        }
    }

    @Test
    fun `R2-10 concurrent getChapterList and getBooks for same book share single cloud sync`() = runBlocking {
        withTimeout(5_000) {
            val url = "https://src.example/parallel-sync"
            db.bookDao.insert(shelfBook(url, 0, 0, 100L, "第一章"))
            insertChapters(url, 5)
            fakePort.remoteByBookUrl[url] = BookProgress("测试书", "测试作者", 3, 77, 2_000L, "第四章")
            val entered = CompletableDeferred<Unit>()
            val release = CompletableDeferred<Unit>()
            fakePort.beforeFetch = {
                if (!entered.isCompleted) {
                    entered.complete(Unit)
                    release.await()
                }
            }

            val tocJob = async { BookController.getChapterList(mapOf("url" to listOf(url))) }
            entered.await()
            val bookJob = async { BookController.getBooks(mapOf("bookUrl" to listOf(url))) }
            yield()
            release.complete(Unit)

            assertTrue(tocJob.await().isSuccess)
            val bookRes = bookJob.await()
            assertTrue(bookRes.isSuccess)
            @Suppress("UNCHECKED_CAST")
            val returned = (bookRes.data as List<Book>).single()
            assertEquals(1, fakePort.bookFetchCalls)
        assertEquals(3, returned.durChapterIndex)
        assertEquals(77, returned.durChapterPos)
        }
    }

    @Test
    fun rereviewProbeForceReplayOverwritesProgressAfterAnotherDeviceMoves() = runBlocking {
        withTimeout(5_000) {
            val book = shelfBook("https://src.example/final-force", 0, 10, 100, "第一章")
            db.bookDao.insert(book)
            val selectedConflict = BookProgress(book).copy(durChapterIndex = 1, durChapterPos = 50, durChapterTime = 200)
            fakePort.remoteByBookUrl[book.bookUrl] = selectedConflict
            val force = BookProgress(book).copy(durChapterTime = 210)
            val first = saveGuarded(force, 200, mode = "force", confirmedAgainst = 200L)
            assertEquals("uploaded", first["cloud"])
            assertEquals(210L, db.bookDao.getBook(book.bookUrl)!!.durChapterTime)

            // 1. 回执丢失后，若无其他设备继续推进：再次重放同一 force（confirmedAgainst=200）必须幂等返回 skipped 且不加时间不重复上传
            fakePort.remoteByBookUrl[book.bookUrl] = force
            val idempotentReplay = saveGuarded(force, 210, mode = "force", confirmedAgainst = 200L)
            assertEquals("saved", idempotentReplay["status"])
            assertEquals("skipped", idempotentReplay["cloud"])
            assertEquals(210L, db.bookDao.getBook(book.bookUrl)!!.durChapterTime)
            assertEquals(1, fakePort.uploads.size)

            // 2. 若另一设备在确认之后（> confirmedAgainst=200）又推进了进度：重放同一 force 不得覆盖对方新进度，返回 conflict 提示重选
            val newer = selectedConflict.copy(durChapterPos = 60, durChapterTime = 300)
            fakePort.remoteByBookUrl[book.bookUrl] = newer
            val blockedReplay = saveGuarded(force, 300, mode = "force", confirmedAgainst = 200L)
            assertEquals("conflict", blockedReplay["status"])
            assertEquals(newer, blockedReplay["progress"])
            val persisted = db.bookDao.getBook(book.bookUrl)!!
            assertEquals(210L, persisted.durChapterTime)
            assertEquals(listOf(force), fakePort.uploads)
        }
    }

    @Test
    fun `blocker 2 genuine cloud upload failure retries and writes force within confirmedAgainst`() = runBlocking {
        withTimeout(5_000) {
            val book = shelfBook("https://src.example/final-force-retry", 0, 10, 100, "第一章")
            db.bookDao.insert(book)
            val selectedConflict = BookProgress(book).copy(durChapterIndex = 1, durChapterPos = 50, durChapterTime = 200)
            fakePort.remoteByBookUrl[book.bookUrl] = selectedConflict
            val force = BookProgress(book).copy(durChapterTime = 210)

            // 首次真实云上传失败：本地落盘 210，返回 cloud=failed；云端仍停留在 confirmedAgainst=200
            fakePort.throwOnUpload = true
            val first = saveGuarded(force, 200, mode = "force", confirmedAgainst = 200L)
            assertEquals("saved", first["status"])
            assertEquals("failed", first["cloud"])
            assertEquals(210L, db.bookDao.getBook(book.bookUrl)!!.durChapterTime)
            assertEquals(emptyList<BookProgress>(), fakePort.uploads)

            // 云端恢复后带着原 confirmedAgainst=200 正常重试，必须补传成功且本地时间不变
            fakePort.throwOnUpload = false
            val retry = saveGuarded(force, 210, mode = "force", confirmedAgainst = 200L)
            assertEquals("saved", retry["status"])
            assertEquals("uploaded", retry["cloud"])
            assertEquals(210L, db.bookDao.getBook(book.bookUrl)!!.durChapterTime)
            assertEquals(listOf(force), fakePort.uploads)
        }
    }

    private suspend fun saveGuarded(
        progress: BookProgress,
        base: Long,
        mode: String = "auto",
        confirmedAgainst: Long? = null,
    ): Map<*, *> {
        val extra = if (confirmedAgainst != null) ""","confirmedAgainst":$confirmedAgainst""" else ""
        val body = GSON.toJson(progress).dropLast(1) +
            ""","baseDurChapterTime":$base,"writeMode":"$mode"$extra}"""
        val response = BookController.saveBookProgress(body)
        assertTrue(response.toJsonString(), response.isSuccess)
        return response.data as Map<*, *>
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
        var throwOnUpload: Boolean = false
        var beforeFetch: suspend () -> Unit = {}
        val uploads = mutableListOf<BookProgress>()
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
            beforeFetch()
            if (throwOnBookFetch) error("simulated network error")
            return remoteByBookUrl[book.bookUrl]
        }

        override suspend fun uploadBookProgress(progress: BookProgress): Boolean {
            if (throwOnUpload) return false
            uploads.add(progress)
            return true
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
            "getBookContent" -> BookContent(false, listOf(args?.getOrNull(2)?.toString().orEmpty()), null)
            "getTitleReplaceRules" -> emptyList<Any>()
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
    var failOnChapterInsert: Boolean = false
    private val chapterDaoProxy: BookChapterDao = Proxy.newProxyInstance(
        BookChapterDao::class.java.classLoader,
        arrayOf(BookChapterDao::class.java),
    ) { _, method, args ->
        if (method.name == "insert" && failOnChapterInsert) {
            error("injected chapter insert failure")
        }
        try {
            method.invoke(db.bookChapterDao, *(args ?: emptyArray()))
        } catch (e: InvocationTargetException) {
            throw e.targetException
        }
    } as BookChapterDao

    override val bookDao get() = db.bookDao
    override val bookSourceDao get() = db.bookSourceDao
    override val bookChapterDao get() = chapterDaoProxy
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
    override suspend fun <R> runInTransactionSuspending(block: suspend () -> R): R =
        db.runInImmediateTransaction(block)

    override suspend fun <R> runInTransactionSuspending(
        onCommitted: () -> Unit,
        block: suspend () -> R,
    ): R = db.runInImmediateTransaction(onCommitted, block)
}
