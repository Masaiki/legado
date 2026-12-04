@file:OptIn(ExperimentalUnsignedTypes::class)

package io.legado.app.help.tts.edge

import kotlin.math.floor
import kotlin.random.Random

/**
 * DRM token generation (Sec-MS-GEC v2: CS64 + SHA-256 dual digest), MUID/ConnectionId
 * generators, and UTC/RFC-2616 date utilities matching edge-tts 7.3.1.
 */
internal object EdgeDrm {
    // Public client identifier shipped by the Edge browser.
    const val TRUSTED_CLIENT_TOKEN: String = "6A5AA1D4EAFF4E9FB37E23D68491D6F4"
    const val WIN_EPOCH_SECONDS: Long = 11_644_473_600L
    const val TICKS_PER_SECOND: Long = 10_000_000L

    private val SHA256_INITIAL = uintArrayOf(
        0x6A09E667u, 0xBB67AE85u, 0x3C6EF372u, 0xA54FF53Au,
        0x510E527Fu, 0x9B05688Cu, 0x1F83D9ABu, 0x5BE0CD19u,
    )
    private val SHA256_STATE = uintArrayOf(
        0xFD9FBEA2u, 0x91243CE7u, 0xBE499094u, 0xCD2E1E0Au,
        0x6C006F49u, 0x04BD35ABu, 0xFEB0A7E4u, 0x03EFFBD2u,
    )
    private val SHA256_SCHEDULE = uintArrayOf(
        0xEB24BF9Eu, 0x1558691Fu, 0xA0C09EE2u, 0x0CFA32BAu,
        0xA622EE8Cu, 0xD1DD9491u, 0xC0DD25A0u, 0xF9E70AB6u,
        0xF0C31573u, 0x7058CE4Eu, 0x7188E606u, 0x00E5AB33u,
        0xD258B060u, 0x72766564u,
    )
    private val SHA256_ROUND_CONSTANTS = uintArrayOf(
        0x428A2F98u, 0x71374491u, 0xB5C0FBCFu, 0xE9B5DBA5u, 0x3956C25Bu, 0x59F111F1u, 0x923F82A4u, 0xAB1C5ED5u,
        0xD807AA98u, 0x12835B01u, 0x243185BEu, 0x550C7DC3u, 0x72BE5D74u, 0x80DEB1FEu, 0x9BDC06A7u, 0xC19BF174u,
        0xE49B69C1u, 0xEFBE4786u, 0x0FC19DC6u, 0x240CA1CCu, 0x2DE92C6Fu, 0x4A7484AAu, 0x5CB0A9DCu, 0x76F988DAu,
        0x983E5152u, 0xA831C66Du, 0xB00327C8u, 0xBF597FC7u, 0xC6E00BF3u, 0xD5A79147u, 0x06CA6351u, 0x14292967u,
        0x27B70A85u, 0x2E1B2138u, 0x4D2C6DFCu, 0x53380D13u, 0x650A7354u, 0x766A0ABBu, 0x81C2C92Eu, 0x92722C85u,
        0xA2BFE8A1u, 0xA81A664Bu, 0xC24B8B70u, 0xC76C51A3u, 0xD192E819u, 0xD6990624u, 0xF40E3585u, 0x106AA070u,
        0x19A4C116u, 0x1E376C08u, 0x2748774Cu, 0x34B0BCB5u, 0x391C0CB3u, 0x4ED8AA4Au, 0x5B9CCA4Fu, 0x682E6FF3u,
        0x748F82EEu, 0x78A5636Fu, 0x84C87814u, 0x8CC70208u, 0x90BEFFFAu, 0xA4506CEBu, 0xBEF9A3F7u, 0xC67178F2u,
    )
    private const val SHA256_ADJUSTMENT = 0xC9DC06A7u
    private val SHA256_BLOCK_CONSTANTS = UIntArray(64) { i ->
        if (i == 14) SHA256_ADJUSTMENT else SHA256_ROUND_CONSTANTS[i]
    }
    private const val SHA256_SIGMA0_ADJUSTMENT = 0x059C0B80u
    private const val SHA256_SIGMA1_ADJUSTMENT = 0x000B92C0u

