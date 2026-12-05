import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const webDir = path.resolve(__dirname, '..')
const distHtmlPath = path.join(webDir, 'dist', 'index.html')
const fixtureMp3Path = path.join(__dirname, 'fixtures', 'edge-live-0.mp3')
const externalScreenshotDir = '/Users/bytedance/VirtualSpace/space1/docs/.scratch/web-read-aloud/m3'
const screenshotDir = fs.existsSync(path.dirname(externalScreenshotDir))
  ? externalScreenshotDir
  : path.join(__dirname, 'screenshots')

fs.mkdirSync(screenshotDir, { recursive: true })

if (!fs.existsSync(distHtmlPath)) {
  throw new Error(`Missing built dist/index.html at ${distHtmlPath}. Run "pnpm build-only" first.`)
}

const distHtml = fs.readFileSync(distHtmlPath)
const faviconPath = path.join(webDir, 'favicon.ico')
const faviconBytes = fs.existsSync(faviconPath) ? fs.readFileSync(faviconPath) : Buffer.alloc(0)
const mp3Bytes = fs.readFileSync(fixtureMp3Path)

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
    paragraphs: [
      '　　清晨的薄雾笼罩着山谷，远处的钟声缓缓传来。',
      '　　林风推开木窗，深吸一口微凉的空气，整理好行囊准备出发。',
      '　　沿着石阶向下走了约莫半个时辰，溪水潺潺声渐渐清晰起来。',
      '　　他在溪畔停下脚步，望向对岸那座被古树掩映的石桥。',
      '　　石桥另一端传来微弱的马蹄声，似乎有远方来客正赶往镇上。',
      '　　微风吹过枝梢，几片落叶飘落水面，顺着清澈的溪流向远方漂去。',
    ],
  },
  {
    title: '第二章 渡口',
    paragraphs: [
      '　　过了石桥便是渡口，木船在岸边轻轻摇晃。',
      '　　船夫抬头看了一眼天色，点头示意他尽早登船。',
    ],
  },
  {
    title: '第三章 终章',
    paragraphs: ['　　夕阳西下时，小船终于靠岸，远处的灯火逐一亮起。'],
  },
]

const books = [
  {
    bookUrl: 'mock://book/text',
    name: '测试文字小说',
    author: '测试作者',
    origin: 'mock-text',
    type: 8,
    durChapterIndex: 0,
    durChapterPos: 0,
    durChapterTime: 1700000000000,
    durChapterTitle: textChapters[0].title,
    latestChapterTitle: textChapters[2].title,
    totalChapterNum: textChapters.length,
  },
  {
    bookUrl: 'mock://book/comic',
    name: '测试漫画',
    author: '画师',
    origin: 'mock-comic',
    type: 64,
    durChapterIndex: 0,
    durChapterPos: 0,
    durChapterTime: 1700000000000,
    durChapterTitle: '第一话',
    totalChapterNum: 1,
  },
  {
    bookUrl: 'mock://book/audio',
    name: '测试有声书',
    author: '主播',
    origin: 'mock-audio',
    type: 32,
    durChapterIndex: 0,
    durChapterPos: 0,
    durChapterTime: 1700000000000,
    durChapterTitle: '第01集',
    totalChapterNum: 1,
  },
  {
    bookUrl: 'mock://book/video',
    name: '测试视频',
    author: '导演',
    origin: 'mock-video',
    type: 2048,
    durChapterIndex: 0,
    durChapterPos: 0,
    durChapterTime: 1700000000000,
    durChapterTitle: '第01集',
    totalChapterNum: 1,
  },
]

