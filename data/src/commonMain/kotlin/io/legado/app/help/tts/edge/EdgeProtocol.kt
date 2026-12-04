package io.legado.app.help.tts.edge

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlin.math.roundToInt

/**
 * Edge Read Aloud wire protocol helpers: endpoints, headers, SSML building/escaping,
 * UTF-8/XML-entity-safe chunk splitting and audio frame parsing.
 */
internal object EdgeProtocol {
    const val BASE_DOMAIN_PATH = "speech.platform.bing.com/consumer/speech/synthesize/readaloud"
    const val DEFAULT_BASE_HTTP_URL = "https://$BASE_DOMAIN_PATH"
    const val DEFAULT_BASE_WSS_URL = "wss://$BASE_DOMAIN_PATH"
    const val ORIGIN = "chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold"
    const val OUTPUT_FORMAT = "audio-24khz-48kbitrate-mono-mp3"
    const val EDGE_VERSION = "143.0.3650.75"
    const val MAX_TEXT_BYTES = 4096

    private val json = Json { ignoreUnknownKeys = true }

    fun majorVersion(edgeVersion: String): String =
        edgeVersion.substringBefore('.').ifBlank { edgeVersion }

    fun secMsGecVersion(edgeVersion: String): String = "2-$edgeVersion"

    fun userAgent(edgeVersion: String): String {
        val major = majorVersion(edgeVersion)
        return "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
            "(KHTML, like Gecko) Chrome/$major.0.0.0 Safari/537.36 Edg/$major.0.0.0"
    }

    fun wssHeaders(edgeVersion: String, muid: String): Map<String, String> = mapOf(
        "Pragma" to "no-cache",
        "Cache-Control" to "no-cache",
        "Origin" to ORIGIN,
        "User-Agent" to userAgent(edgeVersion),
        "Accept-Language" to "en-US,en;q=0.9",
        "Cookie" to "muid=$muid;",
    )

    fun voiceHeaders(edgeVersion: String, muid: String): Map<String, String> {
        val major = majorVersion(edgeVersion)
        return mapOf(
            "Sec-CH-UA" to "\" Not;A Brand\";v=\"99\", \"Microsoft Edge\";v=\"$major\", \"Chromium\";v=\"$major\"",
            "Sec-CH-UA-Mobile" to "?0",
            "Accept" to "*/*",
            "Sec-Fetch-Site" to "none",
            "Sec-Fetch-Mode" to "cors",
            "Sec-Fetch-Dest" to "empty",
            "User-Agent" to userAgent(edgeVersion),
            "Accept-Language" to "en-US,en;q=0.9",
            "Cookie" to "muid=$muid;",
        )
    }

    fun buildVoicesUrl(baseHttpUrl: String, secMsGec: String, edgeVersion: String): String =
        "${baseHttpUrl.trimEnd('/')}/voices/list?trustedclienttoken=${EdgeDrm.TRUSTED_CLIENT_TOKEN}" +
            "&Sec-MS-GEC=$secMsGec&Sec-MS-GEC-Version=${secMsGecVersion(edgeVersion)}"

    fun buildWssUrl(
        baseWssUrl: String,
        connectionId: String,
        secMsGec: String,
        edgeVersion: String,
    ): String =
        "${baseWssUrl.trimEnd('/')}/edge/v1?TrustedClientToken=${EdgeDrm.TRUSTED_CLIENT_TOKEN}" +
            "&ConnectionId=$connectionId&Sec-MS-GEC=$secMsGec&Sec-MS-GEC-Version=${secMsGecVersion(edgeVersion)}"

    fun removeIncompatibleCharacters(text: String): String {
        val sb = StringBuilder(text.length)
        for (ch in text) {
            val code = ch.code
            if ((code in 0..8) || (code in 11..12) || (code in 14..31)) {
                sb.append(' ')
            } else {
                sb.append(ch)
            }
        }
        return sb.toString()
    }

    fun escapeXml(text: String): String = buildString(text.length) {
        for (ch in text) {
            when (ch) {
                '&' -> append("&amp;")
                '<' -> append("&lt;")
                '>' -> append("&gt;")
                else -> append(ch)
            }
        }
    }

