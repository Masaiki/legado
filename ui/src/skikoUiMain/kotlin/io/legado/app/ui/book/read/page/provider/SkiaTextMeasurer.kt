package io.legado.app.ui.book.read.page.provider

import io.legado.app.constant.DirUsage
import io.legado.app.ui.book.read.page.ReaderFontAlias
import io.legado.app.ui.book.read.page.ReaderFontDescription
import io.legado.app.ui.book.read.page.ReaderFontSource
import io.legado.app.ui.book.read.page.ReaderGlyphFallback
import io.legado.app.ui.book.read.page.provider.SkiaTextMeasurer.Companion.defaultReaderTypeface
import io.legado.app.ui.book.read.page.readerFontDescription
import io.legado.app.ui.withLocalDirAccess
import kotlinx.atomicfu.locks.SynchronizedObject
import kotlinx.atomicfu.locks.synchronized
import org.jetbrains.skia.BreakIterator
import org.jetbrains.skia.Font
import org.jetbrains.skia.FontMgr
import org.jetbrains.skia.FontSlant
import org.jetbrains.skia.FontStyle
import org.jetbrains.skia.FontWidth
import org.jetbrains.skia.TextLine
import org.jetbrains.skia.Typeface

/**
 * desktop / iOS / 鸿蒙 共用的 [TextMeasurer]: 走 Skia 真实字形度量, 取代等宽近似 [SimpleTextMeasurer]。
 *
 * 口径与 app 端 `AndroidTextMeasurer` (`TextPaint.getTextWidthsCompat`) 对齐: 逐字宽度 = 字形
 * advance + [letterSpacingPx] (仅 advance > 0 的 code unit), 按 UTF-16 code unit 写回、代理对
 * 低位补 0; [measureWidth] 复用同一套逐字计算求和, 保证与 [measureGlyphWidths] 自洽 (两端对齐
 * 的余量计算依赖此性质)。主字体缺字 (.notdef) 时按码点走 [FontMgr] 回退字体取
 * advance, 对应绘制侧 SkParagraph 的 defaultFallback。
 *
 * 平台差异只有默认字体别名表 [readerFontFamilies] 与回退匹配 locale [readerFallbackLocaleTags]。
 *
 * [weight]（100..900，由 [ReaderFontWeights] 从 `textBold` 映射而来）只作用于**默认字体**：
 * 自定义字体文件只包含一个字形，绘制侧 `Font(File)` + `FontWeight` 也合不出粗体，
 * 所以 [SkiaTextMeasurer.readerTypeface] 对文件路径刻意不看字重，保证度量与绘制同源。
 */
