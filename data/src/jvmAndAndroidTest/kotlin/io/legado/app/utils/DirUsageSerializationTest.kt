package io.legado.app.utils

import io.legado.app.constant.DirUsage
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.builtins.MapSerializer
import kotlinx.serialization.builtins.serializer
import org.junit.Assert.assertEquals
import org.junit.Test

class DirUsageSerializationTest {

    @Test
    fun `目录授权按用途名称保存并可重新解析`() {
        val serializer = MapSerializer(DirUsage.serializer(), ListSerializer(String.serializer()))
        val stored = """{"BookTree":["bookmark"],"Font":["font-bookmark"]}"""
        val expected = mapOf(DirUsage.BookTree to listOf("bookmark"), DirUsage.Font to listOf("font-bookmark"))

        assertEquals(stored, KS_JSON.encodeToString(serializer, expected))
        assertEquals(expected, KS_JSON.decodeFromString<Map<DirUsage, List<String>>>(stored))
    }
}
