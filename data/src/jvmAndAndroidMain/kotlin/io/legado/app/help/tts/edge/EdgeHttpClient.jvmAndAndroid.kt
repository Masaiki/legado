package io.legado.app.help.tts.edge

import io.ktor.client.HttpClient
import io.ktor.client.engine.okhttp.OkHttp
import io.ktor.client.plugins.websocket.WebSockets

internal actual fun createEdgeHttpClient(): HttpClient = HttpClient(OkHttp) {
    install(WebSockets)
}

private val upgradeStatus = Regex("Expected HTTP 101 response but was '([345][0-9]{2})\\b")

internal actual fun classifyEdgePlatformError(error: Throwable): EdgeTtsException? =
    generateSequence(error) { it.cause }.take(6).firstNotNullOfOrNull {
        upgradeStatus.find(it.message.orEmpty())?.groupValues?.get(1)?.toInt()
            ?.let { code -> EdgeTtsException.Rejected(code) }
    }
