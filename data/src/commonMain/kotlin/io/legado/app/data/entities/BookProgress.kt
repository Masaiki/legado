package io.legado.app.data.entities

import kotlinx.serialization.Serializable
import kotlin.math.abs

@Serializable
data class BookProgress(
    val name: String,
    val author: String,
    val durChapterIndex: Int,
    val durChapterPos: Int,
    val durChapterTime: Long,
    val durChapterTitle: String?
) {

    constructor(book: Book) : this(
        name = book.name,
        author = book.author,
        durChapterIndex = book.durChapterIndex,
        durChapterPos = book.durChapterPos,
        durChapterTime = book.durChapterTime,
        durChapterTitle = book.durChapterTitle
    )

    /** 章末停留以负数编码，比较阅读位置时按实际偏移处理。 */
    fun compareReadingPosition(other: BookProgress): Int = compareValuesBy(
        this, other, BookProgress::durChapterIndex, { abs(it.durChapterPos.toLong()) }
    )

    fun sameReadingPosition(other: BookProgress): Boolean = compareReadingPosition(other) == 0

    fun isNewerReadingProgressThan(other: BookProgress): Boolean =
        durChapterTime > other.durChapterTime && !sameReadingPosition(other)

    /** 文字和漫画的负数表示章末，按本机排版或图片数定位到末尾。 */
    fun chapterPositionForReading(): Int =
        if (durChapterPos < 0) Int.MAX_VALUE else durChapterPos

    fun belongsTo(book: Book): Boolean = name == book.name && author == book.author

    /** 原地保存保留变更时间，章末标记本身不算移动。 */
    fun timeAfterMove(index: Int, pos: Int, now: Long): Long =
        if (sameReadingPosition(copy(durChapterIndex = index, durChapterPos = pos))) durChapterTime
        else maxOf(now, durChapterTime.coerceAtMost(Long.MAX_VALUE - 1) + 1)

    /** 明确保留本机时，即使设备时钟落后，也足以确认当前这条云进度。 */
    fun timeAfterKeepingLocal(cloud: BookProgress, now: Long): Long =
        maxOf(now, maxOf(durChapterTime, cloud.durChapterTime).coerceAtMost(Long.MAX_VALUE - 1) + 1)
}
