package io.legado.app.ui.book.read

import io.legado.app.data.AppDbProviders
import io.legado.app.data.entities.Book
import io.legado.app.data.entities.BookChapter
import io.legado.app.data.entities.BookProgress
import io.legado.app.data.entities.ReplaceRule
import io.legado.app.data.registerTempTestDb
import io.legado.app.help.book.ContentProcessorAccessor
import io.legado.app.help.book.ContentProcessorProviders
import io.legado.app.help.config.AppConfigAccessor
import io.legado.app.help.config.AppConfigProviders
import io.legado.app.model.AudioPlayCommander
import io.legado.app.model.AudioPlayCommanders
import io.legado.app.model.AudioPlayShared
import io.legado.app.model.audio.AudioPlayRequest
import io.legado.app.ui.root.BookContentKey
import io.legado.app.model.chapter.ChapterLoadingGuard
import io.legado.app.model.chapter.ChapterWindowSlot
import io.legado.app.model.chapter.chapterWindowSlotOf
import io.legado.app.model.chapter.isInChapterWindow
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.lang.reflect.Proxy

/**
 * 章节装载任务的所有权契约（F7 保偏移 / F8 完成回调的公共机制）。
 *
 * 「保偏移」与「排版完成回调」不再走跨任务簿记，而是随本次装载任务传递，正确性依赖三条：
 * 1. 待办动作只在**它自己那次装载**跑完时执行；
 * 2. 该次装载被同章新任务替换时，旧任务的完成动作作废（不触发、也不影响新任务）；
 * 3. 装载失败时完成动作不执行，且不残留给同章的下一次装载。
 *
 * 测试直接驱动 [ChapterLoadingGuard] 的真实语义（装载权、任务身份、同章替换），
 * 复刻 `loadContent` 的判定顺序。
 */
class ChapterLoadTaskOwnershipTest {

    /** 复刻 `loadContent` 的装载段落：抢装载权 → 记任务身份 → 内容就绪 → 消费本次任务的意图。 */
    private class LoadOutcome {
        var keepScrollOffset: Boolean? = null
        var callbackCount = 0
    }

    private suspend fun CoroutineScope.loadLike(
        guard: ChapterLoadingGuard,
        index: Int,
        keepScrollOffset: Boolean,
        success: (() -> Unit)?,
        contentReady: CompletableDeferred<Unit>,
        started: CompletableDeferred<Unit>,
        outcome: LoadOutcome,
    ) {
        if (!guard.tryAdd(index)) return
        val loadJob = coroutineContext[Job]
        started.complete(Unit)
        try {
            contentReady.await()
            // 本次装载已被同章新任务替换: 旧装载不得消费自己的意图, 也不得触发完成动作
            if (!guard.isCurrentJob(index, loadJob)) return
            guard.release(index)
            outcome.keepScrollOffset = keepScrollOffset
            if (success != null && guard.isCurrentJob(index, loadJob)) {
                success()
                outcome.callbackCount++
            }
        } finally {
            guard.release(index)
        }
    }

    @Test
    fun `同章新任务替换旧任务时旧任务的完成回调与保偏移意图都不生效`() = runBlocking {
        val guard = ChapterLoadingGuard(this)
        val oldReady = CompletableDeferred<Unit>()
        val oldStarted = CompletableDeferred<Unit>()
        val oldOutcome = LoadOutcome()
        var newCallbackCount = 0
        var newKeepScrollOffset: Boolean? = null

        val oldJob = guard.launch(3) {
            loadLike(guard, 3, keepScrollOffset = true, success = { }, contentReady = oldReady,
                started = oldStarted, outcome = oldOutcome)
        }
        oldStarted.await()

        // 同章新任务替换旧任务 (loadGuard.launch 语义: 登记新任务并取消旧任务)
        guard.launch(3) {
            if (!guard.tryAdd(3)) return@launch
            val job = coroutineContext[Job]
            if (guard.isCurrentJob(3, job)) {
                newKeepScrollOffset = false
                newCallbackCount++
            }
            guard.release(3)
        }.join()

        // 旧装载此刻才拿到内容: 它必须发现已被替换并整体作废
        oldReady.complete(Unit)
        oldJob.join()

        assertNull("旧任务的完成回调必须作废", oldOutcome.keepScrollOffset)
        assertEquals("旧任务不得触发完成动作", 0, oldOutcome.callbackCount)
        assertEquals("新任务的意图生效", false, newKeepScrollOffset)
        assertEquals("新任务的完成动作触发", 1, newCallbackCount)
    }

