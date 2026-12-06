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

type PendingProgress = {
  bookUrl: string
  snapshot: BookProgress
  confirmedAgainst?: number
}

type ProgressSession = {
  bookUrl: string
  token: number
  base: number
  cursor?: { index: number; pos: number }
  pendingForce?: PendingProgress
  pendingAuto?: PendingProgress
  conflict?: BookProgress
  ignoredUnresolvableTime?: number
  beaconTime?: number
  // beacon 拿不到响应：记下最近发出的快照，服务端回报的"较新进度"若正是其中之一，即本页自己的写入
  beacons?: BookProgress[]
}

const isConflictSuppressed = (session: ProgressSession, progress: BookProgress) =>
  progress.durChapterTime <= Math.max(session.base, session.ignoredUnresolvableTime ?? 0)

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
    upsertShelfBook(book: Book) {
      const hadShelfEntry = this.shelf.some(b => b.bookUrl === book.bookUrl) ||
        (this.shelfGroupCache['all']?.some(b => b.bookUrl === book.bookUrl) ?? false)
      const applyToList = (list: Book[]): Book[] => {
        const idx = list.findIndex(b => b.bookUrl === book.bookUrl)
        if (idx >= 0) {
          const next = [...list]
          next[idx] = { ...next[idx], ...book }
          return next
        }
        return [book, ...list]
      }
      this.shelf = applyToList(this.shelf)
      if (this.shelfGroupCache['all']) {
        this.shelfGroupCache['all'] = applyToList(this.shelfGroupCache['all'])
      }
      const groupKey = String(book.group ?? 0)
      if (this.shelfGroupCache[groupKey]) {
        this.shelfGroupCache[groupKey] = applyToList(this.shelfGroupCache[groupKey])
      }
      if (!hadShelfEntry) {
        // 新书或移出后重新入架的同名书：清理残留会话，不继承旧书的 pendingForce
        const key = progressKey(book.name, book.author)
        if (this.progressSessions[key]) {
          delete this.progressSessions[key]
        }
      }
    },
    removeShelfBook(bookUrl: string, name?: string, author?: string) {
      this.shelf = this.shelf.filter(b => b.bookUrl !== bookUrl)
      for (const groupKey of Object.keys(this.shelfGroupCache)) {
        this.shelfGroupCache[groupKey] = this.shelfGroupCache[groupKey].filter(b => b.bookUrl !== bookUrl)
      }
      if (name !== undefined) {
        const key = progressKey(name, author)
        const session = this.progressSessions[key]
        if (session && session.bookUrl === bookUrl) {
          delete this.progressSessions[key]
        }
      } else {
        for (const [k, s] of Object.entries(this.progressSessions)) {
          if (s.bookUrl === bookUrl) delete this.progressSessions[k]
        }
      }
    },
    async fetchShelfBook(bookUrl: string, shouldApply?: () => boolean): Promise<Book | undefined> {
      try {
        const resp = await API.getBookShelf(undefined, bookUrl, 5000)
        if (shouldApply && !shouldApply()) return undefined
        const { isSuccess, data } = resp.data
        if (isSuccess !== true || !Array.isArray(data)) return undefined
        if (data.length > 1) {
          this.applyShelfCache('all', data)
        }
        const found = data.find(b => b.bookUrl === bookUrl)
        if (found) {
          const existing = this.shelf.find(b => b.bookUrl === bookUrl) ??
            this.shelfGroupCache['all']?.find(b => b.bookUrl === bookUrl)
          if (existing && (found.durChapterTime ?? 0) < (existing.durChapterTime ?? 0)) {
            return undefined
          }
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
    setReadingBook(
      readingBook: typeof this.readingBook,
      baseDurChapterTime = 0,
      confirmedServerPos?: { index: number; pos: number },
    ) {
      this.readingBook = readingBook
      this.progressOwner = 'scroll'
      const key = progressKey(readingBook.name, readingBook.author)
      const cursor = { index: readingBook.chapterIndex, pos: readingBook.chapterPos }
      const token = ++nextSessionToken
      const session = this.progressSessions[key]
      if (session && session.bookUrl === readingBook.bookUrl) {
        session.token = token
        session.conflict = undefined

        const hasPendingForce = session.pendingForce?.bookUrl === readingBook.bookUrl
        let retainedAuto = session.pendingAuto?.bookUrl === readingBook.bookUrl ? session.pendingAuto : undefined
        if (retainedAuto && baseDurChapterTime > session.base && confirmedServerPos) {
          // 只以服务端章节序号（serverChapterIndex）与章内位置判定是否已确认，不拿目录未就绪时的临时下标判等
          if (samePosition(
            retainedAuto.snapshot.durChapterIndex,
            retainedAuto.snapshot.durChapterPos,
            confirmedServerPos.index,
            confirmedServerPos.pos,
          )) {
            session.pendingAuto = undefined
            retainedAuto = undefined
          }
        }

        if (!hasPendingForce && !retainedAuto) {
          if (baseDurChapterTime > session.base) {
            session.base = baseDurChapterTime
          }
          session.cursor = cursor
          return
        }

        // 重开同本书时保留未确认的普通移动（或未完成 force）：优先以本地待确认位置恢复阅读，并保留原基准触发补传/冲突检测
        if (retainedAuto) {
          const mapped = this.catalog.findIndex(
            (c, i) => (c.index ?? i) === retainedAuto!.snapshot.durChapterIndex,
          )
          const autoIndex = mapped >= 0 ? mapped : (session.cursor?.index ?? readingBook.chapterIndex)
          const autoPos = Math.abs(retainedAuto.snapshot.durChapterPos)
          this.readingBook.chapterIndex = autoIndex
          this.readingBook.chapterPos = autoPos
          session.cursor = { index: autoIndex, pos: autoPos }
        } else {
          session.cursor = cursor
        }
      } else {
        // 换书或同书换源（bookUrl 改变）：清理旧源会话，绝不继承 pendingForce
        this.progressSessions[key] = {
          bookUrl: readingBook.bookUrl,
          token,
          base: baseDurChapterTime,
          cursor,
        }
      }
    },
    pendingAutoCursor(): { index: number; pos: number } | undefined {
      const { bookUrl, name, author } = this.readingBook
      const session = this.progressSessions[progressKey(name, author)]
      const pending = session?.pendingAuto
      if (!pending || pending.bookUrl !== bookUrl) return undefined
      const mapped = this.catalog.findIndex(
        (c, i) => (c.index ?? i) === pending.snapshot.durChapterIndex,
      )
      return {
        index: mapped >= 0 ? mapped : (session.cursor?.index ?? this.readingBook.chapterIndex),
        pos: Math.abs(pending.snapshot.durChapterPos),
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
        if (session?.pendingAuto) {
          session.pendingAuto = undefined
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
      // force 仅属于点击「留在这里」时确认的快照，后续任何阅读移动均按 auto 排队
      session.pendingAuto = {
        bookUrl: book.bookUrl,
        snapshot: {
          name: book.name,
          author: book.author,
          durChapterIndex: chapter.index ?? index,
          durChapterPos: pos,
          durChapterTitle: chapter.title,
          durChapterTime: Math.max(
            Date.now(),
            session.base + 1,
            (session.pendingAuto?.snapshot.durChapterTime ?? 0) + 1,
            (session.pendingForce?.snapshot.durChapterTime ?? 0) + 1,
          ),
        },
      }
    },
    acceptProgressConflict(progress: BookProgress, index: number) {
      const session = this.progressSessions[progressKey(progress.name, progress.author)]
      if (!session?.conflict) return
      const pos = Math.abs(progress.durChapterPos)
      session.base = Math.max(session.base, progress.durChapterTime)
      sessionStorage.setItem('baseDurChapterTime', String(session.base))
      session.cursor = { index, pos }
      this.readingBook.chapterIndex = index
      this.readingBook.chapterPos = pos
      session.conflict = undefined
      session.pendingAuto = undefined
      session.pendingForce = undefined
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
        (session.pendingForce?.snapshot.durChapterTime ?? 0) + 1,
        (session.pendingAuto?.snapshot.durChapterTime ?? 0) + 1,
      )
      session.cursor = { index: this.readingBook.chapterIndex, pos: durChapterPos }
      session.pendingAuto = undefined
      session.pendingForce = {
        bookUrl,
        confirmedAgainst: conflictProgress.durChapterTime,
        snapshot: {
          name,
          author,
          durChapterIndex,
          durChapterPos,
          durChapterTitle: chapter?.title ?? conflictProgress.durChapterTitle,
          durChapterTime: forcedTime,
        },
      }
      await this.saveBookProgress('force')
    },
    async checkForegroundProgressConflict(): Promise<void> {
      const { bookUrl, name, author, isSeachBook } = this.readingBook
      if (!bookUrl || isSeachBook) return
      const key = progressKey(name, author)
      const session = this.progressSessions[key]
      if (!session || session.conflict) return
      const requestToken = session.token

      if (session.pendingForce || session.pendingAuto || progressSaves.has(key)) {
        await this.saveBookProgress()
      }
      if (
        this.readingBook.bookUrl !== bookUrl ||
        this.progressSessions[key]?.token !== requestToken ||
        session.conflict
      ) return

      const serverBook = await this.fetchShelfBook(
        bookUrl,
        () => this.readingBook.bookUrl === bookUrl && this.progressSessions[key]?.token === requestToken && !session.conflict,
      )
      if (
        !serverBook ||
        this.readingBook.bookUrl !== bookUrl ||
        this.progressSessions[key]?.token !== requestToken ||
        session.conflict
      ) return

      const serverTime = serverBook.durChapterTime ?? 0
      const serverProgress: BookProgress = {
        name: serverBook.name,
        author: serverBook.author ?? '',
        durChapterIndex: serverBook.durChapterIndex ?? 0,
        durChapterPos: serverBook.durChapterPos ?? 0,
        durChapterTime: serverTime,
        durChapterTitle: serverBook.durChapterTitle,
      }
      if (isConflictSuppressed(session, serverProgress)) return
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
      if (!session) return
      if (session.pendingForce && session.pendingForce.bookUrl !== bookUrl) {
        session.pendingForce = undefined
      }
      if (session.pendingAuto && session.pendingAuto.bookUrl !== bookUrl) {
        session.pendingAuto = undefined
      }
      const queued = progressSaves.get(key)
      if (queued) {
        if ((writeMode ?? (session.pendingForce ? 'force' : 'auto')) !== 'force') return queued
        await queued.catch(() => {})
      }
      if ((!session.pendingForce && !session.pendingAuto) || session.conflict) return
      const requestToken = session.token
      const save = async () => {
        let base = session.base
        while ((session.pendingForce || session.pendingAuto) && !session.conflict && session.token === requestToken) {
          const isForce = Boolean(session.pendingForce)
          const entry = isForce ? session.pendingForce! : session.pendingAuto!
          const snapshot = entry.snapshot
          const mode: 'auto' | 'force' = isForce ? 'force' : 'auto'
          try {
            const { data } = await API.saveBookProgress({
              ...snapshot,
              bookUrl: entry.bookUrl,
              baseDurChapterTime: base,
              writeMode: mode,
              ...(isForce && entry.confirmedAgainst !== undefined
                ? { confirmedAgainst: entry.confirmedAgainst }
                : {}),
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
              if (isForce) session.pendingForce = undefined
              else session.pendingAuto = undefined
              // R2-04: 统一 GET 与 POST 的不可解冲突抑制，保留写入保护；force 触发的新冲突不得被 session.base 压掉
              if (newer && (isForce ? newer.durChapterTime <= (session.ignoredUnresolvableTime ?? 0) : isConflictSuppressed(session, newer))) {
                return
              }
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
            if (cloudStatus === 'failed') {
              // R2-05: 仅云读/上传失败时保留当前快照重试，并沿用最初的 confirmedAgainst；正常的 skipped 直接完成
              if (isForce && session.pendingForce === entry) {
                session.pendingForce = {
                  bookUrl: entry.bookUrl,
                  snapshot: saved,
                  confirmedAgainst: entry.confirmedAgainst,
                }
                if (document.visibilityState !== 'hidden') {
                  toast.warning('本地进度已保存，云端同步失败，将在下次操作时重试')
                }
              } else if (!isForce && session.pendingAuto === entry) {
                session.pendingAuto = { bookUrl: entry.bookUrl, snapshot: saved }
              }
              return
            }
            if (isForce && session.pendingForce === entry) {
              session.pendingForce = undefined
            } else if (!isForce && session.pendingAuto === entry) {
              session.pendingAuto = undefined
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
      const { bookUrl, name, author, isSeachBook } = this.readingBook
      if (isSeachBook) return
      const key = progressKey(name, author)
      const session = this.progressSessions[key]
      const entry = (session?.pendingForce?.bookUrl === bookUrl ? session.pendingForce : undefined) ??
        (session?.pendingAuto?.bookUrl === bookUrl ? session.pendingAuto : undefined)
      const snapshot = entry?.snapshot
      if (!entry || !snapshot || !session || session.conflict || progressSaves.has(key) ||
          session.beaconTime === snapshot.durChapterTime) return
      const mode: 'auto' | 'force' = session.pendingForce === entry ? 'force' : 'auto'
      if (API.saveBookProgressWithBeacon({
        ...snapshot,
        bookUrl: entry.bookUrl,
        baseDurChapterTime: session.base,
        writeMode: mode,
        ...(mode === 'force' && entry.confirmedAgainst !== undefined
          ? { confirmedAgainst: entry.confirmedAgainst }
          : {}),
      })) {
        session.beaconTime = snapshot.durChapterTime
        session.beacons = [...(session.beacons ?? []), snapshot].slice(-MAX_TRACKED_BEACONS)
      }
    },
  },
})
