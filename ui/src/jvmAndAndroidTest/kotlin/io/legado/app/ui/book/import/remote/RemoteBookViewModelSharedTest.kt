package io.legado.app.ui.book.import.remote

import io.legado.app.lib.webdav.Authorization
import io.legado.app.lib.webdav.WebDavAuthProvider
import io.legado.app.help.toast.Toaster
import io.legado.app.help.toast.Toasters
import io.legado.app.model.fileBook.LocalMediaDirType
import io.legado.app.model.remote.RemoteBook
import io.legado.app.model.remote.RemoteBookEntry
import io.legado.app.data.entities.Book
import io.legado.app.ui.root.ImportConfirmAction
import io.legado.app.ui.root.ImportStageHost
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.joinAll
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class RemoteBookViewModelSharedTest {

    private val job = SupervisorJob()
    private val resolving = CompletableDeferred<Unit>()
    private val connection = CompletableDeferred<RemoteBookConnection>()
    private val listed = CompletableDeferred<String>()

    private val viewModel = RemoteBookViewModelShared(
        scope = CoroutineScope(job + Dispatchers.Unconfined),
        connectionProvider = object : RemoteBookConnectionProvider {
            override suspend fun resolve(): RemoteBookConnection {
                resolving.complete(Unit)
                return connection.await()
            }
        },
        operations = object : RemoteBookOperations {
            override suspend fun listEntries(
                path: String,
                authorization: Authorization,
                authProvider: WebDavAuthProvider?,
                serverID: Long?,
            ): List<RemoteBookEntry> {
                listed.complete(path)
                return emptyList()
            }

            override suspend fun importRemoteBook(
                authorization: Authorization,
                authProvider: WebDavAuthProvider?,
                serverID: Long?,
                remoteBook: RemoteBook,
            ) = Unit

            override suspend fun importMediaDir(dirRef: String, dirType: LocalMediaDirType): Book =
                error("测试不导入目录书")
        },
        // 本测试不触发选择阶段; 显式给一个"用户取消"的桩, 不用可空兜底
        stages = object : ImportStageHost {
            override suspend fun choose(title: String, items: List<String>): Int? = null
            override suspend fun confirm(
                title: String?,
                message: String,
                neutralText: String?,
                okText: String?,
            ): ImportConfirmAction = ImportConfirmAction.Cancel
        },
    )

    @Test
    fun `连接初始化期间显示加载且刷新不提示未配置`() = runBlocking {
        val toast = CompletableDeferred<String>()
        Toasters.register(object : Toaster {
            override fun toast(message: String) { toast.complete(message) }
            override fun toastLong(message: String) = toast(message)
        })
        try {
            withTimeout(5_000) {
                assertTrue(viewModel.isLoading.value)
                viewModel.initData { viewModel.upPath() }
                resolving.await()
                val initJob = job.children.single()
                viewModel.refresh()
                job.children.filter { it != initJob }.toList().joinAll()
                assertTrue(viewModel.isLoading.value)
                assertFalse(toast.isCompleted)
                assertFalse(listed.isCompleted)

                val path = "https://example.test/books/"
                connection.complete(RemoteBookConnection(Authorization("user", "pass"), path, 1L, false))
                assertEquals(path, listed.await())
            }
        } finally {
            job.cancel()
            Toasters.reset()
        }
    }

    @Test
    fun `排序状态切换保持原版升降序规则`() {
        viewModel.sortCheck(RemoteBookSort.Default, { _, _ -> }, reorderCurrent = false)
        assertEquals(RemoteBookSort.Default, viewModel.sortKey)
        assertEquals(true, viewModel.sortAscending)

        viewModel.sortCheck(RemoteBookSort.Name, { _, _ -> }, reorderCurrent = false)
        assertEquals(RemoteBookSort.Name, viewModel.sortKey)
        assertEquals(true, viewModel.sortAscending)

        viewModel.sortCheck(RemoteBookSort.Name, { _, _ -> }, reorderCurrent = false)
        assertEquals(false, viewModel.sortAscending)
    }
}
