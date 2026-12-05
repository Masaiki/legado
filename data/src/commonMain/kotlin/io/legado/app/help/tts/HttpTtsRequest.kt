package io.legado.app.help.tts

import io.legado.app.constant.AppConst
import io.legado.app.data.entities.HttpTTS
import io.legado.app.exception.NoStackTraceException
import io.legado.app.exception.RegexTimeoutException
import io.legado.app.help.http.KmpHttpClient
import io.legado.app.help.http.KmpProtocol
import io.legado.app.help.http.KmpRequestBuilder
import io.legado.app.help.http.KmpResponse
import io.legado.app.help.http.KmpResponseBuilder
import io.legado.app.help.http.asKmpResponseBody
import io.legado.app.help.http.header
import io.legado.app.help.http.toKmpMediaType
import io.legado.app.help.tts.edge.BuiltInEdgeTts
import io.legado.app.help.tts.edge.EdgeProtocol
import io.legado.app.model.analyzeRule.AnalyzeUrlCore
import io.legado.app.model.analyzeRule.AnalyzeUrlFactories
import io.legado.app.utils.MD5Utils
import io.legado.app.utils.RuleRegexes
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlin.coroutines.CoroutineContext

/**
 * HttpTTS 请求的纯参数拼装/响应校验/缓存 key/熔断计数,从 HttpReadAloudService 平移。
 * 网络执行(AnalyzeUrl)、JS 求值与文件 IO 留在 Service。
 */
object HttpTtsRequest {

    /** 网络朗读源读取超时(毫秒) */
    const val READ_TIMEOUT_MS = 300 * 1000L

    /** 期望 Content-Type 正则的单次匹配上限 (毫秒)。 */
    private const val CONTENT_TYPE_TIMEOUT = 3000L

    /** 注入 url 模板 JS 作用域的变量表 */
    fun speakVariables(speakText: String, speakSpeed: Int): Map<AppConst.JsVarName, Any> {
        return mapOf(
            AppConst.JsVarName.SPEAK_TEXT to speakText,
            AppConst.JsVarName.SPEAK_SPEED to speakSpeed,
        )
    }

    /** Android 和 iOS 共用的音频请求：执行完整规则，而不是把原始 URL 交给播放器。 */
    suspend fun audioResponse(
        config: HttpTTS,
        text: String,
        speechRate: Int,
        context: CoroutineContext,
        factory: HttpTtsAnalyzeUrlFactory = HttpTtsAnalyzeUrlFactory { url, source, timeout, ctx, variables ->
            AnalyzeUrlFactories.create(
                url, source = source, readTimeout = timeout,
                coroutineContext = ctx, variables = variables,
            )
        },
    ): KmpResponse {
        if (BuiltInEdgeTts.matches(config)) {
            // 内置 Edge 不走书源的 speakSpeed 约定 (各调用链传入的 speechRate 口径不一:
            // Android 为档位 + 5, 共享控制器为原始偏好值), 直接按合成时的有效语速档位
            context.ensureActive()
            val bytes = BuiltInEdgeTts.synthesize(config, text, ttsSpeechRateScale(configuredTtsSpeechRate()))
            context.ensureActive()
            val mediaType = "audio/mpeg"
            return KmpResponseBuilder()
                .code(200)
                .message("OK")
                .protocol(KmpProtocol.HTTP_1_1)
                .request(KmpRequestBuilder().url(EdgeProtocol.DEFAULT_BASE_HTTP_URL).build())
                .header("Content-Type", mediaType)
                .body(bytes.asKmpResponseBody(mediaType.toKmpMediaType(), bytes.size.toLong()))
                .build()
        }
        val request = factory.create(
            config.url, config, READ_TIMEOUT_MS, context, speakVariables(text, speechRate),
        )
        var response = request.getResponseAwait()
        try {
            context.ensureActive()
            response = checkLogin(config, request, response)
            if (response.code !in 200..299) {
                throw NoStackTraceException(
                    "TTS服务器返回 HTTP ${response.code}：${response.body.string().take(500)}",
                )
            }
            when (checkContentType(response.header("Content-Type"), config.contentType)) {
                ContentTypeVerdict.ERROR_BODY -> throw NoStackTraceException(response.body.string())
                ContentTypeVerdict.ERROR_MISMATCH ->
                    throw NoStackTraceException("TTS服务器返回错误：" + response.body.string())
                ContentTypeVerdict.OK -> Unit
            }
            context.ensureActive()
            return response
        } catch (error: Throwable) {
            response.close()
            throw error
        }
    }

