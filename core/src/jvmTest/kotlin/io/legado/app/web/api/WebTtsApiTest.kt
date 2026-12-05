package io.legado.app.web.api

import io.legado.app.data.entities.HttpTTS
import io.legado.app.help.tts.edge.BuiltInEdgeTts
import io.legado.app.help.tts.edge.EdgeTtsException
import io.legado.app.help.tts.edge.EdgeVoice
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.yield
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class WebTtsApiTest {
    private val defaultVoice = BuiltInEdgeTts.DEFAULT_VOICE
    private val otherVoice = "zh-CN-YunxiNeural"

    @Test
    fun strictSchemaAndSafeErrorEnvelope() = runBlocking {
        val api = fixture()
        val valid = edge()
        val invalid = listOf(
            valid.replace(defaultVoice, "unknown"),
            valid.replace("1.0", "NaN"),
            valid.replace("1.0", "3.01"),
            valid.replace("1.0", "\"1.0\""),
            valid.replace("1.0", "1e500"),
            valid.replace("1.0", ".7"),
            valid.replace("edge", "system"),
            valid.replace("第一段", "字".repeat(1001)),
            valid.replace("第一段", "😀".repeat(501)),
            valid.replace("第一段", " "),
            " ".repeat(TTS_BODY_LIMIT) + valid,
            http().replace("\"9223372036854775807\"", "9223372036854775807"),
        ) + listOf("url", "headers", "ssml", "script", "sourceId").map {
            valid.dropLast(1) + ",\"$it\":\"secret-value\"}"
        }
        invalid.forEach { assertError(TtsError.INVALID_REQUEST, api.handle(post(it))) }
        assertError(TtsError.SOURCE_NOT_ALLOWED, api.handle(post(valid).copy(origin = "https://other.example")))
        assertError(TtsError.SOURCE_NOT_ALLOWED, api.handle(post(valid).copy(headers =
            post(valid).headers + ("sec-fetch-site" to "same-site"))))
        assertError(TtsError.INVALID_REQUEST, api.handle(post(valid).copy(headers = emptyMap())))
        assertError(TtsError.UNAVAILABLE, fixture(available = false).handle(post(valid)))
    }

    @Test
    fun sourcesAreRedactedAndUseStringIds() = runBlocking {
        val source = HttpTTS(Long.MAX_VALUE, "已配置", "https://example.com/?secret=url-secret",
            header = """{"Authorization":"secret-token"}""", enableDangerousApi = true)
        val local = HttpTTS(12L, "本机", "http://127.0.0.1/")
        val api = fixture(sources = listOf(source, local))
        val result = (api.handle(WebApiRequest("GET", "/getHttpTtsSources")) as WebApiResponse.Json)
            .returnData.toJsonString()
        val item = Json.parseToJsonElement(result).jsonObject.getValue("data").jsonArray.first().jsonObject
        assertEquals(JsonPrimitive(Long.MAX_VALUE.toString()), item["id"])
        assertEquals(JsonPrimitive(false), item["available"])
        assertFalse(result.contains("secret"))
        assertError(TtsError.SOURCE_NOT_ALLOWED, api.handle(post(http())))
        assertError(TtsError.SOURCE_NOT_ALLOWED, api.handle(post(http("12"))))
        assertError(TtsError.SOURCE_NOT_FOUND, api.handle(post(http("13"))))
    }

    @Test
    fun concurrentExplicitParametersCancellationAndCache() = runBlocking {
        val calls = mutableListOf<Triple<String, Float, String>>()
        val release = CompletableDeferred<Unit>()
        val api = fixture(transport = { voice, rate, text ->
            calls += Triple(voice, rate, text)
            release.await()
            text.encodeToByteArray()
        })
        // No preference provider is registered by this fixture. Native reads would fail the requests.
        assertFalse(BuiltInEdgeTts.available)
        assertTrue(BuiltInEdgeTts.serverAvailable)
        val first = async { api.handle(post(edge())) }
        val second = async { api.handle(post(edge(otherVoice, "1.25", "第二段"))) }
        yield()
        assertEquals(listOf(Triple(defaultVoice, 1f, "第一段"), Triple(otherVoice, 1.3f, "第二段")), calls)
        assertError(TtsError.RATE_LIMITED, api.handle(post(edge())))
        first.cancelAndJoin()
        release.complete(Unit)
        assertAudio("第二段", second.await())
        assertAudio("第二段", api.handle(post(edge(otherVoice, "1.29", " 第二段 "))))
        assertEquals(2, calls.size)
        assertAudio("第一段", api.handle(post(edge())))
    }

    @Test
    fun globalLimitsAndTimeoutReleaseSlots() = runBlocking {
        val api = fixture(timeout = 200, transport = { _, _, _ -> awaitCancellation() })
        val active = (1..4).map {
            async { api.handle(post(edge(client = "00000000-0000-0000-0000-00000000000$it"))) }
        }
        yield()
        assertError(TtsError.RATE_LIMITED, api.handle(post(edge())))
        active.forEach { assertError(TtsError.TIMEOUT, it.await()) }
        assertError(TtsError.TIMEOUT, api.handle(post(edge())))
        val fast = fixture()
        repeat(120) { assertAudio("a", fast.handle(post(edge()))) }
        assertError(TtsError.RATE_LIMITED, fast.handle(post(edge())))
    }

    @Test
    fun retriesOnlyTransientErrors() = runBlocking {
        var count = 0
        val api = fixture(transport = { _, _, _ ->
            count++
            if (count <= 2) throw EdgeTtsException.Network()
            throw EdgeTtsException.Rejected(400)
        })
        assertError(TtsError.UPSTREAM_ERROR, api.handle(post(edge())))
        assertEquals(3, count)
        assertError(TtsError.UNSUPPORTED_AUDIO, fixture(transport = { _, _, _ ->
            ByteArray(TTS_AUDIO_LIMIT + 1)
        }).handle(post(edge())))
    }

    private fun fixture(
        available: Boolean = true,
        sources: List<HttpTTS> = emptyList(),
        timeout: Long = 25_000L,
        transport: suspend (String, Float, String) -> ByteArray = { _, _, _ -> byteArrayOf(97) },
    ) = WebTtsApi(
        { available }, { listOf(EdgeVoice(otherVoice, "zh-CN", "云希")) }, transport,
        { sources }, { id -> sources.firstOrNull { it.id == id } }, timeout,
    )

    private fun edge(voice: String = defaultVoice, rate: String = "1.0", text: String = "第一段", client: String? = null): String {
        val extra = client?.let { ",\"clientId\":\"$it\"" }.orEmpty()
        return """{"engine":"edge","voiceId":"$voice","rate":$rate,"text":"$text"$extra}"""
    }

    private fun http(id: String = Long.MAX_VALUE.toString()) =
        """{"engine":"http","sourceId":"$id","rate":1.0,"text":"正文"}"""

    private fun post(body: String) = WebApiRequest(
        "POST", "/synthesizeTts", postData = body,
        headers = mapOf("content-type" to "application/json", "host" to "localhost:1122"),
    )

    private fun assertAudio(text: String, response: WebApiResponse) {
        val stream = response as WebApiResponse.Stream
        assertEquals(200, stream.statusCode)
        assertEquals("audio/mpeg", stream.contentType)
        assertEquals("private, no-store", stream.headers["Cache-Control"])
        assertEquals(text, stream.inputStream.use { it.readBytes().decodeToString() })
    }

    private fun assertError(error: TtsError, response: WebApiResponse) {
        val stream = response as WebApiResponse.Stream
        assertEquals(error.status, stream.statusCode)
        assertEquals("application/json; charset=utf-8", stream.contentType)
        val json = Json.parseToJsonElement(stream.inputStream.use { it.readBytes().decodeToString() }).jsonObject
        assertEquals(JsonPrimitive(false), json["isSuccess"])
        assertEquals(JsonPrimitive(error.name), json.getValue("data").jsonObject["code"])
        if (error == TtsError.RATE_LIMITED) assertTrue(stream.headers.containsKey("Retry-After"))
    }
}
