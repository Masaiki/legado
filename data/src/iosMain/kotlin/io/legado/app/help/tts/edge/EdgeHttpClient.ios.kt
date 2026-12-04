package io.legado.app.help.tts.edge

import io.ktor.client.HttpClient
import io.ktor.client.engine.darwin.Darwin
import io.ktor.client.engine.darwin.DarwinHttpRequestException
import io.ktor.client.plugins.websocket.WebSockets
import platform.Foundation.NSHTTPURLResponse
import platform.Foundation.NSURLErrorBadServerResponse
import platform.Foundation.NSURLErrorDomain
import platform.Foundation.NSURLErrorTimedOut

internal actual fun createEdgeHttpClient(): HttpClient =
    HttpClient(Darwin) {
        install(WebSockets)
    }

internal actual fun classifyEdgePlatformError(error: Throwable): EdgeTtsException? {
    var cur: Throwable? = error
    var depth = 0
    while (cur != null && depth < 6) {
        if (cur is DarwinHttpRequestException) {
            val nsError = cur.origin
            for (value in nsError.userInfo.values) {
                if (value is NSHTTPURLResponse) {
                    val code = value.statusCode.toInt()
                    if (code >= 400) return EdgeTtsException.Rejected(code, value.allHeaderFields["Date"] as? String)
                }
            }
            if (nsError.domain == NSURLErrorDomain) {
                when (nsError.code) {
                    NSURLErrorTimedOut -> return EdgeTtsException.Timeout()
                    NSURLErrorBadServerResponse -> return EdgeTtsException.Rejected(403)
                }
            }
        }
        cur = cur.cause
        depth++
    }
    return null
}

internal actual val edgeTtsTransport: EdgeTtsTransport? by lazy { EdgeTtsClient() }