    fun escapeXmlAttribute(text: String): String = buildString(text.length) {
        for (ch in text) {
            when (ch) {
                '&' -> append("&amp;")
                '<' -> append("&lt;")
                '>' -> append("&gt;")
                '\'' -> append("&apos;")
                '"' -> append("&quot;")
                else -> append(ch)
            }
        }
    }

    fun formatSignedPercent(multiplier: Float): String {
        val pct = ((multiplier - 1.0f) * 100.0f).roundToInt().coerceIn(-99, 400)
        return if (pct >= 0) "+$pct%" else "$pct%"
    }

    /**
     * Splits UTF-8 text into chunks <= [maxBytes], preferring newlines then spaces,
     * never splitting inside multi-byte UTF-8 sequences or XML entities (`&...;`).
     */
    fun splitTextByByteLength(escapedText: String, maxBytes: Int = MAX_TEXT_BYTES): List<String> {
        require(maxBytes > 0) { "maxBytes must be positive" }
        var bytes = trimLeadingAsciiWhitespace(escapedText.encodeToByteArray())
        val chunks = mutableListOf<String>()

        while (bytes.size > maxBytes) {
            var splitAt = findLastNewlineOrSpaceWithinLimit(bytes, maxBytes)
            if (splitAt < 0) {
                splitAt = findSafeUtf8SplitPoint(bytes, maxBytes)
            }
            splitAt = adjustSplitPointForXmlEntity(bytes, splitAt)
            if (splitAt <= 0) {
                throw EdgeTtsException.Protocol("Unable to split text safely within $maxBytes bytes")
            }
            val chunk = bytes.decodeToString(0, splitAt).trim()
            if (chunk.isNotEmpty()) {
                chunks.add(chunk)
            }
            val advance = if (splitAt < bytes.size && isAsciiWhitespace(bytes[splitAt])) splitAt + 1 else splitAt
            bytes = trimLeadingAsciiWhitespace(bytes.copyOfRange(advance, bytes.size))
        }
        val tail = bytes.decodeToString().trim()
        if (tail.isNotEmpty()) {
            chunks.add(tail)
        }
        return chunks
    }

    private fun isAsciiWhitespace(b: Byte): Boolean =
        b == ' '.code.toByte() || b == '\n'.code.toByte() || b == '\r'.code.toByte() || b == '\t'.code.toByte()

    private fun trimLeadingAsciiWhitespace(bytes: ByteArray): ByteArray {
        var start = 0
        while (start < bytes.size && isAsciiWhitespace(bytes[start])) {
            start++
        }
        return if (start == 0) bytes else bytes.copyOfRange(start, bytes.size)
    }

    private fun findLastNewlineOrSpaceWithinLimit(bytes: ByteArray, limit: Int): Int {
        val bound = minOf(limit, bytes.size)
        for (i in bound - 1 downTo 0) {
            if (bytes[i] == '\n'.code.toByte()) return i
        }
        for (i in bound - 1 downTo 0) {
            if (bytes[i] == ' '.code.toByte()) return i
        }
        return -1
    }

    private fun findSafeUtf8SplitPoint(bytes: ByteArray, maxBytes: Int): Int {
        var splitAt = minOf(maxBytes, bytes.size)
        while (splitAt > 0 && (bytes[splitAt].toInt() and 0xC0) == 0x80) {
            splitAt--
        }
        // Validate decoded sequence in case input had stray bytes
        while (splitAt > 0) {
            try {
                bytes.decodeToString(0, splitAt, throwOnInvalidSequence = true)
                return splitAt
            } catch (_: CharacterCodingException) {
                splitAt--
            }
        }
        return splitAt
    }

    private fun adjustSplitPointForXmlEntity(bytes: ByteArray, initialSplitAt: Int): Int {
        var splitAt = initialSplitAt
        val amp = '&'.code.toByte()
        val semi = ';'.code.toByte()
        while (splitAt > 0) {
            var ampIdx = -1
            for (i in splitAt - 1 downTo 0) {
                if (bytes[i] == amp) {
                    ampIdx = i
                    break
                }
            }
            if (ampIdx == -1) break
            var hasSemi = false
            for (i in ampIdx + 1 until splitAt) {
                if (bytes[i] == semi) {
                    hasSemi = true
                    break
                }
            }
            if (hasSemi) break
            splitAt = ampIdx
        }
        return splitAt
    }

