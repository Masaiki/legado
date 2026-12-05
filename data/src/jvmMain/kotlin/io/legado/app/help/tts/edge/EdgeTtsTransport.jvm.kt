package io.legado.app.help.tts.edge

internal actual val edgeTtsTransport: EdgeTtsTransport? by lazy { EdgeTtsClient(nativeAvailable = false) }
