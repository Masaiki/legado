import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import API from '@/api'
import type { BookChapter, BookProgress } from '@/book'
import { useBookStore } from '@/store'

type SaveBody = BookProgress & { baseDurChapterTime: number; writeMode: string }

let visibility: DocumentVisibilityState = 'visible'

function setup() {
  const store = useBookStore()
  store.catalog = [
    { index: 0, title: '第一章' },
    { index: 1, title: '第二章' },
  ] as BookChapter[]
  store.setReadingBook({ bookUrl: 'u', name: 'N', author: 'A', chapterIndex: 0, chapterPos: 0 } as never, 100)
  return store
}

function okResponse(progress: BookProgress) {
  return { data: { isSuccess: true, errorMsg: '', data: { status: 'saved', progress, cloud: 'uploaded' } } }
}

describe('bookStore 进度保存与 beacon', () => {
  const beacons: SaveBody[] = []

  beforeEach(() => {
    setActivePinia(createPinia())
    beacons.length = 0
    visibility = 'visible'
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility)
    vi.spyOn(API, 'saveBookProgressWithBeacon').mockImplementation(body => {
      beacons.push(body as SaveBody)
      return true
    })
  })

  afterEach(() => vi.restoreAllMocks())

  it('pagehide 连续兜底只使用最后确认的基准', () => {
    const store = setup()
    visibility = 'hidden'
    store.recordReadingProgress(0, 10)
    store.flushBookProgressBeacon()
    store.recordReadingProgress(0, 20)
    store.flushBookProgressBeacon()
    expect(beacons.map(body => body.baseDurChapterTime)).toEqual([100, 100])
  })

  it('隐藏时串行保存，另一设备的进度冲突会阻止第二次写回', async () => {
    const store = setup()
    visibility = 'hidden'
    const remote: BookProgress = {
      name: 'N', author: 'A', durChapterIndex: 1, durChapterPos: 5,
      durChapterTitle: '第二章', durChapterTime: 150,
    }
    let reply!: (response: Response) => void
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockReturnValue(new Promise(resolve => { reply = resolve }))
    store.recordReadingProgress(0, 10)
    const first = store.saveBookProgress()
    store.recordReadingProgress(0, 20)
    const second = store.saveBookProgress()

    expect(beacons).toHaveLength(0)
    await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1))
    const options = fetchSpy.mock.calls[0][1]
    expect(options?.keepalive).toBe(true)
    expect(JSON.parse(String(options?.body))).toMatchObject({ baseDurChapterTime: 100, durChapterPos: 10 })
    reply(Response.json({ isSuccess: true, errorMsg: '', data: { status: 'conflict', progress: remote } }))
    await Promise.all([first, second])

    expect(store.progressConflict).toEqual(remote)
    expect(store.progressSessions[JSON.stringify(['N', 'A'])].base).toBe(100)
    expect(fetchSpy).toHaveBeenCalledTimes(1)
  })

  it('隐藏时仅在保存获确认后用新的基准发送最新位置', async () => {
    const store = setup()
    visibility = 'hidden'
    let reply!: (response: Response) => void
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockReturnValueOnce(new Promise(resolve => { reply = resolve }))
      .mockImplementation(async (_url, options) => Response.json(okResponse(JSON.parse(String(options?.body))).data))
    store.recordReadingProgress(0, 10)
    const saved = store.saveBookProgress()
    store.recordReadingProgress(0, 20)
    void store.saveBookProgress()
    expect(beacons).toHaveLength(0)
    await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1))
    const first = JSON.parse(String(fetchSpy.mock.calls[0][1]?.body))
    expect(first.baseDurChapterTime).toBe(100)
    reply(Response.json(okResponse(first).data))
    await saved
    expect(fetchSpy).toHaveBeenCalledTimes(2)
    expect(JSON.parse(String(fetchSpy.mock.calls[1][1]?.body))).toMatchObject({
      baseDurChapterTime: first.durChapterTime, durChapterPos: 20,
    })
    expect(fetchSpy.mock.calls[1][1]?.keepalive).toBe(true)
  })

  it('回前台后服务端报告的较新进度是本页 beacon 时推进基准重试，不提示冲突', async () => {
    const store = setup()
    visibility = 'hidden'
    store.recordReadingProgress(0, 10)
    store.flushBookProgressBeacon()
    const own = beacons[0]
    visibility = 'visible'
    store.recordReadingProgress(0, 30)
    const save = vi.spyOn(API, 'saveBookProgress')
      .mockResolvedValueOnce({ data: { isSuccess: true, data: { status: 'conflict', progress: { ...own } } } } as never)
      .mockImplementationOnce(async body => okResponse(body as BookProgress) as never)
    await store.saveBookProgress()
    expect(save).toHaveBeenCalledTimes(2)
    expect((save.mock.calls[1][0] as SaveBody).baseDurChapterTime).toBe(own.durChapterTime)
    expect(store.progressSessions[JSON.stringify(['N', 'A'])].conflict).toBeUndefined()
  })

  it('无作者书：服务端省略 author 的冲突进度也能被接受（key 视缺失为空串）', async () => {
    const store = useBookStore()
    store.catalog = [{ index: 0, title: '第一章' }, { index: 1, title: '第二章' }] as BookChapter[]
    store.setReadingBook({ bookUrl: 'u', name: 'N', author: '', chapterIndex: 0, chapterPos: 0 } as never, 100)
    store.recordReadingProgress(0, 30)
    const foreign = { name: 'N', durChapterIndex: 1, durChapterPos: 5, durChapterTitle: '第二章', durChapterTime: 200 } as BookProgress
    vi.spyOn(API, 'saveBookProgress')
      .mockResolvedValueOnce({ data: { isSuccess: true, data: { status: 'conflict', progress: foreign } } } as never)
    await store.saveBookProgress()
    expect(store.progressSessions[JSON.stringify(['N', ''])].conflict).toEqual(foreign)
    store.acceptProgressConflict(foreign, 1)
    expect(store.progressSessions[JSON.stringify(['N', ''])].conflict).toBeUndefined()
  })

  it('目录请求期间同一本书的目录被更新的加载写入时，使用已写入的目录而不是报失效', async () => {
    const store = setup()
    store.catalog = []
    store.catalogIdentity = ''
    const fresh = [{ index: 0, title: '甲' }, { index: 1, title: '乙' }] as BookChapter[]
    let resolve!: (v: unknown) => void
    vi.spyOn(API, 'getChapterList').mockReturnValue(new Promise(r => { resolve = r }) as never)
    const pending = store.loadWebCatalog(store.readingBook)
    // 书籍详情页迟到的响应写入同一本书的目录并推进代次
    store.catalog = fresh
    store.catalogIdentity = 'u\u0000'
    store.catalogGeneration++
    resolve({ data: { isSuccess: true, data: [{ index: 0, title: '旧' }] } })
    await expect(pending).resolves.toEqual(fresh)
  })

  it('较新进度来自别的设备时保留冲突、停止写回', async () => {
    const store = setup()
    store.recordReadingProgress(0, 30)
    const foreign: BookProgress = {
      name: 'N', author: 'A', durChapterIndex: 1, durChapterPos: 5, durChapterTitle: '第二章', durChapterTime: 999_999_999_999_9,
    }
    const save = vi.spyOn(API, 'saveBookProgress')
      .mockResolvedValueOnce({ data: { isSuccess: true, data: { status: 'conflict', progress: foreign } } } as never)
    await store.saveBookProgress()
    expect(save).toHaveBeenCalledTimes(1)
    expect(store.progressSessions[JSON.stringify(['N', 'A'])].conflict).toEqual(foreign)
  })

  it('选择「留在这里」后以 writeMode=force 写入并清除冲突，后续可继续自动保存', async () => {
    const store = setup()
    store.recordReadingProgress(0, 30)
    const foreign: BookProgress = {
      name: 'N', author: 'A', durChapterIndex: 1, durChapterPos: 5, durChapterTitle: '第二章', durChapterTime: 500,
    }
    const save = vi.spyOn(API, 'saveBookProgress')
      .mockResolvedValueOnce({ data: { isSuccess: true, data: { status: 'conflict', progress: foreign } } } as never)
      .mockImplementation(async body => okResponse(body as BookProgress) as never)

    await store.saveBookProgress()
    expect(store.progressConflict).toEqual(foreign)

    await store.keepProgressConflict(foreign)
    expect(store.progressConflict).toBeUndefined()
    const forceCall = save.mock.calls[1][0] as SaveBody
    expect(forceCall.writeMode).toBe('force')
    expect(forceCall.durChapterIndex).toBe(0)
    expect(forceCall.durChapterPos).toBe(30)
    expect(forceCall.durChapterTime).toBeGreaterThan(foreign.durChapterTime)
    expect(store.progressSessions[JSON.stringify(['N', 'A'])].base).toBe(forceCall.durChapterTime)

    store.recordReadingProgress(0, 60)
    await store.saveBookProgress()
    expect(save).toHaveBeenCalledTimes(3)
    const nextCall = save.mock.calls[2][0] as SaveBody
    expect(nextCall.writeMode).toBe('auto')
    expect(nextCall.baseDurChapterTime).toBe(forceCall.durChapterTime)
    expect(nextCall.durChapterPos).toBe(60)
  })

  it('新书以服务端书架行时间为基准时，首次保存不会误报冲突', async () => {
    const store = useBookStore()
    store.catalog = [{ index: 0, title: '第一章' }, { index: 1, title: '第二章' }] as BookChapter[]
    vi.spyOn(API, 'getBookShelf').mockResolvedValueOnce({
      data: {
        isSuccess: true,
        errorMsg: '',
        data: [{
          bookUrl: 'u-new',
          name: '新书',
          author: '作者',
          durChapterIndex: 0,
          durChapterPos: 0,
          durChapterTime: 8_000,
          durChapterTitle: '第一章',
        }],
      },
    } as never)

    const serverBook = await store.fetchShelfBook('u-new')
    expect(serverBook?.durChapterTime).toBe(8_000)
    store.setReadingBook(
      { bookUrl: 'u-new', name: '新书', author: '作者', chapterIndex: 0, chapterPos: 0 } as never,
      serverBook!.durChapterTime,
    )
    const save = vi.spyOn(API, 'saveBookProgress')
      .mockImplementationOnce(async body => okResponse(body as BookProgress) as never)
    store.recordReadingProgress(0, 40)
    await store.saveBookProgress()
    expect((save.mock.calls[0][0] as SaveBody).baseDurChapterTime).toBe(8_000)
    expect(store.progressConflict).toBeUndefined()
  })

  it('回前台检查：服务端时间更新且位置不同触发冲突；非零正负位置相同仅推进基准', async () => {
    const store = setup()
    store.setReadingBook({ bookUrl: 'u', name: 'N', author: 'A', chapterIndex: 0, chapterPos: 250 } as never, 100)
    const shelfSpy = vi.spyOn(API, 'getBookShelf')
      .mockResolvedValueOnce({
        data: {
          isSuccess: true,
          errorMsg: '',
          data: [{
            bookUrl: 'u', name: 'N', author: 'A',
            durChapterIndex: 0, durChapterPos: -250, durChapterTime: 200, durChapterTitle: '第一章',
          }],
        },
      } as never)
      .mockResolvedValueOnce({
        data: {
          isSuccess: true,
          errorMsg: '',
          data: [{
            bookUrl: 'u', name: 'N', author: 'A',
            durChapterIndex: 1, durChapterPos: 50, durChapterTime: 300, durChapterTitle: '第二章',
          }],
        },
      } as never)

    await store.checkForegroundProgressConflict()
    expect(store.progressConflict).toBeUndefined()
    expect(store.progressSessions[JSON.stringify(['N', 'A'])].base).toBe(200)

    await store.checkForegroundProgressConflict()
    expect(shelfSpy).toHaveBeenCalledTimes(2)
    expect(store.progressConflict).toMatchObject({
      durChapterIndex: 1,
      durChapterPos: 50,
      durChapterTime: 300,
    })
  })

  it('连续两次保存失败后，下一次保存仍可恢复尝试而不永久锁死', async () => {
    const store = setup()
    const save = vi.spyOn(API, 'saveBookProgress')
      .mockRejectedValueOnce(new Error('net1'))
      .mockRejectedValueOnce(new Error('net2'))
      .mockImplementationOnce(async body => okResponse(body as BookProgress) as never)

    store.recordReadingProgress(0, 15)
    await store.saveBookProgress()
    await store.saveBookProgress()
    await store.saveBookProgress()
    expect(save).toHaveBeenCalledTimes(3)
    expect(store.progressSessions[JSON.stringify(['N', 'A'])].pending).toBeUndefined()
  })

  it('临时书（isSeachBook=true）不触发 saveBookProgress 和前台冲突检查', async () => {
    const store = useBookStore()
    store.catalog = [{ index: 0, title: '第一章' }] as BookChapter[]
    store.setReadingBook(
      { bookUrl: 'u-temp', name: 'N', author: 'A', chapterIndex: 0, chapterPos: 0, isSeachBook: true } as never,
      0,
    )
    const save = vi.spyOn(API, 'saveBookProgress')
    const shelf = vi.spyOn(API, 'getBookShelf')
    store.recordReadingProgress(0, 25)
    await store.saveBookProgress()
    await store.checkForegroundProgressConflict()
    expect(save).not.toHaveBeenCalled()
    expect(shelf).not.toHaveBeenCalled()
  })

  it('「留在这里」首次传输失败及云失败时保留 force 意图，直到确认上传后再恢复 auto', async () => {
    const store = setup()
    store.recordReadingProgress(0, 30)
    const foreign: BookProgress = {
      name: 'N', author: 'A', durChapterIndex: 1, durChapterPos: 5, durChapterTitle: '第二章', durChapterTime: 500,
    }
    const save = vi.spyOn(API, 'saveBookProgress')
      .mockResolvedValueOnce({ data: { isSuccess: true, data: { status: 'conflict', progress: foreign } } } as never)
      .mockRejectedValueOnce(new Error('offline'))
      .mockImplementationOnce(async body => ({
        data: { isSuccess: true, errorMsg: '', data: { status: 'saved', progress: body, cloud: 'failed' } },
      }) as never)
      .mockImplementation(async body => okResponse(body as BookProgress) as never)

    await store.saveBookProgress()
    await store.keepProgressConflict(foreign)
    expect(store.progressConflict).toBeUndefined()

    // 离页 beacon 也要带上 force 意图
    visibility = 'hidden'
    store.flushBookProgressBeacon()
    expect(beacons[0].writeMode).toBe('force')
    visibility = 'visible'

    // 第二次调用本地落库但云失败：下一次重试仍应坚持 force，直到 cloud='uploaded'
    await store.saveBookProgress()
    expect((save.mock.calls[2][0] as SaveBody).writeMode).toBe('force')
    expect(store.progressSessions[JSON.stringify(['N', 'A'])].pending).toBeDefined()

    await store.saveBookProgress()
    expect((save.mock.calls[3][0] as SaveBody).writeMode).toBe('force')
    expect(store.progressSessions[JSON.stringify(['N', 'A'])].pending).toBeUndefined()

    // 确认上云后的下一次新移动恢复 auto
    store.recordReadingProgress(0, 90)
    await store.saveBookProgress()
    expect((save.mock.calls[4][0] as SaveBody).writeMode).toBe('auto')
  })

  it('冲突存在时 recordReadingProgress 不得改写 readingBook 游标；不可解章节不反复弹同一提示', async () => {
    const store = setup()
    store.recordReadingProgress(0, 20)
    const foreign: BookProgress = {
      name: 'N', author: 'A', durChapterIndex: 99, durChapterPos: 5, durChapterTitle: '第百章', durChapterTime: 500,
    }
    vi.spyOn(API, 'saveBookProgress')
      .mockResolvedValueOnce({ data: { isSuccess: true, data: { status: 'conflict', progress: foreign } } } as never)
    await store.saveBookProgress()
    expect(store.progressConflict).toEqual(foreign)

    store.recordReadingProgress(1, 100)
    expect(store.readingBook.chapterIndex).toBe(0)
    expect(store.readingBook.chapterPos).toBe(20)

    // 不可解冲突只抑制同时间的前台重复弹窗，不推进 base
    store.markUnresolvableConflict(foreign)
    expect(store.progressConflict).toBeUndefined()
    expect(store.progressSessions[JSON.stringify(['N', 'A'])].base).toBe(100)
    vi.spyOn(API, 'getBookShelf').mockResolvedValueOnce({
      data: { isSuccess: true, errorMsg: '', data: [{ bookUrl: 'u', ...foreign }] },
    } as never)
    await store.checkForegroundProgressConflict()
    expect(store.progressConflict).toBeUndefined()
  })

  it('POST 持续失败而 GET 恢复时，回前台仍能检查远端冲突；重开会话后丢弃旧请求', async () => {
    const store = setup()
    store.recordReadingProgress(0, 20)
    vi.spyOn(API, 'saveBookProgress').mockRejectedValue(new Error('post broken'))
    let resolveShelf!: (v: unknown) => void
    const shelfSpy = vi.spyOn(API, 'getBookShelf')
      .mockResolvedValueOnce({
        data: {
          isSuccess: true,
          errorMsg: '',
          data: [{
            bookUrl: 'u', name: 'N', author: 'A',
            durChapterIndex: 1, durChapterPos: 50, durChapterTime: 300, durChapterTitle: '第二章',
          }],
        },
      } as never)
      .mockReturnValueOnce(new Promise(r => { resolveShelf = r }) as never)

    await store.checkForegroundProgressConflict()
    expect(shelfSpy).toHaveBeenCalledTimes(1)
    expect(store.progressConflict?.durChapterIndex).toBe(1)

    // 模拟用户退出并重开同本书：在途旧前台检查响应不得污染新会话
    store.setReadingBook({ bookUrl: 'u', name: 'N', author: 'A', chapterIndex: 1, chapterPos: 50 } as never, 300)
    const pendingCheck = store.checkForegroundProgressConflict()
    store.setReadingBook({ bookUrl: 'u', name: 'N', author: 'A', chapterIndex: 1, chapterPos: 50 } as never, 300)
    resolveShelf({
      data: {
        isSuccess: true,
        errorMsg: '',
        data: [{
          bookUrl: 'u', name: 'N', author: 'A',
          durChapterIndex: 0, durChapterPos: 0, durChapterTime: 999, durChapterTitle: '第一章',
        }],
      },
    })
    await pendingCheck
    expect(store.progressConflict).toBeUndefined()
  })
})
