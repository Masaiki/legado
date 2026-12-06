import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const webDir = path.resolve(__dirname, '..')
const distHtmlPath = path.join(webDir, 'dist', 'index.html')

if (!fs.existsSync(distHtmlPath)) {
  throw new Error(`Missing built dist/index.html at ${distHtmlPath}. Run "pnpm build-only" first.`)
}

const distHtml = fs.readFileSync(distHtmlPath)

// 1x100 PNG or valid SVG data URI for comic pages (render tall enough to scroll reliably)
function makeComicSvgDataUri(pageNum) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="720"><rect width="600" height="720" fill="#eef2f7"/><text x="300" y="360" text-anchor="middle" font-size="48" fill="#334155">Page ${pageNum}</text></svg>`
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`
}

function buildOffsetMap(displayTitle, paragraphs, revision) {
  const bodyOffset = displayTitle ? displayTitle.length + 1 : 0
  let cursor = bodyOffset
  const mapped = paragraphs.map((text, index) => {
    const nativeStart = cursor
    const nativeEnd = nativeStart + text.length
    cursor = nativeEnd + 1
    return { index, text, nativeStart, nativeEnd, exact: true }
  })
  return {
    offsetVersion: 1,
    content: paragraphs.join('\n'),
    displayTitle,
    bodyOffset,
    revision,
    exact: true,
    paragraphs: mapped,
  }
}

const textChapters = [
  {
    title: '第一章 云起',
    paragraphs: Array.from({ length: 24 }, (_, i) =>
      `　　第一章第${i + 1}段：山谷晨雾渐渐散去，林风沿着古道缓步前行，耳畔传来溪水与鸟鸣。`,
    ),
  },
  {
    title: '第二章 渡口',
    paragraphs: Array.from({ length: 24 }, (_, i) =>
      `　　第二章第${i + 1}段：石桥尽头便是渡口，老船夫正系着缆绳，水面映着天边流云。`,
    ),
  },
  {
    title: '第三章 终章',
    paragraphs: ['　　夕阳西下时，小船终于靠岸，远处的灯火逐一亮起。'],
  },
]

const sparseChapters = [
  { index: 0, title: '序卷一', paragraphs: textChapters[0].paragraphs },
  { index: 5, title: '第五卷', paragraphs: textChapters[1].paragraphs },
  { index: 12, title: '稀疏终章', paragraphs: textChapters[2].paragraphs },
]

