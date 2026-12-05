package io.legado.app.web.api

import com.sun.net.httpserver.HttpServer
import io.legado.app.data.entities.HttpTTS
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import okhttp3.Dns
import okhttp3.HttpUrl.Companion.toHttpUrl
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.URLDecoder
import java.util.concurrent.atomic.AtomicInteger
import kotlin.concurrent.thread
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue

class WebHttpTtsTest {
    @Test
    fun rendersRealHttpQueryAndJsonBody() = runBlocking {
        val requests = mutableListOf<String>()
        withServer({ exchange ->
            requests += exchange.requestURI.rawQuery?.let { URLDecoder.decode(it, "UTF-8") }
                ?: exchange.requestBody.readBytes().decodeToString()
            exchange.responseHeaders.set("Content-Type", "audio/ogg")
            exchange.sendResponseHeaders(200, 2)
            exchange.responseBody.write(byteArrayOf(1, 2))
        }) { url ->
            val audio = execute("$url?q={{speakText}}&rate={{speakSpeed}}", url)
            execute("""$url,{"method":"POST","body":{"text":"{{speakText}}","speed":{{speakSpeed}}}}""", url)
            assertEquals("audio/ogg", audio.mime)
            assertEquals(listOf("q=A & B \"中文\"&rate=13", """{"text":"A & B \"中文\"","speed":13}"""), requests)
        }
    }

    @Test
    fun enforcesMimeAndStreamingSizeBound() = runBlocking {
        withServer({ exchange ->
            val audio = exchange.requestURI.path == "/large"
            exchange.responseHeaders.set("Content-Type", if (audio) "audio/mpeg" else "application/json")
            exchange.sendResponseHeaders(200, 0)
            exchange.responseBody.write(ByteArray(if (audio) TTS_AUDIO_LIMIT + 1 else 3))
        }) { url ->
            listOf("bad", "large").forEach { path ->
                val error = assertFailsWith<TtsFailure> { execute("$url$path", url) }
                assertEquals(TtsError.UNSUPPORTED_AUDIO, error.error)
            }
        }
    }

    @Test
    fun rejectsPrivateDnsAndRedirectsOutsideTheApprovedOrigin() = runBlocking {
        val hits = AtomicInteger()
        withServer({ exchange ->
            hits.incrementAndGet()
            val location = if (exchange.requestURI.path == "/first") "/second"
                else "http://127.0.0.1:1/private"
            exchange.responseHeaders.set("Location", location)
            exchange.sendResponseHeaders(302, -1)
        }) { url ->
            val fakeHost = url.replace("127.0.0.1", "tts.example")
            val localDns = Dns { listOf(InetAddress.getByName("127.0.0.1")) }
            val dnsError = assertFailsWith<TtsFailure> {
                WebHttpTts.synthesize(HttpTTS(10, url = fakeHost), "test", 10, localDns, emptyList())
            }
            assertEquals(TtsError.SOURCE_NOT_ALLOWED, dnsError.error)
            assertEquals(0, hits.get())
            val literal = assertFailsWith<TtsFailure> { execute(url, null) }
            assertEquals(TtsError.SOURCE_NOT_ALLOWED, literal.error)
            val redirect = assertFailsWith<TtsFailure> { execute("${url}first", url) }
            assertEquals(TtsError.SOURCE_NOT_ALLOWED, redirect.error)
            assertEquals(2, hits.get())
        }
    }

    @Test
    fun cancellationClosesAnInProgressResponse() = runBlocking {
        ServerSocket(0, 1, InetAddress.getByName("127.0.0.1")).use { server ->
            server.soTimeout = 5000
            val headersSent = CompletableDeferred<Unit>()
            val disconnected = CompletableDeferred<Boolean>()
            val upstream = thread(isDaemon = true) {
                try {
                    server.accept().use { socket ->
                        socket.soTimeout = 5000
                        val reader = socket.getInputStream().bufferedReader()
                        while (!reader.readLine().isNullOrEmpty()) Unit
                        socket.getOutputStream().apply {
                            write(("HTTP/1.1 200 OK\r\nContent-Type: audio/mpeg\r\n" +
                                "Content-Length: 10000\r\n\r\nfirst chunk").encodeToByteArray())
                            flush()
                        }
                        headersSent.complete(Unit)
                        disconnected.complete(reader.read() == -1)
                    }
                } catch (error: Exception) {
                    disconnected.completeExceptionally(error)
                }
            }
            val url = "http://127.0.0.1:${server.localPort}/"
            val request = async { execute(url, url) }
            withTimeout(5000) { headersSent.await() }
            request.cancelAndJoin()
            assertTrue(withTimeout(5000) { disconnected.await() })
            upstream.join(5000)
        }
    }

    private suspend fun execute(rule: String, approved: String?) = WebHttpTts.synthesize(
        HttpTTS(11, url = rule), "A & B \"中文\"", 13, Dns.SYSTEM,
        listOfNotNull(approved?.toHttpUrl()),
    )

    private suspend fun withServer(
        handle: com.sun.net.httpserver.HttpHandler,
        block: suspend (String) -> Unit,
    ) {
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/") { exchange -> exchange.use { handle.handle(it) } }
        server.start()
        try {
            block("http://127.0.0.1:${server.address.port}/")
        } finally {
            server.stop(0)
        }
    }
}
