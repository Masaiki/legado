package io.legado.app.help

import io.legado.app.utils.replaceReservedChar
import org.junit.Assert.assertEquals
import org.junit.Test

class WebDavProgressFileNameTest {

    @Test
    fun `目录名称保留原字符且请求路径只转义一次`() {
        val name = AppWebDavShared.progressFileName("诡秘之主 #1%20", "作者：爱潜水的乌贼")

        assertEquals("诡秘之主 #1%20_作者：爱潜水的乌贼.json", name)
        assertEquals("诡秘之主%20%231%2520_作者：爱潜水的乌贼.json", replaceReservedChar(name))
    }
}