    private val CS64_COEFFS = uintArrayOf(
        0xE82E91B1u, 0x44DE24C6u, 0x3BEB65BCu, 0xC89C5933u,
        0x8D1EC211u, 0x314EF5D5u, 0xE92491B1u, 0xF0A5B9D5u,
        0x06064CF3u, 0xDA79FA60u, 0xBED20560u, 0x89F9C9F8u,
        0x35FA38C6u, 0xCB49E3C6u,
    )
    private val CS64_OFFSETS = uintArrayOf(
        0xB32700D0u, 0x88DFF51Du, 0x29514038u, 0xB328CBDFu,
        0xD405B4D5u, 0x26E55F3Cu, 0x607801C6u, 0x82B2C1FBu,
        0xFA51A3DAu, 0x207CC464u, 0x3C3C74F3u, 0xD2D14B61u,
        0xBB04A2C1u, 0xC5626167u,
    )
    private const val CS64_FACTOR = 0x82893933u
    private const val CS64_ADJUSTMENT0 = 0xF2F90B1Au
    private const val CS64_ADJUSTMENT1 = 0x0B1A0000u

    private val WEEKDAYS = arrayOf("Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat")
    private val MONTHS = arrayOf("Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec")

    fun generateSecMsGecV2(
        unixTimestampSeconds: Double,
        token: String = TRUSTED_CLIENT_TOKEN,
    ): String {
        val flooredUnix = floor(unixTimestampSeconds).toLong()
        val winSeconds = flooredUnix + WIN_EPOCH_SECONDS
        val roundedSeconds = winSeconds - winSeconds.mod(300L)
        val ticks = roundedSeconds * TICKS_PER_SECOND
        val data = "$ticks$token".encodeToByteArray()
        val digest = sha256Digest(data)
        val (cs0, cs1) = cs64Digest(data, digest)
        val csBytes = ByteArray(8)
        writeUInt32LE(csBytes, 0, cs0)
        writeUInt32LE(csBytes, 4, cs1)
        return "${csBytes.toHexUpper()}-${digest.toHexUpper()}"
    }

    fun generateMuid(): String = Random.nextBytes(16).toHexUpper()

    fun generateConnectId(): String = Random.nextBytes(16).toHexLower()

    /**
     * Format UTC epoch seconds as Javascript `Date.prototype.toString()` in UTC,
     * matching edge-tts `date_to_string()`.
     */
    fun formatJsUtcTimestamp(epochSeconds: Long): String {
        val civil = epochSecondsToCivilUtc(epochSeconds)
        return "${WEEKDAYS[civil.weekday]} ${MONTHS[civil.month - 1]} ${twoDigits(civil.day)} ${civil.year} " +
            "${twoDigits(civil.hour)}:${twoDigits(civil.minute)}:${twoDigits(civil.second)} GMT+0000 (Coordinated Universal Time)"
    }

    /**
     * Parse an HTTP Date header (RFC 1123 / RFC 850 / asctime) into UTC epoch seconds.
     * Returns null if malformed.
     */
    fun parseRfc2616DateEpochSeconds(dateHeader: String): Double? {
        val trimmed = dateHeader.trim()
        if (trimmed.isEmpty()) return null
        val tokens = trimmed.replace(",", " ").split(Regex("\\s+")).filter { it.isNotEmpty() }
        // RFC 1123: ["Thu", "27", "Nov", "2026", "17:20:00", "GMT"]
        if (tokens.size >= 6) {
            val day = tokens[1].toIntOrNull()
            val month = monthNumber(tokens[2])
            val year = tokens[3].toIntOrNull()
            val hms = parseHms(tokens[4])
            if (day != null && month != null && year != null && hms != null) {
                return civilUtcToEpochSeconds(year, month, day, hms[0], hms[1], hms[2]).toDouble()
            }
        }
        // RFC 850: ["Thursday", "27-Nov-26", "17:20:00", "GMT"]
        if (tokens.size >= 4 && tokens[1].contains('-')) {
            val dmy = tokens[1].split('-')
            val hms = parseHms(tokens[2])
            if (dmy.size == 3 && hms != null) {
                val day = dmy[0].toIntOrNull()
                val month = monthNumber(dmy[1])
                val rawYear = dmy[2].toIntOrNull()
                if (day != null && month != null && rawYear != null) {
                    val year = if (rawYear < 100) (if (rawYear >= 70) 1900 + rawYear else 2000 + rawYear) else rawYear
                    return civilUtcToEpochSeconds(year, month, day, hms[0], hms[1], hms[2]).toDouble()
                }
            }
        }
        // asctime: ["Thu", "Nov", "27", "17:20:00", "2026"]
        if (tokens.size >= 5) {
            val month = monthNumber(tokens[1])
            val day = tokens[2].toIntOrNull()
            val hms = parseHms(tokens[3])
            val year = tokens[4].toIntOrNull()
            if (month != null && day != null && hms != null && year != null) {
                return civilUtcToEpochSeconds(year, month, day, hms[0], hms[1], hms[2]).toDouble()
            }
        }
        return null
    }

