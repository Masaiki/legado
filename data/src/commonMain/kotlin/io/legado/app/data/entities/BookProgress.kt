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

}
