package io.legado.app.ui.book.read.page.provider

import io.legado.app.constant.AppPattern
import io.legado.app.help.book.JvmLocalBookLocator
import io.legado.app.help.book.LocalBookLocators
import io.legado.app.model.fileBook.EpubFile
import io.legado.app.model.fileBook.FileBookAccessor
import io.legado.app.model.fileBook.FileBookProviders
import io.legado.app.model.fileBook.TextFile
import io.legado.app.data.entities.Book
import io.legado.app.data.entities.BookChapter
import io.legado.app.data.entities.ReplaceRule
import io.legado.app.help.book.ContentProcessorShared
import io.legado.app.help.book.DefaultContentProcessorDeps
import io.legado.app.service.ReadAloudPlanBuilder
import io.legado.app.ui.book.read.page.entities.TextChapterShared
import io.legado.app.ui.book.read.page.entities.column.ImageColumn
import io.legado.app.ui.book.read.page.entities.getNeedReadAloud
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.lang.reflect.Proxy
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream

class WebReadAloudOffsetTest {

    @Serializable
    private data class TitleReplace(val pattern: String, val replacement: String)

    @Serializable
    private data class Fixture(
        val title: String,
        val titleReplace: TitleReplace,
        val rawContent: String,
        val paragraphIndent: String,
        val displayTitle: String,
        val webContent: String,
        val webParagraphStarts: List<Int>,
        val webLegacyProgress: List<Int>,
        val nativeText: String,
        val nativeBodyLineStarts: List<Int>,
        val nativeBodyLineParagraphNumbers: List<Int>,
        val nativeReadAloudStarts: List<Int>,
    )

    private val fixture = checkNotNull(javaClass.getResourceAsStream("/web-read-aloud-offset.json"))
        .bufferedReader().use { Json.decodeFromString<Fixture>(it.readText()) }
    private val book = Book(name = "M0 offset fixture").apply { config.useReplaceRule = true }
    private val chapter = BookChapter(title = fixture.title)
    // Model converter mode 0 without registering a global AppConfig. Supply the scoped rule
    // at the same display-title seam used by the native reader.
    private val body = ContentProcessorShared(book.name, book.origin, DefaultContentProcessorDeps())
        .getContent(book, chapter, fixture.rawContent, includeTitle = false, chineseConvert = false)
    private val displayTitle = chapter.getDisplayTitle(
        listOf(
            ReplaceRule(
                pattern = fixture.titleReplace.pattern,
                replacement = fixture.titleReplace.replacement,
                isRegex = false,
            )
        ),
        useReplace = book.getUseReplaceRule(),
        chineseConvert = false,
    )

    private suspend fun layout(
        titleMode: Int = 0,
        indent: String = fixture.paragraphIndent,
        imageStyle: String? = null,
    ): TextChapterShared {
        val pages = SimpleChapterLayout(
            measurer = FixedWidthMeasurer(),
            visibleWidth = 100,
            visibleHeight = 30,
            paddingLeft = 0,
            paddingTop = 0,
            textHeight = 10f,
            descent = 2f,
            lineSpacingExtra = 1f,
            paragraphSpacing = 0,
            titleTopSpacing = 0,
            titleBottomSpacing = 0,
            paragraphIndent = indent,
            indentCharWidth = 10f,
            titleMode = titleMode,
            textFullJustify = false,
        ).layout(
            displayTitle = displayTitle,
            contents = body.textList,
            chapterIndex = 0,
            chapterSize = 1,
            parsedParagraphs = ChapterContentParserShared.parse(body),
            imageResolver = object : ImageResolver {
                override suspend fun getImageSize(src: String) = ImageSize(20, 10)
            },
            imageStyle = imageStyle,
        )
        return TextChapterShared(chapterIndex = 0, pages = pages).also { chapter ->
            pages.forEach { it.textChapter = chapter }
        }
    }

