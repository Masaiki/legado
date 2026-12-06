package io.legado.app.help

import io.legado.app.data.entities.Book
import io.legado.app.data.entities.BookProgress
import io.legado.app.model.ReadBookShared
import io.legado.app.model.calculateReadBookInitState
import io.legado.app.ui.book.read.page.entities.TextChapterShared
import io.legado.app.ui.book.read.page.entities.TextLine
import io.legado.app.ui.book.read.page.entities.TextPage
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class WebDavProgressUploadTest {

    @Test
    fun `时间更新的前进和后退都能上传`() {
        val cloud = progress(9, 500, 200)
        assertTrue(canUploadReadingProgress(progress(10, 0, 300), cloud))
        assertTrue(canUploadReadingProgress(progress(8, 0, 300), cloud))
        assertTrue(canUploadReadingProgress(progress(9, 100, 300), cloud))
        assertTrue(canUploadReadingProgress(cloud, null))
    }

    @Test
    fun `未移动与章末标记变化保留原来的时间`() {
        val local = progress(9, -500, 200)
        assertEquals(200L, local.timeAfterMove(9, -500, 300))
        assertEquals(200L, local.timeAfterMove(9, 500, 300))
        assertEquals(300L, local.timeAfterMove(9, 400, 300))
        assertEquals(300L, local.timeAfterMove(8, 500, 300))
    }

    @Test
    fun `云端较新时陈旧设备不能覆盖`() {
        val stale = progress(10, 0, 200)
        val cloud = progress(9, 500, 300)
        assertFalse(canUploadReadingProgress(stale, cloud))
        assertFalse(canUploadReadingProgress(stale.copy(durChapterTime = 300), cloud))
        assertTrue(cloud.isNewerReadingProgressThan(stale))
    }

    @Test
    fun `相同位置不上传不询问且负数定位到本机章末`() {
        val chapterEnd = progress(9, -500, 300)
        val samePosition = progress(9, 500, 200)
        assertTrue(chapterEnd.sameReadingPosition(samePosition))
        assertFalse(canUploadReadingProgress(chapterEnd, samePosition))
        assertFalse(chapterEnd.isNewerReadingProgressThan(samePosition))
        assertEquals(Int.MAX_VALUE, chapterEnd.chapterPositionForReading())
        assertEquals(500, samePosition.chapterPositionForReading())
        val pages = listOf(0, 250, 750).map { offset ->
            TextPage().apply { addLine(TextLine(chapterPosition = offset)) }
        }
        val chapter = TextChapterShared(chapterEnd.durChapterIndex, pages)
        assertEquals(chapter.lastIndex, chapter.getPageIndexByCharIndex(chapterEnd.chapterPositionForReading()))
    }

    @Test
    fun `书架直开跨排版章末 不翻页保存原进度且不上传`() {
        val reader = openSavedChapterEnd(savedPos = -500, offsets = listOf(0, 800, 1600, 2400, 3200))
        val saved = BookProgress(requireNotNull(reader.bookValue))
        assertEquals(4, reader.durPageIndexValue)

        // 就绪时已换成本机页首，暂停/退出快照仍应带上已经保存的远端章末。
        assertEquals(3200, reader.durChapterPosValue)
        val snapshot = reader.chapterPositionForSaving(saved)
        val time = saved.timeAfterMove(5, snapshot, 400)
        assertEquals(-500, snapshot)
        assertEquals(300L, time)
        assertFalse(canUploadReadingProgress(saved.copy(durChapterPos = snapshot, durChapterTime = time), saved))

        assertTrue(reader.moveToPrevPage())
        val moved = reader.chapterPositionForSaving(saved)
        val movedTime = saved.timeAfterMove(5, moved, 400)
        assertEquals(2400, moved)
        assertEquals(400L, movedTime)
        assertTrue(canUploadReadingProgress(saved.copy(durChapterPos = moved, durChapterTime = movedTime), saved))
    }

    @Test
    fun `本机读到末页再次直开仍在末页并保留标记`() {
        val reader = openSavedChapterEnd(savedPos = -3200, offsets = listOf(0, 800, 3200))
        val saved = BookProgress(requireNotNull(reader.bookValue))
        assertEquals(2, reader.durPageIndexValue)
        assertEquals(3200, reader.durChapterPosValue)
        assertEquals(-3200, reader.chapterPositionForSaving(saved))
    }

    @Test
    fun `本机只有一页时被恢复的章末仍保留负数标记`() {
        val reader = openSavedChapterEnd(savedPos = -500, offsets = listOf(0))
        val saved = BookProgress(requireNotNull(reader.bookValue))
        assertEquals(0, reader.durChapterPosValue)
        assertEquals(-500, reader.chapterPositionForSaving(saved))
    }

    private fun openSavedChapterEnd(savedPos: Int, offsets: List<Int>): ReadBookShared {
        val book = Book(bookUrl = "test://book", durChapterIndex = 5, durChapterPos = savedPos, durChapterTime = 300)
        val init = calculateReadBookInitState(null, null, 0, book)
        val pages = offsets.map { offset -> TextPage().apply { addLine(TextLine(chapterPosition = offset)) } }
        return ReadBookShared().apply {
            bookValue = book
            durChapterIndexValue = init.chapterIndex
            durChapterPosValue = init.chapterPosition
            curChapter = TextChapterShared(init.chapterIndex, pages)
        }
    }

    @Test
    fun `自己上传的进度时间相同不询问`() {
        val local = progress(9, 500, 300)
        assertFalse(local.copy().isNewerReadingProgressThan(local))
        assertFalse(progress(9, 100, 300).isNewerReadingProgressThan(local))
    }

    @Test
    fun `保留本机后同一条云记录不再询问且其他设备能看到新位置`() {
        val local = progress(9, 500, 200)
        val cloud = progress(10, 0, 500)
        assertTrue(cloud.isNewerReadingProgressThan(local))
        val kept = local.copy(durChapterTime = local.timeAfterKeepingLocal(cloud, now = 400))
        assertEquals(501L, kept.durChapterTime)
        assertFalse(cloud.isNewerReadingProgressThan(kept))
        assertTrue(kept.isNewerReadingProgressThan(cloud))
    }

    private fun progress(chapter: Int, position: Int, time: Long) =
        BookProgress("Book", "Author", chapter, position, time, null)
}