    private fun sha256Digest(data: ByteArray): ByteArray {
        require(data.size >= 7) { "Token salt must contain at least seven bytes" }
        val totalLen = (57 + data.size).toLong()
        val tailLen = data.size - 7
        val zeroPadLen = ((55 - totalLen).mod(64L)).toInt()
        val padded = ByteArray(tailLen + 1 + zeroPadLen + 8)
        data.copyInto(padded, destinationOffset = 0, startIndex = 7, endIndex = data.size)
        padded[tailLen] = 0x80.toByte()
        val bitLen = totalLen * 8L
        val lenOffset = padded.size - 8
        for (i in 0 until 8) {
            padded[lenOffset + i] = ((bitLen ushr (56 - i * 8)) and 0xFFL).toByte()
        }

        val state = sha256Init(data)
        val words = UIntArray(64)
        var offset = 0
        while (offset < padded.size) {
            for (i in 0 until 16) {
                words[i] = readUInt32BE(padded, offset + i * 4)
            }
            expandSha256Schedule(words, 16)
            val working = sha256Rounds(state, words, 0)
            for (i in 0 until 8) {
                state[i] = state[i] + working[i]
            }
            offset += 64
        }

        val out = ByteArray(32)
        for (i in 0 until 8) {
            writeUInt32BE(out, i * 4, state[i])
        }
        return out
    }

    private fun sha256Init(data: ByteArray): UIntArray {
        val words = UIntArray(64)
        words[14] = ((data[0].toUInt() and 0xFFu) shl 16) or
            ((data[1].toUInt() and 0xFFu) shl 8) or
            (data[2].toUInt() and 0xFFu)
        words[15] = readUInt32BE(data, 3)

        for (index in 16 until 30) {
            var value = SHA256_SCHEDULE[index - 16]
            if (index - 2 >= 14) {
                val s1 = sigma1(words[index - 2])
                value += if (index == 16) (s1 xor SHA256_SIGMA1_ADJUSTMENT) else s1
            }
            if (index - 7 >= 14) {
                value += words[index - 7]
            }
            if (index - 15 >= 14) {
                val s0 = sigma0(words[index - 15])
                value += if (index == 29) (s0 xor SHA256_SIGMA0_ADJUSTMENT) else s0
            }
            words[index] = value
        }
        words[30] = sigma1(words[28]) +
            words[23] +
            sigma0(words[15]) +
            words[14] +
            SHA256_ADJUSTMENT -
            SHA256_ROUND_CONSTANTS[14]

        expandSha256Schedule(words, 31)
        val working = sha256Rounds(SHA256_STATE, words, 14)
        return UIntArray(8) { i -> SHA256_INITIAL[i] + working[i] }
    }

    private fun expandSha256Schedule(words: UIntArray, firstWord: Int) {
        for (index in firstWord until 64) {
            val s1 = sigma1(words[index - 2])
            val s0 = sigma0(words[index - 15])
            words[index] = s1 + words[index - 7] + s0 + words[index - 16]
        }
    }

    private fun sha256Rounds(state: UIntArray, words: UIntArray, firstRound: Int): UIntArray {
        var a = state[0]
        var b = state[1]
        var c = state[2]
        var d = state[3]
        var e = state[4]
        var f = state[5]
        var g = state[6]
        var h = state[7]
        val constants = if (firstRound == 14) SHA256_BLOCK_CONSTANTS else SHA256_ROUND_CONSTANTS

        for (index in firstRound until 64) {
            val s1 = e.rotateRight(6) xor e.rotateRight(11) xor e.rotateRight(25)
            val ch = g xor (e and (f xor g))
            val t1 = h + s1 + ch + constants[index] + words[index]
            val s0 = a.rotateRight(2) xor a.rotateRight(13) xor a.rotateRight(22)
            val maj = (a and b) or (c and (a or b))
            val t2 = s0 + maj

            h = g
            g = f
            f = e
            e = d + t1
            d = c
            c = b
            b = a
            a = t1 + t2
        }
        return uintArrayOf(a, b, c, d, e, f, g, h)
    }