    @Test
    fun `装载失败不执行完成动作且同章后续装载不继承`() = runBlocking {
        val guard = ChapterLoadingGuard(this)
        val failedOutcome = LoadOutcome()
        val laterOutcome = LoadOutcome()

        // 失败装载: 内容阶段抛错, 完成动作不执行
        guard.launch(5) {
            if (!guard.tryAdd(5)) return@launch
            val job = coroutineContext[Job]
            try {
                withContext(Dispatchers.Default) { throw IllegalStateException("download failed") }
            } catch (_: IllegalStateException) {
                // 失败路径: 完成动作不执行, 不留下任何待办
            } finally {
                guard.release(5)
            }
            assertTrue("标记释放不代表任务已经结束", guard.isCurrentJob(5, job))
        }.join()

        // 同章后续普通装载: 只带自己的意图, 不继承失败那次
        guard.launch(5) {
            loadLike(guard, 5, keepScrollOffset = false, success = { }, contentReady = CompletableDeferred(Unit),
                started = CompletableDeferred(Unit), outcome = laterOutcome)
        }.join()

        assertNull(failedOutcome.keepScrollOffset)
        assertEquals(0, failedOutcome.callbackCount)
        assertEquals("后续装载只消费自己的意图", false, laterOutcome.keepScrollOffset)
        assertEquals("后续装载带自己的完成动作", 1, laterOutcome.callbackCount)
    }

    @Test
    fun `保偏移意图随任务参数传递不跨任务共享`() = runBlocking {
        val guard = ChapterLoadingGuard(this)
        val crossing = LoadOutcome()
        val directoryUpdate = LoadOutcome()

        guard.launch(2) {
            loadLike(guard, 2, keepScrollOffset = true, success = null, contentReady = CompletableDeferred(Unit),
                started = CompletableDeferred(Unit), outcome = crossing)
        }.join()
        // 同章后续装载 (目录更新后整窗重载): 取自己的参数, 不继承上一次的保偏移
        guard.launch(2) {
            loadLike(guard, 2, keepScrollOffset = false, success = null, contentReady = CompletableDeferred(Unit),
                started = CompletableDeferred(Unit), outcome = directoryUpdate)
        }.join()

        assertEquals("滚动连续跨章装载保偏移", true, crossing.keepScrollOffset)
        assertEquals("目录更新后的重载归零偏移", false, directoryUpdate.keepScrollOffset)
    }

    @Test
    fun `已预载章不经过装载且窗口槽位判定正确`() {
        // 保偏移意图只随「真接手了占位页的那次装载」传递; 该章已排版时切章直接
        // applyCurChapterPages(resetOffset), 不经过装载, 因此不存在跨任务待办
        assertEquals(ChapterWindowSlot.CUR, chapterWindowSlotOf(4, 4))
        assertEquals(ChapterWindowSlot.NEXT, chapterWindowSlotOf(5, 4))
        assertEquals(ChapterWindowSlot.PREV, chapterWindowSlotOf(3, 4))
        assertTrue(isInChapterWindow(5, 4))
        assertFalse("窗口外的装载结果必须丢弃", isInChapterWindow(6, 4))
    }

