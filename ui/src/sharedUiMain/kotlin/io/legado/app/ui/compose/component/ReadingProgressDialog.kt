package io.legado.app.ui.compose.component

import androidx.compose.runtime.Composable
import io.legado.app.constant.ThreadSafeDateFormat
import io.legado.app.data.entities.BookChapter
import io.legado.app.data.entities.BookProgress
import legado.ui.generated.resources.Res
import legado.ui.generated.resources.reading_progress_chapter
import legado.ui.generated.resources.reading_progress_jump
import legado.ui.generated.resources.reading_progress_keep
import legado.ui.generated.resources.reading_progress_message
import legado.ui.generated.resources.reading_progress_title
import org.jetbrains.compose.resources.stringResource

private val progressDateFormat = ThreadSafeDateFormat("MM-dd HH:mm")

@Composable
internal fun ReadingProgressDialog(
    cloud: BookProgress,
    localIndex: Int,
    chapters: List<BookChapter>,
    onJump: () -> Unit,
    onKeep: () -> Unit,
    onDismiss: () -> Unit,
) {
    val cloudTitle = cloud.durChapterTitle?.takeIf { it.isNotBlank() }
        ?: chapters.getOrNull(cloud.durChapterIndex)?.title
        ?: stringResource(Res.string.reading_progress_chapter, cloud.durChapterIndex + 1)
    val localTitle = chapters.getOrNull(localIndex)?.title
        ?: stringResource(Res.string.reading_progress_chapter, localIndex + 1)
    AppAlertDialog(
        onDismissRequest = onDismiss,
        title = stringResource(Res.string.reading_progress_title),
        message = stringResource(
            Res.string.reading_progress_message,
            progressDateFormat.format(cloud.durChapterTime),
            cloudTitle,
            localTitle,
        ),
        okButton = AlertButton(stringResource(Res.string.reading_progress_jump), onClick = onJump),
        cancelButton = AlertButton(stringResource(Res.string.reading_progress_keep), onClick = onKeep),
    )
}
