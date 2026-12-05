package io.legado.app.web.api

import io.legado.app.api.ReturnData
import io.legado.app.data.AppDatabaseProviders
import io.legado.app.data.entities.HttpTTS
import io.legado.app.help.tts.edge.BuiltInEdgeTts
import io.legado.app.help.tts.edge.EdgeTtsException
import io.legado.app.help.tts.edge.EdgeVoice
import io.legado.app.utils.toInputStream
import kotlinx.atomicfu.locks.SynchronizedObject
import kotlinx.atomicfu.locks.synchronized
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.doubleOrNull
import okio.ByteString.Companion.encodeUtf8
import kotlin.math.roundToInt
import kotlin.time.TimeSource

internal const val TTS_BODY_LIMIT = 16 * 1024
internal const val TTS_AUDIO_LIMIT = 4 * 1024 * 1024

internal enum class TtsError(val status: Int, val message: String) {
    UNAVAILABLE(503, "朗读引擎暂不可用"),
    INVALID_REQUEST(400, "朗读请求参数无效"),
    SOURCE_NOT_FOUND(404, "朗读源不存在"),
    SOURCE_NOT_ALLOWED(403, "此请求或朗读源不允许在网页使用"),
    RATE_LIMITED(429, "朗读请求过多，请稍后重试"),
    TIMEOUT(504, "语音合成超时"),
    UPSTREAM_ERROR(502, "朗读服务请求失败"),
    UNSUPPORTED_AUDIO(502, "朗读服务返回的音频格式或大小不受支持");

    fun response(): WebApiResponse.Stream {
        val data = ReturnData().setData(mapOf("code" to name)).setErrorMsg(message)
        val bytes = data.toJsonString().encodeToByteArray()
        val headers = if (this == RATE_LIMITED) mapOf("Retry-After" to "1") else emptyMap()
        return WebApiResponse.Stream(
            bytes.toInputStream(), "application/json; charset=utf-8", bytes.size.toLong(),
            status, name, headers, data,
        )
    }
}

internal class TtsFailure(val error: TtsError, val retryable: Boolean = false) : Exception()

internal data class TtsAudio(val mime: String, val bytes: ByteArray)

internal expect object WebHttpTts {
    fun unavailableReason(source: HttpTTS): String?
    suspend fun synthesize(source: HttpTTS, text: String, speed: Int): TtsAudio
}

internal val webTtsApi = WebTtsApi()
private val ttsPaths = setOf("/getTtsCapabilities", "/getTtsVoices", "/getHttpTtsSources", "/synthesizeTts")
internal fun isTtsPath(path: String) = path in ttsPaths

