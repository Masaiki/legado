import { NetworkTtsEngine } from './engines/network'
import { SystemTtsEngine } from './engines/system'
import {
  buildChapterSegments,
  completedSegmentToDurChapterPos,
  locateSegmentByOffset,
  locateSegmentByParagraph,
} from './segments'
import {
  getOrCreateTtsClientId,
  loadReadAloudSettings,
  saveReadAloudSettings,
  type StorageLike,
} from './settings'
import type {
  ChapterLoader,
  ChapterPlan,
  ControllerSnapshot,
  EngineCapabilities,
  EngineEndedEvent,
  EngineErrorEvent,
  EngineNeedsUserActionEvent,
  EngineSpeakOptions,
  EngineStateChangeEvent,
  LoadedChapterInput,
  PauseReason,
  PlaybackStatus,
  ReadAloudCursor,
  ReadAloudEngine,
  ReadAloudEngineId,
  ReadAloudError,
  ReadAloudHighlightEvent,
  ReadAloudProgressEvent,
  ReadAloudSettings,
  Segment,
} from './types'

const MAX_RATE_LIMIT_RETRIES = 3

export interface ReadAloudControllerOptions {
  settings?: ReadAloudSettings
  storage?: StorageLike | null
  systemEngine?: ReadAloudEngine
  networkEngine?: ReadAloudEngine
  chapterLoader?: ChapterLoader
  now?: () => number
  prefetchCount?: number
  /** Safety cap on consecutive empty chapters skipped during auto-advance. Default 50. */
  maxEmptyChapterSkips?: number
  /** Speculatively prefetch next chapter near the end of current chapter. Default true. */
  prefetchAheadChapters?: boolean
}

export interface StartPlaybackOptions {
  startOffset?: number
  paragraphIndex?: number
}

export interface ControllerEndedEvent {
  bookKey: string
  chapterIndex: number
  durChapterPos: number
  eventTime: number
}

export interface ControllerEventMap {
  snapshot: ControllerSnapshot
  progress: ReadAloudProgressEvent
  highlight: ReadAloudHighlightEvent | null
  error: ReadAloudError
  ended: ControllerEndedEvent
}

export type ControllerEventName = keyof ControllerEventMap

type ControllerListenerMap = {
  [K in ControllerEventName]: Set<(payload: ControllerEventMap[K]) => void>
}

interface SpeculativeChapterCache {
  bookKey: string
  chapterIndex: number
  plan: ChapterPlan
}

function isSynthesisSettingChange(
  prev: ReadAloudSettings,
  next: ReadAloudSettings,
): boolean {
  // 只比较当前引擎实际使用的字段：例如 Edge 播放中后台补全默认 HTTP 源不应中断 Edge 会话
  if (prev.engine !== next.engine || prev.rate !== next.rate) return true
  switch (next.engine) {
    case 'edge':
      return prev.edgeVoiceId !== next.edgeVoiceId
    case 'http':
      return prev.httpSourceId !== next.httpSourceId
    case 'system':
      return prev.systemVoiceURI !== next.systemVoiceURI || prev.systemLang !== next.systemLang
  }
}

function toSpeakOptions(settings: ReadAloudSettings, clientId: string): EngineSpeakOptions {
  return {
    engine: settings.engine,
    rate: settings.rate,
    edgeVoiceId: settings.edgeVoiceId,
    systemVoiceURI: settings.systemVoiceURI,
    systemLang: settings.systemLang,
    httpSourceId: settings.httpSourceId,
    clientId,
  }
}

function isAbortError(err: unknown): boolean {
  return (
    (err instanceof DOMException && err.name === 'AbortError') ||
    (err instanceof Error && err.name === 'AbortError')
  )
}

function buildPlanFromLoadedChapter(chapter: LoadedChapterInput): ChapterPlan {
  if ('offsetMap' in chapter) {
    return buildChapterSegments({
      bookKey: chapter.bookKey,
      chapterIndex: chapter.chapterIndex,
      offsetMap: chapter.offsetMap,
      contentRevision: chapter.contentRevision,
    })
  }
  return buildChapterSegments({
    bookKey: chapter.bookKey,
    chapterIndex: chapter.chapterIndex,
    contentRevision: chapter.contentRevision,
    paragraphs: chapter.paragraphs,
    bodyOffset: chapter.bodyOffset,
  })
}

export class ReadAloudController {
  private readonly systemEngine: ReadAloudEngine
  private readonly networkEngine: ReadAloudEngine
  private readonly storage?: StorageLike | null
  private readonly now: () => number
  private readonly prefetchCount: number
  private readonly maxEmptyChapterSkips: number
  private readonly prefetchAheadChapters: boolean
  private readonly clientId: string

