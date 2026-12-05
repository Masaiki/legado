package io.legado.app.web.api

import io.legado.app.constant.AppPattern
import io.legado.app.data.entities.HttpTTS
import io.legado.app.help.http.CookieJarBridgeHolder
import io.legado.app.help.http.cookieJarHeader
import io.legado.app.help.tts.HttpTtsRequest
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import okhttp3.Dns
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Response
import okio.IOException
import java.net.InetAddress
import java.net.ProtocolException
import java.net.Proxy
import java.net.SocketTimeoutException
import java.net.URLEncoder
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLHandshakeException
import javax.net.ssl.SSLPeerUnverifiedException

internal actual object WebHttpTts {
    private val approvedSources by lazy {
        (System.getenv("LEGADO_WEB_TTS_ALLOWED_SOURCE_IDS") ?: "")
            .split(',').mapNotNull { it.trim().toLongOrNull() }.toSet()
    }
    private val privateTargets by lazy {
        (System.getenv("LEGADO_WEB_TTS_PRIVATE_TARGETS") ?: "").split(',').mapNotNull { entry ->
            val id = entry.substringBefore('=').trim().toLongOrNull() ?: return@mapNotNull null
            val value = entry.substringAfter('=', "").trim()
            val url = value.toHttpUrlOrNull() ?: return@mapNotNull null
            if (url.username.isNotEmpty() || url.password.isNotEmpty() || url.encodedPath != "/" ||
                url.query != null || url.fragment != null
            ) return@mapNotNull null
            id to url
        }.groupBy({ it.first }, { it.second })
    }
    private val baseClient = OkHttpClient.Builder()
        .proxy(Proxy.NO_PROXY)
        .protocols(listOf(Protocol.HTTP_1_1))
        .followRedirects(false)
        .retryOnConnectionFailure(false)
        // A server's Retry-After: 0 should not add an implicit OkHttp retry for a 503.
        .addNetworkInterceptor { chain ->
            val response = chain.proceed(chain.request())
            if (response.code == 503) response.newBuilder().removeHeader("Retry-After").build() else response
        }
        .connectTimeout(6, TimeUnit.SECONDS)
        .readTimeout(8, TimeUnit.SECONDS)
        .build()

    actual fun unavailableReason(source: HttpTTS): String? =
        unavailableReason(source, approvedSources, privateTargets[source.id].orEmpty())

    internal fun unavailableReason(source: HttpTTS, approvedIds: Set<Long>, allowedOrigins: List<HttpUrl>): String? {
        if (isSensitive(source) && source.id !in approvedIds) return "需要管理员授权"
        if (source.url.isBlank()) return "网页朗读源需要 HTTP 请求规则"
        // Listing never evaluates a script. A generated destination is checked on the actual call.
        if (usesNativeRules(source)) return null
        return try {
            val rendered = rule(source, "", 10)
            val target = rendered.take(AppPattern.urlParamPattern.find(rendered)?.range?.first ?: rendered.length)
                .toHttpUrlOrNull() ?: return "网页朗读源需要有效的 HTTP 地址"
            if (blockedTarget(target, allowedOrigins.any { sameOrigin(it, target) })) {
                "目标地址不允许在网页使用"
            } else null
        } catch (_: IllegalArgumentException) {
            "网页朗读源需要有效的 HTTP 地址和请求规则"
        }
    }

    private fun isSensitive(source: HttpTTS) =
        source.enableDangerousApi == true || source.enabledCookieJar == true ||
            !source.loginUrl.isNullOrBlank() || !source.loginUi.isNullOrBlank()

    private fun usesNativeRules(source: HttpTTS): Boolean =
        isSensitive(source) || !source.loginCheckJs.isNullOrBlank() || !source.jsLib.isNullOrBlank() ||
            listOf(source.url, source.header.orEmpty()).any { rule ->
                AppPattern.JS_PATTERN.containsMatchIn(rule) ||
                    "{{" in variables.replace(rule, "") || scriptOption.containsMatchIn(rule)
            }

    actual suspend fun synthesize(source: HttpTTS, text: String, speed: Int): TtsAudio =
        synthesize(source, text, speed, Dns.SYSTEM, privateTargets[source.id].orEmpty())

    internal suspend fun synthesize(
        source: HttpTTS,
        text: String,
        speed: Int,
        resolver: Dns,
        allowedOrigins: List<HttpUrl>,
    ): TtsAudio {
        val renderedRule = if (usesNativeRules(source)) null else rule(source, text, speed)
        // DNS answers are the very addresses OkHttp will connect to. No second resolver or proxy is involved.
        val client = baseClient.newBuilder().dns { host ->
            resolver.lookup(host).also { addresses ->
                if (addresses.any(::metadataAddress) ||
                    (addresses.any { !publicAddress(it) } && allowedOrigins.none { it.host == host })
                ) {
                    throw DeniedTarget()
                }
            }
        }.addInterceptor { chain ->
            var request = chain.request()
            val origin = request.url
            for (hop in 0..5) {
                val target = request.url
                val allowed = allowedOrigins.any { sameOrigin(it, target) }
                if (blockedTarget(target, allowed)) throw DeniedTarget()

                // A private-DNS allowance is scoped to an exact origin, including scheme and port.
                if (!allowed && allowedOrigins.any { it.host == target.host }) throw DeniedTarget()
                if (request.header("Host") != null) throw DeniedTarget()
                val outgoing = if (request.header(cookieJarHeader) != null) {
                    request.newBuilder().removeHeader(cookieJarHeader).build()
                } else request
                val bridge = if (source.enabledCookieJar == true) CookieJarBridgeHolder.get() else null
                val response = chain.proceed(bridge?.loadRequest(outgoing) ?: outgoing)
                if (bridge != null) {
                    try {
                        bridge.saveResponse(response)
                    } catch (error: Throwable) {
                        response.close()
                        throw error
                    }
                }
                val location = response.header("Location")
                if (response.code !in redirectStatuses || location == null) {
                    if (!source.loginCheckJs.isNullOrBlank()) {
                        // The script may read the body itself. Establish EOF within the limit before exposing it.
                        try {
                            checkBodySize(response)
                        } catch (error: IOException) {
                            response.close()
                            throw error
                        }
                    }
                    return@addInterceptor response
                }
                response.close()
                val next = target.resolve(location) ?: throw DeniedTarget()
                if (!sameOrigin(origin, next)) throw DeniedTarget()
                if (hop == 5) throw DeniedTarget()
                val builder = request.newBuilder().url(next)
                if (response.code == 303 || (response.code in 301..302 && request.method == "POST")) {
                    builder.get().removeHeader("Content-Type").removeHeader("Content-Length")
                }
                request = builder.build()
            }
            error("unreachable")
        }.build()

        return try {
            withContext(Dispatchers.IO) {
                HttpTtsRequest.audioResponse(source, text, speed, renderedRule, client) {
                    readAudio(it, source.contentType)
                }
            }
        } catch (_: DeniedTarget) {
            throw TtsFailure(TtsError.SOURCE_NOT_ALLOWED)
        } catch (_: AudioTooLarge) {
            throw TtsFailure(TtsError.UNSUPPORTED_AUDIO)
        } catch (_: SocketTimeoutException) {
            throw TtsFailure(TtsError.TIMEOUT, true)
        } catch (error: IOException) {
            val retryable = error !is SSLHandshakeException && error !is SSLPeerUnverifiedException &&
                error !is ProtocolException
            throw TtsFailure(TtsError.UPSTREAM_ERROR, retryable)
        }
    }

    private fun readAudio(response: Response, expectedType: String?): TtsAudio {
        if (!response.isSuccessful) {
            throw TtsFailure(TtsError.UPSTREAM_ERROR, response.code in 500..599)
        }
        val rawType = response.header("Content-Type")
        val mediaType = rawType?.toMediaTypeOrNull()
        if (mediaType?.type != "audio" || mediaType.subtype == "*" ||
            HttpTtsRequest.checkContentType(rawType, expectedType) != HttpTtsRequest.ContentTypeVerdict.OK
        ) throw TtsFailure(TtsError.UNSUPPORTED_AUDIO)
        checkBodySize(response)
        return TtsAudio(mediaType.toString(), response.body.source().readByteArray())
    }

    private fun checkBodySize(response: Response) {
        val body = response.body
        if (body.contentLength() > TTS_AUDIO_LIMIT || body.source().request(TTS_AUDIO_LIMIT + 1L)) {
            throw AudioTooLarge()
        }
    }

    private fun rule(source: HttpTTS, text: String, speed: Int): String {
        val separator = AppPattern.urlParamPattern.find(source.url)
        val rawUrl = source.url.take(separator?.range?.first ?: source.url.length).trim()
        val authorityAndPath = rawUrl.substringBefore('?')
        require(!authorityAndPath.contains('{') && !authorityAndPath.contains('<'))
        val query = rawUrl.substringAfter('?', "")
        require(query.split('&').none { variables.containsMatchIn(it.substringBefore('=')) })
        val encoded = URLEncoder.encode(text, "UTF-8").replace("+", "%20")
        require(!rawUrl.contains(marker) && !rawUrl.contains(speedMarker.toString()))
        val renderedUrl = replaceVariables(rawUrl, encoded, speed)
        require(!renderedUrl.contains('{') && !renderedUrl.contains('<'))
        val url = requireNotNull(renderedUrl.toHttpUrlOrNull())
        require(url.username.isEmpty() && url.password.isEmpty() && url.fragment == null)
        if (!source.header.isNullOrBlank()) validateHeaders(Json.parseToJsonElement(source.header!!) as? JsonObject)
        separator ?: return url.toString()

        val rawOptions = source.url.substring(separator.range.last + 1)
        require(!rawOptions.contains(marker) && !rawOptions.contains(speedMarker.toString()))
        require("{{" !in variables.replace(rawOptions, ""))
        val options = Json.parseToJsonElement(replaceVariables(rawOptions, marker, speedMarker)) as? JsonObject
            ?: throw IllegalArgumentException()
        require(options.keys.all { it in optionKeys })
        require(options["method"] == null || options["method"] == JsonPrimitive("POST") ||
            options["method"] == JsonPrimitive("GET"))
        if ("headers" in options) {
            val headers = options["headers"] as? JsonObject
            require(!headers.toString().contains(marker) && !headers.toString().contains(speedMarker.toString()))
            validateHeaders(headers)
        }
        val body = options["body"] ?: return "$url,$options"
        val renderedBody = if (body is JsonPrimitive && body.isString) {
            // A string option can be a raw body, form data, or a JSON object written as a string.
            val json = runCatching { Json.parseToJsonElement(body.content) }.getOrNull()
            if (json is JsonObject || json is JsonArray) renderBody(json, text, speed)
            else {
                val headerName = "Content-Type"
                val type = (options["headers"] as? JsonObject)?.get(headerName)
                    ?: source.header?.let { (Json.parseToJsonElement(it) as? JsonObject)?.get(headerName) }
                val mediaType = (type as? JsonPrimitive)?.content?.substringBefore(';')?.trim()?.lowercase()
                val form = mediaType == null || mediaType == "application/x-www-form-urlencoded"
                if (form) require(body.content.split('&').none { marker in it.substringBefore('=') })
                renderBody(body, if (form) encoded else text, speed)
            }
        } else renderBody(body, text, speed)
        return "$url,${JsonObject(options + ("body" to renderedBody))}"
    }

    private fun renderBody(body: JsonElement, text: String, speed: Int): JsonElement = when (body) {
        is JsonArray -> JsonArray(body.map { renderBody(it, text, speed) })
        is JsonObject -> JsonObject(body.mapValues { renderBody(it.value, text, speed) })
        is JsonPrimitive -> when {
            body.isString -> JsonPrimitive(body.content.replace(speedMarker.toString(), speed.toString()).replace(marker, text))
            body.content == marker -> JsonPrimitive(text)
            body.content == speedMarker.toString() -> JsonPrimitive(speed)
            else -> body
        }
    }

    private fun validateHeaders(headers: JsonObject?) {
        require(headers != null && headers.all { (name, value) ->
            value is JsonPrimitive && value.isString && name.lowercase() !in blockedHeaders
        })
    }

    private fun replaceVariables(template: String, text: String, speed: Int): String =
        variables.replace(template) { if (it.groupValues[1] == "speakText") text else speed.toString() }

    private fun sameOrigin(a: HttpUrl, b: HttpUrl) =
        a.scheme == b.scheme && a.host == b.host && a.port == b.port

    // OkHttp may skip the DNS callback for literal addresses.
    private fun blockedTarget(target: HttpUrl, allowed: Boolean): Boolean =
        target.username.isNotEmpty() || target.password.isNotEmpty() ||
            target.host.trimEnd('.').lowercase() in metadataHosts || '%' in target.host ||
            literalAddress(target.host)?.let { metadataAddress(it) || (!allowed && !publicAddress(it)) } == true

    private fun literalAddress(host: String): InetAddress? =
        if (':' in host || host.all { it.isDigit() || it == '.' }) InetAddress.getByName(host) else null

    private fun metadataAddress(address: InetAddress): Boolean =
        address in metadataAddresses

    private fun publicAddress(address: InetAddress): Boolean {
        if (metadataAddress(address)) return false
        val bytes = address.address.map { it.toInt() and 255 }
        val (a, b, c) = bytes
        return if (bytes.size == 4) {
            a in 1..223 && a !in setOf(10, 127) &&
                !(a == 100 && b in 64..127 || a == 169 && b == 254 || a == 172 && b in 16..31 ||
                    a == 192 && (b == 168 || b == 0 && c in setOf(0, 2)) ||
                    a == 198 && (b in 18..19 || b == 51 && c == 100) || a == 203 && b == 0 && c == 113)
        } else {
            a in 0x20..0x3f && !(a == 0x20 && (b == 2 || b == 1 && (c < 2 || c == 0x0d && bytes[3] == 0xb8))) &&
                !(a == 0x3f && b == 0xff)
        }
    }

    private class DeniedTarget : IOException()
    private class AudioTooLarge : IOException()
    private val variables = Regex("\\{\\{\\s*(speakText|speakSpeed)\\s*}}")
    private const val marker = "__LEGADO_WEB_TTS_TEXT__"
    private const val speedMarker = -97789651
    private val optionKeys = setOf("method", "headers", "body")
    private val scriptOption = Regex("\"(?:js|webJs)\"\\s*:")
    private val blockedHeaders = setOf("host", "proxy", "proxy-authorization", "connection", "transfer-encoding", "content-length", "upgrade")
    private val redirectStatuses = setOf(301, 302, 303, 307, 308)
    private val metadataAddresses = listOf(
        "169.254.169.254", "169.254.170.2", "100.100.100.200", "168.63.129.16", "fd00:ec2::254",
    ).map(InetAddress::getByName).toSet()
    private val metadataHosts = setOf("metadata", "metadata.google.internal", "instance-data", "instance-data.ec2.internal")
}