function createStatefulMockServer() {
  const shelf = [
    {
      bookUrl: 'mock://book/text',
      name: '测试文字小说',
      author: '测试作者',
      origin: 'mock-text',
      originName: '测试源A',
      type: 8,
      durChapterIndex: 0,
      durChapterPos: 0,
      durChapterTime: 1700000000000,
      durChapterTitle: textChapters[0].title,
      latestChapterTitle: textChapters[2].title,
      totalChapterNum: textChapters.length,
    },
    {
      bookUrl: 'mock://book/sparse-toc',
      name: '稀疏目录小说',
      author: '稀疏作者',
      origin: 'mock-text',
      originName: '测试源A',
      type: 8,
      durChapterIndex: 12,
      durChapterPos: 0,
      durChapterTime: 1700000000000,
      durChapterTitle: sparseChapters[2].title,
      latestChapterTitle: sparseChapters[2].title,
      totalChapterNum: sparseChapters.length,
    },
    {
      bookUrl: 'mock://book/comic',
      name: '测试漫画',
      author: '画师',
      origin: 'mock-comic',
      originName: '漫画源',
      type: 64,
      durChapterIndex: 0,
      durChapterPos: 0,
      durChapterTime: 1700000000000,
      durChapterTitle: '第一话',
      totalChapterNum: 1,
    },
  ]

  const searchCatalog = [
    {
      bookUrl: 'mock://book/new-online',
      name: '新发现小说',
      author: '新人作者',
      origin: 'mock-text',
      originName: '测试源A',
      type: 8,
      tocUrl: 'mock://book/new-online/toc',
      latestChapterTitle: textChapters[2].title,
      time: 0,
      originOrder: 0,
      chapterWordCount: 0,
      respondTime: 10,
    },
    {
      bookUrl: 'mock://book/text-alt-source',
      name: '测试文字小说',
      author: '测试作者',
      origin: 'mock-text-b',
      originName: '测试源B',
      type: 8,
      tocUrl: 'mock://book/text-alt-source/toc',
      latestChapterTitle: textChapters[2].title,
      time: 0,
      originOrder: 1,
      chapterWordCount: 0,
      respondTime: 10,
    },
  ]

  const savedProgressRequests = []
  let failChapterIndex = null
  let failNextShelfOnce = false
  let failNextProgressSaveCount = 0
  let nextServerTime = 1700000100000

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1')
    const pathname = reqUrl.pathname

    const sendJson = (obj, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify(obj))
    }

    const readBody = () =>
      new Promise((resolve) => {
        const chunks = []
        req.on('data', (c) => chunks.push(c))
        req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
      })

    if (pathname === '/' || pathname === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(distHtml)
      return
    }
    if (pathname === '/getReadConfig') {
      sendJson({
        isSuccess: true,
        errorMsg: '',
        data: JSON.stringify({
          theme: 0,
          font: 0,
          fontSize: 18,
          readWidth: 800,
          infiniteLoading: false,
          jumpDuration: 0,
          spacing: { paragraph: 1, line: 0.8, letter: 0 },
        }),
      })
      return
    }
    if (pathname === '/getGroups') {
      sendJson({ isSuccess: true, errorMsg: '', data: [] })
      return
    }
    if (pathname === '/getBookshelf') {
      if (failNextShelfOnce) {
        failNextShelfOnce = false
        sendJson({ isSuccess: false, errorMsg: '模拟书架失败', data: null }, 500)
        return
      }
      // R2-10: 对齐 Core 真实合同：传入 bookUrl 时仅返回单行数组
      const requested = reqUrl.searchParams.get('bookUrl')
      sendJson({
        isSuccess: true,
        errorMsg: '',
        data: requested ? shelf.filter((b) => b.bookUrl === requested) : shelf,
      })
      return
    }
    if (
      pathname === '/getSources' ||
      pathname === '/getSource' ||
      pathname === '/getBookSources' ||
      pathname === '/getBookSource' ||
      pathname === '/getBookSourcesPart'
    ) {
      const isList =
        pathname === '/getSources' || pathname === '/getBookSources' || pathname === '/getBookSourcesPart'
      sendJson({ isSuccess: true, errorMsg: '', data: isList ? [] : null })
      return
    }
    if (pathname === '/saveBook') {
      const raw = await readBody()
      const incoming = JSON.parse(raw)
      const sameNameDiffUrl = shelf.find(
        (b) => b.bookUrl !== incoming.bookUrl && b.name === incoming.name && (b.author || '') === (incoming.author || ''),
      )
      if (sameNameDiffUrl) {
        sendJson({ isSuccess: false, errorMsg: '书架已有同名书，请先换源或移出', data: null })
        return
      }
      const idx = shelf.findIndex((b) => b.bookUrl === incoming.bookUrl)
      if (idx < 0) {
        shelf.push({
          ...incoming,
          durChapterIndex: incoming.durChapterIndex ?? 0,
          durChapterPos: incoming.durChapterPos ?? 0,
          durChapterTime: nextServerTime++,
          durChapterTitle: incoming.durChapterTitle ?? textChapters[0].title,
          totalChapterNum: textChapters.length,
        })
      }
      sendJson({ isSuccess: true, errorMsg: '', data: '' })
      return
    }
    if (pathname === '/deleteBook') {
      const raw = await readBody()
      try {
        const incoming = JSON.parse(raw)
        const idx = shelf.findIndex((b) => b.bookUrl === incoming.bookUrl)
        if (idx >= 0) shelf.splice(idx, 1)
      } catch {}
      sendJson({ isSuccess: true, errorMsg: '', data: '' })
      return
    }
    if (pathname === '/getChapterList') {
      const bookUrl = reqUrl.searchParams.get('url') || ''
      if (bookUrl === 'mock://book/comic') {
        sendJson({
          isSuccess: true,
          errorMsg: '',
          data: [{ index: 0, title: '第一话', url: `${bookUrl}/0`, isVolume: false, baseUrl: bookUrl, bookUrl }],
        })
        return
      }
      if (bookUrl === 'mock://book/sparse-toc') {
        sendJson({
          isSuccess: true,
          errorMsg: '',
          data: sparseChapters.map((c) => ({
            index: c.index,
            title: c.title,
            url: `${bookUrl}/ch/${c.index}`,
            isVolume: false,
            baseUrl: bookUrl,
            bookUrl,
          })),
        })
        return
      }
      sendJson({
        isSuccess: true,
        errorMsg: '',
        data: textChapters.map((c, index) => ({
          index,
          title: c.title,
          url: `${bookUrl}/ch/${index}`,
          isVolume: false,
          baseUrl: bookUrl,
          bookUrl,
        })),
      })
      return
    }
    if (pathname === '/getBookContent') {
      const bookUrl = reqUrl.searchParams.get('url') || ''
      const idx = Number(reqUrl.searchParams.get('index') || 0)
      const offsetMap = reqUrl.searchParams.get('offsetMap')
      if (failChapterIndex === idx) {
        sendJson({ isSuccess: false, errorMsg: '模拟切章失败', data: null }, 500)
        return
      }
      if (bookUrl === 'mock://book/comic') {
        const imgs = Array.from({ length: 6 }, (_, p) => `<img src="${makeComicSvgDataUri(p + 1)}">`).join('\n')
        sendJson({ isSuccess: true, errorMsg: '', data: imgs })
        return
      }
      const chap = bookUrl === 'mock://book/sparse-toc'
        ? sparseChapters.find((c) => c.index === idx)
        : textChapters[idx]
      if (!chap) {
        sendJson({ isSuccess: false, errorMsg: '章节不存在', data: null }, 404)
        return
      }
      if (offsetMap === 'v1') {
        sendJson({
          isSuccess: true,
          errorMsg: '',
          data: buildOffsetMap(chap.title, chap.paragraphs, `rev-${idx}`),
        })
        return
      }
      sendJson({ isSuccess: true, errorMsg: '', data: chap.paragraphs.join('\n') })
      return
    }
    if (pathname === '/saveBookProgress') {
      const raw = await readBody()
      const payload = JSON.parse(raw)
      if (failNextProgressSaveCount > 0) {
        failNextProgressSaveCount--
        sendJson({ isSuccess: false, errorMsg: '模拟保存失败', data: null }, 500)
        return
      }
      savedProgressRequests.push(payload)
      const book = shelf.find((b) => b.name === payload.name && (b.author || '') === (payload.author || ''))
      if (!book) {
        sendJson({ isSuccess: false, errorMsg: '格式不对', data: null })
        return
      }
      const samePos =
        book.durChapterIndex === payload.durChapterIndex &&
        Math.abs(book.durChapterPos) === Math.abs(payload.durChapterPos)
      const autoConflict = payload.writeMode !== 'force' && book.durChapterTime > payload.baseDurChapterTime && !samePos
      const staleForceConflict =
        payload.writeMode === 'force' &&
        payload.confirmedAgainst !== undefined &&
        book.durChapterTime > payload.confirmedAgainst &&
        !samePos
      if (autoConflict || staleForceConflict) {
        sendJson({
          isSuccess: true,
          errorMsg: '',
          data: {
            status: 'conflict',
            progress: {
              name: book.name,
              author: book.author,
              durChapterIndex: book.durChapterIndex,
              durChapterPos: book.durChapterPos,
              durChapterTime: book.durChapterTime,
              durChapterTitle: book.durChapterTitle,
            },
            cloud: 'disabled',
          },
        })
        return
      }
      book.durChapterIndex = payload.durChapterIndex
      book.durChapterPos = payload.durChapterPos
      book.durChapterTime = payload.durChapterTime
      book.durChapterTitle = payload.durChapterTitle
      sendJson({
        isSuccess: true,
        errorMsg: '',
        data: { status: 'saved', progress: payload, cloud: 'disabled' },
      })
      return
    }

    res.writeHead(404)
    res.end('Not found')
  })

  // Minimal RFC 6455 WebSocket handler on HTTP_PORT + 1 (matches api/index.ts legado_webSocket_port = port + 1)
  const wsServer = http.createServer()
  wsServer.on('upgrade', (req, socket) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1')
    if (reqUrl.pathname !== '/searchBook') {
      socket.destroy()
      return
    }
    const key = req.headers['sec-websocket-key']
    const accept = crypto
      .createHash('sha1')
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64')
    socket.write(
      [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`,
        '',
        '',
      ].join('\r\n'),
    )
    const sendFrame = (opcode, dataBuf) => {
      const len = dataBuf.length
      let header
      if (len < 126) {
        header = Buffer.from([0x80 | opcode, len])
      } else {
        header = Buffer.from([0x80 | opcode, 126, (len >> 8) & 0xff, len & 0xff])
      }
      socket.write(Buffer.concat([header, dataBuf]))
    }
    socket.once('data', (buf) => {
      // Parse masked client frame payload to filter by search key
      let queryKey = ''
      try {
        const len = buf[1] & 0x7f
        let offset = 2
        if (len === 126) offset = 4
        const mask = buf.subarray(offset, offset + 4)
        const payload = Buffer.alloc(buf.length - offset - 4)
        for (let i = 0; i < payload.length; i++) {
          payload[i] = buf[offset + 4 + i] ^ mask[i % 4]
        }
        queryKey = JSON.parse(payload.toString('utf8')).key || ''
      } catch {}
      const matched = searchCatalog.filter((b) => !queryKey || b.name.includes(queryKey))
      sendFrame(0x1, Buffer.from(JSON.stringify(matched), 'utf8'))
      sendFrame(0x8, Buffer.alloc(0))
      socket.end()
    })
  })

  return {
    server,
    wsServer,
    shelf,
    savedProgressRequests,
    setRemoteProgress(bookUrl, patch) {
      const book = shelf.find((b) => b.bookUrl === bookUrl)
      if (book) Object.assign(book, patch)
    },
    setFailChapterIndex(idx) {
      failChapterIndex = idx
    },
    setFailNextShelfOnce(v) {
      failNextShelfOnce = v
    },
    setFailNextProgressSaveCount(n) {
      failNextProgressSaveCount = n
    },
  }
}

async function listenHttpAndWs(mock) {
  for (let attempt = 0; attempt < 20; attempt++) {
    await new Promise((resolve) => mock.server.listen(0, '127.0.0.1', resolve))
    const httpPort = mock.server.address().port
    const ok = await new Promise((resolve) => {
      const onErr = () => resolve(false)
      mock.wsServer.once('error', onErr)
      mock.wsServer.listen(httpPort + 1, '127.0.0.1', () => {
        mock.wsServer.off('error', onErr)
        resolve(true)
      })
    })
    if (ok) return httpPort
    await new Promise((resolve) => mock.server.close(resolve))
  }
  throw new Error('Could not bind consecutive HTTP/WS ports')
}

async function launchBrowser() {
  const candidates = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  ]
  const launchOpts = { headless: true, args: ['--no-sandbox'] }
  for (const executablePath of candidates) {
    if (fs.existsSync(executablePath)) {
      return chromium.launch({ ...launchOpts, executablePath })
    }
  }
  return chromium.launch(launchOpts)
}

async function main() {
  const mock = createStatefulMockServer()
  const httpPort = await listenHttpAndWs(mock)
  const baseUrl = `http://127.0.0.1:${httpPort}`
  const browser = await launchBrowser()
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 } })
  const page = await context.newPage()

  const consoleErrors = []
  page.on('pageerror', (err) => consoleErrors.push(err.message))

  let failChapterRouteShelfOnce = false
  await page.route('**/getBookshelf*', async (route) => {
    if (failChapterRouteShelfOnce && page.url().includes('#/chapter')) {
      failChapterRouteShelfOnce = false
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ isSuccess: false, errorMsg: '模拟阅读路由书架失败', data: null }),
      })
      return
    }
    await route.continue()
  })

  try {
    // 0. R2-10: 单行 /getBookshelf?bookUrl=... 返回下，放入书架后按钮立即可变为「移出书架」并可立即移出
    await page.goto(`${baseUrl}/#/search`, { waitUntil: 'networkidle' })
    await page.locator('input').first().fill('新发现小说')
    await page.locator('input').first().press('Enter')
    await page.getByText('新发现小说', { exact: true }).first().click()
    await page.waitForURL(/#\/book-info/)
    const shelfBtn = page.locator('.shelf-btn')
    assert.equal((await shelfBtn.textContent())?.trim(), '放入书架')
    await shelfBtn.click()
    await page.getByText('已放入书架', { exact: true }).waitFor()
    await page.waitForFunction(() => !document.querySelector('.shelf-btn')?.disabled)
    assert.ok(mock.shelf.some((b) => b.bookUrl === 'mock://book/new-online'), 'Book must exist on server shelf')
    assert.equal((await shelfBtn.textContent())?.trim(), '移出书架', 'Button must immediately flip to 移出书架 on single-row response')
    await shelfBtn.click()
    await page.getByText('已从书架移出', { exact: true }).waitFor()
    assert.ok(!mock.shelf.some((b) => b.bookUrl === 'mock://book/new-online'), 'Book should be removable immediately after adding')

    // 1. 新加书不误报冲突（从搜索添加新书、开书滚动保存不弹冲突框）
    await page.goto(`${baseUrl}/#/search`, { waitUntil: 'networkidle' })
    await page.locator('input').first().fill('新发现小说')
    await page.locator('input').first().press('Enter')
    await page.getByText('新发现小说', { exact: true }).first().click()
    await page.waitForURL(/#\/book-info/)
    await page.locator('.read-btn').click()
    await page.waitForURL(/#\/chapter/)
    await page.waitForSelector('[data-paragraph-index="5"]')

    const addedBook = mock.shelf.find((b) => b.bookUrl === 'mock://book/new-online')
    assert.ok(addedBook, 'New book should be added to shelf')
    const initialServerTime = addedBook.durChapterTime

    // Scroll down to trigger recordReadingProgress + saveBookProgress
    await page.mouse.wheel(0, 600)
    await page.waitForTimeout(350)
    assert.equal(await page.locator('.web-confirm-overlay').count(), 0, 'New book must not trigger conflict modal')
    const newBookSaves = mock.savedProgressRequests.filter((r) => r.name === '新发现小说')
    assert.ok(newBookSaves.length >= 1, 'New book should save progress')
    assert.equal(
      newBookSaves[0].baseDurChapterTime,
      initialServerTime,
      'First save must use server shelf row durChapterTime as base',
    )

    // 2. 冲突框「留在这里」后继续正常保存（含回前台检查）
    const remoteTime = addedBook.durChapterTime + 5000
    mock.setRemoteProgress('mock://book/new-online', {
      durChapterIndex: 1,
      durChapterPos: 50,
      durChapterTime: remoteTime,
      durChapterTitle: textChapters[1].title,
    })
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true })
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await page.waitForSelector('.web-confirm-overlay')
    const modalText = await page.locator('.web-confirm-box').textContent()
    assert.ok(modalText?.includes('阅读进度'), 'Modal title must be 阅读进度')
    assert.ok(modalText?.includes(`读到《${textChapters[1].title}》`), 'Modal must show remote chapter title')
    assert.ok(modalText?.includes(`当前在《${textChapters[0].title}》`), 'Modal must show local chapter title')

    const stayBtn = page.locator('.web-btn--cancel')
    const jumpBtn = page.locator('.web-btn--primary')
    assert.equal((await stayBtn.textContent())?.trim(), '留在这里')
    assert.equal((await jumpBtn.textContent())?.trim(), '跳过去')

    const countBeforeStay = mock.savedProgressRequests.length
    // R2-03: 点击冲突框遮罩外缘不得关闭弹窗也不得发送 force
    await page.locator('.web-confirm-overlay').click({ position: { x: 10, y: 10 } })
    await page.waitForTimeout(150)
    assert.equal(await page.locator('.web-confirm-overlay').count(), 1, 'Backdrop click must NOT close conflict modal')
    assert.equal(mock.savedProgressRequests.length, countBeforeStay, 'Backdrop click must NOT trigger force write')

    // R2-11: 冲突框打开期间按方向键不得改变背景章节或游标
    await page.keyboard.press('ArrowRight')
    await page.waitForTimeout(150)
    assert.ok(
      (await page.locator('.title').textContent())?.includes('第一章 云起'),
      'ArrowRight must not switch chapter while conflict modal is open',
    )

    // R2-04: 点「跳过去」但目标章节请求失败，保留冲突与原章且后续滚动不得覆盖远端
    mock.setFailChapterIndex(1)
    await jumpBtn.click()
    await page.waitForTimeout(300)
    assert.ok((await page.locator('.title').textContent())?.includes('第一章 云起'), 'Failed jump must stay on chapter 0')
    await page.mouse.wheel(0, 300)
    await page.waitForTimeout(250)
    assert.equal(
      mock.savedProgressRequests.length,
      countBeforeStay,
      'Scrolling after failed jump must NOT overwrite remote progress',
    )
    mock.setFailChapterIndex(null)

    // 重新触发回前台弹窗 -> 这次测试 R2-05：点「留在这里」首次保存失败，后续自动重试仍带 writeMode=force
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true })
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await page.waitForSelector('.web-confirm-overlay')
    mock.setFailNextProgressSaveCount(1)
    await page.locator('.web-btn--cancel').click()
    await page.waitForFunction(() => !document.querySelector('.web-confirm-overlay'))
    await page.waitForTimeout(200)
    assert.equal(mock.savedProgressRequests.length, countBeforeStay, 'First save failed on network')

    // 恢复网络后再触发一次保存（或回前台），必须仍然发送 writeMode=force 且用新时间覆盖远端
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true })
      document.dispatchEvent(new Event('visibilitychange'))
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true })
    })
    await page.waitForTimeout(300)

    const afterStayRequests = mock.savedProgressRequests.slice(countBeforeStay)
    assert.ok(afterStayRequests.some((r) => r.writeMode === 'force'), 'Retry after failed 留在这里 must preserve writeMode=force')
    const forcedReq = afterStayRequests.find((r) => r.writeMode === 'force')
    assert.equal(forcedReq.durChapterIndex, 0, '留在这里 must keep original chapter 0')
    assert.equal(forcedReq.confirmedAgainst, remoteTime, 'Force write must carry confirmedAgainst from conflict prompt')
    assert.ok(forcedReq.durChapterTime > remoteTime, 'Force write must use newer time than remote')

    // Continue reading -> navigate to next chapter -> must continue saving normally!
    const countBeforeNext = mock.savedProgressRequests.length
    await page.keyboard.press('ArrowRight')
    await page.waitForFunction(() => document.querySelector('.title')?.textContent?.includes('第二章 渡口'))
    await page.waitForTimeout(250)
    const afterNextRequests = mock.savedProgressRequests.slice(countBeforeNext)
    assert.ok(
      afterNextRequests.some((r) => r.writeMode === 'auto' && r.durChapterIndex === 1),
      'After 留在这里, subsequent progress must keep saving normally',
    )

    // 3. 切章请求失败不污染 readingRecent (M4)
    mock.setFailChapterIndex(2)
    await page.keyboard.press('ArrowRight')
    await page.waitForTimeout(250)
    const recentAfterFail = await page.evaluate(() => JSON.parse(localStorage.getItem('readingRecent') || '{}'))
    assert.equal(recentAfterFail.chapterIndex, 1, 'Failed chapter switch must not overwrite readingRecent')
    mock.setFailChapterIndex(null)

    // 3b. R2-06：从详情目录选章打开：
    // (a) 书架查询失败但目标正文加载成功时，不能把该次选章移动丢掉；
    await page.goto(`${baseUrl}/#/shelf`, { waitUntil: 'networkidle' })
    mock.setRemoteProgress('mock://book/text', {
      durChapterIndex: 0,
      durChapterPos: 0,
      durChapterTime: Date.now() + 5000,
      durChapterTitle: textChapters[0].title,
    })
    await page.getByText('测试文字小说', { exact: true }).first().click()
    await page.waitForURL(/#\/book-info/)
    await page.locator('.action-cell').filter({ hasText: '目录' }).click()
    await page.waitForSelector('.catalog-dialog-mask')
    const savesBeforeCatalogJump = mock.savedProgressRequests.length
    // 限定仅拦截阅读路由（#/chapter）发出的书架查询，避免被详情页消费
    failChapterRouteShelfOnce = true
    await page.locator('.catalog-dialog-mask').getByText('第二章 渡口', { exact: true }).click()
    await page.waitForURL(/#\/chapter/)
    await page.waitForFunction(() => document.querySelector('.title')?.textContent?.includes('第二章 渡口'))
    await page.waitForTimeout(300)
    assert.equal(failChapterRouteShelfOnce, false, 'Chapter route bookshelf GET fault must actually be hit')
    const catalogJumpSaves = mock.savedProgressRequests.slice(savesBeforeCatalogJump)
    assert.ok(
      catalogJumpSaves.some((r) => r.name === '测试文字小说' && r.durChapterIndex === 1),
      'Catalog chapter selection must still save chapter 1 even when chapter-route bookshelf query fails',
    )

    // (b) 从详情目录选第 3 章打开但第 3 章正文失败，readingRecent 不得被未加载的第 3 章污染
    await page.goto(`${baseUrl}/#/shelf`, { waitUntil: 'networkidle' })
    await page.getByText('测试文字小说', { exact: true }).first().click()
    await page.waitForURL(/#\/book-info/)
    await page.locator('.action-cell').filter({ hasText: '目录' }).click()
    await page.waitForSelector('.catalog-dialog-mask')
    mock.setFailChapterIndex(2)
    await page.locator('.catalog-dialog-mask').getByText('第三章 终章', { exact: true }).click()
    await page.waitForURL(/#\/chapter/)
    await page.waitForTimeout(350)
    const recentAfterCatalogFail = await page.evaluate(() => JSON.parse(localStorage.getItem('readingRecent') || '{}'))
    assert.equal(
      recentAfterCatalogFail.chapterIndex,
      1,
      'Failed catalog open must keep confirmed chapter 1 in readingRecent instead of chapter 2',
    )
    mock.setFailChapterIndex(null)

    // (c) R2-06: 非连续章节序号目录（index=[0, 5, 12], 已确认在第 2 项 index=12）：
    // 在无 shelf 缓存 + 阅读页 GET 失败回退且目标章（第 1 项 index=5）失败时，readingRecent 必须按序号 12 定位到数组下标 2
    await page.evaluate(() => {
      sessionStorage.setItem('bookUrl', 'mock://book/sparse-toc')
      sessionStorage.setItem('bookName', '稀疏目录小说')
      sessionStorage.setItem('bookAuthor', '稀疏作者')
      sessionStorage.setItem('chapterIndex', '2')
      sessionStorage.setItem('serverChapterIndex', '12')
      sessionStorage.setItem('explicitChapterTarget', '1')
      sessionStorage.setItem('targetChapterIndex', '1')
      sessionStorage.setItem('chapterPos', '0')
      sessionStorage.setItem('isSeachBook', 'false')
      sessionStorage.setItem('bookOrigin', 'mock-text')
    })
    failChapterRouteShelfOnce = true
    mock.setFailChapterIndex(5)
    await page.goto(`${baseUrl}/?ts=sparse#/chapter?bookUrl=${encodeURIComponent('mock://book/sparse-toc')}`, { waitUntil: 'networkidle' })
    await page.waitForTimeout(350)
    assert.equal(failChapterRouteShelfOnce, false, 'Sparse catalog route bookshelf GET fault must be hit')
    const recentAfterSparseFail = await page.evaluate(() => JSON.parse(localStorage.getItem('readingRecent') || '{}'))
    assert.equal(
      recentAfterSparseFail.chapterIndex,
      2,
      'Sparse non-contiguous catalog fallback must map serverChapterIndex=12 to array index 2 (not 12 or 0)',
    )
    mock.setFailChapterIndex(null)

    // 4. 开书定位到服务端最新进度 (#10)
    mock.setRemoteProgress('mock://book/text', {
      durChapterIndex: 1,
      durChapterPos: 120,
      durChapterTime: Date.now() + 10000,
      durChapterTitle: textChapters[1].title,
    })
    await page.goto(`${baseUrl}/#/shelf`, { waitUntil: 'networkidle' })
    await page.getByText('测试文字小说', { exact: true }).first().click()
    await page.waitForURL(/#\/book-info/)
    await page.locator('.read-btn').click()
    await page.waitForURL(/#\/chapter/)
    await page.waitForFunction(() => document.querySelector('.title')?.textContent?.includes('第二章 渡口'))
    await page.waitForFunction(() => window.scrollY > 0)

    // 5. 漫画页码记录与恢复 (#11)
    await page.goto(`${baseUrl}/#/shelf`, { waitUntil: 'networkidle' })
    await page.getByText('测试漫画', { exact: true }).first().click()
    await page.waitForURL(/#\/book-info/)
    await page.locator('.read-btn').click()
    await page.waitForURL(/#\/chapter/)
    await page.waitForSelector('.comic-page-wrapper[data-index="3"]')
    await page.waitForTimeout(200)
    await page.evaluate(() => {
      window.dispatchEvent(new WheelEvent('wheel', { deltaY: 500 }))
      const target = document.querySelector('.comic-page-wrapper[data-index="3"]')
      target.scrollIntoView({ block: 'start' })
    })
    await page.waitForTimeout(300)
    // Trigger visibilitychange hidden to flush throttled comic page progress immediately
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true })
      document.dispatchEvent(new Event('visibilitychange'))
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true })
    })
    await page.waitForTimeout(200)
    const comicBook = mock.shelf.find((b) => b.bookUrl === 'mock://book/comic')
    assert.equal(comicBook.durChapterPos, 3, `Comic page should be exact page 3, got ${comicBook.durChapterPos}`)
    const savedComicPage = comicBook.durChapterPos

    // Reopen comic from shelf -> verify it scrolls back to savedComicPage
    await page.goto(`${baseUrl}/#/shelf`, { waitUntil: 'networkidle' })
    await page.getByText('测试漫画', { exact: true }).first().click()
    await page.waitForURL(/#\/book-info/)
    await page.locator('.read-btn').click()
    await page.waitForURL(/#\/chapter/)
    await page.waitForSelector(`.comic-page-wrapper[data-index="${savedComicPage}"]`)
    await page.waitForFunction(
      (idx) => {
        const el = document.querySelector(`.comic-page-wrapper[data-index="${idx}"]`)
        if (!el) return false
        const rect = el.getBoundingClientRect()
        return window.scrollY > 200 && rect.top >= -100 && rect.top <= 250
      },
      savedComicPage,
    )

    // 6. 阻断 1 回归：从第 1 章翻第 2 章保存失败、退回详情保存再次失败后，恢复网络重开同本书保留第 2 章并完成保存
    mock.setRemoteProgress('mock://book/text', {
      durChapterIndex: 0,
      durChapterPos: 0,
      durChapterTime: Date.now() + 20000,
      durChapterTitle: textChapters[0].title,
    })
    let failAutoReopenWrites = true
    const reopenWrites = []
    await page.route('**/saveBookProgress', (route) => {
      reopenWrites.push(route.request().postDataJSON())
      return failAutoReopenWrites ? route.abort('internetdisconnected') : route.continue()
    })
    await page.goto(`${baseUrl}/#/shelf`, { waitUntil: 'networkidle' })
    await page.getByText('测试文字小说', { exact: true }).first().click()
    await page.waitForURL(/#\/book-info/)
    await page.locator('.read-btn').click()
    await page.waitForURL(/#\/chapter/)
    await page.waitForSelector('[data-paragraph-index="5"]')
    await Promise.all([
      page.waitForEvent('requestfailed', (request) => request.url().endsWith('/saveBookProgress')),
      page.keyboard.press('ArrowRight'),
    ])
    await page.waitForFunction(() => JSON.parse(localStorage.getItem('readingRecent') || '{}').chapterIndex === 1)
    const textShelfEntry = mock.shelf.find((b) => b.bookUrl === 'mock://book/text')
    assert.equal(textShelfEntry.durChapterIndex, 0)
    await Promise.all([
      page.waitForEvent('requestfailed', (request) => request.url().endsWith('/saveBookProgress')),
      page.evaluate(() => history.back()),
    ])
    await page.waitForURL(/#\/book-info/)
    assert.equal(textShelfEntry.durChapterIndex, 0)

    failAutoReopenWrites = false
    await page.locator('.read-btn').click()
    await page.waitForURL(/#\/chapter/)
    await page.waitForSelector('[data-paragraph-index="5"]')
    await page.waitForFunction(() =>
      document.querySelector('.title')?.textContent?.includes('第二章 渡口') &&
      JSON.parse(localStorage.getItem('readingRecent') || '{}').chapterIndex === 1,
    )
    // 等待补发请求落到 mock.shelf，并切前台校验不误报冲突
    await page.waitForTimeout(300)
    assert.equal(textShelfEntry.durChapterIndex, 1, 'Reopening same book after offline failure must retry and persist chapter 2')
    assert.ok(
      reopenWrites.some((r) => r.writeMode === 'auto' && r.durChapterIndex === 1),
      'Reopen retry must write chapter 2 with writeMode=auto',
    )
    await Promise.all([
      page.waitForResponse((response) => response.url().includes('/getBookshelf?bookUrl=')),
      page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true })
        document.dispatchEvent(new Event('visibilitychange'))
      }),
    ])
    assert.equal(await page.locator('.web-confirm-overlay').count(), 0)
    assert.equal(textShelfEntry.durChapterIndex, 1)
    await page.unroute('**/saveBookProgress')

    // 6b. 第四轮阻断回归：详情目录请求在途时重开（远端已推进到第 3 章），不得拿临时下标 0 误清第 1 章待发进度，须保留第 1 章并弹第 3 章冲突
    let failSlowTocWrites = true
    const slowTocWrites = []
    await page.route('**/saveBookProgress', (route) => {
      slowTocWrites.push(route.request().postDataJSON())
      return failSlowTocWrites ? route.abort('internetdisconnected') : route.continue()
    })
    await Promise.all([
      page.waitForEvent('requestfailed', (request) => request.url().endsWith('/saveBookProgress')),
      page.keyboard.press('ArrowLeft'),
    ])
    await page.waitForFunction(() => document.querySelector('.title')?.textContent?.includes('第一章 云起'))
    let releaseSlowToc
    const holdSlowToc = new Promise((resolve) => {
      releaseSlowToc = resolve
    })
    await page.route('**/getChapterList?**', async (route) => {
      if (route.request().frame().url().includes('/#/book-info')) await holdSlowToc
      await route.continue()
    })
    await Promise.all([
      page.waitForEvent('requestfailed', (request) => request.url().endsWith('/saveBookProgress')),
      page.evaluate(() => history.back()),
    ])
    await page.waitForURL(/#\/book-info/)
    const offlineSlowWrites = slowTocWrites.length
    assert.ok(slowTocWrites.some((r) => r.writeMode === 'auto' && r.durChapterIndex === 0))

    mock.setRemoteProgress('mock://book/text', {
      durChapterIndex: 2,
      durChapterPos: 0,
      durChapterTime: Date.now() + 30000,
      durChapterTitle: textChapters[2].title,
    })
    failSlowTocWrites = false
    await page.locator('.read-btn').click()
    await page.waitForURL(/#\/chapter/)
    // 必须保留第 1 章待发位置并在带旧基准重试时弹出第 3 章冲突，而非直接落第 3 章吞掉待发移动
    await page.waitForSelector('.web-confirm-overlay')
    const slowConflictMsg = (await page.locator('.web-confirm-body').textContent()) || ''
    assert.ok(
      slowConflictMsg.includes('第三章 终章') && slowConflictMsg.includes('第一章 云起'),
      `Slow TOC reopen must surface conflict between ch2 remote and ch0 pending: ${slowConflictMsg}`,
    )
    assert.equal(textShelfEntry.durChapterIndex, 2, 'Remote chapter 2 must NOT be overwritten')
    assert.ok(slowTocWrites.length > offlineSlowWrites, 'Must retry pending ch0 save with old base')
    // 点「跳过去」清理弹窗并验证位置同步到第 3 章
    await page.locator('.web-btn--primary').click()
    await page.waitForFunction(() => !document.querySelector('.web-confirm-overlay'))
    await page.waitForFunction(() => document.querySelector('.title')?.textContent?.includes('第三章 终章'))
    releaseSlowToc?.()
    await page.unroute('**/getChapterList?**')
    await page.unroute('**/saveBookProgress')

    // 7. 同名异源：BookInfo 不当作已在书架，按临时书阅读不写原书进度 (#9 + D3)
    const shelfBookBefore = { ...mock.shelf.find((b) => b.bookUrl === 'mock://book/text') }
    await page.goto(`${baseUrl}/#/search`, { waitUntil: 'networkidle' })
    await page.locator('input').first().fill('测试文字小说')
    await page.locator('input').first().press('Enter')
    await page.getByText('测试文字小说', { exact: true }).first().click()
    await page.waitForURL(/#\/book-info/)
    assert.equal(
      (await page.locator('.shelf-btn').textContent())?.trim(),
      '放入书架',
      'Same-name-different-source must NOT appear as in bookshelf',
    )
    await page.locator('.shelf-btn').click()
    await page.waitForFunction(
      () => document.querySelector('.web-toast--error')?.textContent?.includes('书架已有同名书，请先换源或移出'),
      undefined,
      { timeout: 5000 },
    )

    const savesBeforeAltRead = mock.savedProgressRequests.length
    await page.locator('.read-btn').click()
    await page.waitForURL(/#\/chapter/)
    await page.waitForSelector('[data-paragraph-index="2"]')
    await page.keyboard.press('ArrowRight')
    await page.waitForFunction(() => document.querySelector('.title')?.textContent?.includes('第二章 渡口'))
    await page.waitForTimeout(250)
    assert.equal(
      mock.savedProgressRequests.length,
      savesBeforeAltRead,
      'Reading same-name-different-source temporary book must NOT write shelf book progress',
    )
    const shelfBookAfter = mock.shelf.find((b) => b.bookUrl === 'mock://book/text')
    assert.equal(shelfBookAfter.durChapterIndex, shelfBookBefore.durChapterIndex)
    assert.equal(shelfBookAfter.durChapterPos, shelfBookBefore.durChapterPos)

    assert.equal(consoleErrors.length, 0, `Unexpected page errors: ${consoleErrors.join('; ')}`)
    console.log('[E2E progress-sync] ALL SCENARIOS PASSED!')
  } finally {
    await browser.close()
    mock.wsServer.close()
    mock.server.close()
  }
}

main().catch((err) => {
  console.error('[E2E progress-sync] FAILED:', err)
  process.exit(1)
})