    private fun cs64Digest(data: ByteArray, digest: ByteArray): Pair<UInt, UInt> {
        val keyA = readUInt32LE(digest, 0) or 1u
        val keyB = readUInt32LE(digest, 4) or 1u
        val factor0 = keyA * CS64_FACTOR
        val factor1 = keyB * CS64_FACTOR

        val prefixed = ByteArray(1 + data.size)
        data.copyInto(prefixed, destinationOffset = 1)
        val dataWords = wordsLe4Even(prefixed)

        val totalCount = CS64_COEFFS.size + dataWords.size
        val terms = UIntArray(totalCount)
        val offsets = UIntArray(totalCount)

        for (i in CS64_COEFFS.indices) {
            terms[i] = CS64_COEFFS[i] * (if (i % 2 == 0) factor0 else factor1)
            offsets[i] = CS64_OFFSETS[i]
        }

        for (index in dataWords.indices) {
            val word = dataWords[index]
            var term = word * (if (index % 2 == 0) keyA else keyB)
            var offset = word.rotateLeft(16) * (if (index % 2 == 0) 0xEF0569FBu else 0xC31713DBu)
            if (index == 0) {
                term += CS64_ADJUSTMENT0 * factor0
                offset += CS64_ADJUSTMENT1
            }
            val pos = CS64_COEFFS.size + index
            terms[pos] = term
            offsets[pos] = offset
        }

        var swapAcc = 0u
        var swapLast = 0u
        var state = 0u
        var acc = 0u
        var index = 0
        while (index < totalCount) {
            val x = terms[index]
            val y = terms[index + 1]
            var t = (offsets[index] + x).rotateLeft(16)
            var q = t * 0x76F50F34u
            swapAcc += q.rotateLeft(16) * 0xC3EFEA97u + q
            t = (offsets[index + 1] + y).rotateLeft(16)
            q = t * 0x1881CE3Cu
            swapLast = q.rotateLeft(16) * 0x35BD1EC9u + q
            swapAcc += swapLast

            state = state * keyA + x
            state = state.rotateLeft(16) * 0xCF98B111u
            state = state.rotateLeft(16) * 0x87085B9Fu
            state = state.rotateLeft(16) * 0x12CEB96Du
            state = state.rotateLeft(16) * 0x257E1D83u
            acc += state

            t = state * keyB + y
            t = t.rotateLeft(16) * 0xA27416F5u
            t = t.rotateLeft(16) * 0xD38396FFu
            state = (t.rotateLeft(16) * 0x7C932B89u).rotateLeft(16) * 0xBFA49F69u
            acc += state

            index += 2
        }
        return (swapLast xor state) to (swapAcc xor acc)
    }

    private fun wordsLe4Even(data: ByteArray): UIntArray {
        if (data.isEmpty()) return UIntArray(0)
        val paddedLen = ((data.size + 3) / 4) * 4
        val wordCount = (paddedLen / 4).let { if (it % 2 == 1) it + 1 else it }
        val padded = ByteArray(wordCount * 4)
        data.copyInto(padded)
        return UIntArray(wordCount) { i -> readUInt32LE(padded, i * 4) }
    }

    private fun sigma0(v: UInt): UInt =
        v.rotateRight(7) xor v.rotateRight(18) xor (v shr 3)

    private fun sigma1(v: UInt): UInt =
        v.rotateRight(17) xor v.rotateRight(19) xor (v shr 10)

    private fun readUInt32BE(buf: ByteArray, offset: Int): UInt =
        ((buf[offset].toUInt() and 0xFFu) shl 24) or
            ((buf[offset + 1].toUInt() and 0xFFu) shl 16) or
            ((buf[offset + 2].toUInt() and 0xFFu) shl 8) or
            (buf[offset + 3].toUInt() and 0xFFu)

    private fun writeUInt32BE(buf: ByteArray, offset: Int, value: UInt) {
        buf[offset] = ((value shr 24) and 0xFFu).toByte()
        buf[offset + 1] = ((value shr 16) and 0xFFu).toByte()
        buf[offset + 2] = ((value shr 8) and 0xFFu).toByte()
        buf[offset + 3] = (value and 0xFFu).toByte()
    }

