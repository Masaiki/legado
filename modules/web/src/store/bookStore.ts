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
  token: number
  base: number
  cursor?: { index: number; pos: number }
  pending?: BookProgress
  pendingWriteMode?: 'auto' | 'force'
  conflict?: BookProgress
  ignoredUnresolvableTime?: number
  beaconTime?: number
  // beacon 拿不到响应：记下最近发出的快照，服务端回报的"较新进度"若正是其中之一，即本页自己的写入
  beacons?: BookProgress[]
}

let nextSessionToken = 0

const MAX_TRACKED_BEACONS = 8
const samePosition = (aIndex: number, aPos: number, bIndex: number, bPos: number) =>
  aIndex === bIndex && Math.abs(aPos) === Math.abs(bPos)
const sameProgress = (a: BookProgress, b: BookProgress) =>
  a.durChapterTime === b.durChapterTime &&
  samePosition(a.durChapterIndex, a.durChapterPos, b.durChapterIndex, b.durChapterPos)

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
    applyShelfCache(key: string, data: Book[]): Book[] {
      const sorted = [...data].sort((a: Book, b: Book) => {
        const x = a['durChapterTime'] || 0
        const y = b['durChapterTime'] || 0
        return y - x
      })
      this.shelfGroupCache[key] = sorted
      if (String(this.currentGroupId ?? 'all') === key) {
        this.shelf = sorted
      }
      return sorted
    },
    async fetchShelfData(groupId: number | string | undefined, key: string): Promise<Book[]> {
      try {
        const resp = await API.getBookShelf(groupId)
        const { isSuccess, data, errorMsg } = resp.data
        if (isSuccess === true) {
          return this.applyShelfCache(key, data)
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
    async fetchShelfBook(bookUrl: string): Promise<Book | undefined> {
      try {
        const resp = await API.getBookShelf(undefined, bookUrl, 5000)
        const { isSuccess, data } = resp.data
        if (isSuccess !== true || !Array.isArray(data)) return undefined
        if (data.length > 1) {
          this.applyShelfCache('all', data)
        }
        const found = data.find(b => b.bookUrl === bookUrl)
        if (found) {
          this.updateShelfProgress(found, bookUrl)
        }
        return found
      } catch (e) {
        console.warn('获取书架最新进度失败:', e)
        return undefined
      }
    },
    setContentLoading(loading: boolean) {
      this.contentLoading = loading
    },
    setReadingBook(readingBook: typeof this.readingBook, baseDurChapterTime = 0) {
      this.readingBook = readingBook
      this.progressOwner = 'scroll'
      const key = progressKey(readingBook.name, readingBook.author)
      const cursor = { index: readingBook.chapterIndex, pos: readingBook.chapterPos }
      const token = ++nextSessionToken
      const session = this.progressSessions[key]
      if (session) {
        session.token = token
        if (baseDurChapterTime > session.base) {
          session.base = baseDurChapterTime
          session.pending = undefined
          session.pendingWriteMode = undefined
        }
        session.conflict = undefined
        session.cursor = cursor
      } else {
        this.progressSessions[key] = { token, base: baseDurChapterTime, cursor }
      }
    },
    currentSessionToken(): number | undefined {
      const { name, author } = this.readingBook
      return this.progressSessions[progressKey(name, author)]?.token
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
      if (book.isSeachBook) {
        book.chapterIndex = index
        book.chapterPos = pos
        return
      }
      const session = this.progressSessions[progressKey(book.name, book.author)]
      if (!session || session.conflict) return
      book.chapterIndex = index
      book.chapterPos = pos
      if (session.cursor && samePosition(session.cursor.index, session.cursor.pos, index, pos)) return
      session.cursor = { index, pos }
      session.pending = {
        name: book.name,
        author: book.author,
        durChapterIndex: chapter.index ?? index,
        durChapterPos: pos,
        durChapterTitle: chapter.title,
        durChapterTime: Math.max(Date.now(), session.base + 1, (session.pending?.durChapterTime ?? 0) + 1),
      }
      session.pendingWriteMode = session.pendingWriteMode === 'force' ? 'force' : 'auto'
    },
    acceptProgressConflict(progress: BookProgress, index: number) {
      const session = this.progressSessions[progressKey(progress.name, progress.author)]
      if (!session?.conflict) return
      session.base = Math.max(session.base, progress.durChapterTime)
      sessionStorage.setItem('baseDurChapterTime', String(session.base))
      session.cursor = { index, pos: Math.abs(progress.durChapterPos) }
      session.conflict = undefined
      session.pending = undefined
      session.pendingWriteMode = undefined
      this.updateShelfProgress(progress, this.readingBook.bookUrl)
    },
    clearProgressConflict(progress?: BookProgress) {
      const { name, author } = progress ?? this.readingBook
      const session = this.progressSessions[progressKey(name, author)]
      if (!session?.conflict) return
      if (!progress || sameProgress(session.conflict, progress)) {
        session.conflict = undefined
      }
    },
    markUnresolvableConflict(progress: BookProgress) {
      const session = this.progressSessions[progressKey(progress.name, progress.author)]
      if (!session) return
      session.ignoredUnresolvableTime = Math.max(session.ignoredUnresolvableTime ?? 0, progress.durChapterTime)
      if (session.conflict && sameProgress(session.conflict, progress)) {
        session.conflict = undefined
      }
    },
    async keepProgressConflict(conflictProgress: BookProgress) {
      const { bookUrl, name, author, isSeachBook } = this.readingBook
      const key = progressKey(name, author)
      const session = this.progressSessions[key]
      if (!session) return
      session.conflict = undefined
      session.base = Math.max(session.base, conflictProgress.durChapterTime)
      if (this.readingBook.bookUrl === bookUrl) {
        sessionStorage.setItem('baseDurChapterTime', String(session.base))
      }
      if (isSeachBook) return
      const chapter = this.catalog[this.readingBook.chapterIndex]
      const durChapterIndex = chapter?.index ?? this.readingBook.chapterIndex
      const durChapterPos = this.readingBook.chapterPos
      const forcedTime = Math.max(
        Date.now(),
        session.base + 1,
        conflictProgress.durChapterTime + 1,
        (session.pending?.durChapterTime ?? 0) + 1,
      )
      session.cursor = { index: this.readingBook.chapterIndex, pos: durChapterPos }
      session.pending = {
        name,
        author,
        durChapterIndex,
        durChapterPos,
        durChapterTitle: chapter?.title ?? conflictProgress.durChapterTitle,
        durChapterTime: forcedTime,
      }
      session.pendingWriteMode = 'force'
      await this.saveBookProgress('force')
    },
    async checkForegroundProgressConflict(): Promise<void> {
      const { bookUrl, name, author, isSeachBook } = this.readingBook
      if (!bookUrl || isSeachBook) return
      const key = progressKey(name, author)
      const session = this.progressSessions[key]
      if (!session || session.conflict) return
      const requestToken = session.token

      if (session.pending || progressSaves.has(key)) {
        await this.saveBookProgress()
      }
      if (
        this.readingBook.bookUrl !== bookUrl ||
        this.progressSessions[key]?.token !== requestToken ||
        session.conflict
      ) return

      const serverBook = await this.fetchShelfBook(bookUrl)
      if (
        !serverBook ||
        this.readingBook.bookUrl !== bookUrl ||
        this.progressSessions[key]?.token !== requestToken ||
        session.conflict
      ) return

      const serverTime = serverBook.durChapterTime ?? 0
      const baseline = Math.max(session.base, session.ignoredUnresolvableTime ?? 0)
      if (serverTime <= baseline) return

      const serverProgress: BookProgress = {
        name: serverBook.name,
        author: serverBook.author ?? '',
        durChapterIndex: serverBook.durChapterIndex ?? 0,
        durChapterPos: serverBook.durChapterPos ?? 0,
        durChapterTime: serverTime,
        durChapterTitle: serverBook.durChapterTitle,
      }
      if (session.beacons?.some(b => sameProgress(b, serverProgress))) {
        session.base = Math.max(session.base, serverTime)
        sessionStorage.setItem('baseDurChapterTime', String(session.base))
        return
      }

      const localChapter = this.catalog[this.readingBook.chapterIndex]
      const localDurChapterIndex = localChapter?.index ?? this.readingBook.chapterIndex
      const localDurChapterPos = this.readingBook.chapterPos ?? 0
      if (
        samePosition(
          localDurChapterIndex,
          localDurChapterPos,
          serverProgress.durChapterIndex,
          serverProgress.durChapterPos,
        )
      ) {
        session.base = Math.max(session.base, serverTime)
        sessionStorage.setItem('baseDurChapterTime', String(session.base))
        return
      }

      session.conflict = serverProgress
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
    async saveBookProgress(writeMode?: 'auto' | 'force'): Promise<void> {
      const { bookUrl, name, author, isSeachBook } = this.readingBook
      if (isSeachBook) return
      const key = progressKey(name, author)
      const session = this.progressSessions[key]
      if (writeMode === 'force' && session) {
        session.pendingWriteMode = 'force'
      }
      const queued = progressSaves.get(key)
      if (queued) {
        if ((writeMode ?? session?.pendingWriteMode) !== 'force') return queued
        await queued.catch(() => {})
      }
      if (!session?.pending || session.conflict) return
      const requestToken = session.token
      const save = async () => {
        let base = session.base
        while (session.pending && !session.conflict && session.token === requestToken) {
          const snapshot = session.pending
          const mode = session.pendingWriteMode ?? 'auto'
          try {
            const { data } = await API.saveBookProgress({
              ...snapshot,
              baseDurChapterTime: base,
              writeMode: mode,
            }, document.visibilityState === 'hidden')
            if (session.token !== requestToken) return
            if (!data.isSuccess) throw new Error(data.errorMsg)
            if (data.data && data.data.status === 'conflict') {
              const newer = data.data.progress
              if (newer && newer.durChapterTime > base && session.beacons?.some(b => sameProgress(b, newer))) {
                // 服务端已看到 pagehide 的兜底写入。只提高本轮重试的基准，等保存成功再更新会话。
                base = newer.durChapterTime
                continue
              }
              session.pending = undefined
              session.pendingWriteMode = undefined
              session.conflict = newer
              return
            }
            const saved = data.data ? data.data.progress : snapshot
            const cloudStatus = data.data ? data.data.cloud : 'disabled'
            session.base = base = Math.max(base, session.base, saved.durChapterTime)
            if (this.readingBook.bookUrl === bookUrl) {
              sessionStorage.setItem('baseDurChapterTime', String(session.base))
            }
            this.updateShelfProgress(saved, bookUrl)
            if (cloudStatus === 'skipped' || cloudStatus === 'failed') {
              // R2-05: 本地落库但云写入失败/跳过，保留待上云快照与覆盖意图，不在原地丢掉同步
              if (session.pending === snapshot) {
                session.pending = saved
                session.pendingWriteMode = mode
                if (mode === 'force' && document.visibilityState !== 'hidden') {
                  toast.warning('本地进度已保存，云端同步失败，将在下次操作时重试')
                }
                return
              }
            } else if (session.pending === snapshot) {
              session.pending = undefined
              session.pendingWriteMode = undefined
            } else {
              session.pendingWriteMode = 'auto'
            }
          } catch (error) {
            console.warn('阅读进度保存失败', error)
            return
          }
        }
      }
      const request = save().finally(() => {
        progressSaves.delete(key)
      })
      progressSaves.set(key, request)
      return request
    },
    flushBookProgressBeacon() {
      const { name, author, isSeachBook } = this.readingBook
      if (isSeachBook) return
      const key = progressKey(name, author)
      const session = this.progressSessions[key]
      const snapshot = session?.pending
      if (!snapshot || session.conflict || progressSaves.has(key) ||
          session.beaconTime === snapshot.durChapterTime) return
      if (API.saveBookProgressWithBeacon({
        ...snapshot,
        baseDurChapterTime: session.base,
        writeMode: session.pendingWriteMode ?? 'auto',
      })) {
        session.beaconTime = snapshot.durChapterTime
        session.beacons = [...(session.beacons ?? []), snapshot].slice(-MAX_TRACKED_BEACONS)
      }
    },
  },
})