  private chapterLoader?: ChapterLoader
  private settings: ReadAloudSettings
  private status: PlaybackStatus = 'idle'
  private generation = 0
  private pauseReason: PauseReason | null = null
  private error: ReadAloudError | null = null

  private activePlan: ChapterPlan | null = null
  private segmentIndex = 0
  private lastConfirmedPos = 0
  private pendingChapterIndex: number | null = null
  private failedChapterIndex: number | null = null
  private currentBookKey: string | null = null
  private pausedDuringActivePlayback = false

  private sessionAbort: AbortController | null = null
  private speculativeChapter: SpeculativeChapterCache | null = null
  private speculativeLoadingKey: string | null = null
  private engineUnsubs: Array<() => void> = []
  private disposed = false
  private rateLimitRetries = 0
  private rateLimitTimer: ReturnType<typeof setTimeout> | null = null

  private readonly listeners: ControllerListenerMap = {
    snapshot: new Set(),
    progress: new Set(),
    highlight: new Set(),
    error: new Set(),
    ended: new Set(),
  }

  constructor(options: ReadAloudControllerOptions = {}) {
    this.storage = options.storage
    this.settings = options.settings ?? loadReadAloudSettings(options.storage)
    this.systemEngine = options.systemEngine ?? new SystemTtsEngine()
    this.networkEngine = options.networkEngine ?? new NetworkTtsEngine()
    this.chapterLoader = options.chapterLoader
    this.now = options.now ?? (() => Date.now())
    this.prefetchCount = Math.min(3, Math.max(1, Math.floor(options.prefetchCount ?? 2)))
    this.maxEmptyChapterSkips = Math.max(1, Math.floor(options.maxEmptyChapterSkips ?? 50))
    this.prefetchAheadChapters = options.prefetchAheadChapters ?? true
    this.clientId = getOrCreateTtsClientId()

    this.bindEngine(this.systemEngine)
    this.bindEngine(this.networkEngine)
  }

  setChapterLoader(loader: ChapterLoader | undefined): void {
    this.chapterLoader = loader
  }

  getSettings(): ReadAloudSettings {
    return {
      ...this.settings,
      panel: { ...this.settings.panel },
    }
  }

  getSnapshot(): ControllerSnapshot {
    return {
      status: this.status,
      generation: this.generation,
      pauseReason: this.pauseReason,
      needsUserAction: this.status === 'paused' && this.pauseReason === 'autoplay',
      cursor: this.buildCursor(),
      highlight: this.buildHighlight(),
      error: this.error,
      settings: this.getSettings(),
    }
  }

  getEngineCapabilities(
    engineId: ReadAloudEngineId = this.settings.engine,
  ): EngineCapabilities | Promise<EngineCapabilities> {
    return this.selectEngine(engineId).getCapabilities()
  }

  on<K extends ControllerEventName>(
    event: K,
    listener: (payload: ControllerEventMap[K]) => void,
  ): () => void {
    const set = this.listeners[event] as Set<(payload: ControllerEventMap[K]) => void>
    set.add(listener)
    return () => {
      set.delete(listener)
    }
  }

  /**
   * Starts reading a loaded chapter from `startOffset`, `paragraphIndex`, or the beginning.
   * Invalidates any previous session generation immediately.
   */
  async start(
    chapter: LoadedChapterInput,
    options: StartPlaybackOptions = {},
  ): Promise<void> {
    if (this.disposed) return

    const gen = this.beginNewGeneration(true)
    const signal = this.sessionAbort!.signal
    this.currentBookKey = chapter.bookKey
    this.status = 'preparing'
    this.pauseReason = null
    this.error = null
    this.failedChapterIndex = null
    this.pendingChapterIndex = null
    this.pausedDuringActivePlayback = false
    this.emitSnapshot()

    const plan = buildPlanFromLoadedChapter(chapter)

    const located =
      options.paragraphIndex !== undefined
        ? locateSegmentByParagraph(plan, options.paragraphIndex)
        : options.startOffset !== undefined && !plan.approximate
          ? locateSegmentByOffset(plan, Math.abs(options.startOffset))
          : plan.segments.length > 0
            ? {
                paragraphIndex: plan.segments[0].paragraphIndex,
                segmentIndex: 0,
                segment: plan.segments[0],
              }
            : null

    if (!located) {
      this.activePlan = plan
      this.segmentIndex = Math.max(0, plan.segments.length - 1)
      this.lastConfirmedPos = plan.chapterEndOffset
      if (this.settings.autoNext && this.chapterLoader) {
        await this.advanceToNextChapter(chapter.chapterIndex + 1, gen, signal)
      } else {
        this.finishAtBookEnd(plan.bookKey, plan.chapterIndex, plan.chapterEndOffset, gen)
      }
      return
    }

    this.activePlan = plan
    this.segmentIndex = located.segmentIndex
    this.lastConfirmedPos = located.segment.startOffset
    this.emitHighlight()
    this.emitSnapshot()

    await this.playCurrentSegment(gen, signal)
  }

