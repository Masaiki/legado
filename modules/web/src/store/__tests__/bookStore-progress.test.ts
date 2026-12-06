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
    const session = store.progressSessions[JSON.stringify(['N', 'A'])]
    expect(session.pendingAuto).toBeUndefined()
    expect(session.pendingForce).toBeUndefined()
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
    expect(store.progressSessions[JSON.stringify(['N', 'A'])].pendingForce).toBeDefined()

    await store.saveBookProgress()
    expect((save.mock.calls[3][0] as SaveBody).writeMode).toBe('force')
    expect(store.progressSessions[JSON.stringify(['N', 'A'])].pendingForce).toBeUndefined()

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

    // 不可解冲突只抑制同时间的前台与保存冲突重复弹窗，且始终保留写入保护（不推进 base）
    store.markUnresolvableConflict(foreign)
    expect(store.progressConflict).toBeUndefined()
    expect(store.progressSessions[JSON.stringify(['N', 'A'])].base).toBe(100)
    vi.spyOn(API, 'getBookShelf').mockResolvedValueOnce({
      data: { isSuccess: true, errorMsg: '', data: [{ bookUrl: 'u', ...foreign }] },
    } as never)
    await store.checkForegroundProgressConflict()
    expect(store.progressConflict).toBeUndefined()

    // R2-04: 继续滚动触发 POST 返回同一不可解冲突时也不得重弹同一弹窗，且 base 仍保持 100
    vi.spyOn(API, 'saveBookProgress').mockResolvedValueOnce({
      data: { isSuccess: true, data: { status: 'conflict', progress: foreign } },
    } as never)
    store.recordReadingProgress(0, 40)
    await store.saveBookProgress()
    expect(store.progressConflict).toBeUndefined()
    expect(store.progressSessions[JSON.stringify(['N', 'A'])].base).toBe(100)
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

  it('R2-10: 5s 书架单行查询透传 AbortSignal 并在超时后中止请求', async () => {
    vi.useFakeTimers()
    try {
      const store = setup()
      let capturedSignal: AbortSignal | undefined
      vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => {
        capturedSignal = init?.signal as AbortSignal | undefined
        return new Promise((_resolve, reject) => {
          capturedSignal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
        })
      })
      const pending = store.fetchShelfBook('u')
      expect(capturedSignal).toBeInstanceOf(AbortSignal)
      expect(capturedSignal?.aborted).toBe(false)
      await vi.advanceTimersByTimeAsync(5000)
      await expect(pending).resolves.toBeUndefined()
      expect(capturedSignal?.aborted).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('R2-10: 迟到的旧同书前台查询响应先校验代次，不得把新书架缓存回退为旧位置', async () => {
    const store = setup()
    store.shelf = [{
      bookUrl: 'u', name: 'N', author: 'A', durChapterIndex: 0, durChapterPos: 10, durChapterTime: 100,
    }] as never
    let reply!: (value: never) => void
    vi.spyOn(API, 'getBookShelf').mockReturnValueOnce(new Promise(resolve => { reply = resolve }))
    const checking = store.checkForegroundProgressConflict()
    store.setReadingBook({ ...store.readingBook, chapterPos: 120 }, 400)
    store.updateShelfProgress({
      name: 'N', author: 'A', durChapterIndex: 0, durChapterPos: 120, durChapterTime: 400,
    }, 'u')
    reply({
      data: {
        isSuccess: true,
        data: [{
          bookUrl: 'u', name: 'N', author: 'A', durChapterIndex: 0, durChapterPos: 20, durChapterTime: 200,
        }],
      },
    } as never)
    await checking
    expect(store.progressConflict).toBeUndefined()
    expect(store.readingBook.chapterPos).toBe(120)
    expect(store.shelf[0].durChapterPos).toBe(120)
  })

  it('R2-05(3): 正常无须上传返回的 cloud=skipped 不滞留待发快照', async () => {
    const store = setup()
    const spy = vi.spyOn(API, 'saveBookProgress').mockImplementation(async body => ({
      data: { isSuccess: true, errorMsg: '', data: { status: 'saved', progress: body, cloud: 'skipped' } },
    }) as never)
    vi.spyOn(API, 'getBookShelf').mockResolvedValue({
      data: {
        isSuccess: true,
        data: [{
          bookUrl: 'u', name: 'N', author: 'A', durChapterIndex: 0, durChapterPos: 20, durChapterTime: 100,
        }],
      },
    } as never)
    store.recordReadingProgress(0, 20)
    await store.saveBookProgress()
    await store.checkForegroundProgressConflict()
    await store.saveBookProgress()
    expect(spy).toHaveBeenCalledTimes(1)
  })

  it('R2-05(1): force 仅绑定用户确认的快照，后续新移动按 auto 排队写入', async () => {
    const store = setup()
    store.recordReadingProgress(0, 10)
    const spy = vi.spyOn(API, 'saveBookProgress')
      .mockRejectedValueOnce(new Error('mock network outage'))
      .mockImplementation(async body => okResponse(body as BookProgress) as never)
    await store.keepProgressConflict({
      name: 'N', author: 'A', durChapterIndex: 1, durChapterPos: 50, durChapterTime: 200,
    })
    store.recordReadingProgress(1, 10)
    await store.saveBookProgress()
    expect(spy).toHaveBeenCalledTimes(3)
    expect(spy.mock.calls[0][0]).toMatchObject({ bookUrl: 'u', durChapterIndex: 0, durChapterPos: 10, writeMode: 'force' })
    expect(spy.mock.calls[1][0]).toMatchObject({ bookUrl: 'u', durChapterIndex: 0, durChapterPos: 10, writeMode: 'force' })
    expect(spy.mock.calls[2][0]).toMatchObject({ bookUrl: 'u', durChapterIndex: 1, durChapterPos: 10, writeMode: 'auto' })
  })

  it('R2-05(2): 重开同本书保留未完成 force 意图；换源或移出重加同名书绝不继承 force', async () => {
    const store = setup()
    store.recordReadingProgress(0, 10)
    const spy = vi.spyOn(API, 'saveBookProgress')
      .mockRejectedValueOnce(new Error('mock network outage'))
      .mockImplementation(async body => okResponse(body as BookProgress) as never)
    await store.keepProgressConflict({
      name: 'N', author: 'A', durChapterIndex: 1, durChapterPos: 50, durChapterTime: 200,
    })

    // 同 bookUrl 重开（即使服务端基准更新）仍保留未落地的 force 快照并重发
    store.setReadingBook({ ...store.readingBook, chapterIndex: 1, chapterPos: 50 }, 250)
    await store.saveBookProgress()
    expect(spy).toHaveBeenCalledTimes(2)
    expect(spy.mock.calls[1][0]).toMatchObject({ bookUrl: 'u', durChapterIndex: 0, durChapterPos: 10, writeMode: 'force' })

    // 更换到同名异源 replacement-source：绝不继承原书 force 快照
    const spy2 = vi.spyOn(API, 'saveBookProgress')
      .mockRejectedValueOnce(new Error('mock network outage'))
      .mockImplementation(async body => okResponse(body as BookProgress) as never)
    store.setReadingBook({ bookUrl: 'u', name: 'N', author: 'A', chapterIndex: 0, chapterPos: 10 } as never, 100)
    await store.keepProgressConflict({
      name: 'N', author: 'A', durChapterIndex: 1, durChapterPos: 50, durChapterTime: 200,
    })
    store.setReadingBook({
      bookUrl: 'replacement-source', name: 'N', author: 'A', chapterIndex: 1, chapterPos: 30,
    } as never, 100)
    await store.saveBookProgress()
    expect(spy2).toHaveBeenCalledTimes(1)

    // 移出后重新入架同 URL 同名书也不继承 force
    store.setReadingBook({ bookUrl: 'u', name: 'N', author: 'A', chapterIndex: 0, chapterPos: 10 } as never, 100)
    await store.keepProgressConflict({
      name: 'N', author: 'A', durChapterIndex: 1, durChapterPos: 50, durChapterTime: 200,
    })
    store.removeShelfBook('u', 'N', 'A')
    store.upsertShelfBook({ bookUrl: 'u', name: 'N', author: 'A', durChapterIndex: 0, durChapterPos: 0 } as never)
    expect(store.progressSessions[JSON.stringify(['N', 'A'])]).toBeUndefined()
  })

  it('R2-10 / R2-04: upsertShelfBook 立即更新书架成员，acceptProgressConflict 原子提交游标与基准', () => {
    const store = useBookStore()
    store.upsertShelfBook({ bookUrl: 'added-1', name: '新书', author: '作者', durChapterIndex: 0, durChapterPos: 0, durChapterTime: 10 } as never)
    expect(store.shelf.some(b => b.bookUrl === 'added-1')).toBe(true)

    store.catalog = [{ index: 0, title: 'Ch0' }, { index: 5, title: 'Ch5' }] as BookChapter[]
    store.setReadingBook({ bookUrl: 'added-1', name: '新书', author: '作者', chapterIndex: 0, chapterPos: 0 } as never, 10)
    const remote: BookProgress = {
      name: '新书', author: '作者', durChapterIndex: 5, durChapterPos: 88, durChapterTime: 500, durChapterTitle: 'Ch5',
    }
    store.progressSessions[JSON.stringify(['新书', '作者'])].conflict = remote
    store.acceptProgressConflict(remote, 1)
    expect(store.readingBook.chapterIndex).toBe(1)
    expect(store.readingBook.chapterPos).toBe(88)
    expect(store.progressConflict).toBeUndefined()
    expect(store.progressSessions[JSON.stringify(['新书', '作者'])].base).toBe(500)
  })

  it('阻断 1: 同书重开保留未确认的普通移动（原基准自动补发；远端推进时走冲突提示）', async () => {
    // 1. 服务端基准未变（t=100）：保留第 1 章待发送，重开后恢复游标并在前台/保存时重试写入
    const store = setup()
    const spy = vi.spyOn(API, 'saveBookProgress')
      .mockRejectedValueOnce(new Error('transport outage while saving'))
      .mockImplementation(async body => okResponse(body as BookProgress) as never)
    store.recordReadingProgress(1, 90)
    await store.saveBookProgress()
    expect(spy.mock.calls[0][0]).toMatchObject({ durChapterIndex: 1, durChapterPos: 90, writeMode: 'auto' })

    store.setReadingBook({ ...store.readingBook, chapterIndex: 0, chapterPos: 10 }, 100)
    expect(store.readingBook.chapterIndex).toBe(1)
    expect(store.readingBook.chapterPos).toBe(90)
    vi.spyOn(API, 'getBookShelf').mockResolvedValueOnce({
      data: {
        isSuccess: true,
        data: [{
          bookUrl: 'u', name: 'N', author: 'A',
          durChapterIndex: 0, durChapterPos: 10, durChapterTime: 100,
        }],
      },
    } as never)
    await store.checkForegroundProgressConflict()
    expect(spy).toHaveBeenCalledTimes(2)
    expect(spy.mock.calls[1][0]).toMatchObject({ durChapterIndex: 1, durChapterPos: 90, writeMode: 'auto', baseDurChapterTime: 100 })
    expect(store.readingBook.chapterIndex).toBe(1)

    // 2. 服务端确实已由另一设备更新（t=250）：保留原基准并保留待发移动，补发时触发冲突框而非盲覆盖
    const store2 = useBookStore()
    store2.catalog = [
      { index: 0, title: '第一章' },
      { index: 1, title: '第二章' },
    ] as BookChapter[]
    store2.setReadingBook({ bookUrl: 'u2', name: 'N2', author: 'A', chapterIndex: 0, chapterPos: 10 } as never, 100)
    const conflictRemote: BookProgress = {
      name: 'N2', author: 'A', durChapterIndex: 0, durChapterPos: 45, durChapterTime: 250, durChapterTitle: '第一章',
    }
    const spy2 = vi.spyOn(API, 'saveBookProgress')
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({
        data: { isSuccess: true, errorMsg: '', data: { status: 'conflict', progress: conflictRemote, cloud: 'skipped' } },
      } as never)
    store2.recordReadingProgress(1, 90)
    await store2.saveBookProgress()
    store2.setReadingBook({ ...store2.readingBook, chapterIndex: 0, chapterPos: 45 }, 250)
    await store2.saveBookProgress()
    expect(spy2).toHaveBeenCalledTimes(2)
    expect(spy2.mock.calls[1][0]).toMatchObject({ durChapterIndex: 1, durChapterPos: 90, baseDurChapterTime: 100 })
    expect(store2.progressConflict).toEqual(conflictRemote)
  })

  it('阻断 2: force 重试沿用确认时的 confirmedAgainst，回执丢失后遇他端新进度触发冲突，云写失败正常重试补传', async () => {
    // 1. 回执丢失后另一设备推进到 remote2，重发仍携带原始 confirmedAgainst=200 且收到服务端 conflict 时重弹冲突框
    const store = setup()
    let remote: BookProgress = {
      name: 'N', author: 'A', durChapterIndex: 1, durChapterPos: 50, durChapterTime: 200,
    }
    const advancedRemote: BookProgress = {
      name: 'N', author: 'A', durChapterIndex: 1, durChapterPos: 60, durChapterTime: 300,
    }
    const spy = vi.spyOn(API, 'saveBookProgress')
      .mockImplementationOnce(async body => {
        remote = body
        throw new Error('reply lost after local and cloud commit')
      })
      .mockResolvedValueOnce({
        data: { isSuccess: true, errorMsg: '', data: { status: 'conflict', progress: advancedRemote, cloud: 'skipped' } },
      } as never)

    await store.keepProgressConflict(remote)
    expect(spy.mock.calls[0][0]).toMatchObject({
      durChapterIndex: 0, durChapterPos: 0, writeMode: 'force', confirmedAgainst: 200,
    })

    store.setReadingBook({ ...store.readingBook, chapterIndex: 1, chapterPos: 60 }, advancedRemote.durChapterTime)
    await store.saveBookProgress()
    expect(spy).toHaveBeenCalledTimes(2)
    expect(spy.mock.calls[1][0]).toMatchObject({
      durChapterIndex: 0,
      durChapterPos: 0,
      writeMode: 'force',
      bookUrl: 'u',
      confirmedAgainst: 200,
    })
    expect(spy.mock.calls[1][0].durChapterTime).toBe(spy.mock.calls[0][0].durChapterTime)
    expect(store.progressConflict).toEqual(advancedRemote)

    // 2. 真实云写入失败（cloud='failed'）时，下次重试仍沿用 confirmedAgainst=200 并补传成功
    const store2 = setup()
    const conflict2: BookProgress = {
      name: 'N', author: 'A', durChapterIndex: 1, durChapterPos: 50, durChapterTime: 200,
    }
    const spy2 = vi.spyOn(API, 'saveBookProgress')
      .mockImplementationOnce(async body => ({
        data: { isSuccess: true, errorMsg: '', data: { status: 'saved', progress: body, cloud: 'failed' } },
      }) as never)
      .mockImplementationOnce(async body => okResponse(body as BookProgress) as never)

    await store2.keepProgressConflict(conflict2)
    await store2.saveBookProgress()
    expect(spy2).toHaveBeenCalledTimes(2)
    expect(spy2.mock.calls[1][0]).toMatchObject({
      writeMode: 'force',
      confirmedAgainst: 200,
      durChapterIndex: 0,
      durChapterPos: 0,
    })
  })

  it('第四轮阻断: 详情目录未就绪时临时下标 0 不得误清第 0 章待发移动；拿到真实服务端序号后再判定', async () => {
    const store = useBookStore()
    store.catalog = [
      { index: 0, title: '第一章' },
      { index: 1, title: '第二章' },
      { index: 2, title: '第三章' },
    ] as BookChapter[]
    // 会话起始已在服务端第 1 章（第二章，t=100），用户翻回第 0 章（第一章，pos=0）但保存失败
    store.setReadingBook({ bookUrl: 'u-slow', name: 'N', author: 'A', chapterIndex: 1, chapterPos: 0 } as never, 100)
    const conflictRemote: BookProgress = {
      name: 'N', author: 'A', durChapterIndex: 2, durChapterPos: 0, durChapterTime: 250, durChapterTitle: '第三章',
    }
    const saveSpy = vi.spyOn(API, 'saveBookProgress')
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({
        data: { isSuccess: true, errorMsg: '', data: { status: 'conflict', progress: conflictRemote, cloud: 'skipped' } },
      } as never)

    store.recordReadingProgress(0, 0)
    await store.saveBookProgress()
    expect(saveSpy).toHaveBeenCalledTimes(1)

    // 1. 详情页目录尚未返回时，bookInfo 用临时下标 0 和更新的远端基准 250 首次调用 setReadingBook（未传 confirmedServerPos）
    //    绝不能把临时下标 0 误判成与第 0 章待发移动相同而清空 pendingAuto / 推进 base
    store.setReadingBook({ bookUrl: 'u-slow', name: 'N', author: 'A', chapterIndex: 0, chapterPos: 0 } as never, 250)
    expect(store.pendingAutoCursor()).toEqual({ index: 0, pos: 0 })
    expect(store.progressSessions[JSON.stringify(['N', 'A'])].base).toBe(100)

    // 2. 正文页拉完目录与书架行（服务端真实 durChapterIndex=2）后再次登记：2 != 0，仍保留待发移动并用旧基准 100 触发冲突
    store.setReadingBook(
      { bookUrl: 'u-slow', name: 'N', author: 'A', chapterIndex: 2, chapterPos: 0 } as never,
      250,
      { index: 2, pos: 0 },
    )
    expect(store.pendingAutoCursor()).toEqual({ index: 0, pos: 0 })
    await store.saveBookProgress()
    expect(saveSpy).toHaveBeenCalledTimes(2)
    expect(saveSpy.mock.calls[1][0]).toMatchObject({ durChapterIndex: 0, durChapterPos: 0, baseDurChapterTime: 100 })
    expect(store.progressConflict).toEqual(conflictRemote)
  })
})
