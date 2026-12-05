package io.legado.app.api.controller

import io.legado.app.data.entities.Book
import io.legado.app.help.JsExtensionsPlatform
import io.legado.app.help.book.BookContent
import io.legado.app.utils.toJsonElement
import kotlinx.serialization.Serializable
import kotlin.concurrent.Volatile

@Serializable
data class BookOffsetParagraph(
    val index: Int,
    val text: String,
    val nativeStart: Int,
    val nativeEnd: Int,
    val exact: Boolean,
)

object BookOffsetMap {
    data class Layout(
        val bodyOffset: Int,
        val paragraphs: List<BookOffsetParagraph>,
        val settings: List<String>,
    )

    fun interface Provider {
        suspend fun layout(book: Book, displayTitle: String, body: BookContent, webContent: String): Layout?
    }

    @Volatile
    private var provider: Provider? = null

    fun register(provider: Provider?) {
        this.provider = provider
    }

    internal suspend fun response(
        book: Book,
        chapterUrl: String,
        displayTitle: String,
        body: BookContent,
        webContent: String,
    ): Map<String, Any> {
        val layout = provider?.layout(book, displayTitle, body, webContent)
        val bodyOffset = layout?.bodyOffset ?: (displayTitle.length + 1)
        val revisionKey = listOf(
            "offsetMap-v1", book.bookUrl, chapterUrl, webContent, body.toString(),
            displayTitle, bodyOffset, layout?.settings, layout?.paragraphs,
        )
        val revision = JsExtensionsPlatform.sha256Hex(
            revisionKey.toJsonElement().toString().encodeToByteArray()
        ).take(16)
        return mapOf(
            "offsetVersion" to 1,
            "content" to webContent,
            "displayTitle" to displayTitle,
            "bodyOffset" to bodyOffset,
            "revision" to revision,
            "exact" to (layout != null),
            "paragraphs" to (layout?.paragraphs ?: approximate(webContent, bodyOffset)),
        )
    }

    private fun approximate(webContent: String, bodyOffset: Int): List<BookOffsetParagraph> {
        val image = Regex("""<img[^>]*src=['"]([^'"]*(?:['"][^>]+\})?)['"][^>]*>""")
        var next = bodyOffset
        return webContent.split(Regex("\n+")).mapIndexed { index, segment ->
            val text = segment.replace(image, " ")
            val start = next
            next += text.length + 1
            BookOffsetParagraph(index, text, start, start + text.length, false)
        }
    }
}
