package io.legado.app.help.tts.edge

import io.legado.app.constant.PreferKey
import io.legado.app.data.entities.HttpTTS
import io.legado.app.help.config.PreferenceProviders
import io.legado.app.help.file.AppFilesDirs
import io.legado.app.help.writeTextAtomically
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import okio.FileSystem
import okio.Path.Companion.toPath

@Serializable
data class EdgeVoice(val shortName: String, val locale: String, val displayName: String)

sealed class EdgeTtsException(message: String) : Exception(message) {
    class Rejected(val status: Int, val date: String? = null) : EdgeTtsException("Edge TTS HTTP $status")
    class Protocol(message: String) : EdgeTtsException(message)
    class Timeout : EdgeTtsException("Edge TTS request timed out")
    class TooLarge : EdgeTtsException("Edge TTS audio exceeds the limit")
    class Network : EdgeTtsException("Edge TTS network failure")
}

internal interface EdgeTtsTransport {
    val nativeAvailable: Boolean get() = true

    suspend fun voices(): List<EdgeVoice>
    suspend fun synthesize(text: String, voice: String, rate: String, maxBytes: Int = Int.MAX_VALUE): ByteArray
}

internal expect val edgeTtsTransport: EdgeTtsTransport?

object BuiltInEdgeTts {
    const val ID: Long = Long.MIN_VALUE
    const val DEFAULT_VOICE = "zh-CN-XiaoxiaoNeural"
    private const val URL_PREFIX = "edge://readaloud/"
    private val fallback = listOf(EdgeVoice(DEFAULT_VOICE, "zh-CN", "晓晓"))
    private val refreshLock = Mutex()

    val available: Boolean get() = edgeTtsTransport?.nativeAvailable == true
    val serverAvailable: Boolean get() = edgeTtsTransport != null

    var selectedVoice: String
        get() = PreferenceProviders.get().getString(PreferKey.edgeTtsVoice, DEFAULT_VOICE)
            .ifBlank { DEFAULT_VOICE }
        set(value) = PreferenceProviders.get().putString(PreferKey.edgeTtsVoice, value)

    fun source(): HttpTTS = HttpTTS(
        id = ID,
        name = "Edge",
        // The voice is part of the URL used by the existing audio cache keys.
        url = URL_PREFIX + selectedVoice,
    )

    fun matches(config: HttpTTS): Boolean = config.id == ID && config.url.startsWith(URL_PREFIX)

    internal suspend fun synthesize(config: HttpTTS, text: String, speed: Float): ByteArray =
        checkNotNull(edgeTtsTransport).synthesize(
            text, config.url.removePrefix(URL_PREFIX), EdgeProtocol.formatSignedPercent(speed),
        )

    /** Uses only request parameters, independently of the native read-aloud preferences. */
    suspend fun synthesizeExplicit(voice: String, rate: Float, text: String): ByteArray =
        checkNotNull(edgeTtsTransport).synthesize(text, voice, EdgeProtocol.formatSignedPercent(rate), 4 * 1024 * 1024)

    private fun voiceCachePath() = AppFilesDirs.get().cacheDir + "/edge-tts-voices.json"

    fun cachedVoices(): List<EdgeVoice> = try {
        FileSystem.SYSTEM.read(voiceCachePath().toPath()) {
            Json.decodeFromString<List<EdgeVoice>>(readUtf8())
        }.takeIf { it.isNotEmpty() } ?: fallback
    } catch (_: Exception) {
        fallback
    }

    suspend fun refreshVoices(): List<EdgeVoice> = refreshLock.withLock {
        val voices = try {
            checkNotNull(edgeTtsTransport).voices()
        } catch (error: CancellationException) {
            throw error
        } catch (_: EdgeTtsException) {
            return@withLock cachedVoices()
        }
        try {
            writeTextAtomically(voiceCachePath(), Json.encodeToString(voices), currentCoroutineContext()[Job])
        } catch (error: CancellationException) {
            throw error
        } catch (_: Exception) {
            // The live catalog is still usable if the cache cannot be written.
        }
        voices
    }
}
