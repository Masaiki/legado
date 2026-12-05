package io.legado.app.model.remote

import io.legado.app.help.file.nativeResolveStoredRef
import io.legado.app.lib.webdav.WebDav

/** iOS/鸿蒙本地书均为普通文件, 存储引用解析为路径后上传。 */
internal actual suspend fun WebDav.uploadLocalBook(bookUrl: String) {
    upload(nativeResolveStoredRef(bookUrl) ?: bookUrl)
}