  /** Explicit chapter switch (equivalent to start with new generation). */
  switchChapter(
    chapter: LoadedChapterInput,
    options: StartPlaybackOptions = {},
  ): Promise<void> {
    return this.start(chapter, options)
  }

  /** Explicit book switch (clears pending/speculative state and starts fresh generation). */
  switchBook(
    chapter: LoadedChapterInput,
    options: StartPlaybackOptions = {},
  ): Promise<void> {
    return this.start(chapter, options)
  }

  pause(): void {
    if (this.disposed) return
    if (
      this.status !== 'playing' &&
      this.status !== 'buffering' &&
      this.status !== 'preparing'
    ) {
      return
    }

    const eventTime = this.now()
    const wasPlaying = this.status === 'playing'
    const engine = this.activeEngine()

    if (wasPlaying) {
      engine.pause()
      this.pausedDuringActivePlayback = true
    } else {
      // Aborting buffering/preparing cancels in-flight fetch/load cleanly; resume() restarts it.
      this.clearRateLimitTimer()
      this.sessionAbort?.abort()
      this.sessionAbort = new AbortController()
      engine.stop()
      this.pausedDuringActivePlayback = false
    }

    this.status = 'paused'
    this.pauseReason = 'user'
    this.emitCursorProgress('paused', eventTime)
    this.emitSnapshot()
  }

  pauseForPreview(): void {
    this.pause()
    if (this.status === 'paused' && this.pausedDuringActivePlayback) {
      // Audition reuses the engine, so the book's paused audio cannot be resumed.
      this.beginNewGeneration(false, false)
      this.pausedDuringActivePlayback = false
      this.emitSnapshot()
    }
  }

  async resume(): Promise<void> {
    if (this.disposed) return
    if (this.status === 'error') {
      await this.retry()
      return
    }
    if (this.status !== 'paused') return

    const gen = this.generation
    this.pauseReason = null
    this.error = null

    if (this.pausedDuringActivePlayback) {
      this.status = 'playing'
      this.emitSnapshot()
      await this.activeEngine().resume()
      return
    }

    // Resume from interrupted preparing/buffering or post-settings-change pause
    if (!this.sessionAbort || this.sessionAbort.signal.aborted) {
      this.sessionAbort = new AbortController()
    }
    const signal = this.sessionAbort.signal

    if (this.pendingChapterIndex !== null) {
      await this.advanceToNextChapter(this.pendingChapterIndex, gen, signal)
      return
    }

    if (this.activePlan && this.segmentIndex < this.activePlan.segments.length) {
      await this.playCurrentSegment(gen, signal)
    }
  }

  async retry(): Promise<void> {
    if (this.disposed) return
    if (this.status !== 'error' && this.status !== 'paused') return
    this.rateLimitRetries = 0
    await this.restartCurrent()
  }

  private async restartCurrent(): Promise<void> {
    const retryChapterIdx = this.failedChapterIndex ?? this.pendingChapterIndex
    const gen = this.beginNewGeneration(false, false)
    const signal = this.sessionAbort!.signal
    this.error = null
    this.pauseReason = null

    if (retryChapterIdx !== null && this.chapterLoader) {
      this.status = 'preparing'
      this.emitSnapshot()
      await this.advanceToNextChapter(retryChapterIdx, gen, signal)
      return
    }

    if (this.activePlan && this.segmentIndex < this.activePlan.segments.length) {
      this.status = 'buffering'
      this.emitHighlight()
      this.emitSnapshot()
      await this.playCurrentSegment(gen, signal)
    }
  }

  stop(): void {
    if (this.disposed) return
    if (this.status === 'idle' && !this.activePlan && this.pendingChapterIndex === null) {
      return
    }

    const eventTime = this.now()
    const stopProgress = this.computeCurrentProgressSnapshot('stopped', eventTime)

    this.beginNewGeneration(true)
    this.status = 'idle'
    this.pauseReason = null
    this.error = null
    this.activePlan = null
    this.segmentIndex = 0
    this.pendingChapterIndex = null
    this.failedChapterIndex = null
    this.pausedDuringActivePlayback = false

    if (stopProgress) {
      this.emit('progress', stopProgress)
    }
    this.emit('highlight', null)
    this.emitSnapshot()
  }