    @Test
    fun webStartsOnlyAgreeByTitleShiftWherePrefixesAlign() = runBlocking {
        assertTrue(body.sameTitleRemoved)
        assertEquals(fixture.webContent, body.toString())
        assertEquals(fixture.displayTitle, displayTitle)

        // BookChapter.vue splits first. ChapterContent.vue counts UTF-16 units after
        // replacing matching image tags with one space, then publishes the inclusive threshold.
        val imgPattern = Regex("""<img[^>]*src=['"]([^'"]*(?:['"][^>]+\})?)['"][^>]*>""")
        var nextStart = 0
        val starts = mutableListOf<Int>()
        val legacyProgress = body.toString().split(Regex("\n+")).map { paragraph ->
            starts.add(nextStart)
            val end = nextStart + paragraph.replace(imgPattern, " ").length
            nextStart = end + 1
            end
        }
        assertEquals(fixture.webParagraphStarts, starts)
        assertEquals(fixture.webLegacyProgress, legacyProgress)

        val native = layout()
        val lines = native.pages.flatMap { it.lines }
        val bodyStarts = lines.filterNot { it.isTitle }.distinctBy { it.paragraphNum }
        assertEquals(fixture.nativeBodyLineParagraphNumbers, bodyStarts.map { it.paragraphNum })
        assertEquals(fixture.nativeBodyLineStarts, bodyStarts.map { it.chapterPosition })
        assertEquals(fixture.nativeText, native.getNeedReadAloud(0, false, 0))
        assertTrue(native.pages.count { page -> page.lines.any { it.paragraphNum == 6 } } > 1)
        assertTrue(bodyStarts[0].columns.any { it is ImageColumn && it.src == "inline.jpg" })
        assertEquals("block.jpg", (bodyStarts[3].columns.single() as ImageColumn).src)

        val titlePrefix = displayTitle.length + 1
        // Align the six Web paragraphs with their first native lines. The last Web paragraph
        // also contains a second native paragraph following <br>.
        assertEquals(
            listOf(0, 0, 1, 1, 0, 0),
            starts.indices.map { bodyStarts[it].chapterPosition - starts[it] - titlePrefix },
        )
        assertEquals(2, "😀".length)
        assertEquals(9, legacyProgress.first())
    }

    @Test
    fun readAloudKeepsPunctuationAndMergesBlockImageWithFollowingText() = runBlocking {
        val native = layout()
        val builder = ReadAloudPlanBuilder()
        builder.buildPlan(native.getNeedReadAloud(0, false, 0), 0, false)
        assertEquals(fixture.nativeReadAloudStarts, builder.snapshot.paragraphOffsets.toList())
        val paragraphs = builder.snapshot.paragraphs
        assertTrue(paragraphs[2].matches(AppPattern.notReadAloudRegex))
        assertTrue(paragraphs[3].matches(AppPattern.notReadAloudRegex))
        assertTrue(paragraphs[4].startsWith(" " + fixture.paragraphIndent + "甲"))
        assertFalse(paragraphs[4].matches(AppPattern.notReadAloudRegex))

        builder.buildPlan(native.getNeedReadAloud(0, true, 0), 0, false)
        val byPage = builder.snapshot
        assertTrue(byPage.paragraphs.size > paragraphs.size)
        assertTrue(byPage.paragraphOffsets.last() > fixture.nativeReadAloudStarts.last())
    }

    @Test
    fun titleModeIndentAndTextImageStyleChangeNativeCoordinatesIndependently() = runBlocking {
        assertEquals(fixture.nativeText, layout(titleMode = 1).getNeedReadAloud(0, false, 0))

        val hidden = layout(titleMode = 2)
        assertEquals(0, hidden.pages.first().lines.first().chapterPosition)
        assertEquals(
            fixture.nativeText.substringAfter('\n'),
            hidden.getNeedReadAloud(0, false, 0),
        )

        val noIndent = layout(indent = "")
        val noIndentBody = noIndent.pages.flatMap { it.lines }.filterNot { it.isTitle }
        assertEquals(15, noIndentBody.first { it.paragraphNum == 3 }.chapterPosition)
        assertEquals(17, noIndentBody.first { it.paragraphNum == 4 }.chapterPosition)

        val textImages = layout(imageStyle = Book.imgStyleText)
        val textImageLines = textImages.pages.flatMap { it.lines }
        val imageLine = textImageLines.first { it.paragraphNum == 5 }
        assertFalse(imageLine.isImage)
        assertEquals(fixture.paragraphIndent + ChapterContentParserShared.srcReplaceChar, imageLine.text)
        assertEquals(29, textImageLines.first { it.paragraphNum == 6 }.chapterPosition)
    }
    @Test
    fun offsetResponseMatchesNativeStartsForCachedOnlineBody() = runBlocking {
        val cached = book.copy(origin = "https://example.test")
        val result = checkNotNull(layoutBookOffsetMap(
            cached, displayTitle, body, fixture.webContent, 0, fixture.paragraphIndent,
        ))
        assertEquals(7, result.bodyOffset)
        assertEquals(fixture.nativeBodyLineStarts.take(6), result.paragraphs.map { it.nativeStart })
        assertEquals(listOf(16, 19, 24, 26, 88, 100), result.paragraphs.map { it.nativeEnd })
        assertEquals("　　尾&End\n　　末", result.paragraphs.last().text)
        result.paragraphs.forEach { segment ->
            assertTrue(segment.exact)
            assertEquals(fixture.nativeText.substring(segment.nativeStart, segment.nativeEnd), segment.text)
        }
    }

