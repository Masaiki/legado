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
})
