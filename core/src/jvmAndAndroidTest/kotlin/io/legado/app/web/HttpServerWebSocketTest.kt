package io.legado.app.web

import io.legado.app.help.config.AppConfigAccessor
import io.legado.app.help.config.AppConfigProviders
import io.legado.app.web.utils.WebAssetSource
import io.legado.app.web.utils.WebAssetSources
import io.legado.app.web.utils.WebStrings
import io.legado.app.web.utils.WebStringsProviders
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.lang.reflect.Proxy
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * 验证 [HttpServer] 在同一端口同时处理普通 HTTP 请求与已知路径的 WebSocket Upgrade。
 */
class HttpServerWebSocketTest {

    private lateinit var server: HttpServer
    private val client = OkHttpClient()

    @Before
    fun setUp() {
        AppConfigProviders.register(
            Proxy.newProxyInstance(
                AppConfigAccessor::class.java.classLoader,
                arrayOf(AppConfigAccessor::class.java),
            ) { _, method, _ ->
                when (method.returnType) {
                    Boolean::class.javaPrimitiveType -> false
                    Int::class.javaPrimitiveType -> 1
                    Long::class.javaPrimitiveType -> 0L
                    Float::class.javaPrimitiveType -> 0f
                    Double::class.javaPrimitiveType -> 0.0
                    String::class.java -> ""
                    CharSequence::class.java -> ""
                    else -> null
                }
            } as AppConfigAccessor
        )
        WebServerPlatforms.register(object : WebServerPlatform {
            override fun startServers(port: Int) = WebServerStartResult()
            override fun stopServers() = Unit
            override fun serve() = Unit
        })
        WebAssetSources.register(object : WebAssetSource {
            override suspend fun read(path: String): ByteArray =
                "<html>$path</html>".encodeToByteArray()
        })
        WebStringsProviders.register(object : WebStrings {
            override val cannotEmpty: String = "不能为空"
        })
        server = HttpServer(0).apply { start(15_000) }
    }

    @After
    fun tearDown() {
        runCatching { server.stop() }
        WebStringsProviders.reset()
        client.dispatcher.executorService.shutdown()
    }

    @Test
    fun `http port serves static asset and upgrades searchBook websocket`() {
        val port = server.listeningPort

        val httpResponse = client.newCall(
            Request.Builder().url("http://127.0.0.1:$port/index.html").build()
        ).execute()
        httpResponse.use { resp ->
            assertEquals(200, resp.code)
            assertEquals("<html>web/index.html</html>", resp.body.string())
        }

        val opened = CountDownLatch(1)
        val messageLatch = CountDownLatch(1)
        var receivedText: String? = null
        val ws = client.newWebSocket(
            Request.Builder().url("ws://127.0.0.1:$port/searchBook").build(),
            object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) {
                    opened.countDown()
                    // 传空关键词触发立即校验错误回传，验证双向帧通信正常而不依赖真实书源
                    webSocket.send("""{"key":""}""")
                }

                override fun onMessage(webSocket: WebSocket, text: String) {
                    receivedText = text
                    messageLatch.countDown()
                }
            },
        )
        try {
            assertTrue("WebSocket did not open on HTTP port", opened.await(5, TimeUnit.SECONDS))
            assertTrue("WebSocket did not reply on HTTP port", messageLatch.await(5, TimeUnit.SECONDS))
            assertTrue(receivedText?.contains("不能为空") == true)
        } finally {
            ws.close(1000, "done")
        }
    }
}
