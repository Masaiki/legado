package io.legado.app.ui.book.read.page.provider

import io.legado.app.api.controller.BookOffsetMap
import io.legado.app.api.controller.BookOffsetParagraph
import io.legado.app.data.entities.Book
import io.legado.app.help.book.BookContent
import io.legado.app.help.book.isAudio
import io.legado.app.help.book.isImage
import io.legado.app.help.book.isVideo
import io.legado.app.help.config.ReadBookConfigProviders
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

fun registerNativeBookOffsetMap() {
    BookOffsetMap.register { book, title, body, webContent ->
        val config = ReadBookConfigProviders.getOrNull()
        withContext(Dispatchers.Default) {
            layoutBookOffsetMap(book, title, body, webContent, config?.titleMode ?: 0, config?.paragraphIndent ?: "　　")
        }
    }
}

internal suspend fun layoutBookOffsetMap(
    book: Book,
    title: String,
    body: BookContent,
    webContent: String,
    titleMode: Int,
    paragraphIndent: String,
): BookOffsetMap.Layout? {
    if (book.isImage || book.isAudio || book.isVideo) return null
    val rawContent = body.toString()
    val separators = Regex("\n+")
    val webSegments = rawContent.split(separators)
    if (webSegments.size != webContent.split(separators).size) return null
    val parsed = ChapterContentParserShared.parse(body)
    val bySegment = ChapterContentParserShared.parse(body.copy(textList = webSegments))
    val separatorText = separators.findAll(rawContent).map { it.value }.toList()
    // A tag or entity can straddle a Web split. Publish only when the per-segment parse
    // reconstructs the actual chapter parse and its image sequence.
    val parsedText = buildString {
        bySegment.forEachIndexed { index, segment ->
            append(segment.text)
            separatorText.getOrNull(index)?.let { append(it) }
        }
    }
    if (parsedText != parsed.joinToString("\n") { it.text } ||
        bySegment.flatMap { it.images } != parsed.flatMap { it.images } ||
        parsed.size != 1
    ) return null

    val measurer = SimpleTextMeasurer(textSizePx = 10f, letterSpacingPx = 0f, descent = 2f)
    val imageStyle = book.config.imageStyle
    val pages = SimpleChapterLayout(
        measurer = measurer,
        visibleWidth = 800,
        visibleHeight = 800,
        paddingLeft = 0,
        paddingTop = 0,
        textHeight = 10f,
        descent = 2f,
        lineSpacingExtra = 1f,
        paragraphSpacing = 0,
        titleTopSpacing = 0,
        titleBottomSpacing = 0,
        paragraphIndent = paragraphIndent,
        indentCharWidth = paragraphIndent.takeIf { it.isNotEmpty() }?.let {
            measurer.measureWidth(it) / it.length
        } ?: 0f,
        titleMode = titleMode,
        textFullJustify = false,
    ).layout(
        displayTitle = title,
        contents = body.textList,
        chapterIndex = 0,
        chapterSize = 1,
        parsedParagraphs = parsed,
        imageStyle = imageStyle,
    )
    val nativeText = pages.joinToString("") { it.text }
    var pageStart = 0
    val linesByParagraph = pages.flatMap { page ->
        if (page.lines.any { it.chapterPosition != pageStart + it.pagePosition }) return null
        pageStart += page.text.length
        page.lines.filterNot { it.isTitle }
    }.groupBy { it.paragraphNum }

    var paragraph = 1
    val ranges = bySegment.mapIndexed { index, segment ->
        val count = segment.text.count { it == '\n' } + 1
        val lines = (paragraph until paragraph + count).flatMap { linesByParagraph[it].orEmpty() }
        paragraph += count + (separatorText.getOrNull(index)?.length ?: 1) - 1
        lines.firstOrNull()?.let { first ->
            first.chapterPosition until lines.last().let { it.chapterPosition + it.charSize }
        }
    }
    if (ranges.count { it != null } == 0 && linesByParagraph.isNotEmpty()) return null
    val bodyOffset = linesByParagraph.values.firstOrNull()?.first()?.chapterPosition ?: nativeText.length
    var nextStart = nativeText.length
    val paragraphs = ranges.indices.reversed().map { index ->
        val range = ranges[index]
        if (range == null) {
            BookOffsetParagraph(index, "", nextStart, nextStart, true)
        } else {
            val end = range.last + 1
            nextStart = range.first
            BookOffsetParagraph(index, nativeText.substring(nextStart, end), nextStart, end, true)
        }
    }.asReversed()
    return BookOffsetMap.Layout(bodyOffset, paragraphs, listOf(titleMode.toString(), paragraphIndent, imageStyle.orEmpty()))
}