    @Test
    fun txtByteSliceProducesTheSameNativeOffsets() = runBlocking {
        val file = File.createTempFile("web-offset-fixture", ".txt")
        file.writeText(fixture.rawContent)
        val previous = runCatching { FileBookProviders.get() }.getOrNull()
        FileBookProviders.register(Proxy.newProxyInstance(
            FileBookAccessor::class.java.classLoader,
            arrayOf(FileBookAccessor::class.java),
        ) { _, method, _ ->
            when (method.name.substringBefore('-')) {
                "getBookInputStream" -> file.inputStream()
                else -> error("Unexpected file call: ${method.name}")
            }
        } as FileBookAccessor)
        try {
            val local = book.copy(bookUrl = file.absolutePath, originName = file.name, charset = "UTF-8")
            val localChapter = chapter.copy(start = 0, end = file.length())
            val raw = TextFile(local).getContent(localChapter)
            val localBody = ContentProcessorShared(local.name, local.origin, DefaultContentProcessorDeps())
                .getContent(local, localChapter, raw, includeTitle = false, chineseConvert = false)
            assertEquals(fixture.webContent, localBody.toString())
            val result = checkNotNull(layoutBookOffsetMap(
                local, displayTitle, localBody, localBody.toString(), 0, fixture.paragraphIndent,
            ))
            assertEquals(fixture.nativeBodyLineStarts.take(6), result.paragraphs.map { it.nativeStart })
        } finally {
            FileBookProviders::class.java.getDeclaredField("impl").apply {
                isAccessible = true
                set(null, previous)
            }
            file.delete()
        }
    }

    @Test
    fun epubXhtmlExtractionNormalizesTextBeforeOffsetMapping() = runBlocking {
        val file = File.createTempFile("web-offset-fixture", ".epub")
        val resources = mapOf(
            "META-INF/container.xml" to """
                <container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0">
                  <rootfiles><rootfile full-path="book.opf" media-type="application/oebps-package+xml"/></rootfiles>
                </container>
            """.trimIndent(),
            "book.opf" to """
                <package xmlns="http://www.idpf.org/2007/opf" version="2.0" unique-identifier="id">
                  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
                    <dc:identifier id="id">fixture</dc:identifier><dc:title>测试</dc:title>
                  </metadata>
                  <manifest><item id="chapter" href="chapter.xhtml" media-type="application/xhtml+xml"/></manifest>
                  <spine><itemref idref="chapter"/></spine>
                </package>
            """.trimIndent(),
            "chapter.xhtml" to """
                <html xmlns="http://www.w3.org/1999/xhtml"><body>
                  <p>甲 A😀<img src="inline.jpg"/>乙</p><p>　</p><p>？！</p>
                  <p>尾&amp;End<br/>末</p>
                </body></html>
            """.trimIndent(),
        )
        ZipOutputStream(file.outputStream()).use { zip ->
            resources.forEach { (path, content) ->
                zip.putNextEntry(ZipEntry(path))
                zip.write(content.encodeToByteArray())
                zip.closeEntry()
            }
        }
        val previous = runCatching { LocalBookLocators.get() }.getOrNull()
        LocalBookLocators.register(JvmLocalBookLocator())
        val previousFiles = runCatching { FileBookProviders.get() }.getOrNull()
        // EpubFile 单本缓存按文件修改时间判断是否被替换
        FileBookProviders.register(Proxy.newProxyInstance(
            FileBookAccessor::class.java.classLoader,
            arrayOf(FileBookAccessor::class.java),
        ) { _, method, _ ->
            when (method.name.substringBefore('-')) {
                "getLastModified" -> file.lastModified() // Result<Long> is unboxed on the JVM interface.
                else -> error("Unexpected file call: ${method.name}")
            }
        } as FileBookAccessor)
        try {
            val local = book.copy(bookUrl = file.absolutePath, originName = file.name, coverUrl = file.absolutePath)
            local.config.imageStyle = Book.imgStyleText
            val localChapter = chapter.copy(url = "chapter.xhtml")
            val raw = checkNotNull(EpubFile.getContent(local, localChapter))
            val localBody = ContentProcessorShared(local.name, local.origin, DefaultContentProcessorDeps())
                .getContent(local, localChapter, raw, includeTitle = false, chineseConvert = false)
            val result = checkNotNull(layoutBookOffsetMap(
                local, displayTitle, localBody, localBody.toString(), 0, fixture.paragraphIndent,
            ))
            assertEquals(listOf(7, 17, 22, 30), result.paragraphs.map { it.nativeStart })
            assertEquals(listOf("　　甲 A😀▩乙", "　　？！", "　　尾&End", "　　末"), result.paragraphs.map { it.text })
        } finally {
            EpubFile.clear()
            LocalBookLocators::class.java.getDeclaredField("impl").apply {
                isAccessible = true
                set(null, previous)
            }
            FileBookProviders::class.java.getDeclaredField("impl").apply {
                isAccessible = true
                set(null, previousFiles)
            }
            file.delete()
        }
    }

}
