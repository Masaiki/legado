import { defineStore } from 'pinia'
import API from '@api'
import type {
  BaseBook,
  Book,
  BookChapter,
  BookProgress,
  BookGroup,
  SeachBook,
} from '@/book'
import type { webReadConfig } from '@/web'
import { toast } from '@/utils/toast'

const default_config: webReadConfig = {
  theme: 0,
  font: 0,
  fontSize: 18,
  readWidth: 800,
  infiniteLoading: false,
  customFontName: '',
  jumpDuration: 1000,
  spacing: {
    paragraph: 1,
    line: 0.8,
    letter: 0,
  },
  readerMode: 'auto',
}
let webReadConfigLoadedDate: Date | undefined

type ProgressOwner = 'scroll' | 'readAloud'

type ProgressSession = {
  base: number
  cursor?: { index: number; pos: number }
  pending?: BookProgress
  conflict?: BookProgress
  beaconTime?: number
  // beacon 拿不到响应：记下最近发出的快照，服务端回报的"较新进度"若正是其中之一，即本页自己的写入
  beacons?: BookProgress[]
  failures: number
}

const MAX_TRACKED_BEACONS = 8
const sameProgress = (a: BookProgress, b: BookProgress) =>
  a.durChapterTime === b.durChapterTime &&
  a.durChapterIndex === b.durChapterIndex &&
  a.durChapterPos === b.durChapterPos

// 服务端 JSON 省略默认值，无作者书的 author 字段缺失：与空串视为同一本书
const progressKey = (name: string, author: string | undefined) => JSON.stringify([name, author ?? ''])
const progressSaves = new Map<string, Promise<void>>()