class SkiaTextMeasurer(
    override val textSizePx: Float,
    override val letterSpacingPx: Float = 0f,
    val fontDescription: ReaderFontDescription,
    typeface: Typeface? = readerTypeface(fontDescription),
) : TextMeasurer {

    val weight: Int get() = fontDescription.weight

    private val font = Font(typeface, textSizePx).apply {
        // 与 skiko 绘制侧 subpixelPositioning=true 对齐, 否则 advance 被 hinting 取整
        isSubpixel = true
    }

    private val primaryFamily: String? = typeface?.familyName

    /** 回退查表结果: 主字体与字号由实例固定。 */
    private val fallbackAdvances = HashMap<Int, Float>()
    private val fallbackFonts = HashMap<String, Font>()

    // JVM 上 atomicfu 的 SynchronizedObject 是 Any 的 typealias、synchronized 即 kotlin.synchronized
    private val fallbackLock = SynchronizedObject()

    /**
     * ICU 行断点迭代器 (`org.jetbrains.skia.BreakIterator` → skia `SkUnicode` →
     * `ubrk_open(UBRK_LINE)`, 与 SkParagraph 内部断行同一张表)。度量器一 worker 一实例,
     * 迭代器可直接复用 —— 实测每段新建比复用慢一倍 (2000 段 68ms → 31ms)。
     * 传 null 走系统默认 locale, 与绘制侧 SkParagraph 未设 locale 时一致。
     */
    private val lineBreaker: BreakIterator by lazy(LazyThreadSafetyMode.NONE) {
        BreakIterator.makeLineInstance(null)
    }

    /**
     * ICU 字素簇迭代器 (`ubrk_open(UBRK_CHARACTER)`, UAX#29 扩展字素簇)。与 [lineBreaker]
     * 同样一 worker 一实例复用。[collapseGraphemeClusters] 用它把多码位簇并成一列。
     */
    private val graphemeIterator: BreakIterator by lazy(LazyThreadSafetyMode.NONE) {
        BreakIterator.makeCharacterInstance(null)
    }

    /** 多码位字素簇 → 成形后整簇宽度 (不含字距)。键是簇原文, 字号与字体由实例固定。 */
    private val shapedClusterWidths = HashMap<String, Float>()

    override val descent: Float get() = font.metrics.descent

    override val ascent: Float get() = font.metrics.ascent

    override val leading: Float get() = font.metrics.leading

    override fun measureGlyphWidths(text: String, widths: FloatArray) {
        forEachGlyphWidth(text) { index, width -> if (index < widths.size) widths[index] = width }
        collapseGraphemeClusters(text, widths)
    }

    override fun measureWidth(text: String): Float {
        var sum = 0f
        forEachGlyphWidth(text) { _, width -> sum += width }
        return sum
    }

    override fun lineBreakOpportunities(text: String): IntArray {
        if (text.isEmpty()) return IntArray(0)
        val bi = lineBreaker
        bi.setText(text)
        // 上限 = 逐字都可断 (text.length + 1 个位置), 一次分配到位
        val out = IntArray(text.length + 1)
        var n = 0
        var p = bi.first()
        while (p != BreakIterator.DONE) {
            out[n++] = p
            p = bi.next()
        }
        return if (n == out.size) out else out.copyOf(n)
    }

    /**
     * 把多码位字素簇并成一列: 整簇成形宽度写回首位, 其余位置写 0。
     *
     * [forEachGlyphWidth] 逐**码位**取 advance, 不做成形, 于是 emoji 序列里每个码位各占一格:
     * 肤色修饰符 / 区域指示符 / VS16 / 键帽 U+20E3 的 advance 都是正数, 按
     * [measureTextSplit] 的「0 宽并入前簇」约定就各自成列、各自绘制 (家庭 emoji 被拆成四个人,
     * 肤色修饰符单独画成一块色板)。安卓 `getTextWidthsCompat` 走 Minikin 成形, 整簇宽记在首位、
     * 其余补 0, 这里对齐同一口径。零宽的组合记号本来就按 0 宽并簇, 不受影响。
     *
     * 跳过条件: 串内每个字符都 [isStandaloneChar] 时不可能出现多码位簇, 不进 ICU ——
     * 中文正文几乎全部落在这里, 只有夹了 emoji / 组合记号等的行才走迭代。
     */
    private fun collapseGraphemeClusters(text: String, widths: FloatArray) {
        if (text.length < 2 || widths.size < text.length) return
        if (text.all(::isStandaloneChar)) return
        val bi = graphemeIterator
        bi.setText(text)
        var start = bi.first()
        var end = bi.next()
        while (end != BreakIterator.DONE) {
            if (end - start > 1 && codePointCount(text, start, end) > 1) {
                val shaped = shapedClusterWidth(text.substring(start, end))
                // 取不到成形宽 (shaper 失败 / 整簇不可见) 就保留逐码位结果, 不做并簇
                if (shaped > 0f) {
                    widths[start] = shaped + letterSpacingPx
                    for (i in start + 1 until end) widths[i] = 0f
                }
            }
            start = end
            end = bi.next()
        }
    }

    /** 整簇成形宽度 (skia shaper, 自带字体回退), 按簇原文缓存 —— 同一串 emoji 往往反复出现。 */
    private fun shapedClusterWidth(cluster: String): Float = synchronized(fallbackLock) {
        shapedClusterWidths.getOrPut(cluster) {
            runCatching {
                val line = TextLine.make(cluster, font)
                try {
                    line.width
                } finally {
                    line.close()
                }
            }.getOrDefault(0f)
        }
    }

    /** 按 UTF-16 code unit 回调每位宽度 (代理对低位回调 0), 保证两个 measure 同源同口径。 */
    private inline fun forEachGlyphWidth(text: String, emit: (index: Int, width: Float) -> Unit) {
        if (text.isEmpty()) return
        val glyphs = font.getStringGlyphs(text)
        val advances = font.getWidths(glyphs)
        var codePointIndex = 0
        var i = 0
        while (i < text.length) {
            val c = text[i]
            val isPair = c.isHighSurrogate() && i + 1 < text.length && text[i + 1].isLowSurrogate()
            var advance = advances.getOrElse(codePointIndex) { 0f }
            if (glyphs.getOrElse(codePointIndex) { 0 }.toInt() == 0) {
                // 无 String.codePointAt (JVM 独有), 手工拼代理对码点 (与 JVM codePointAt 同值)
                val codePoint = if (isPair) {
                    ((c.code - 0xD800) shl 10) + text[i + 1].code - 0xDC00 + 0x10000
                } else {
                    c.code
                }
                val fallback = fallbackAdvance(codePoint)
                if (fallback > 0f) advance = fallback
            }
            emit(i, if (advance > 0f) advance + letterSpacingPx else 0f)
            if (isPair) {
                emit(i + 1, 0f)
                i += 2
            } else {
                i++
            }
            codePointIndex++
        }
    }

    /**
     * 主字体缺字时按码点取回退字体的 advance (对应 SkParagraph 绘制时的 defaultFallback)。
     * 取不到返回 0, 调用方保留 .notdef 宽度。
     */
    private fun fallbackAdvance(codePoint: Int): Float = synchronized(fallbackLock) {
        // 当前中性策略只有平台默认回退；枚举分支使新增策略时两管线必须显式处理。
        if (fontDescription.glyphFallback != ReaderGlyphFallback.PlatformDefault) return 0f
        // 键只要码点: 主字体与字号由实例固定
        fallbackAdvances.getOrPut(codePoint) {
            val typeface = runCatching {
                FontMgr.default.matchFamilyStyleCharacter(
                    primaryFamily, fontStyleOf(weight), readerFallbackLocaleTags, codePoint
                )
            }.getOrNull()
            if (typeface == null) {
                0f
            } else {
                val fallbackFont = fallbackFonts.getOrPut(typeface.familyName) {
                    Font(typeface, textSizePx).apply { isSubpixel = true }
                }
                val text = codePointToString(codePoint)
                fallbackFont.getWidths(fallbackFont.getStringGlyphs(text)).firstOrNull() ?: 0f
            }
        }
    }

    companion object {

        /**
     * 字符必然自成一个字素簇, 且不会与后一字符并簇 (UAX#29 里既不是 Extend/SpacingMark/ZWJ,
     * 也不是 Prepend、谚文字母、区域指示符或代理对)。后一字符若是组合记号, 由它自己判为非独立。
     * 只收常见区段, 收得窄不影响正确性 (区段外一律走迭代)。
     */
    private fun isStandaloneChar(c: Char): Boolean {
        val code = c.code
        return code < 0x0300 || // ASCII / 拉丁-1 (组合记号从 U+0300 起)
            code in 0x2010..0x2027 || code in 0x2030..0x205E || // 常用标点 (不含 ZWJ 等格式字符)
            code in 0x3000..0x3029 || code in 0x3030..0x303F || // CJK 符号标点 (不含 U+302A..302F 声调记号)
            code in 0x3041..0x3096 || code in 0x309B..0x30FF || // 假名 (不含 U+3099/309A 浊点组合符)
            code in 0x3400..0x4DBF || code in 0x4E00..0x9FFF || // CJK 统一表意 (含扩展 A)
            code in 0xAC00..0xD7A3 || // 谚文音节
            code in 0xFF01..0xFF9D // 全角 ASCII / 半角片假名 (不含 U+FF9E/FF9F 浊点)
    }

    /** `[start, end)` 内的码位数 (无 String.codePointCount, 手工数代理对)。 */
        private fun codePointCount(text: String, start: Int, end: Int): Int {
            var n = 0
            var i = start
            while (i < end) {
                i += if (text[i].isHighSurrogate() && i + 1 < end && text[i + 1].isLowSurrogate()) 2 else 1
                n++
            }
            return n
        }

        /** 码点 → String (无 StringBuilder.appendCodePoint, 手工 UTF-16 编码)。 */
        private fun codePointToString(codePoint: Int): String = when {
            codePoint in 0x10000..0x10FFFF -> {
                val v = codePoint - 0x10000
                charArrayOf(
                    (0xD800 + (v shr 10)).toChar(),
                    (0xDC00 + (v and 0x3FF)).toChar(),
                ).concatToString()
            }

            else -> codePoint.toChar().toString()
        }

        /**
         * 100..900 字重 → skia [FontStyle]。单参 `FontStyle(Int)` 在 skiko 里是 internal,
         * 公开构造为 (weight, width, slant); 阅读正文只调字重, 宽度与倾斜取常规。
         */
        private fun fontStyleOf(weight: Int): FontStyle =
            FontStyle(weight, FontWidth.NORMAL, FontSlant.UPRIGHT)

        /**
         * 与 Compose `FontFamily.Default` 同源的默认字形: CMP skiko 把 Default 映射到平台字体别名表,
         * 这里按同一份表 ([readerFontFamilies]) 向 [FontMgr.default] 取; 取不到给 null (Skia 默认字形)。
         * 字重走 [FontStyle], 与绘制侧 `TextStyle.fontWeight` 取同一个面。
         */
        private fun defaultReaderTypeface(description: ReaderFontDescription): Typeface? =
            when (description.defaultAlias) {
                ReaderFontAlias.SansSerif -> runCatching {
                    FontMgr.default.matchFamiliesStyle(
                        readerFontFamilies,
                        fontStyleOf(description.weight),
                    )
                }.getOrNull()
            }

        /**
         * 用户自定义正文字体 (`ReadBookConfig.textFont`) → Typeface: 走 `makeFromFile`, 与绘制侧
         * Compose `Font(File)` 读同一个文件; 空路径 / 加载失败回落 [defaultReaderTypeface]。
         *
         * 字体文件可能是用户在应用容器外选定的字体目录里的文件, 读盘包在平台授权内
         * (用途 [DirUsage.Font]); 授权失效/读不到时回落默认字形, 不弹任何界面。
         *
         * 已加载的字形按 [ReaderFontSource] 登记的文件标识复用: 排版重建 (首排 / 视口重排 /
         * 段评补排) 不再重复取授权与整文件读盘, 换字体文件或文件内容变化才重新加载。
         *
         * 文件路径分支**不应用 [weight]**：skiko 无 `Typeface.makeFromTypeface(base, style)`，
         * 且绘制侧单 Font 注册下 `FontWeight` 本来也不生效，忽略字重才是与绘制一致的行为。
         */
        fun readerTypeface(description: ReaderFontDescription): Typeface? {
            val path = description.customPath
            if (path == null) return defaultReaderTypeface(description)
            val typeface = ReaderFontSource.typefaceFor(path) {
                withLocalDirAccess(path, DirUsage.Font) { FontMgr.default.makeFromFile(path, 0) }
            }
            return typeface ?: defaultReaderTypeface(description)
        }
    }
}

/** 平台系统字体别名表 (与各端 Compose `FontFamily.Default` 的映射同源)。 */
internal expect val readerFontFamilies: Array<String?>

/** 缺字回退匹配用的 BCP47 标签 (desktop = 系统 locale, iOS / 鸿蒙 = 中文正文固定表)。 */
internal expect val readerFallbackLocaleTags: Array<String>

/** 注册真实字形度量器 (三端 provider 注册入口; 未注册回退 SimpleTextMeasurer 等宽近似)。 */
fun registerSkiaTextMeasurer() {
    TextMeasurerProviders.register { textSizePx, letterSpacingPx, fontPath, weight ->
        val description = readerFontDescription(fontPath, weight)
        SkiaTextMeasurer(
            textSizePx = textSizePx,
            letterSpacingPx = letterSpacingPx,
            fontDescription = description,
            typeface = SkiaTextMeasurer.readerTypeface(description),
        )
    }
}
