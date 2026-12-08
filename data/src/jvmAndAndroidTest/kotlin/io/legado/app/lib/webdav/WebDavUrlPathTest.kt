package io.legado.app.lib.webdav

import io.legado.app.constant.AppPattern.bookFileRegex
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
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
    @Test
    fun `书名带方括号的进度请求仍在配置范围内`() {
        val scope = "http://webdav:8080/dav/"
        // OkHttp 原样发送路径里的方括号; 严格 URI 库不接受, 范围检查不能因此拒绝合法请求
        assertTrue(isRequestUrlInScope(scope, "http://webdav:8080/dav/legado/bookProgress/导演直播中[娱乐圈]_作者.json"))
        assertTrue(isRequestUrlInScope(scope, "http://webdav:8080/dav/legado/bookProgress/a%5Bb%5D.json"))
        assertTrue(isRequestUrlInScope(scope, "http://webdav:8080/dav/x.json?q={a}|b"))
        assertTrue(isRequestUrlInScope("http://[::1]:8080/dav/", "http://[::1]:8080/dav/书[1].json"))
        // 不成对的百分号 (书名 `100%`) 同样原样发送
        assertTrue(isRequestUrlInScope(scope, "http://webdav:8080/dav/legado/bookProgress/100%_作者.json"))
    }

    @Test
    fun `编码后的方括号不能绕过目录边界`() {
        assertFalse(isRequestUrlInScope("http://webdav:8080/dav", "http://webdav:8080/dav[x]/a.json"))
        assertFalse(isRequestUrlInScope("http://webdav:8080/dav/", "http://webdav:8080/dav/../etc[1]/a.json"))
        assertFalse(isRequestUrlInScope("http://webdav:8080/dav/", "http://other:8080/dav/[1].json"))
        assertFalse(isRequestUrlInScope("http://webdav:8080/dav/", "http://webdav:8080/dav/%2e%2e/etc%/a.json"))
    }
}
