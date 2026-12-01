package io.legado.app.lib.webdav

import io.legado.app.constant.AppPattern.bookFileRegex
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class WebDavUrlPathTest {

    @Test
    fun `未转义的书名仍能通过远程书籍筛选`() {
        val displayName = "《示例书》 作者：作者.txt"
        val decoded = decodeWebDavUrlPath(displayName)

        assertEquals(displayName, decoded)
        assertTrue(bookFileRegex.matches(decoded))
    }

    @Test
    fun `混合路径按 UTF8 解码并保留加号和非法百分号`() {
        assertEquals(
            "/books/《示例》+ 试阅%xx.epub",
            decodeWebDavUrlPath("/books/《示例》+%20%E8%AF%95阅%xx.epub"),
        )
    }
}