  async skipToSegment(segmentIndex: number): Promise<void> {
    if (this.disposed || !this.activePlan) return
    const { segments } = this.activePlan
    if (segments.length === 0) return

    const targetIdx = Math.max(0, Math.min(segments.length - 1, Math.floor(segmentIndex)))
    const plan = this.activePlan
    const gen = this.beginNewGeneration(/* clearCache */ false)
    const signal = this.sessionAbort!.signal
    const eventTime = this.now()

    this.activePlan = plan
    this.segmentIndex = targetIdx
    this.lastConfirmedPos = plan.segments[targetIdx].startOffset
    this.status = 'preparing'
    this.pauseReason = null
    this.error = null
    this.failedChapterIndex = null
    this.pendingChapterIndex = null
    this.pausedDuringActivePlayback = false

    this.emit('progress', {
      bookKey: plan.bookKey,
      chapterIndex: plan.chapterIndex,
      durChapterPos: plan.segments[targetIdx].startOffset,
      eventTime,
      reason: 'seek',
      exact: plan.segments[targetIdx].exact,
      approximate: plan.approximate,
    })
    this.emitHighlight()
    this.emitSnapshot()

    await this.playCurrentSegment(gen, signal)
  }

  async skipToParagraph(paragraphIndex: number): Promise<void> {
    if (this.disposed || !this.activePlan) return
    const loc = locateSegmentByParagraph(this.activePlan, paragraphIndex)
    if (!loc) return
    await this.skipToSegment(loc.segmentIndex)
  }

  async skipToOffset(offset: number): Promise<void> {
    if (this.disposed || !this.activePlan) return
    const loc = locateSegmentByOffset(this.activePlan, offset, { clampToEnd: true })
    if (!loc) return
    await this.skipToSegment(loc.segmentIndex)
  }

  async nextSegment(): Promise<void> {
    if (this.disposed || !this.activePlan) return
    if (this.segmentIndex + 1 < this.activePlan.segments.length) {
      await this.skipToSegment(this.segmentIndex + 1)
      return
    }
    const plan = this.activePlan
    const endPos = completedSegmentToDurChapterPos(plan, plan.segments.length - 1)
    if (this.settings.autoNext && this.chapterLoader) {
      const gen = this.beginNewGeneration(/* clearCache */ false)
      const signal = this.sessionAbort!.signal
      this.activePlan = plan
      this.lastConfirmedPos = endPos
      this.status = 'preparing'
      this.pauseReason = null
      this.error = null
      this.emitSnapshot()
      await this.advanceToNextChapter(plan.chapterIndex + 1, gen, signal)
    } else {
      const gen = this.beginNewGeneration(/* clearCache */ false)
      this.finishAtBookEnd(plan.bookKey, plan.chapterIndex, endPos, gen)
    }
  }

  async prevSegment(): Promise<void> {
    if (this.disposed || !this.activePlan) return
    if (this.segmentIndex > 0) {
      await this.skipToSegment(this.segmentIndex - 1)
      return
    }

    const plan = this.activePlan
    if (plan.chapterIndex > 0 && this.chapterLoader) {
      const gen = this.beginNewGeneration(/* clearCache */ false)
      const signal = this.sessionAbort!.signal
      this.status = 'preparing'
      this.pauseReason = null
      this.error = null
      this.emitSnapshot()

      let prevIdx = plan.chapterIndex - 1
      while (prevIdx >= 0) {
        let loaded: LoadedChapterInput | null
        try {
          loaded = await this.chapterLoader(prevIdx, signal)
        } catch (err) {
          if (this.disposed || gen !== this.generation || isAbortError(err)) return
          this.handleError(
            {
              code: 'CHAPTER_LOAD_FAILED',
              message: err instanceof Error ? err.message : '加载上一章失败',
              recoverable: true,
              failedChapterIndex: prevIdx,
              cause: err,
            },
            gen,
            prevIdx,
          )
          return
        }
        if (this.disposed || gen !== this.generation || signal.aborted) return
        if (!loaded) break
        const prevPlan = buildPlanFromLoadedChapter(loaded)
        if (prevPlan.segments.length > 0) {
          const lastIdx = prevPlan.segments.length - 1
          this.activePlan = prevPlan
          this.segmentIndex = lastIdx
          this.lastConfirmedPos = prevPlan.segments[lastIdx].startOffset
          const eventTime = this.now()
          this.emit('progress', {
            bookKey: prevPlan.bookKey,
            chapterIndex: prevPlan.chapterIndex,
            durChapterPos: prevPlan.segments[lastIdx].startOffset,
            eventTime,
            reason: 'seek',
            exact: prevPlan.segments[lastIdx].exact,
            approximate: prevPlan.approximate,
          })
          this.emitHighlight()
          this.emitSnapshot()
          await this.playCurrentSegment(gen, signal)
          return
        }
        prevIdx--
      }
      if (this.disposed || gen !== this.generation) return
      // Fallback to segment 0 of original plan if no earlier speakable chapter exists
      this.activePlan = plan
      await this.skipToSegment(0)
      return
    }

    await this.skipToSegment(0)
  }

