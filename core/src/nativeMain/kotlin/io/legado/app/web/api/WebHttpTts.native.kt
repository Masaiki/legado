package io.legado.app.web.api

import io.legado.app.data.entities.HttpTTS

internal actual object WebHttpTts {
    actual fun unavailableReason(source: HttpTTS): String? = "平台暂不支持受限 HTTP 朗读"

    actual suspend fun synthesize(source: HttpTTS, text: String, speed: Int): TtsAudio =
        throw TtsFailure(TtsError.UNAVAILABLE)
}