export const useBookStore = defineStore('book', {
  state: () => {
    return {
      searchBooks: [] as SeachBook[],
      shelf: [] as Book[],
      groups: [] as BookGroup[],
      currentGroupId: undefined as number | string | undefined,
      shelfGroupCache: {} as Record<string, Book[]>,
      catalog: [] as BookChapter[],
      catalogIdentity: '',
      catalogGeneration: 0,
      readingBook: { chapterPos: 0, chapterIndex: 0 } as BaseBook & {
        chapterPos: number
        chapterIndex: number
        isSeachBook?: boolean
        type?: number
        coverUrl?: string
        origin?: string
      },
      progressOwner: 'scroll' as ProgressOwner,
      progressSessions: {} as Record<string, ProgressSession>,
      contentLoading: true,
      showContent: false,
      config: default_config,
      miniInterface: false,
      readSettingsVisible: false,
      detailBook: null as Book | SeachBook | null,
    }
  },
  getters: {
    progressConflict: state => state.progressSessions[
      progressKey(state.readingBook.name, state.readingBook.author)
    ]?.conflict,
    theme: state => {
      return state.config.theme
    },
    isNight: state => state.config.theme == 6,
  },
  actions: {
    setDetailBook(book: Book | SeachBook | null) {
      this.detailBook = book
      if (book) {
        try {
          sessionStorage.setItem('detailBook', JSON.stringify(book))
        } catch (e) {
          console.error('[BookStore] 保存 detailBook 失败:', e)
        }
      }
    },
    async loadGroups() {
      try {
        const resp = await API.getGroups()
        const { isSuccess, data, errorMsg } = resp.data
        if (isSuccess) {
          this.groups = data
        } else {
          console.error('获取分组失败:', errorMsg)
        }
      } catch (e) {
        console.error('获取分组出错:', e)
      }
    },
    hasGroupCache(groupId?: number | string): boolean {
      const key = String(groupId ?? 'all')
      return Object.prototype.hasOwnProperty.call(this.shelfGroupCache, key)
    },
    clearShelfCache() {
      this.shelfGroupCache = {}
    },
    async loadBookShelf(groupId?: number | string, forceRefresh = false): Promise<Book[]> {
      const key = String(groupId ?? 'all')
      this.currentGroupId = groupId

      // 如果已有该分组缓存且非强制刷新，优先同步返回缓存（SWR 策略实现切换秒开）
      if (Object.prototype.hasOwnProperty.call(this.shelfGroupCache, key) && !forceRefresh) {
        this.shelf = this.shelfGroupCache[key]
        // 后台静默拉取最新数据校验更新
        this.fetchShelfData(groupId, key)
        return this.shelf
      }

      return await this.fetchShelfData(groupId, key)
    },
    async fetchShelfData(groupId: number | string | undefined, key: string): Promise<Book[]> {
      try {
        const resp = await API.getBookShelf(groupId)
        const { isSuccess, data, errorMsg } = resp.data
        if (isSuccess === true) {
          const sorted = data.sort((a: Book, b: Book) => {
            const x = a['durChapterTime'] || 0
            const y = b['durChapterTime'] || 0
            return y - x
          })
          this.shelfGroupCache[key] = sorted
          if (String(this.currentGroupId ?? 'all') === key) {
            this.shelf = sorted
          }
          return sorted
        } else {
          if (errorMsg?.includes('还没有添加小说')) {
            this.shelfGroupCache[key] = []
            if (String(this.currentGroupId ?? 'all') === key) {
              this.shelf = []
            }
            return []
          }
          toast.error(errorMsg ?? '后端返回格式错误！')
          return this.shelfGroupCache[key] || []
        }
      } catch (e) {
        console.error('fetchShelfData error:', e)
        return this.shelfGroupCache[key] || []
      }
    },
    async loadWebCatalog(
      book: typeof this.readingBook,
    ): Promise<BookChapter[]> {
      const { bookUrl, name, chapterIndex, origin } = book
      const identity = `${bookUrl}\u0000${origin || ''}`
      if (
        identity === this.catalogIdentity &&
        this.catalog.length > 0 &&
        this.catalog.length - 1 >= chapterIndex
      ) {
        console.log(`返回书籍《${name}》当前书源的缓存目录`)
        return this.catalog
      }

      const generation = ++this.catalogGeneration
      console.log(`从阅读后端获取书籍《${name}》当前书源的目录数据...`)
      const res = await API.getChapterList(book)
      const { isSuccess, data, errorMsg } = res.data
      if (!isSuccess) {
        toast.error(errorMsg)
        throw new Error(errorMsg || '获取目录失败')
      }
      if (
        bookUrl !== this.readingBook.bookUrl ||
        (origin || '') !== (this.readingBook.origin || '')
      ) {
        throw new Error('目录请求已失效')
      }
      if (generation !== this.catalogGeneration) {
        // 期间有更新的加载（如书籍详情页迟到的目录响应）已写入同一本书的目录：以它为准
        if (this.catalogIdentity === identity && this.catalog.length > 0) return this.catalog
        throw new Error('目录请求已失效')
      }
      this.catalog = data
      this.catalogIdentity = identity
      console.log(`书籍${name}: 当前书源目录已更新`)
      return data
    },
    setContentLoading(loading: boolean) {
      this.contentLoading = loading
    },
    setReadingBook(readingBook: typeof this.readingBook, baseDurChapterTime = 0) {
      this.readingBook = readingBook
      this.progressOwner = 'scroll'
      const key = progressKey(readingBook.name, readingBook.author)
      const cursor = { index: readingBook.chapterIndex, pos: readingBook.chapterPos }
      const session = this.progressSessions[key]
      if (session) {
        session.base = Math.max(session.base, baseDurChapterTime)
        session.cursor = cursor
      } else {
        this.progressSessions[key] = { base: baseDurChapterTime, cursor, failures: 0 }
      }
    },
    // The external controller owns both the cursor and writes until it gives ownership back.
    setProgressOwner(owner: ProgressOwner) {
      if (this.progressOwner === owner) return
      if (owner === 'readAloud') {
        const { name, author } = this.readingBook
        const session = this.progressSessions[progressKey(name, author)]
        if (session?.pending) {
          session.pending = undefined
          session.cursor = undefined
        }
      }
      this.progressOwner = owner
    },
    recordReadingProgress(index: number, pos: number, owner: ProgressOwner = 'scroll') {
      if (this.progressOwner !== owner) return
      const chapter = this.catalog[index]
      if (!chapter) return
      const book = this.readingBook
      book.chapterIndex = index
      book.chapterPos = pos
      if (book.isSeachBook) return
      const session = this.progressSessions[progressKey(book.name, book.author)]
      if (!session || session.conflict || (session.cursor?.index === index && session.cursor.pos === pos)) return
      session.cursor = { index, pos }
      session.pending = {
        name: book.name,
        author: book.author,
        durChapterIndex: chapter.index ?? index,
        durChapterPos: pos,
        durChapterTitle: chapter.title,
        durChapterTime: Math.max(Date.now(), session.base + 1, (session.pending?.durChapterTime ?? 0) + 1),
      }
      session.failures = 0
    },
    acceptProgressConflict(progress: BookProgress, index: number) {
      const session = this.progressSessions[progressKey(progress.name, progress.author)]
      if (!session?.conflict) return
      session.base = progress.durChapterTime
      sessionStorage.setItem('baseDurChapterTime', String(session.base))
      session.cursor = { index, pos: progress.durChapterPos }
      session.conflict = undefined
      session.pending = undefined
      this.updateShelfProgress(progress, this.readingBook.bookUrl)
    },
    updateShelfProgress(progress: BookProgress, bookUrl: string) {
      for (const list of [this.shelf, ...Object.values(this.shelfGroupCache)]) {
        const index = list.findIndex(book => book.bookUrl === bookUrl)
        if (index >= 0) list[index] = { ...list[index], ...progress }
      }
    },
    async loadWebConfig() {
      if (webReadConfigLoadedDate === undefined) {
        const _config = await API.getReadConfig()
        webReadConfigLoadedDate = new Date()
        console.log(
          `${this.$id}.loadWebConfig: ${webReadConfigLoadedDate.toLocaleString()}成功加载阅读配置`,
        )
        return this.setConfig(_config)
      }
      console.log(
        `${this.$id}.loadWebConfig: 已于${webReadConfigLoadedDate.toLocaleString()}成功加载`,
      )
    },
    setConfig(config?: webReadConfig) {
      this.config = Object.assign({}, this.config, config)
    },
    setReadSettingsVisible(visible: boolean) {
      this.readSettingsVisible = visible
    },
    setShowContent(visible: boolean) {
      this.showContent = visible
    },
    setMiniInterface(mini: boolean) {
      this.miniInterface = mini
    },
    async setSearchBooks(books: SeachBook[]) {
      books.forEach(book => {
        const isSeachBook = this.shelf.every(
          item => item.bookUrl !== book.bookUrl,
        )
        if (isSeachBook === true) {
          this.searchBooks.push(book)
        }
      })
    },
    clearSearchBooks() {
      this.searchBooks = []
    },
    saveBookProgress(): Promise<void> {
      if (document.visibilityState === 'hidden') {
        this.flushBookProgressBeacon()
        return Promise.resolve()
      }
      const { bookUrl, name, author } = this.readingBook
      const key = progressKey(name, author)
      const queued = progressSaves.get(key)
      if (queued) return queued
      const session = this.progressSessions[key]
      if (!session?.pending || session.conflict || session.failures >= 2) return Promise.resolve()
      const save = async () => {
        while (session.pending && !session.conflict && session.failures < 2 &&
               document.visibilityState !== 'hidden') {
          const snapshot = session.pending
          try {
            const { data } = await API.saveBookProgress({
              ...snapshot,
              baseDurChapterTime: session.base,
              writeMode: 'auto',
            })
            if (!data.isSuccess) throw new Error(data.errorMsg)
            if (data.data && data.data.status === 'conflict') {
              const newer = data.data.progress
              if (newer && session.beacons?.some(b => sameProgress(b, newer))) {
                // 较新的一方是本页先前发出的 beacon（切后台时写入），不是别的设备：推进基准后重试
                session.base = Math.max(session.base, newer.durChapterTime)
                continue
              }
              session.pending = undefined
              session.conflict = newer
              return
            }
            const saved = data.data ? data.data.progress : snapshot
            session.base = saved.durChapterTime
            if (this.readingBook.bookUrl === bookUrl) {
              sessionStorage.setItem('baseDurChapterTime', String(session.base))
            }
            this.updateShelfProgress(saved, bookUrl)
            if (session.pending === snapshot) session.pending = undefined
          } catch (error) {
            if (session.pending === snapshot) {
              session.failures++
              console.warn('阅读进度保存失败', error)
              return
            }
          }
        }
      }
      const request = save().finally(() => {
        progressSaves.delete(key)
        if (document.visibilityState === 'hidden') this.flushBookProgressBeacon()
      })
      progressSaves.set(key, request)
      return request
    },
    flushBookProgressBeacon() {
      const { name, author } = this.readingBook
      const key = progressKey(name, author)
      const session = this.progressSessions[key]
      const snapshot = session?.pending
      if (!snapshot || session.conflict || session.failures >= 2 || progressSaves.has(key) ||
          session.beaconTime === snapshot.durChapterTime) return
      // 连续 beacon（后台持续朗读）以上一条 beacon 为基准，否则第二条起都会被服务端判为与自己冲突
      const lastBeacon = session.beacons?.[session.beacons.length - 1]
      if (API.saveBookProgressWithBeacon({
        ...snapshot,
        baseDurChapterTime: Math.max(session.base, lastBeacon?.durChapterTime ?? 0),
        writeMode: 'auto',
      })) {
        session.beaconTime = snapshot.durChapterTime
        session.beacons = [...(session.beacons ?? []), snapshot].slice(-MAX_TRACKED_BEACONS)
      }
    },
  },
})
