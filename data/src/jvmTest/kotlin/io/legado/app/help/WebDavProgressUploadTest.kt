package io.legado.app.help

import io.legado.app.data.entities.BookProgress
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class WebDavProgressUploadTest {

    @Test
    fun `暂停重写本机时间也不能覆盖更远的云端章节`() {
        assertFalse(canUploadReadingProgress(progress(9, 200, 300), progress(29, 0, 200)))
    }

    @Test
    fun `相同位置不上传且章末负值按实际偏移比较`() {
        assertFalse(canUploadReadingProgress(progress(9, 500, 300), progress(9, -500, 200)))
        assertFalse(canUploadReadingProgress(progress(9, 400, 300), progress(9, -500, 200)))
        assertTrue(canUploadReadingProgress(progress(9, -600, 300), progress(9, 500, 200)))
    }

    @Test
    fun `本机更远但云端时间更新时保留云端`() {
        assertFalse(canUploadReadingProgress(progress(10, 0, 200), progress(9, 500, 300)))
    }

    @Test
    fun `本机读得更远或云端确认没有文件时可以上传`() {
        assertTrue(canUploadReadingProgress(progress(10, 0, 300), progress(9, 500, 200)))
        assertTrue(canUploadReadingProgress(progress(9, 200, 300), null))
    }

    private fun progress(chapter: Int, position: Int, time: Long) =
        BookProgress("Book", "Author", chapter, position, time, null)
}