    private fun readUInt32LE(buf: ByteArray, offset: Int): UInt =
        (buf[offset].toUInt() and 0xFFu) or
            ((buf[offset + 1].toUInt() and 0xFFu) shl 8) or
            ((buf[offset + 2].toUInt() and 0xFFu) shl 16) or
            ((buf[offset + 3].toUInt() and 0xFFu) shl 24)

    private fun writeUInt32LE(buf: ByteArray, offset: Int, value: UInt) {
        buf[offset] = (value and 0xFFu).toByte()
        buf[offset + 1] = ((value shr 8) and 0xFFu).toByte()
        buf[offset + 2] = ((value shr 16) and 0xFFu).toByte()
        buf[offset + 3] = ((value shr 24) and 0xFFu).toByte()
    }

    private fun ByteArray.toHexUpper(): String = buildString(size * 2) {
        val hex = "0123456789ABCDEF"
        for (b in this@toHexUpper) {
            val v = b.toInt() and 0xFF
            append(hex[v ushr 4])
            append(hex[v and 0x0F])
        }
    }

    private fun ByteArray.toHexLower(): String = buildString(size * 2) {
        val hex = "0123456789abcdef"
        for (b in this@toHexLower) {
            val v = b.toInt() and 0xFF
            append(hex[v ushr 4])
            append(hex[v and 0x0F])
        }
    }

    private data class CivilUtc(
        val year: Int,
        val month: Int,
        val day: Int,
        val weekday: Int,
        val hour: Int,
        val minute: Int,
        val second: Int,
    )

    private fun epochSecondsToCivilUtc(epochSeconds: Long): CivilUtc {
        val days = floorDiv(epochSeconds, 86400L)
        val sod = (epochSeconds - days * 86400L).toInt()
        val hour = sod / 3600
        val minute = (sod % 3600) / 60
        val second = sod % 60
        // 1970-01-01 was Thursday (index 4).
        val weekday = (days + 4L).mod(7L).toInt()

        // Howard Hinnant civil-from-days algorithm.
        val z = days + 719468L
        val era = (if (z >= 0L) z else z - 146096L) / 146097L
        val doe = (z - era * 146097L).toInt()
        val yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365
        val y = yoe + era * 400L
        val doy = doe - (365 * yoe + yoe / 4 - yoe / 100)
        val mp = (5 * doy + 2) / 153
        val d = doy - (153 * mp + 2) / 5 + 1
        val m = mp + (if (mp < 10) 3 else -9)
        val year = (y + if (m <= 2) 1 else 0).toInt()
        return CivilUtc(year, m, d, weekday, hour, minute, second)
    }

    private fun civilUtcToEpochSeconds(
        year: Int,
        month: Int,
        day: Int,
        hour: Int,
        minute: Int,
        second: Int,
    ): Long {
        val y = year.toLong() - (if (month <= 2) 1L else 0L)
        val era = (if (y >= 0L) y else y - 399L) / 400L
        val yoe = (y - era * 400L).toInt()
        val m = month + (if (month > 2) -3 else 9)
        val doy = (153 * m + 2) / 5 + day - 1
        val doe = yoe * 365 + yoe / 4 - yoe / 100 + doy
        val days = era * 146097L + doe - 719468L
        return days * 86400L + hour * 3600L + minute * 60L + second
    }

    private fun floorDiv(a: Long, b: Long): Long {
        var q = a / b
        if ((a xor b) < 0L && q * b != a) q--
        return q
    }

    private fun monthNumber(name: String): Int? =
        MONTHS.indexOfFirst { it.equals(name, ignoreCase = true) }.takeIf { it >= 0 }?.plus(1)

    private fun parseHms(hms: String): IntArray? {
        val parts = hms.split(':')
        if (parts.size != 3) return null
        val h = parts[0].toIntOrNull() ?: return null
        val m = parts[1].toIntOrNull() ?: return null
        val s = parts[2].toIntOrNull() ?: return null
        if (h !in 0..23 || m !in 0..59 || s !in 0..60) return null
        return intArrayOf(h, m, s)
    }

    private fun twoDigits(v: Int): String = if (v < 10) "0$v" else v.toString()
}
