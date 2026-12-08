package io.legado.app.lib.webdav

import io.legado.app.data.AppDbProviders
import io.kotlingeekdev.urireference.URIReference

/**
 * 配置绑定 WebDav 客户端的动态认证。
 *
 * 每次真实发送 (含重定向的每一跳) 都按本次实际请求 URL 取一次当前凭据; 返回 null 表示该 URL
 * 不在当前配置范围内, 请求不得发送。实现方只读当前配置快照, 不改实际请求 URL。
 */
/**
 * WebDav 请求标记: 这类请求必须走 OkHttp 自己的重定向链。
 *
 * 重定向的每一跳都要重新按实际 URL 校验范围并取该跳凭据 (见 [WebDavAuthProvider]); Cronet 的
 * 重定向在引擎内部发出下一跳, 会绕过这条逐跳校验, 故携带本标记的请求不进 Cronet。
 */
object WebDavRequestTag

fun interface WebDavAuthProvider {
    suspend fun authorizationFor(requestUrl: String): Authorization?
}

/**
 * 自定义服务器 (serverID) 的动态认证: 每次真实发送查一次库, 凭据与校验范围取自**同一条** Server 记录。
 *
 * 记录被删除、配置无法解析或请求不在该记录地址范围内时返回 null (不发请求, 不回退旧凭据)。
 * 与 [io.legado.app.help.AppWebDavShared] 的默认配置 provider 分开: 这条路径没有全局配置兜底。
 */
fun serverAuthProvider(serverID: Long): WebDavAuthProvider = WebDavAuthProvider { requestUrl ->
    val config = AppDbProviders.get().serverDao.get(serverID)?.getWebDavConfig()
    if (config == null || !isRequestUrlInScope(config.url, requestUrl)) null
    else Authorization(config)
}

/**
 * [requestUrl] 是否落在配置的根地址 [scopeUrl] 范围内。
 *
 * 只比较规范化后的 scheme / host / 有效端口 / path, query 与 fragment 不参与; 比较用的路径由
 * 上游 URI 库规范化 (点段、大小写、百分号编码点段), 实际请求 URL 一律不改。
 *
 * 目录边界: 根地址自身及其真实后代放行, 前缀相同的兄弟目录不放行
 * (`/dav/a` 与 `/dav/a/` 都放行 `/dav/a`、`/dav/a/x`, 不放行 `/dav/ab`)。
 * 根地址允许不带结尾斜杠。
 *
 * 任一侧无法解析时返回 false: 范围无法确认时不放行, 不回退到旧凭据。
 */
fun isRequestUrlInScope(scopeUrl: String, requestUrl: String): Boolean {
    val scope = normalizeUri(scopeUrl) ?: return false
    val request = normalizeUri(requestUrl) ?: return false
    val scopeScheme = httpScheme(scope.scheme) ?: return false
    val requestScheme = httpScheme(request.scheme) ?: return false
    if (!scopeScheme.equals(requestScheme, ignoreCase = true)) return false
    val scopeHost = scope.host?.value ?: return false
    val requestHost = request.host?.value ?: return false
    if (!scopeHost.equals(requestHost, ignoreCase = true)) return false
    if (effectivePort(scope, scopeScheme) != effectivePort(request, requestScheme)) return false
    val basePath = declaredRootPath(scope.path.orEmpty())
    val targetPath = request.path.orEmpty()
    // 目录边界: 根地址自身 (带不带结尾斜杠都算自身) 与真实后代放行, 前缀相同的兄弟不放行
    val prefix = if (basePath == "/") "/" else "$basePath/"
    if (targetPath == basePath || targetPath == prefix) return true
    return targetPath.startsWith(prefix)
}

/** URI 规范化两遍: 上游库一次规范化后仍可能出现新的点段/编码点段, 二次规范化后才是稳定形态。 */
private fun normalizeUri(url: String): URIReference? = runCatching {
    URIReference.parse(strictUriForm(url)).normalize()?.normalize()
}.getOrNull()

/**
 * 实际请求 URL 的 RFC 3986 严格形态, 只用于范围比较。
 *
 * OkHttp / Ktor 按 WHATWG 规则原样发送路径里的 `[` `]` 和查询里的 `{` `|` 等字符 (如书名
 * `书[娱乐圈]` 的进度文件), 严格的 URI 库会拒绝解析, 范围检查就把合法请求当成越界。
 * 这里把 authority 之后 RFC 3986 不允许直接出现的字符按 UTF-8 百分号编码, 已有的 `%XX` 原样保留,
 * 不成对的 `%` (如书名 `100%`) 编码为 `%25`; authority 不动 (IPv6 字面量的方括号在那里合法)。
 * 编码不会产生点段, 不改变路径层级。
 */
private fun strictUriForm(url: String): String {
    val authorityStart = url.indexOf("://").takeIf { it >= 0 }?.plus(3) ?: return url
    val tailStart = url.indexOfAny(charArrayOf('/', '?', '#'), authorityStart).takeIf { it >= 0 } ?: return url
    val out = StringBuilder(url.length + 16).append(url, 0, tailStart)
    var i = tailStart
    while (i < url.length) {
        if (isUriCharAt(url, i)) {
            out.append(url[i++])
            continue
        }
        val runEnd = (i until url.length).firstOrNull { isUriCharAt(url, it) } ?: url.length
        url.substring(i, runEnd).encodeToByteArray().forEach { byte ->
            val v = byte.toInt() and 0xFF
            out.append('%').append(HEX[v shr 4]).append(HEX[v and 0x0F])
        }
        i = runEnd
    }
    return out.toString()
}

private const val HEX = "0123456789ABCDEF"

/** RFC 3986 中 authority 之后可以直接出现的字符: unreserved、sub-delims、`:@/?#`, 以及构成 `%XX` 的 `%`。 */
private fun isUriCharAt(url: String, i: Int): Boolean {
    val c = url[i]
    if (c == '%') return i + 2 < url.length && isHex(url[i + 1]) && isHex(url[i + 2])
    return c in 'a'..'z' || c in 'A'..'Z' || c in '0'..'9' || c in "-._~!$&'()*+,;=:@/?#"
}

private fun isHex(c: Char): Boolean = c in '0'..'9' || c in 'a'..'f' || c in 'A'..'F'

/** WebDav 配置里的 dav/davs 与实际 HTTP 协议等价。 */
private fun httpScheme(scheme: String?): String? = when (scheme?.lowercase()) {
    "dav" -> "http"
    "davs" -> "https"
    "http", "https" -> scheme.lowercase()
    else -> null
}

/**
 * 声明的根路径去掉可选的一个结尾斜杠。
 *
 * 配置里 `/dav/a` 与 `/dav/a/` 是同一个根: 两种写法都要放行请求到根自身。只去掉声明的这一个
 * 结尾斜杠, 路径内部的空段 (如 `/dav//a`) 不折叠, 以免把不同路径当成同一范围。
 */
private fun declaredRootPath(path: String): String =
    if (path.length > 1 && path.endsWith("/")) path.dropLast(1) else path

/**
 * 有效端口: 显式端口优先, 缺省按协议 (HTTP 80 / HTTPS 443)。
 *
 * 上游库用 -1 表示端口未指定 (RFC 3986 的端口语法允许 0), 故显式 `:0` 必须与缺省端口不同。
 */
private fun effectivePort(ref: URIReference, scheme: String): Int {
    val port = ref.port
    if (port >= 0) return port
    return if (scheme == "https") 443 else 80
}
