package io.legado.app.help.tts.edge

import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.runBlocking
import java.io.File
import kotlin.test.Test
import kotlin.test.assertTrue

/**
 * 实网 Edge 合成 smoke (JVM / headless)。默认跳过: 外部服务波动不能让常规测试不可重复。
 *
 * 运行: `LEGADO_EDGE_LIVE=1 ./gradlew :data:jvmTest --tests '*EdgeLiveSmokeTest*'`;
 * 设 `LEGADO_EDGE_LIVE_OUT=<dir>` 时把合成的 MP3 写出供人工试听。
 */
class EdgeLiveSmokeTest {
    private val enabled = System.getenv("LEGADO_EDGE_LIVE") == "1"

    @Test
    fun voicesAndConcurrentSynthesisAreIsolated() = runBlocking {
        if (!enabled) return@runBlocking
        val client = EdgeTtsClient()
        val voices = client.voices()
        assertTrue(voices.any { it.shortName == BuiltInEdgeTts.DEFAULT_VOICE }, "catalog lacks default voice")
        val requests = listOf(
            Triple("zh-CN-XiaoxiaoNeural", "+0%", "这是第一段测试正文。"),
            Triple("zh-CN-YunxiNeural", "+50%", "这是第二段测试正文，语速更快。"),
        )
        val audios = requests.map { (voice, rate, text) ->
            async { client.synthesize(text, voice, rate) }
        }.awaitAll()
        audios.forEach { assertTrue(it.isMp3(), "not an MP3 payload") }
        assertTrue(!audios[0].contentEquals(audios[1]))
        System.getenv("LEGADO_EDGE_LIVE_OUT")?.let { dir ->
            File(dir).mkdirs()
            audios.forEachIndexed { i, bytes -> File(dir, "edge-live-$i.mp3").writeBytes(bytes) }
        }
        println("edge-live voices=${voices.size} sizes=${audios.map { it.size }}")
    }

    /** MPEG 帧同步字 (0xFFEx) 或 ID3 头。 */
    private fun ByteArray.isMp3(): Boolean = size > 4 && (
        (this[0] == 0xFF.toByte() && (this[1].toInt() and 0xE0) == 0xE0) ||
            (this[0] == 'I'.code.toByte() && this[1] == 'D'.code.toByte() && this[2] == '3'.code.toByte())
        )
}
