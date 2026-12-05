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
  return { data: { isSuccess: true, data: { status: 'saved', progress, cloud: 'uploaded' } } }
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

  it('后台连续 beacon 以上一条 beacon 为基准，避免第二条起被判为冲突', () => {
    const store = setup()
    visibility = 'hidden'
    store.recordReadingProgress(0, 10)
    store.flushBookProgressBeacon()
    store.recordReadingProgress(0, 20)
    store.flushBookProgressBeacon()
    expect(beacons).toHaveLength(2)
    expect(beacons[0].baseDurChapterTime).toBe(100)
    expect(beacons[1].baseDurChapterTime).toBe(beacons[0].durChapterTime)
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