function createMockServer() {
  let theme = 0
  const synthRequests = []
  const savedProgressRequests = []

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
    if (pathname === '/favicon.ico' || pathname === '/image') {
      res.writeHead(200, { 'Content-Type': 'image/x-icon' })
      res.end(faviconBytes)
      return
    }
    if (pathname === '/getReadConfig') {
      sendJson({
        isSuccess: true,
        errorMsg: '',
        data: JSON.stringify({
          theme,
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
    if (pathname === '/saveReadConfig') {
      await readBody()
      sendJson({ isSuccess: true, errorMsg: '', data: '' })
      return
    }
    if (pathname === '/getGroups') {
      sendJson({ isSuccess: true, errorMsg: '', data: [] })
      return
    }
    if (pathname === '/getBookshelf') {
      sendJson({ isSuccess: true, errorMsg: '', data: books })
      return
    }
    if (
      pathname === '/getSources' ||
      pathname === '/getSource' ||
      pathname === '/getBookSources' ||
      pathname === '/getBookSource'
    ) {
      const isList = pathname === '/getSources' || pathname === '/getBookSources'
      sendJson({ isSuccess: true, errorMsg: '', data: isList ? [] : null })
      return
    }
    if (pathname === '/getChapterList') {
      const bookUrl = reqUrl.searchParams.get('url') || ''
      if (bookUrl === 'mock://book/text') {
        sendJson({
          isSuccess: true,
          errorMsg: '',
          data: textChapters.map((c, index) => ({
            index,
            title: c.title,
            url: `mock://ch/${index}`,
            isVolume: false,
            baseUrl: bookUrl,
            bookUrl,
          })),
        })
        return
      }
      const book = books.find((b) => b.bookUrl === bookUrl)
      sendJson({
        isSuccess: true,
        errorMsg: '',
        data: [
          {
            index: 0,
            title: book?.durChapterTitle || '第一章',
            url: `${bookUrl}/0`,
            isVolume: false,
            baseUrl: bookUrl,
            bookUrl,
          },
        ],
      })
      return
    }
    if (pathname === '/getBookContent') {
      const bookUrl = reqUrl.searchParams.get('url') || ''
      const idx = Number(reqUrl.searchParams.get('index') || 0)
      const offsetMap = reqUrl.searchParams.get('offsetMap')
      if (bookUrl === 'mock://book/text') {
        const chap = textChapters[idx]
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
      if (bookUrl === 'mock://book/comic') {
        sendJson({ isSuccess: true, errorMsg: '', data: '<img src="/favicon.ico">' })
        return
      }
      if (bookUrl === 'mock://book/audio') {
        sendJson({ isSuccess: true, errorMsg: '', data: '/mock-audio.mp3' })
        return
      }
      if (bookUrl === 'mock://book/video') {
        sendJson({ isSuccess: true, errorMsg: '', data: '/mock-video.mp4' })
        return
      }
    }
    if (pathname === '/mock-audio.mp3') {
      res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Content-Length': String(mp3Bytes.length) })
      res.end(mp3Bytes)
      return
    }
    if (pathname === '/mock-video.mp4') {
      res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': '0' })
      res.end()
      return
    }
    if (pathname === '/saveBookProgress') {
      const raw = await readBody()
      try {
        const payload = JSON.parse(raw)
        savedProgressRequests.push(payload)
        sendJson({
          isSuccess: true,
          errorMsg: '',
          data: { status: 'saved', progress: payload, cloud: 'disabled' },
        })
      } catch {
        sendJson({ isSuccess: false, errorMsg: 'bad json', data: null }, 400)
      }
      return
    }
    if (pathname === '/getTtsCapabilities') {
      sendJson({
        isSuccess: true,
        errorMsg: '',
        data: {
          version: 1,
          edge: { available: true },
          http: { available: true, sourceCount: 1 },
          limits: {
            maxTextLength: 1000,
            minRate: 0.5,
            maxRate: 3.0,
            rateStep: 0.1,
            perClientConcurrency: 2,
          },
        },
      })
      return
    }
    if (pathname === '/getTtsVoices') {
      sendJson({
        isSuccess: true,
        errorMsg: '',
        data: [
          { id: 'zh-CN-XiaoxiaoNeural', name: '晓晓', locale: 'zh-CN' },
          { id: 'zh-CN-YunxiNeural', name: '云希', locale: 'zh-CN' },
        ],
      })
      return
    }
    if (pathname === '/getHttpTtsSources') {
      sendJson({
        isSuccess: true,
        errorMsg: '',
        data: [{ id: '1700000000000', name: '测试 HTTP 源', available: true }],
      })
      return
    }
    if (pathname === '/synthesizeTts' && req.method === 'POST') {
      const raw = await readBody()
      synthRequests.push(JSON.parse(raw))
      res.writeHead(200, {
        'Content-Type': 'audio/mpeg',
        'Content-Length': String(mp3Bytes.length),
        'Cache-Control': 'private, no-store',
      })
      res.end(mp3Bytes)
      return
    }

    res.writeHead(404)
    res.end('Not found')
  })

  return {
    server,
    setTheme(nextTheme) {
      theme = nextTheme
    },
    synthRequests,
    savedProgressRequests,
  }
}

async function openReaderBook(page, baseUrl, book) {
  await page.goto(`${baseUrl}/#/shelf`, { waitUntil: 'networkidle' })
  await page.getByText(book.name, { exact: true }).first().click()
  await page.waitForURL(/#\/book-info/)
  await page.locator('button, .action-btn, .read-btn').filter({ hasText: /开始阅读|继续阅读/ }).first().click()
  await page.waitForURL(/#\/chapter/)
  await page.waitForSelector('.chapter-wrapper')
}

async function launchBrowser() {
  const candidates = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  ]
  const launchOpts = {
    headless: true,
    args: ['--autoplay-policy=no-user-gesture-required', '--no-sandbox'],
  }
  for (const executablePath of candidates) {
    if (fs.existsSync(executablePath)) {
      return chromium.launch({ ...launchOpts, executablePath })
    }
  }
  return chromium.launch(launchOpts)
}

async function main() {
  const mock = createMockServer()
  await new Promise((resolve) => mock.server.listen(0, '127.0.0.1', resolve))
  const address = mock.server.address()
  const baseUrl = `http://127.0.0.1:${address.port}`

  const browser = await launchBrowser()
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 } })
  const page = await context.newPage()

  const consoleErrors = []
  page.on('pageerror', (err) => {
    console.error('[PAGEERROR]', err.message)
    consoleErrors.push(err.message)
  })
  page.on('console', (msg) => {
    if (msg.type() === 'error' || msg.type() === 'warning') {
      console.log(`[BROWSER ${msg.type()}]`, msg.text())
    }
  })
  page.on('response', (res) => {
    if (res.status() >= 400) {
      console.log(`[HTTP ${res.status()}]`, res.url())
    }
  })

  try {
    // 1. Text book: open panel without auto-synthesizing, play/pause/resume/stop, highlight, skip
    await openReaderBook(page, baseUrl, books[0], 0, 0)
    await page.waitForSelector('[data-testid="read-aloud-entry"]')
    await page.waitForSelector('[data-paragraph-index="0"]', { timeout: 5000 })

    // Check headless system voices count honestly
    const headlessVoicesCount = await page.evaluate(() => {
      return 'speechSynthesis' in window ? window.speechSynthesis.getVoices().length : -1
    })
    console.log(`[E2E] headless speechSynthesis voices count: ${headlessVoicesCount}`)

    // Not in read-aloud mode: no per-paragraph entry and no reserved right gutter in the text column
    assert.equal(await page.locator('.para-read-aloud-btn').count(), 0, 'No paragraph buttons before read-aloud mode')
    const paraPadding = await page.$eval('[data-paragraph-index="0"]', (el) => getComputedStyle(el).paddingRight)
    assert.equal(paraPadding, '10px', 'Paragraph must not reserve a 28px gutter for the read-aloud button')

    // Open panel -> MUST NOT auto-synthesize
    await page.click('[data-testid="read-aloud-entry"]')
    await page.waitForSelector('[data-testid="read-aloud-panel"]')
    assert.ok(await page.locator('.para-read-aloud-btn').count() > 0, 'Paragraph buttons appear in read-aloud mode')
    assert.equal(mock.synthRequests.length, 0, 'Opening panel must not auto-synthesize')

    // Click play -> audio plays & paragraph 0 highlighted
    await page.click('[data-testid="ra-play-pause"]')
    await page.waitForSelector('.chapter-para.is-read-aloud-active[data-paragraph-index="0"]')
    assert.ok(mock.synthRequests.length > 0, 'Play should trigger TTS synthesis')

    // Pause & resume
    await page.click('[data-testid="ra-play-pause"]')
    await page.waitForFunction(() =>
      document.querySelector('[data-testid="read-aloud-panel"]')?.textContent?.includes('已暂停'),
    )
    await page.click('[data-testid="ra-play-pause"]')
    await page.waitForFunction(() =>
      document.querySelector('[data-testid="read-aloud-panel"]')?.textContent?.includes('正在朗读'),
    )

    // Next / Prev paragraph skip
    await page.click('[data-testid="ra-next"]')
    await page.waitForSelector('.chapter-para.is-read-aloud-active[data-paragraph-index="1"]')
    await page.click('[data-testid="ra-prev"]')
    await page.waitForSelector('.chapter-para.is-read-aloud-active[data-paragraph-index="0"]')

    // Explicit paragraph start button (paragraph 2)
    await page.click('[data-testid="para-read-btn-2"]', { force: true })
    await page.waitForSelector('.chapter-para.is-read-aloud-active[data-paragraph-index="2"]')

    // Manual scroll during playback -> pauses follow & shows "恢复跟随", does NOT write scroll progress
    const countBeforeScroll = mock.savedProgressRequests.length
    await page.evaluate(() => {
      window.dispatchEvent(new WheelEvent('wheel', { deltaY: 200 }))
      window.scrollBy(0, 120)
    })
    await page.waitForSelector('[data-testid="ra-resume-follow"]')
    await page.waitForTimeout(250)
    assert.equal(
      mock.savedProgressRequests.length,
      countBeforeScroll,
      'Manual scroll during playback must not save scroll progress',
    )
    await page.click('[data-testid="ra-resume-follow"]')
    await page.waitForFunction(
      () => !document.querySelector('[data-testid="ra-resume-follow"]'),
    )

    // Expand settings, change voice & rate, verify localStorage persistence across reload, collapse without stopping
    await page.click('[data-testid="ra-toggle-expand"]')
    await page.waitForSelector('[data-testid="ra-expanded-section"]')
    await page.selectOption('[data-testid="ra-edge-voice-select"]', 'zh-CN-YunxiNeural')
    await page.evaluate(() => {
      const slider = document.querySelector('[data-testid="ra-rate-slider"]')
      for (const v of ['1.2', '1.3', '1.4', '1.5']) {
        slider.value = v
        slider.dispatchEvent(new Event('input', { bubbles: true }))
      }
    })
    // 拖动中只更新显示值，不提交设置（避免逐步重新合成触发 429）
    assert.equal((await page.textContent('[data-testid="ra-rate-value"]'))?.trim(), '1.5x')
    assert.notEqual(
      await page.evaluate(() => JSON.parse(localStorage.getItem('legado.web.readAloud.v1') || '{}').rate),
      1.5,
    )
    await page.evaluate(() => {
      document.querySelector('[data-testid="ra-rate-slider"]').dispatchEvent(new Event('change', { bubbles: true }))
    })
    const savedSettings = await page.evaluate(() =>
      JSON.parse(localStorage.getItem('legado.web.readAloud.v1') || '{}'),
    )
    assert.equal(savedSettings.edgeVoiceId, 'zh-CN-YunxiNeural')
    assert.equal(savedSettings.rate, 1.5)

    // Collapse & hide panel -> playback must continue
    await page.click('[data-testid="ra-toggle-expand"]')
    await page.click('[data-testid="ra-close"]')
    await page.waitForSelector('[data-testid="read-aloud-entry"].is-read-aloud-on')

    // Stop playback
    await page.click('[data-testid="read-aloud-entry"]')
    await page.click('[data-testid="ra-stop"]')
    await page.waitForFunction(
      () => !document.querySelector('.chapter-para.is-read-aloud-active'),
    )

    // Full page reload from shelf -> reopen book, verify settings persisted
    await page.goto(`${baseUrl}/#/shelf`, { waitUntil: 'networkidle' })
    await page.reload({ waitUntil: 'networkidle' })
    await openReaderBook(page, baseUrl, books[0])
    await page.waitForSelector('[data-paragraph-index="0"]')
    await page.click('[data-testid="read-aloud-entry"]')
    await page.click('[data-testid="ra-toggle-expand"]')
    const rateText = await page.textContent('[data-testid="ra-rate-value"]')
    const voiceVal = await page.$eval('[data-testid="ra-edge-voice-select"]', (el) => el.value)
    assert.equal(rateText?.trim(), '1.5x')
    assert.equal(voiceVal, 'zh-CN-YunxiNeural')

    // Reset expanded state before auto-next test
    await page.click('[data-testid="ra-toggle-expand"]')

    // 2. Auto-advance from last paragraph of chapter 0 -> chapter 1 -> chapter 2 -> ends at last chapter
    await page.click('[data-testid="para-read-btn-5"]', { force: true })
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="ra-position-label"]')
          ?.textContent?.includes('2/3章'),
      undefined,
      { timeout: 10000 },
    )
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="ra-position-label"]')
          ?.textContent?.includes('3/3章'),
      undefined,
      { timeout: 10000 },
    )
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="read-aloud-panel"]')
          ?.textContent?.includes('本章/本书朗读已结束'),
      undefined,
      { timeout: 10000 },
    )

    // 3. Leaving route stops playback with zero residual audio/TTS requests
    await page.click('[data-testid="para-read-btn-0"]', { force: true })
    await page.waitForSelector('.chapter-para.is-read-aloud-active')
    await page.goto(`${baseUrl}/#/shelf`, { waitUntil: 'networkidle' })
    const synthCountAfterRouteLeave = mock.synthRequests.length
    await page.waitForTimeout(1600)
    assert.equal(
      mock.synthRequests.length,
      synthCountAfterRouteLeave,
      'No residual TTS synthesis after leaving reader route',
    )

    // 4. Non-text modes (comic / audio / video) must NOT show read-aloud entry or panel
    for (const nonTextBook of [books[1], books[2], books[3]]) {
      await openReaderBook(page, baseUrl, nonTextBook, 0, 0)
      const entryCount = await page.locator('[data-testid="read-aloud-entry"]').count()
      const panelCount = await page.locator('[data-testid="read-aloud-panel"]').count()
      assert.equal(entryCount, 0, `${nonTextBook.name} must not render read-aloud entry`)
      assert.equal(panelCount, 0, `${nonTextBook.name} must not render read-aloud panel`)
    }

    // 5. Narrow mobile viewport & dark mode screenshots
    await page.setViewportSize({ width: 390, height: 844 })
    await openReaderBook(page, baseUrl, books[0])
    // Return to Chapter 0 (6 paragraphs) via catalog dialog since previous run ended on Chapter 2
    await page.mouse.click(195, 200)
    await page.locator('.tool-icon').filter({ hasText: '目录' }).click()
    await page.getByText('第一章 云起').first().click()
    await page.waitForSelector('[data-paragraph-index="5"]')
    await page.waitForSelector('[data-testid="read-aloud-entry"]')
    await page.click('[data-testid="read-aloud-entry"]')
    await page.click('[data-testid="para-read-btn-5"]', { force: true })
    await page.waitForSelector('.chapter-para.is-read-aloud-active[data-paragraph-index="5"]')

    // Scroll to very bottom -> verify last paragraph is NOT covered by collapsed panel
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight))
    await page.waitForTimeout(150)
    const boxCheck = await page.evaluate(() => {
      const panel = document.querySelector('[data-testid="read-aloud-panel"]').getBoundingClientRect()
      const lastPara = document.querySelector('[data-paragraph-index="5"]').getBoundingClientRect()
      return { panelTop: panel.top, panelBottom: panel.bottom, lastParaBottom: lastPara.bottom }
    })
    assert.ok(boxCheck.panelBottom <= 845, 'Panel must stay inside mobile viewport')
    assert.ok(
      boxCheck.lastParaBottom <= boxCheck.panelTop + 2,
      `Last paragraph bottom (${boxCheck.lastParaBottom}) must not be covered by panel (${boxCheck.panelTop})`,
    )
    await page.screenshot({ path: path.join(screenshotDir, 'mobile-collapsed.png') })

    await page.click('[data-testid="ra-toggle-expand"]')
    await page.waitForSelector('[data-testid="ra-expanded-section"]')
    // Assert active highlighted paragraph is scrolled into view strictly above the expanded panel
    await page.waitForFunction(() => {
      const panel = document.querySelector('[data-testid="read-aloud-panel"]')?.getBoundingClientRect()
      const active = document
        .querySelector('.chapter-para.is-read-aloud-active')
        ?.getBoundingClientRect()
      return Boolean(panel && active && active.top >= 48 && active.bottom <= panel.top)
    })
    const expandedBoxCheck = await page.evaluate(() => {
      const panel = document.querySelector('[data-testid="read-aloud-panel"]').getBoundingClientRect()
      const active = document.querySelector('.chapter-para.is-read-aloud-active').getBoundingClientRect()
      return { panelTop: panel.top, activeTop: active.top, activeBottom: active.bottom }
    })
    assert.ok(
      expandedBoxCheck.activeBottom <= expandedBoxCheck.panelTop,
      `Active paragraph bottom (${expandedBoxCheck.activeBottom}) must be above expanded panel top (${expandedBoxCheck.panelTop})`,
    )
    await page.screenshot({ path: path.join(screenshotDir, 'mobile-expanded.png') })

    // Stop before switching to dark mode screenshot
    await page.click('[data-testid="ra-stop"]')

    // Dark mode (theme: 6) mobile & desktop screenshots
    mock.setTheme(6)
    const darkContext = await browser.newContext({ viewport: { width: 390, height: 844 } })
    const darkPage = await darkContext.newPage()
    await openReaderBook(darkPage, baseUrl, books[0])
    await darkPage.mouse.click(195, 200)
    await darkPage.locator('.tool-icon').filter({ hasText: '目录' }).click()
    await darkPage.getByText('第一章 云起').first().click()
    await darkPage.waitForSelector('[data-paragraph-index="0"]')
    await darkPage.click('[data-testid="read-aloud-entry"]')
    await darkPage.click('[data-testid="para-read-btn-0"]', { force: true })
    await darkPage.waitForSelector('.chapter-para.is-read-aloud-active[data-paragraph-index="0"]')
    await darkPage.click('[data-testid="ra-toggle-expand"]')
    await darkPage.waitForSelector('[data-testid="ra-expanded-section"]')
    await darkPage.screenshot({ path: path.join(screenshotDir, 'mobile-night.png') })

    await darkPage.setViewportSize({ width: 1280, height: 800 })
    await darkPage.waitForTimeout(150)
    await darkPage.screenshot({ path: path.join(screenshotDir, 'desktop-night.png') })
    await darkPage.click('[data-testid="ra-stop"]')
    await darkContext.close()

    assert.equal(consoleErrors.length, 0, `Unexpected page errors: ${consoleErrors.join('; ')}`)
    // Reload directly on a chapter page (refresh / opened URL): the catalog must load
    // (regression: "目录请求已失效" when readingBook was not registered before the catalog request)
    await openReaderBook(page, baseUrl, books[0])
    await page.waitForSelector('[data-paragraph-index="0"]')
    await page.reload({ waitUntil: 'networkidle' })
    await page.waitForSelector('[data-paragraph-index="0"]', { timeout: 10000 })
    assert.equal(consoleErrors.length, 0, `Unexpected page errors after reload: ${consoleErrors.join('; ')}`)

    // Touch device: no hover buttons; in read-aloud mode tapping a paragraph shows a floating
    // "从这段读" chip (overlay), and tapping the chip starts from that paragraph
    const touchContext = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
    const touchPage = await touchContext.newPage()
    touchPage.on('pageerror', (err) => consoleErrors.push(err.message))
    await openReaderBook(touchPage, baseUrl, books[0], 0, 0)
    await touchPage.waitForSelector('[data-paragraph-index="3"]')
    await touchPage.locator('[data-paragraph-index="3"] p').tap()
    await touchPage.waitForTimeout(200)
    assert.equal(await touchPage.locator('[data-testid="para-read-chip"]').count(), 0, 'No chip outside read-aloud mode')
    await touchPage.waitForSelector('[data-testid="read-aloud-entry"]')
    await touchPage.locator('[data-testid="read-aloud-entry"]').tap()
    await touchPage.waitForSelector('[data-testid="read-aloud-panel"]')
    const hoverNone = await touchPage.evaluate(() => matchMedia('(hover: none)').matches)
    if (hoverNone) {
      const btnDisplay = await touchPage.$eval('[data-paragraph-index="3"] .para-read-aloud-btn', (el) => getComputedStyle(el).display)
      assert.equal(btnDisplay, 'none', 'Hover-only paragraph buttons are hidden on touch devices')
    }
    await touchPage.locator('[data-paragraph-index="3"] p').tap()
    await touchPage.waitForSelector('[data-testid="para-read-chip"]')
    await touchPage.screenshot({ path: path.join(screenshotDir, 'mobile-touch-chip.png') })
    await touchPage.locator('[data-testid="para-read-chip"]').tap()
    await touchPage.waitForSelector('.chapter-para.is-read-aloud-active[data-paragraph-index="3"]')
    assert.equal(await touchPage.locator('[data-testid="para-read-chip"]').count(), 0, 'Chip hides after starting')
    await touchPage.screenshot({ path: path.join(screenshotDir, 'mobile-touch-chip-started.png') })
    await touchPage.locator('[data-testid="ra-stop"]').tap()
    await touchContext.close()
    assert.equal(consoleErrors.length, 0, `Unexpected page errors in touch scenario: ${consoleErrors.join('; ')}`)

    console.log('[E2E] ALL SCENARIOS PASSED!')
    console.log(`[E2E] Screenshots saved to ${screenshotDir}`)
  } finally {
    await browser.close()
    mock.server.close()
  }
}

main().catch((err) => {
  console.error('[E2E] FAILED:', err)
  process.exit(1)
})
