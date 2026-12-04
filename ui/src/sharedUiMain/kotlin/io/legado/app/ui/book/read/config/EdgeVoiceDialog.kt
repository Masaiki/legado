package io.legado.app.ui.book.read.config

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.items
import androidx.compose.material.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import io.legado.app.help.coroutine.IoDispatcher
import io.legado.app.help.tts.edge.BuiltInEdgeTts
import io.legado.app.help.tts.edge.EdgeVoice
import io.legado.app.ui.compose.component.AppDialogScaffold
import io.legado.app.ui.compose.component.AppDialogSizes
import io.legado.app.ui.compose.component.AppRadioButton
import io.legado.app.ui.compose.component.FastScrollLazyColumn
import io.legado.app.ui.compose.theme.AppTheme
import kotlinx.coroutines.withContext
import legado.ui.generated.resources.Res
import legado.ui.generated.resources.edge_tts_all
import legado.ui.generated.resources.edge_tts_chinese
import legado.ui.generated.resources.edge_tts_voice
import org.jetbrains.compose.resources.stringResource

@Composable
internal fun EdgeVoiceDialog(onDismiss: () -> Unit) {
    var voices by remember { mutableStateOf(emptyList<EdgeVoice>()) }
    var showAll by remember { mutableStateOf(false) }
    val selectedVoice = remember { BuiltInEdgeTts.selectedVoice }
    LaunchedEffect(Unit) {
        voices = withContext(IoDispatcher) { BuiltInEdgeTts.cachedVoices() }
        voices = withContext(IoDispatcher) { BuiltInEdgeTts.refreshVoices() }
    }
    val visibleVoices = remember(voices, showAll, selectedVoice) {
        voices.filter { showAll || it.locale.startsWith("zh-", ignoreCase = true) }
            .sortedWith(compareBy<EdgeVoice> { it.shortName != selectedVoice }.thenBy { it.locale }
                .thenBy { it.shortName })
    }

    AppDialogScaffold(
        onDismissRequest = onDismiss,
        title = stringResource(Res.string.edge_tts_voice),
        contentPadding = PaddingValues(0.dp),
        properties = AppDialogSizes.properties(),
    ) {
        Column {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                AppRadioButton(selected = !showAll, onClick = { showAll = false })
                Text(
                    stringResource(Res.string.edge_tts_chinese),
                    Modifier.clickable { showAll = false },
                    color = AppTheme.colors.primaryText,
                )
                AppRadioButton(selected = showAll, onClick = { showAll = true })
                Text(
                    stringResource(Res.string.edge_tts_all),
                    Modifier.clickable { showAll = true },
                    color = AppTheme.colors.primaryText,
                )
            }
            FastScrollLazyColumn(modifier = Modifier.fillMaxWidth(), wrapContentHeight = true) {
                items(visibleVoices, key = { it.shortName }) { voice ->
                    val select = {
                        BuiltInEdgeTts.selectedVoice = voice.shortName
                        onDismiss()
                    }
                    Row(
                        Modifier.fillMaxWidth().clickable(onClick = select),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        AppRadioButton(selected = voice.shortName == selectedVoice, onClick = select)
                        Column(Modifier.weight(1f).padding(vertical = 8.dp, horizontal = 4.dp)) {
                            Text(voice.displayName, color = AppTheme.colors.primaryText)
                            if (voice.displayName != voice.shortName) {
                                Text(voice.shortName, color = AppTheme.colors.secondaryText)
                            }
                        }
                    }
                }
            }
        }
    }
}
