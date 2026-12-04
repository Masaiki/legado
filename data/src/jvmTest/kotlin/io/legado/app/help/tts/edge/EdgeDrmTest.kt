package io.legado.app.help.tts.edge

import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.http.headersOf
import kotlinx.coroutines.runBlocking
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class EdgeDrmTest {

    @Test
    fun secMsGecV2MatchesEdgeTts731Vectors() {
        // Vectors generated directly from Python `edge-tts==7.3.1` `edge_tts.drm.generate_sec_ms_gec_v2`.
        val vectors = listOf(
            0.0 to "52BC7A17B50DFEC9-28C4394775C8751CD2F6859C030C06DB1489ACAB3B3A7651831FC26895177ED6",
            1700000000.0 to "2CD23A2CA0B2595A-F3C846C370E05F9CC83ACC5F995C5F5D87A4D0F14CE8936A0F902E64099E38A2",
            1732752000.0 to "3F714C6F66440D1C-E7C59FC9475AACD93D3841E2F0037A9B0B5E991D9EF79A24698CE3103FC58ABE",
            1732752299.9 to "3F714C6F66440D1C-E7C59FC9475AACD93D3841E2F0037A9B0B5E991D9EF79A24698CE3103FC58ABE",
            1732752300.0 to "63989EB2A0D77833-C3329373FE9698C084FD76BDB2EBABBF2FCA22C082E2BCD714C23EEBFFC23E7C",
            1764288000.0 to "FAC107F2618F771E-E03F57CB5BAC61AA03F0A9AF94C8C23FDD7CF9689A5FCC0DE4A3FDED4E749B93",
        )
        for ((ts, expected) in vectors) {
            assertEquals(expected, EdgeDrm.generateSecMsGecV2(ts), "Mismatch for ts=$ts")
        }
    }

    @Test
    fun muidAndConnectIdFormats() {
        val muid = EdgeDrm.generateMuid()
        assertEquals(32, muid.length)
        assertTrue(muid.all { it in '0'..'9' || it in 'A'..'F' })

        val cid = EdgeDrm.generateConnectId()
        assertEquals(32, cid.length)
        assertTrue(cid.all { it in '0'..'9' || it in 'a'..'f' })
    }

    @Test
    fun formatAndParseUtcDates() {
        assertEquals(
            "Fri Nov 27 2026 17:20:00 GMT+0000 (Coordinated Universal Time)",
            EdgeDrm.formatJsUtcTimestamp(1795800000L),
        )
        assertEquals(1795800000.0, EdgeDrm.parseRfc2616DateEpochSeconds("Thu, 27 Nov 2026 17:20:00 GMT"))
        assertEquals(1795800000.0, EdgeDrm.parseRfc2616DateEpochSeconds("Thursday, 27-Nov-26 17:20:00 GMT"))
        assertEquals(1795800000.0, EdgeDrm.parseRfc2616DateEpochSeconds("Thu Nov 27 17:20:00 2026"))
        assertNull(EdgeDrm.parseRfc2616DateEpochSeconds("not-a-date"))
    }

    @Test
    fun voiceCatalogRetries403WithServerClock() = runBlocking {
        val now = 1700000000.0
        val server = 1732752000.0
        val signatures = mutableListOf<String>()
        val http = HttpClient(MockEngine { request ->
            signatures += assertNotNull(request.url.parameters["Sec-MS-GEC"])
            assertEquals("2-${EdgeProtocol.EDGE_VERSION}", request.url.parameters["Sec-MS-GEC-Version"])
            if (signatures.size == 1) {
                respond("", HttpStatusCode.Forbidden, headersOf(HttpHeaders.Date, "Thu, 28 Nov 2024 00:00:00 GMT"))
            } else {
                respond(VOICE_RESPONSE)
            }
        })
        try {
            val voices = EdgeTtsClient(http) { now }.voices()
            assertEquals(listOf(EdgeDrm.generateSecMsGecV2(now), EdgeDrm.generateSecMsGecV2(server)), signatures)
            assertEquals("zh-CN-XiaoxiaoNeural", voices.first().shortName)
        } finally {
            http.close()
        }
    }
}