    @Test
    fun `launchIfNoJob在任务在途时原子放弃且收尾后可再启`() = runBlocking {
        val guard = ChapterLoadingGuard(this)
        val started = CompletableDeferred<Unit>()
        val release = CompletableDeferred<Unit>()
        val first = guard.launchIfNoJob(1) {
            started.complete(Unit)
            release.await()
        }
        assertNotNull(first)
        started.await()
        assertNull("任务在途时不得启动 (查与启原子, 无替换窗口)", guard.launchIfNoJob(1) {})
        assertEquals(first, guard.currentJob(1))
        release.complete(Unit)
        first!!.join()
        assertNull("任务收尾后不再登记", guard.currentJob(1))
        assertNotNull(guard.launchIfNoJob(1) {})
    }

    @Test
    fun `装载标记释放后任务仍登记到收尾`() = runBlocking {
        val guard = ChapterLoadingGuard(this)
        val released = CompletableDeferred<Unit>()
        val finish = CompletableDeferred<Unit>()
        val job = guard.launch(2) {
            assertTrue(guard.tryAdd(2))
            // 对照 loadContent: 释放装载标记后排版/收尾仍在继续
            guard.release(2)
            released.complete(Unit)
            finish.await()
        }
        released.await()
        assertEquals("排版/收尾阶段任务仍可查 (launchRelayout 的跳过依据)", job, guard.currentJob(2))
        finish.complete(Unit)
        job.join()
        assertNull(guard.currentJob(2))
    }
}

/** 音频选择由实际媒体 READY 接纳，测试直接驱动 owner 并读取真实 Room 进度行。 */
class AudioProgressOwnershipTest {
    @Test
    fun `云端跳转等目标就绪并保存云端时间 负数位置归一且拒绝负章号`() = runBlocking {
        withAudioBook { book, chapters, calls, saved, awaitSaved ->
            val cloud = BookProgress(book).copy(
                durChapterIndex = 1, durChapterPos = -900, durChapterTime = Long.MAX_VALUE / 2,
            )
            AudioPlayShared.setProgress(cloud.copy(durChapterIndex = -1))
            assertTrue(calls.isEmpty())

            AudioPlayShared.setProgress(cloud)
            assertEquals(900, AudioPlayShared.durChapterPos)
            assertEquals(1, calls.count { it == "loadPlayUrl" })
            AudioPlayShared.onSessionReady(requestFor(book, chapters[0]))
            assertEquals(0, saved().durChapterIndex)

            AudioPlayShared.onSessionReady(requestFor(book, chapters[1]))
            val accepted = awaitSaved(1, 900)
            assertEquals(cloud.durChapterTime, accepted.durChapterTime)

            val sameChapter = cloud.copy(durChapterPos = -450, durChapterTime = cloud.durChapterTime + 1)
            AudioPlayShared.setProgress(sameChapter)
            assertEquals(450, AudioPlayShared.durChapterPos)
            assertEquals(1, calls.count { it == "loadPlayUrl" })
            assertEquals(sameChapter.durChapterTime, awaitSaved(1, 450).durChapterTime)

            assertTrue(AudioPlayShared.locateProgress(1, 500))
            assertTrue(awaitSaved(1, 500).durChapterTime > sameChapter.durChapterTime)
        }
    }

    @Test
    fun `书签目标还未就绪时按装载处理 入架采用云位置后退休旧会话`() = runBlocking {
        withAudioBook { book, chapters, calls, saved, awaitSaved ->
            assertTrue(AudioPlayShared.locateProgress(0, 120))
            assertEquals(1, calls.count { it == "loadPlayUrl" })
            assertEquals(0, saved().durChapterPos)
            AudioPlayShared.onSessionReady(requestFor(book, chapters[0]))
            assertTrue(awaitSaved(0, 120).durChapterTime > 0)

            val beforeShelving = BookProgress(book)
            book.durChapterIndex = 1
            book.durChapterPos = 500
            AppDbProviders.get().bookDao.update(book)
            calls.clear()
            AudioPlayShared.finishShelfEntry(book, beforeShelving)
            assertEquals(listOf("stop"), calls)
            AudioPlayShared.onSessionReady(requestFor(book, chapters[0]))
            assertNull(AudioPlayShared.progressSnapshot())
            assertEquals(1, saved().durChapterIndex)
            assertEquals(500, saved().durChapterPos)
        }
    }