    fun buildSpeechConfigMessage(timestamp: String): String =
        "X-Timestamp:$timestamp\r\n" +
            "Content-Type:application/json; charset=utf-8\r\n" +
            "Path:speech.config\r\n\r\n" +
            "{\"context\":{\"synthesis\":{\"audio\":{\"metadataoptions\":{" +
            "\"sentenceBoundaryEnabled\":\"false\",\"wordBoundaryEnabled\":\"false\"" +
            "},\"outputFormat\":\"$OUTPUT_FORMAT\"}}}}\r\n"

    fun buildSsml(voice: String, rate: String, escapedText: String): String =
        "<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='en-US'>" +
            "<voice name='${escapeXmlAttribute(voice)}'>" +
            "<prosody pitch='+0Hz' rate='$rate' volume='+0%'>$escapedText</prosody></voice></speak>"

    fun buildSsmlFrame(requestId: String, timestamp: String, ssml: String): String =
        "X-RequestId:$requestId\r\n" +
            "Content-Type:application/ssml+xml\r\n" +
            "X-Timestamp:${timestamp}Z\r\n" +
            "Path:ssml\r\n\r\n" +
            ssml

    fun isTurnEnd(message: String): Boolean {
        val separator = message.indexOf("\r\n\r\n")
        if (separator < 0) {
            throw EdgeTtsException.Protocol("Malformed Edge text frame")
        }
        return when (val path = parseHeaders(message.substring(0, separator))["Path"]) {
            "turn.end" -> true
            "turn.start", "response", "audio.metadata" -> false
            else -> throw EdgeTtsException.Protocol("Unknown Edge text frame path: $path")
        }
    }

    fun parseBinaryFrame(bytes: ByteArray): ByteArray? {
        if (bytes.size < 2) {
            throw EdgeTtsException.Protocol("Binary message missing 2-byte header length")
        }
        val headerLen = ((bytes[0].toInt() and 0xFF) shl 8) or (bytes[1].toInt() and 0xFF)
        if (2 + headerLen > bytes.size) {
            throw EdgeTtsException.Protocol("Binary message header length ($headerLen) exceeds frame size (${bytes.size})")
        }
        val headerStr = bytes.decodeToString(2, 2 + headerLen)
        val headers = parseHeaders(headerStr)
        val path = headers["Path"]
        if (path != "audio") {
            throw EdgeTtsException.Protocol("Unexpected binary frame Path: $path")
        }
        val payload = bytes.copyOfRange(2 + headerLen, bytes.size)
        val contentType = headers["Content-Type"]
        if (contentType != null && contentType != "audio/mpeg") {
            throw EdgeTtsException.Protocol("Unexpected binary frame Content-Type: $contentType")
        }
        if (contentType == null) {
            if (payload.isEmpty()) return null
            throw EdgeTtsException.Protocol("Binary frame had no Content-Type but non-empty payload")
        }
        if (payload.isEmpty()) {
            throw EdgeTtsException.Protocol("Binary audio frame had empty payload")
        }
        return payload
    }

    fun parseVoicesJson(body: String): List<EdgeVoice> {
        val items = try {
            json.decodeFromString<List<WireVoice>>(body)
        } catch (e: Exception) {
            throw EdgeTtsException.Protocol("Invalid Edge voices JSON")
        }
        return items.map {
            EdgeVoice(
                shortName = it.shortName,
                locale = it.locale,
                displayName = it.friendlyName.ifBlank { it.name.ifBlank { it.shortName } },
            )
        }
    }

    private fun parseHeaders(rawHeaders: String): Map<String, String> {
        val map = LinkedHashMap<String, String>()
        for (line in rawHeaders.split("\r\n")) {
            if (line.isEmpty()) continue
            val colon = line.indexOf(':')
            if (colon > 0) {
                val key = line.substring(0, colon).trim()
                val value = line.substring(colon + 1).trim()
                map[key] = value
            }
        }
        return map
    }

    @Serializable
    private data class WireVoice(
        @SerialName("Name") val name: String = "",
        @SerialName("ShortName") val shortName: String,
        @SerialName("Locale") val locale: String,
        @SerialName("FriendlyName") val friendlyName: String = "",
    )
}