    /**
     * Web uses the native rule and login flow with an isolated client for the main request.
     * A pre-rendered static rule skips script evaluation and native login/cookie state.
     */
    suspend fun <T> audioResponse(
        config: HttpTTS,
        text: String,
        speechRate: Int,
        renderedRule: String?,
        client: KmpHttpClient,
        consume: (KmpResponse) -> T,
    ): T {
        val context = currentCoroutineContext()
        val request = if (renderedRule == null) {
            AnalyzeUrlFactories.create(
                config.url, source = config, coroutineContext = context,
                variables = speakVariables(text, speechRate),
            )
        } else AnalyzeUrlCore(renderedRule, source = config, hasLoginHeader = false, literalRequest = true)
        return request.sourceResponseCall(client) { rawResponse ->
            var response = rawResponse
            try {
                context.ensureActive()
                if (renderedRule == null) response = checkLogin(config, request, rawResponse)
                context.ensureActive()
                consume(response)
            } finally {
                if (response.body !== rawResponse.body) rawResponse.close()
                response.close()
            }
        }
    }

    private fun checkLogin(config: HttpTTS, request: AnalyzeUrlCore, response: KmpResponse): KmpResponse {
        val script = config.loginCheckJs?.takeIf { it.isNotBlank() } ?: return response
        return request.evalJS(script, response) as KmpResponse
    }

    /** Content-Type 校验结果 */
    enum class ContentTypeVerdict {
        OK,

        /** json/text 响应,响应体即错误信息 */
        ERROR_BODY,

        /** 与源配置的期望 Content-Type 正则不匹配 */
        ERROR_MISMATCH,
    }

    /**
     * 校验响应 Content-Type: json/text 一律视为错误体;源配置了期望正则时需匹配。
     */
    fun checkContentType(header: String?, expected: String?): ContentTypeVerdict {
        val contentType = header?.substringBefore(";") ?: return ContentTypeVerdict.OK
        if (contentType == "application/json" || contentType.startsWith("text/")) {
            return ContentTypeVerdict.ERROR_BODY
        }
        if (expected?.isNotBlank() == true) {
            // 期望正则来自 HttpTTS 源配置 (用户填写), native 端 `kotlin.text.Regex` 的编译与
            // 匹配都会递归, 畸形规则可把线程栈写穿闪退; 匹配交给 [RuleRegexes] 的平台实现
            val matched = try {
                RuleRegexes.get()
                    .matchesEntire(contentType, expected, multiline = false, timeout = CONTENT_TYPE_TIMEOUT)
            } catch (_: RegexTimeoutException) {
                false
            }
            if (!matched) return ContentTypeVerdict.ERROR_MISMATCH
        }
        return ContentTypeVerdict.OK
    }

    /** 音频缓存文件名: md5(章节名)_md5(url-|-语速-|-内容) */
    fun speakFileName(title: String?, url: String?, speechRate: Int, content: String): String {
        return MD5Utils.md5Encode16(title ?: "") + "_" +
                MD5Utils.md5Encode16("$url-|-$speechRate-|-$content")
    }

    /**
     * 连续下载失败熔断计数: 成功清零,失败累计,超过阈值(5)放弃。
     */
    class DownloadErrorBreaker {

        private var count = 0

        fun reset() {
            count = 0
        }

        /** 记一次失败,返回是否已超过阈值 */
        fun record(): Boolean {
            count++
            return count > 5
        }
    }
}
