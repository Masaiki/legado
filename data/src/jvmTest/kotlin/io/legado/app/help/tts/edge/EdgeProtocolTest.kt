package io.legado.app.help.tts.edge

import io.legado.app.help.tts.HttpTtsRequest
import io.legado.app.help.tts.resolveHttpTtsChannel
import io.legado.app.help.tts.ttsSpeechRateScale
import kotlinx.coroutines.runBlocking
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

class EdgeProtocolTest {
    @Test
    fun ssmlEscapesTextAndKeepsVoiceAndRate() {
        val text = EdgeProtocol.escapeXml(EdgeProtocol.removeIncompatibleCharacters("你好<&>\u0007"))
        val ssml = EdgeProtocol.buildSsml("zh-CN-XiaoxiaoNeural", "+50%", text)
        assertTrue("<voice name='zh-CN-XiaoxiaoNeural'>" in ssml)
        assertTrue("rate='+50%'" in ssml)
        assertTrue("你好&lt;&amp;&gt; " in ssml)
        assertTrue("audio-24khz-48kbitrate-mono-mp3" in EdgeProtocol.buildSpeechConfigMessage("ts"))
    }

    @Test
    fun splitsEscapedTextWithoutCuttingUtf8OrEntities() {
        val text = "你好😃&amp;世界&lt;".repeat(200)
        val chunks = EdgeProtocol.splitTextByByteLength(text, maxBytes = 43)
        assertTrue(chunks.size > 1)
        assertTrue(chunks.all { it.encodeToByteArray().size <= 43 && !it.contains('\uFFFD') })
        assertTrue(chunks.all { chunk -> chunk.substringAfterLast('&', "").let { it.isEmpty() || ';' in it } })
        assertEquals(text, chunks.joinToString(""))
    }

    @Test
    fun validatesAudioAndEndFrames() {
        val headers = "Path:audio\r\nContent-Type:audio/mpeg\r\n".encodeToByteArray()
        val payload = byteArrayOf(0xff.toByte(), 0xf3.toByte(), 1)
        assertContentEquals(payload, EdgeProtocol.parseBinaryFrame(byteArrayOf(0, headers.size.toByte()) + headers + payload))
        val endHeaders = "Path:audio\r\n".encodeToByteArray()
        assertNull(EdgeProtocol.parseBinaryFrame(byteArrayOf(0, endHeaders.size.toByte()) + endHeaders))
        assertFailsWith<EdgeTtsException.Protocol> { EdgeProtocol.parseBinaryFrame(byteArrayOf(0, 40)) }
        assertFalse(EdgeProtocol.isTurnEnd("Path:turn.start\r\n\r\n"))
        assertTrue(EdgeProtocol.isTurnEnd("Path:turn.end\r\n\r\n"))
    }

    @Test
    fun parsesDynamicCatalogAndKeepsLocale() {
        val voices = EdgeProtocol.parseVoicesJson(VOICE_RESPONSE)
        assertEquals(
            listOf(
                EdgeVoice("zh-CN-XiaoxiaoNeural", "zh-CN", "晓晓"),
                EdgeVoice("en-US-AriaNeural", "en-US", "en-US-AriaNeural"),
            ),
            voices,
        )
        assertFailsWith<EdgeTtsException.Protocol> { EdgeProtocol.parseVoicesJson("{}") }
    }

    @Test
    fun mapsSliderAndKeysCacheByVoiceAndSpeed() {
        assertEquals("-50%", EdgeProtocol.formatSignedPercent(ttsSpeechRateScale(0)))
        assertEquals("+0%", EdgeProtocol.formatSignedPercent(ttsSpeechRateScale(5)))
        assertEquals("+50%", EdgeProtocol.formatSignedPercent(ttsSpeechRateScale(10)))
        assertEquals("+400%", EdgeProtocol.formatSignedPercent(ttsSpeechRateScale(45)))

        val voice = "edge://readaloud/zh-CN-XiaoxiaoNeural"
        val key = HttpTtsRequest.speakFileName(null, voice, 5, "你好")
        assertNotEquals(key, HttpTtsRequest.speakFileName(null, voice, 10, "你好"))
        assertNotEquals(key, HttpTtsRequest.speakFileName(null, "edge://readaloud/zh-CN-YunxiNeural", 5, "你好"))
    }

    @Test
    fun unknownEngineFallsBackToSystem() = runBlocking {
        assertNull(resolveHttpTtsChannel("12345678", { null }, { error("missing source") }))
    }
}

internal const val VOICE_RESPONSE = """[
    {"ShortName":"zh-CN-XiaoxiaoNeural","Locale":"zh-CN","FriendlyName":"晓晓","Gender":"Female"},
    {"ShortName":"en-US-AriaNeural","Locale":"en-US","Gender":"Female"}
]"""