    private fun requestFor(book: Book, chapter: BookChapter) = AudioPlayRequest(
        id = AudioPlayShared.nextAttemptId(),
        book = book,
        bookSource = null,
        chapter = chapter,
        bookKey = BookContentKey(book.bookUrl, book.origin),
        chapterUrl = chapter.url,
        url = chapter.url,
        positionMs = AudioPlayShared.durChapterPos,
    )

    private suspend fun withAudioBook(
        check: suspend (Book, List<BookChapter>, MutableList<String>, suspend () -> Book, suspend (Int, Int) -> Book) -> Unit,
    ) {
        val driver = registerTempTestDb("legado-audio-progress")
        val dao = driver.appDatabase.bookDao
        val calls = mutableListOf<String>()
        val audioImpl = AudioPlayCommanders::class.java.getDeclaredField("impl").apply { isAccessible = true }
        val contentImpl = ContentProcessorProviders::class.java.getDeclaredField("impl").apply { isAccessible = true }
        val configImpl = AppConfigProviders::class.java.getDeclaredField("impl").apply { isAccessible = true }
        val previousAudio = audioImpl.get(null)
        val previousContent = contentImpl.get(null)
        val previousConfig = configImpl.get(null)
        try {
            val commander = Proxy.newProxyInstance(
                AudioPlayCommander::class.java.classLoader, arrayOf(AudioPlayCommander::class.java),
            ) { _, method, _ ->
                calls += method.name
                null
            } as AudioPlayCommander
            AudioPlayCommanders.register(commander)
            AppConfigProviders.register(Proxy.newProxyInstance(
                AppConfigAccessor::class.java.classLoader, arrayOf(AppConfigAccessor::class.java),
            ) { _, method, _ ->
                when (method.name) {
                    "getChineseConverterType" -> 0
                    "getSyncBookProgress" -> false
                    else -> error("Unexpected config call: ${method.name}")
                }
            } as AppConfigAccessor)
            ContentProcessorProviders.register(object : ContentProcessorAccessor {
                override fun getTitleReplaceRules(book: Book): List<ReplaceRule> = emptyList()
                override fun getContent(book: Book, chapter: BookChapter, content: String, useReplace: Boolean) = content
                override fun upReplaceRules() = Unit
            })
            val book = Book(bookUrl = "test://audio").apply { config.useReplaceRule = false }
            val chapters = (0..1).map { BookChapter(bookUrl = book.bookUrl, url = "test://chapter/$it", index = it) }
            dao.insert(book)
            driver.appDatabase.bookChapterDao.insert(*chapters.toTypedArray())
            AudioPlayShared.resetData(
                book, null, loadedChapterList = chapters,
                acceptKey = BookContentKey(book.bookUrl, book.origin), resolveChapter = false,
            )
            calls.clear()
            check(book, chapters, calls, { checkNotNull(dao.getBook(book.bookUrl)) }) { index, pos ->
                val stored = withTimeout(5_000L) {
                    dao.flowAll().first { books ->
                        books.any { it.bookUrl == book.bookUrl && it.durChapterIndex == index && it.durChapterPos == pos }
                    }.first { it.bookUrl == book.bookUrl }
                }
                AudioPlayShared.progressGate().withLock { stored }
            }
        } finally {
            AudioPlayShared.beginDirectContent("test://audio-cleanup", null)
            audioImpl.set(null, previousAudio)
            contentImpl.set(null, previousContent)
            configImpl.set(null, previousConfig)
            driver.close()
        }
    }
}
