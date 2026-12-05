package io.legado.app.help.tts.edge

import io.ktor.client.HttpClient
import io.ktor.client.network.sockets.ConnectTimeoutException
import io.ktor.client.network.sockets.SocketTimeoutException
import io.ktor.client.plugins.HttpRequestTimeoutException
import io.ktor.client.plugins.ResponseException
import io.ktor.client.plugins.websocket.webSocketSession
import io.ktor.client.request.get
import io.ktor.client.request.header
import io.ktor.client.statement.bodyAsText
import io.ktor.http.HttpHeaders
import io.ktor.http.isSuccess
import io.ktor.websocket.Frame
import io.ktor.websocket.readBytes
import io.ktor.websocket.readText
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.cancel
import kotlinx.coroutines.withTimeoutOrNull
import okio.Buffer
import kotlin.concurrent.Volatile
import kotlin.time.Clock

internal const val EDGE_TIMEOUT_MS = 20_000L
internal expect fun createEdgeHttpClient(): HttpClient
internal expect fun classifyEdgePlatformError(error: Throwable): EdgeTtsException?

/** Microsoft Edge Read Aloud protocol client (Sec-MS-GEC v2). */
internal class EdgeTtsClient(
    private val client: HttpClient = createEdgeHttpClient(),
    override val nativeAvailable: Boolean = true,
    private val nowSeconds: () -> Double = { Clock.System.now().toEpochMilliseconds() / 1000.0 },
) : EdgeTtsTransport {

    @Volatile
    private var clockSkewSeconds = 0.0

    override suspend fun voices(): List<EdgeVoice> = requestWithClockRetry {
        val response = getVoiceResponse()
        if (!response.status.isSuccess()) {
            throw EdgeTtsException.Rejected(response.status.value, response.headers[HttpHeaders.Date])
        }
        EdgeProtocol.parseVoicesJson(response.bodyAsText()).takeIf { it.isNotEmpty() }
            ?: throw EdgeTtsException.Protocol("Edge voice catalog was empty")
    }

    override suspend fun synthesize(text: String, voice: String, rate: String, maxBytes: Int): ByteArray {
        val escaped = EdgeProtocol.escapeXml(EdgeProtocol.removeIncompatibleCharacters(text))
        val audio = Buffer()
        for (chunk in EdgeProtocol.splitTextByByteLength(escaped)) {
            val ssml = EdgeProtocol.buildSsml(voice, rate, chunk)
            audio.write(requestWithClockRetry { synthesizeChunk(ssml, maxBytes - audio.size) })
        }
        if (audio.size == 0L) throw EdgeTtsException.Protocol("Edge returned no audio")
        return audio.readByteArray()
    }

    private suspend fun synthesizeChunk(ssml: String, maxBytes: Long): ByteArray {
        val session = client.webSocketSession(
            EdgeProtocol.buildWssUrl(
                EdgeProtocol.DEFAULT_BASE_WSS_URL,
                EdgeDrm.generateConnectId(),
                signature(),
                EdgeProtocol.EDGE_VERSION,
            ),
        ) {
            EdgeProtocol.wssHeaders(EdgeProtocol.EDGE_VERSION, EdgeDrm.generateMuid())
                .forEach { (name, value) -> header(name, value) }
        }
        try {
            val timestamp = EdgeDrm.formatJsUtcTimestamp((nowSeconds() + clockSkewSeconds).toLong())
            session.send(Frame.Text(EdgeProtocol.buildSpeechConfigMessage(timestamp)))
            session.send(Frame.Text(EdgeProtocol.buildSsmlFrame(EdgeDrm.generateConnectId(), timestamp, ssml)))
            val audio = Buffer()
            for (frame in session.incoming) {
                when (frame) {
                    is Frame.Binary -> EdgeProtocol.parseBinaryFrame(frame.readBytes())?.let {
                        if (audio.size + it.size > maxBytes) throw EdgeTtsException.TooLarge()
                        audio.write(it)
                    }
                    is Frame.Text -> if (EdgeProtocol.isTurnEnd(frame.readText())) {
                        if (audio.size == 0L) throw EdgeTtsException.Protocol("Edge returned no audio")
                        return audio.readByteArray()
                    }
                    else -> Unit
                }
            }
            throw EdgeTtsException.Protocol("Edge WebSocket closed before turn.end")
        } finally {
            session.cancel()
        }
    }

    private suspend fun getVoiceResponse() = client.get(
        EdgeProtocol.buildVoicesUrl(EdgeProtocol.DEFAULT_BASE_HTTP_URL, signature(), EdgeProtocol.EDGE_VERSION),
    ) {
        EdgeProtocol.voiceHeaders(EdgeProtocol.EDGE_VERSION, EdgeDrm.generateMuid())
            .forEach { (name, value) -> header(name, value) }
    }

    private fun signature(): String = EdgeDrm.generateSecMsGecV2(nowSeconds() + clockSkewSeconds)

    private suspend fun <T : Any> requestWithClockRetry(request: suspend () -> T): T = try {
        timedRequest(request)
    } catch (error: EdgeTtsException.Rejected) {
        if (error.status != 403) throw error
        // Some WebSocket engines don't expose the failed upgrade's Date header.
        val date = error.date ?: try {
            timedRequest { getVoiceResponse() }.headers[HttpHeaders.Date]
        } catch (_: EdgeTtsException) {
            null
        }
        val serverTime = date?.let(EdgeDrm::parseRfc2616DateEpochSeconds)
        if (serverTime != null) clockSkewSeconds = serverTime - nowSeconds()
        timedRequest(request)
    }

    private suspend fun <T : Any> timedRequest(request: suspend () -> T): T = try {
        withTimeoutOrNull(EDGE_TIMEOUT_MS) { request() } ?: throw EdgeTtsException.Timeout()
    } catch (error: CancellationException) {
        throw error
    } catch (error: EdgeTtsException) {
        throw error
    } catch (error: ResponseException) {
        throw EdgeTtsException.Rejected(error.response.status.value, error.response.headers[HttpHeaders.Date])
    } catch (error: Exception) {
        // Ktor and engine exceptions can contain signed URLs. Keep them out of app logs.
        throw when (error) {
            is HttpRequestTimeoutException, is ConnectTimeoutException, is SocketTimeoutException ->
                EdgeTtsException.Timeout()
            else -> classifyEdgePlatformError(error) ?: EdgeTtsException.Network()
        }
    }
}