  async updateSettings(patch: Partial<ReadAloudSettings>): Promise<void> {
    if (this.disposed) return
    const prev = this.settings
    const next = saveReadAloudSettings(
      {
        ...prev,
        ...patch,
        panel: patch.panel ? { ...prev.panel, ...patch.panel } : prev.panel,
      },
      this.storage,
    )
    this.settings = next

    if (!isSynthesisSettingChange(prev, next)) {
      this.emitSnapshot()
      return
    }

    const wasActive =
      this.status === 'playing' ||
      this.status === 'buffering' ||
      this.status === 'preparing' ||
      (this.status === 'paused' && this.pauseReason === 'autoplay')

    const wasUserPaused = this.status === 'paused' && this.pauseReason !== 'autoplay'

    if (!wasActive && !wasUserPaused) {
      // Idle, ended, or error: increment generation so any stale callbacks stay dead, no restart.
      this.beginNewGeneration(/* clearCache */ false)
      this.emitSnapshot()
      return
    }

    const preservedPlan = this.activePlan
    const preservedSegIdx = this.segmentIndex
    const preservedPendingChapter = this.pendingChapterIndex

    const gen = this.beginNewGeneration(/* clearCache */ false)
    const signal = this.sessionAbort!.signal

    this.activePlan = preservedPlan
    this.segmentIndex = preservedSegIdx
    this.pendingChapterIndex = preservedPendingChapter
    this.pausedDuringActivePlayback = false
    this.error = null

    if (wasUserPaused) {
      // Remain paused, but invalidate old audio so resume() re-synthesizes with new engine/voice/rate.
      this.emitSnapshot()
      return
    }

    this.pauseReason = null
    if (preservedPendingChapter !== null && this.chapterLoader) {
      this.status = 'preparing'
      this.emitSnapshot()
      await this.advanceToNextChapter(preservedPendingChapter, gen, signal)
    } else if (preservedPlan && preservedSegIdx < preservedPlan.segments.length) {
      this.emitHighlight()
      await this.playCurrentSegment(gen, signal)
    } else {
      this.emitSnapshot()
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.generation++
    this.clearRateLimitTimer()
    this.sessionAbort?.abort()
    this.sessionAbort = null
    this.speculativeChapter = null
    this.speculativeLoadingKey = null

    for (const unsub of this.engineUnsubs) {
      unsub()
    }
    this.engineUnsubs = []

    this.systemEngine.dispose()
    this.networkEngine.dispose()

    for (const set of Object.values(this.listeners)) {
      set.clear()
    }
  }

  private bindEngine(engine: ReadAloudEngine): void {
    this.engineUnsubs.push(
      engine.on('ended', (ev) => this.onEngineEnded(engine, ev)),
      engine.on('error', (ev) => this.onEngineError(engine, ev)),
      engine.on('needsUserAction', (ev) => this.onEngineNeedsUserAction(engine, ev)),
      engine.on('stateChange', (ev) => this.onEngineStateChange(engine, ev)),
    )
  }

  private selectEngine(engineId: ReadAloudEngineId): ReadAloudEngine {
    return engineId === 'system' ? this.systemEngine : this.networkEngine
  }

  private activeEngine(): ReadAloudEngine {
    return this.selectEngine(this.settings.engine)
  }

  private beginNewGeneration(clearSpeculative: boolean, resetRetryBudget = true): number {
    this.generation++
    if (resetRetryBudget) this.rateLimitRetries = 0
    this.clearRateLimitTimer()
    if (this.sessionAbort) {
      this.sessionAbort.abort()
    }
    this.sessionAbort = new AbortController()
    this.systemEngine.stop()
    this.networkEngine.stop()
    this.speculativeLoadingKey = null
    if (clearSpeculative) this.speculativeChapter = null
    return this.generation
  }

  private async playCurrentSegment(gen: number, signal: AbortSignal): Promise<void> {
    if (this.disposed || gen !== this.generation || signal.aborted) return
    const plan = this.activePlan
    if (!plan || this.segmentIndex >= plan.segments.length) return

    const seg = plan.segments[this.segmentIndex]
    const engine = this.activeEngine()
    const speakOpts = toSpeakOptions(this.settings, this.clientId)

    this.status = this.settings.engine === 'system' ? 'preparing' : 'buffering'
    this.pausedDuringActivePlayback = false
    this.emitSnapshot()

    // Trigger bounded lookahead prefetch for upcoming segments in current chapter
    this.scheduleLookaheadPrefetch(plan, this.segmentIndex, speakOpts, gen)

    await engine.play(seg, speakOpts, gen, signal)
  }

  private scheduleLookaheadPrefetch(
    plan: ChapterPlan,
    currentIdx: number,
    speakOpts: EngineSpeakOptions,
    gen: number,
  ): void {
    if (this.settings.engine === 'system') return
    const net = this.networkEngine
    const upcoming = plan.segments.slice(currentIdx + 1, currentIdx + 1 + this.prefetchCount)
    if (net instanceof NetworkTtsEngine) {
      net.prefetchSegments(upcoming, speakOpts, gen)
    } else {
      for (const seg of upcoming) {
        void net.prepare(seg, speakOpts, gen)
      }
    }

    // Speculatively pre-warm next chapter near the end of current chapter without advancing cursor
    const remainingInChapter = plan.segments.length - 1 - currentIdx
    if (
      this.prefetchAheadChapters &&
      this.settings.autoNext &&
      this.chapterLoader &&
      remainingInChapter < this.prefetchCount
    ) {
      this.prefetchNextChapter(plan.bookKey, plan.chapterIndex + 1, speakOpts, gen)
    }
  }

  private prefetchNextChapter(
    bookKey: string,
    nextIndex: number,
    speakOpts: EngineSpeakOptions,
    gen: number,
  ): void {
    const cacheKey = `${bookKey}:${nextIndex}`
    if (
      this.speculativeChapter?.bookKey === bookKey &&
      this.speculativeChapter.chapterIndex === nextIndex
    ) {
      return
    }
    if (this.speculativeLoadingKey === cacheKey) return
    this.speculativeLoadingKey = cacheKey

    const signal = this.sessionAbort?.signal
    if (!signal || signal.aborted || !this.chapterLoader) return

    void this.chapterLoader(nextIndex, signal)
      .then((loaded) => {
        if (gen === this.generation && this.speculativeLoadingKey === cacheKey) {
          this.speculativeLoadingKey = null
        }
        if (this.disposed || gen !== this.generation || signal.aborted || !loaded) return
        if (loaded.bookKey !== bookKey) return
        const nextPlan = buildPlanFromLoadedChapter(loaded)
        this.speculativeChapter = {
          bookKey,
          chapterIndex: nextIndex,
          plan: nextPlan,
        }
        if (nextPlan.segments.length > 0 && this.settings.engine !== 'system') {
          const toWarm = nextPlan.segments.slice(0, Math.min(1, this.prefetchCount))
          if (this.networkEngine instanceof NetworkTtsEngine) {
            this.networkEngine.prefetchSegments(toWarm, speakOpts, gen)
          } else {
            for (const seg of toWarm) {
              void this.networkEngine.prepare(seg, speakOpts, gen)
            }
          }
        }
      })
      .catch(() => {
        if (gen === this.generation && this.speculativeLoadingKey === cacheKey) {
          this.speculativeLoadingKey = null
        }
        // Speculative prefetch errors are intentionally swallowed until real chapter transition.
      })
  }

  private onEngineEnded(engine: ReadAloudEngine, ev: EngineEndedEvent): void {
    if (this.disposed || ev.generation !== this.generation) return
    if (engine !== this.activeEngine()) return
    const plan = this.activePlan
    if (!plan) return
    const currentSeg = plan.segments[this.segmentIndex]
    if (!currentSeg || currentSeg.segmentId !== ev.segmentId) return

    const gen = this.generation
    const eventTime = this.now()
    const isLastSegmentInChapter = this.segmentIndex + 1 >= plan.segments.length
    const durChapterPos = completedSegmentToDurChapterPos(plan, this.segmentIndex)
    this.lastConfirmedPos = durChapterPos

    this.emit('progress', {
      bookKey: plan.bookKey,
      chapterIndex: plan.chapterIndex,
      durChapterPos,
      eventTime,
      reason: isLastSegmentInChapter ? 'chapter_completed' : 'segment_completed',
      exact: currentSeg.exact && plan.exact,
      approximate: plan.approximate,
    })

    // A progress listener (e.g., end-of-chapter sleep timer) may have stopped or sought.
    if (this.disposed || gen !== this.generation || this.status === 'idle') return

    if (!isLastSegmentInChapter) {
      this.segmentIndex++
      this.emitHighlight()
      const signal = this.sessionAbort?.signal ?? new AbortController().signal
      void this.playCurrentSegment(gen, signal)
      return
    }

    if (!this.settings.autoNext || !this.chapterLoader) {
      this.finishAtBookEnd(plan.bookKey, plan.chapterIndex, durChapterPos, gen)
      return
    }

    const signal = this.sessionAbort?.signal ?? new AbortController().signal
    void this.advanceToNextChapter(plan.chapterIndex + 1, gen, signal)
  }

  private onEngineError(engine: ReadAloudEngine, ev: EngineErrorEvent): void {
    if (this.disposed || ev.generation !== this.generation) return
    if (engine !== this.activeEngine()) return
    this.handleError(ev.error, ev.generation, null)
  }

  private onEngineNeedsUserAction(
    engine: ReadAloudEngine,
    ev: EngineNeedsUserActionEvent,
  ): void {
    if (this.disposed || ev.generation !== this.generation) return
    if (engine !== this.activeEngine()) return
    this.status = 'paused'
    this.pauseReason = 'autoplay'
    this.pausedDuringActivePlayback = true
    this.error = null
    this.emitSnapshot()
  }

  private onEngineStateChange(engine: ReadAloudEngine, ev: EngineStateChangeEvent): void {
    if (this.disposed || ev.generation !== this.generation) return
    if (engine !== this.activeEngine()) return
    if (this.status === 'idle' || this.status === 'ended' || this.status === 'error') return

    if (ev.state === 'playing') {
      this.status = 'playing'
      this.pauseReason = null
      this.pausedDuringActivePlayback = false
      this.emitSnapshot()
    } else if (ev.state === 'buffering' && this.status !== 'paused') {
      this.status = 'buffering'
      this.emitSnapshot()
    } else if (ev.state === 'paused' && ev.external) {
      const eventTime = this.now()
      this.status = 'paused'
      this.pauseReason = 'interrupted'
      this.pausedDuringActivePlayback = true
      this.emitCursorProgress('paused', eventTime)
      this.emitSnapshot()
    }
  }

  private async advanceToNextChapter(
    startChapterIndex: number,
    gen: number,
    signal: AbortSignal,
  ): Promise<void> {
    if (!this.chapterLoader) return

    this.status = 'preparing'
    this.pendingChapterIndex = startChapterIndex
    this.failedChapterIndex = null
    this.emitSnapshot()

    let idx = startChapterIndex
    let emptySkips = 0
    const lastBookKey = this.currentBookKey ?? this.activePlan?.bookKey ?? ''
    const lastChapterIndex = this.activePlan?.chapterIndex ?? Math.max(0, startChapterIndex - 1)
    const lastEndPos = this.lastConfirmedPos

    while (true) {
      if (this.disposed || gen !== this.generation || signal.aborted) return

      let plan: ChapterPlan | null = null
      if (
        this.speculativeChapter &&
        this.speculativeChapter.bookKey === lastBookKey &&
        this.speculativeChapter.chapterIndex === idx
      ) {
        plan = this.speculativeChapter.plan
        this.speculativeChapter = null
      } else {
        let loaded: LoadedChapterInput | null
        try {
          loaded = await this.chapterLoader(idx, signal)
        } catch (err) {
          if (this.disposed || gen !== this.generation || signal.aborted || isAbortError(err)) {
            return
          }
          this.handleError(
            {
              code: 'CHAPTER_LOAD_FAILED',
              message: err instanceof Error && err.message ? err.message : '加载下一章失败',
              recoverable: true,
              failedChapterIndex: idx,
              cause: err,
            },
            gen,
            idx,
          )
          return
        }

        if (this.disposed || gen !== this.generation || signal.aborted) return

        if (loaded === null) {
          this.finishAtBookEnd(lastBookKey, lastChapterIndex, lastEndPos, gen)
          return
        }

        plan = buildPlanFromLoadedChapter(loaded)
      }

      if (plan.segments.length === 0) {
        emptySkips++
        if (emptySkips >= this.maxEmptyChapterSkips) {
          this.handleError(
            {
              code: 'EMPTY_BOOK',
              message: '连续遇到过多空白章节，已停止自动跳过',
              recoverable: true,
              failedChapterIndex: idx + 1,
            },
            gen,
            idx + 1,
          )
          return
        }
        idx++
        this.pendingChapterIndex = idx
        continue
      }

      // Found speakable next chapter
      this.activePlan = plan
      this.currentBookKey = plan.bookKey
      this.segmentIndex = 0
      this.lastConfirmedPos = plan.segments[0].startOffset
      this.pendingChapterIndex = null
      this.failedChapterIndex = null
      this.emitHighlight()
      this.emitSnapshot()

      await this.playCurrentSegment(gen, signal)
      return
    }
  }

  private finishAtBookEnd(
    bookKey: string,
    chapterIndex: number,
    durChapterPos: number,
    gen: number,
  ): void {
    if (this.disposed || gen !== this.generation) return
    const eventTime = this.now()
    this.status = 'ended'
    this.pauseReason = null
    this.error = null
    this.pendingChapterIndex = null
    this.failedChapterIndex = null
    this.pausedDuringActivePlayback = false
    this.emit('highlight', null)
    this.emit('ended', {
      bookKey,
      chapterIndex,
      durChapterPos,
      eventTime,
    })
    this.emitSnapshot()
  }

  private clearRateLimitTimer(): void {
    if (this.rateLimitTimer === null) return
    clearTimeout(this.rateLimitTimer)
    this.rateLimitTimer = null
  }

  private handleError(
    error: ReadAloudError,
    gen: number,
    failedChapterIndex: number | null,
  ): void {
    if (this.disposed || gen !== this.generation) return
    // 服务端限流（含刚被取消、服务端尚未释放槽位的旧请求占满并发）：按 Retry-After 有界自动重试，
    // 仍失败才进入可手动重试的错误态
    if (error.code === 'RATE_LIMITED' && this.rateLimitRetries < MAX_RATE_LIMIT_RETRIES) {
      this.rateLimitRetries++
      const delay = Math.min(Math.max(error.retryAfterMs ?? 1000, 500), 5000)
      this.status = 'buffering'
      this.failedChapterIndex = failedChapterIndex
      this.emitSnapshot()
      this.rateLimitTimer = setTimeout(() => {
        this.rateLimitTimer = null
        if (this.disposed || gen !== this.generation) return
        void this.restartCurrent()
      }, delay)
      return
    }
    this.status = 'error'
    this.pauseReason = null
    this.pausedDuringActivePlayback = false
    this.error = error
    this.failedChapterIndex = failedChapterIndex
    this.emit('error', error)
    this.emitSnapshot()
  }

  private currentSegment(): Segment | null {
    if (!this.activePlan) return null
    return this.activePlan.segments[this.segmentIndex] ?? null
  }

  private buildCursor(): ReadAloudCursor | null {
    if (this.pendingChapterIndex !== null && this.currentBookKey) {
      return {
        bookKey: this.currentBookKey,
        chapterIndex: this.pendingChapterIndex,
        contentRevision: '',
        durChapterPos: 0,
        paragraphIndex: 0,
        segmentIndex: 0,
        segmentId: null,
        exact: this.activePlan ? this.activePlan.exact : false,
        approximate: this.activePlan ? this.activePlan.approximate : false,
      }
    }
    if (!this.activePlan) return null
    const seg = this.currentSegment()
    const pos =
      this.status === 'ended'
        ? this.lastConfirmedPos
        : seg
          ? seg.startOffset
          : this.lastConfirmedPos
    return {
      bookKey: this.activePlan.bookKey,
      chapterIndex: this.activePlan.chapterIndex,
      contentRevision: this.activePlan.contentRevision,
      durChapterPos: pos,
      paragraphIndex: seg ? seg.paragraphIndex : 0,
      segmentIndex: this.segmentIndex,
      segmentId: seg ? seg.segmentId : null,
      exact: seg ? seg.exact : this.activePlan.exact,
      approximate: this.activePlan.approximate,
    }
  }

  private buildHighlight(): ReadAloudHighlightEvent | null {
    if (
      this.status === 'idle' ||
      this.status === 'ended' ||
      !this.activePlan ||
      this.pendingChapterIndex !== null
    ) {
      return null
    }
    const seg = this.currentSegment()
    if (!seg) return null
    return {
      bookKey: seg.bookKey,
      chapterIndex: seg.chapterIndex,
      contentRevision: seg.contentRevision,
      paragraphIndex: seg.paragraphIndex,
      segmentId: seg.segmentId,
      startOffset: seg.startOffset,
      endOffsetExclusive: seg.endOffsetExclusive,
      exact: seg.exact,
    }
  }

  private computeCurrentProgressSnapshot(
    reason: ReadAloudProgressEvent['reason'],
    eventTime: number,
  ): ReadAloudProgressEvent | null {
    if (this.pendingChapterIndex !== null && this.currentBookKey) {
      return {
        bookKey: this.currentBookKey,
        chapterIndex: this.pendingChapterIndex,
        durChapterPos: 0,
        eventTime,
        reason,
        exact: this.activePlan ? this.activePlan.exact : true,
        approximate: this.activePlan ? this.activePlan.approximate : false,
      }
    }
    if (!this.activePlan) return null
    const seg = this.currentSegment()
    const durChapterPos =
      this.status === 'ended'
        ? this.lastConfirmedPos
        : seg
          ? seg.startOffset
          : this.lastConfirmedPos
    return {
      bookKey: this.activePlan.bookKey,
      chapterIndex: this.activePlan.chapterIndex,
      durChapterPos,
      eventTime,
      reason,
      exact: seg ? seg.exact : this.activePlan.exact,
      approximate: this.activePlan.approximate,
    }
  }

  private emitCursorProgress(
    reason: ReadAloudProgressEvent['reason'],
    eventTime: number,
  ): void {
    const progress = this.computeCurrentProgressSnapshot(reason, eventTime)
    if (progress) {
      this.emit('progress', progress)
    }
  }

  private emitHighlight(): void {
    this.emit('highlight', this.buildHighlight())
  }

  private emitSnapshot(): void {
    this.emit('snapshot', this.getSnapshot())
  }

  private emit<K extends ControllerEventName>(
    event: K,
    payload: ControllerEventMap[K],
  ): void {
    const set = this.listeners[event] as Set<(payload: ControllerEventMap[K]) => void>
    for (const listener of Array.from(set)) {
      listener(payload)
    }
  }
}
