package io.legado.app.help

import io.legado.app.data.entities.BookProgress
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