internal class WebTtsApi(
    private val edgeAvailable: () -> Boolean = { BuiltInEdgeTts.serverAvailable },
    private val loadVoices: suspend () -> List<EdgeVoice> = { BuiltInEdgeTts.refreshVoices() },
    private val edgeSynthesis: suspend (String, Float, String) -> ByteArray = BuiltInEdgeTts::synthesizeExplicit,
    private val listSources: suspend () -> List<HttpTTS> = { AppDatabaseProviders.get().appDb.httpTTSDao.all() },
    private val findSource: suspend (Long) -> HttpTTS? = { AppDatabaseProviders.get().appDb.httpTTSDao.get(it) },
    private val timeoutMillis: Long = 25_000L,
) {
    private val lock = SynchronizedObject()
    private val clock = TimeSource.Monotonic.markNow()
    private val requests = ArrayDeque<Long>()
    private val active = mutableMapOf<String, Int>()

    private val catalogLock = Mutex()
    private var catalogExpires = 0L
    private var catalog = emptyList<EdgeVoice>()

    private data class CacheEntry(val audio: ByteArray, val expires: Long)
    private data class CacheKey(val voice: String, val speed: Int, val textHash: String)
    private val cache = LinkedHashMap<CacheKey, CacheEntry>()
    private var cacheBytes = 0

    suspend fun handle(request: WebApiRequest): WebApiResponse = try {
        checkOrigin(request)
        if (request.path == "/synthesizeTts") {
            if (request.method != "POST") throw TtsFailure(TtsError.INVALID_REQUEST)
            val params = parse(request)
            acquire(params.client)
            try {
                withTimeoutOrNull(timeoutMillis) { synthesize(params) }
                    ?: throw TtsFailure(TtsError.TIMEOUT)
            } finally {
                synchronized(lock) {
                    val count = active.getValue(params.client)
                    if (count == 1) active.remove(params.client) else active[params.client] = count - 1
                }
            }
        } else {
            if (request.method != "GET") throw TtsFailure(TtsError.INVALID_REQUEST)
            val data = when (request.path) {
                "/getTtsCapabilities" -> {
                    val count = listSources().count { WebHttpTts.unavailableReason(it) == null }
                    val available = edgeAvailable()
                    mapOf(
                        "version" to 1,
                        "edge" to mapOf("available" to available, "reason" to if (available) null else "平台不支持 Edge 朗读"),
                        "http" to mapOf("available" to (count > 0), "sourceCount" to count),
                        "limits" to mapOf("maxTextLength" to 1000, "minRate" to 0.5, "maxRate" to 3.0,
                            "rateStep" to 0.1, "perClientConcurrency" to 2),
                    )
                }
                "/getTtsVoices" -> {
                    if (request.query["engine"] != listOf("edge")) throw TtsFailure(TtsError.INVALID_REQUEST)
                    if (!edgeAvailable()) throw TtsFailure(TtsError.UNAVAILABLE)
                    voices().map { mapOf("id" to it.shortName, "name" to it.displayName, "locale" to it.locale) }
                }
                else -> listSources().map {
                    val reason = WebHttpTts.unavailableReason(it)
                    mapOf("id" to it.id.toString(), "name" to it.name, "available" to (reason == null), "reason" to reason)
                }
            }
            WebApiResponse.Json(ReturnData().setData(data))
        }
    } catch (error: CancellationException) {
        throw error
    } catch (error: TtsFailure) {
        error.error.response()
    } catch (_: Exception) {
        TtsError.UPSTREAM_ERROR.response()
    }

    private fun checkOrigin(request: WebApiRequest) {
        val site = request.headers["sec-fetch-site"]
        if (site == "cross-site" || site == "same-site") throw TtsFailure(TtsError.SOURCE_NOT_ALLOWED)
        val origin = request.origin ?: return
        val match = httpOrigin.matchEntire(origin)
        val authority = match?.groupValues?.get(1)
        if (authority == null || !authority.equals(request.headers["host"], ignoreCase = true)) {
            throw TtsFailure(TtsError.SOURCE_NOT_ALLOWED)
        }
    }

    private data class Params(val voice: String?, val source: Long?, val speed: Int, val text: String, val client: String)

    private fun parse(request: WebApiRequest): Params {
        val body = request.postData
        if (request.headers["content-type"]?.substringBefore(';')?.trim()?.lowercase() != "application/json" ||
            body == null || body.encodeToByteArray().size > TTS_BODY_LIMIT
        ) invalid()
        val json = try {
            Json.parseToJsonElement(body) as? JsonObject ?: invalid()
        } catch (_: IllegalArgumentException) {
            invalid()
        }
        fun string(key: String): String = (json[key] as? JsonPrimitive)?.takeIf { it.isString }?.content ?: invalid()
        val engine = string("engine")
        val key = when (engine) {
            "edge" -> "voiceId"
            "http" -> "sourceId"
            else -> invalid()
        }
        if (json.keys.any { it !in commonFields && it != key }) invalid()
        val rate = (json["rate"] as? JsonPrimitive)
            ?.takeIf { !it.isString && jsonNumber.matches(it.content) }?.doubleOrNull ?: invalid()
        if (!rate.isFinite() || rate !in 0.5..3.0) invalid()
        val text = string("text").trim()
        if (text.length !in 1..1000) invalid()
        val client = if ("clientId" in json) string("clientId").lowercase().also {
            if (!uuid.matches(it)) invalid()
        } else ""
        val id = string(key)
        val speed = (rate * 10).roundToInt()
        return if (engine == "edge") Params(id, null, speed, text, client)
        else Params(null, id.toLongOrNull()?.takeIf { it.toString() == id } ?: invalid(), speed, text, client)
    }

    private fun invalid(): Nothing = throw TtsFailure(TtsError.INVALID_REQUEST)

    private fun acquire(client: String) = synchronized(lock) {
        val now = clock.elapsedNow().inWholeMilliseconds
        while (requests.firstOrNull()?.let { now - it >= 60_000 } == true) requests.removeFirst()
        if (requests.size >= 120 || active.values.sum() >= 4 || (active[client] ?: 0) >= 2) {
            throw TtsFailure(TtsError.RATE_LIMITED)
        }
        requests.addLast(now)
        active[client] = (active[client] ?: 0) + 1
    }

    private suspend fun voices(): List<EdgeVoice> = catalogLock.withLock {
        if (clock.elapsedNow().inWholeMilliseconds >= catalogExpires) {
            val fallback = BuiltInEdgeTts.cachedVoices() + EdgeVoice(BuiltInEdgeTts.DEFAULT_VOICE, "zh-CN", "晓晓")
            catalog = ((withTimeoutOrNull(22_000L) { loadVoices() }.orEmpty()) + fallback)
                .distinctBy { it.shortName }
            catalogExpires = clock.elapsedNow().inWholeMilliseconds + 10 * 60_000
        }
        catalog
    }

    private suspend fun synthesize(params: Params): WebApiResponse.Stream {
        val audio = if (params.voice != null) {
            if (!edgeAvailable()) throw TtsFailure(TtsError.UNAVAILABLE)
            if (params.voice != BuiltInEdgeTts.DEFAULT_VOICE && voices().none { it.shortName == params.voice }) invalid()
            val key = CacheKey(params.voice, params.speed, params.text.encodeUtf8().sha256().hex())
            val cached = synchronized(lock) {
                val entry = cache.remove(key)
                if (entry != null && entry.expires > clock.elapsedNow().inWholeMilliseconds) {
                    cache[key] = entry
                    entry.audio
                } else {
                    cacheBytes -= entry?.audio?.size ?: 0
                    null
                }
            }
            val bytes = cached ?: retry {
                try {
                    edgeSynthesis(params.voice, params.speed / 10f, params.text)
                } catch (error: EdgeTtsException) {
                    throw when (error) {
                        is EdgeTtsException.Timeout -> TtsFailure(TtsError.TIMEOUT, true)
                        is EdgeTtsException.Network -> TtsFailure(TtsError.UPSTREAM_ERROR, true)
                        is EdgeTtsException.Rejected -> TtsFailure(TtsError.UPSTREAM_ERROR, error.status in 500..599)
                        is EdgeTtsException.TooLarge -> TtsFailure(TtsError.UNSUPPORTED_AUDIO)
                        is EdgeTtsException.Protocol -> TtsFailure(TtsError.UPSTREAM_ERROR)
                    }
                }
            }.also { bytes ->
                checkSize(bytes)
                synchronized(lock) {
                    val now = clock.elapsedNow().inWholeMilliseconds
                    val entries = cache.entries.iterator()
                    while (entries.hasNext()) {
                        val entry = entries.next()
                        if (entry.value.expires <= now || entry.key == key) {
                            cacheBytes -= entry.value.audio.size
                            entries.remove()
                        }
                    }
                    while (cacheBytes + bytes.size > 64 * 1024 * 1024 || cache.size >= 2048) {
                        cacheBytes -= cache.remove(cache.keys.first())!!.audio.size
                    }
                    cache[key] = CacheEntry(bytes, now + 30 * 60_000)
                    cacheBytes += bytes.size
                }
            }
            TtsAudio("audio/mpeg", bytes)
        } else {
            val source = findSource(checkNotNull(params.source)) ?: throw TtsFailure(TtsError.SOURCE_NOT_FOUND)
            if (WebHttpTts.unavailableReason(source) != null) throw TtsFailure(TtsError.SOURCE_NOT_ALLOWED)
            retry { WebHttpTts.synthesize(source, params.text, params.speed) }
        }
        checkSize(audio.bytes)
        return WebApiResponse.Stream(
            audio.bytes.toInputStream(), audio.mime, audio.bytes.size.toLong(),
            headers = mapOf("Cache-Control" to "private, no-store", "X-Content-Type-Options" to "nosniff"),
        )
    }

    private fun checkSize(bytes: ByteArray) {
        if (bytes.isEmpty() || bytes.size > TTS_AUDIO_LIMIT) throw TtsFailure(TtsError.UNSUPPORTED_AUDIO)
    }

    private suspend fun <T> retry(block: suspend () -> T): T {
        repeat(2) { attempt ->
            try {
                return block()
            } catch (error: TtsFailure) {
                if (!error.retryable) throw error
            }
            delay(250L * (attempt + 1))
        }
        return block()
    }

    private companion object {
        val commonFields = setOf("engine", "text", "rate", "clientId")
        val uuid = Regex("[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
        val httpOrigin = Regex("https?://([^/?#@\\s]+)")
        val jsonNumber = Regex("-?(?:0|[1-9][0-9]*)(?:\\.[0-9]+)?(?:[eE][+-]?[0-9]+)?")
    }
}
