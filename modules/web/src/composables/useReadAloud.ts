import { computed, getCurrentScope, onScopeDispose, ref, watch, type Ref } from 'vue'
import { useThrottleFn } from '@vueuse/shared'
import {
  getHttpTtsSources,
  getTtsCapabilities,
  getTtsVoices,
  type HttpTtsSource,
  type TtsCapabilities,
  type TtsVoice,
} from '@/api/tts'
import type { BookChapter } from '@/book'
import { useBookStore } from '@/store'
import {
  NetworkTtsEngine,
  ReadAloudController,
  SystemTtsEngine,
  createDefaultReadAloudSettings,
  createReadAloudMediaSession,
  loadReadAloudSettings,
  type ControllerSnapshot,
  type LoadedChapterInput,
  type ReadAloudEngineId,
  type ReadAloudHighlightEvent,
  type ReadAloudMediaSessionBridge,
  type ReadAloudProgressEvent,
  type ReadAloudSettings,
  type Segment,
  type StorageLike,
  type StartPlaybackOptions,
  type SystemVoiceInfo,
} from '@/readAloud'

export type SleepTimerMode = 'off' | 'chapter' | 15 | 30 | 45 | 60

export interface UseReadAloudOptions {
  isTextMode: Ref<boolean>
  bookUrl: Ref<string>
  bookName: Ref<string>
  bookAuthor: Ref<string>
  bookCoverUrl?: Ref<string | undefined>
  catalog: Ref<BookChapter[]>
  currentChapterIndex: Ref<number>
  currentChapterPos: Ref<number>
  loadChapterForReadAloud: (
    arrayIndex: number,
    signal: AbortSignal,
  ) => Promise<LoadedChapterInput | null>
  syncDisplayedChapter?: (chapterIndex: number, loaded: LoadedChapterInput) => Promise<void> | void
  scrollToParagraph?: (chapterIndex: number, paragraphIndex: number) => void
  storage?: StorageLike | null
  systemEngine?: SystemTtsEngine
  networkEngine?: NetworkTtsEngine
  controller?: ReadAloudController
  fetchCapabilities?: () => Promise<TtsCapabilities>
  fetchEdgeVoices?: () => Promise<TtsVoice[]>
  fetchHttpSources?: () => Promise<HttpTtsSource[]>
  now?: () => number
  disableMediaSession?: boolean
}

const MAX_CHAPTER_HANDOFFS = 4
const PREVIEW_SAMPLE_TEXT = '这是一段朗读试听，用于测试当前声线和语速。'

export function useReadAloud(options: UseReadAloudOptions) {
  const store = useBookStore()
  const now = options.now ?? (() => Date.now())

  const systemEngine = options.systemEngine ?? new SystemTtsEngine()
  const networkEngine = options.networkEngine ?? new NetworkTtsEngine()

  const controller =
    options.controller ??
    new ReadAloudController({
      storage: options.storage,
      systemEngine,
      networkEngine,
      now,
    })

  const panelOpen = ref(false)
  const snapshot = ref<ControllerSnapshot>(controller.getSnapshot())
  const followPausedByScroll = ref(false)

  // Capabilities & voice/source directories
  const capabilities = ref<TtsCapabilities | null>(null)
  const capabilitiesStatus = ref<'idle' | 'loading' | 'ready' | 'failed'>('idle')
  const capabilitiesError = ref<string | null>(null)
  const edgeVoices = ref<TtsVoice[]>([])
  const edgeVoicesError = ref<string | null>(null)
  const httpSources = ref<HttpTtsSource[]>([])
  const httpSourcesError = ref<string | null>(null)
  const systemVoices = ref<SystemVoiceInfo[]>([])
  const systemLangFilter = ref<string>('all')

  // P1 sleep timer state
  const sleepTimerMode = ref<SleepTimerMode>('off')
  const sleepDeadlineMs = ref<number | null>(null)
  const sleepRemainingMs = ref<number>(0)
  let sleepIntervalTimer: ReturnType<typeof setInterval> | null = null

  // P1 voice audition state (strictly isolated from book progress)
  const isPreviewing = ref(false)
  const previewError = ref<string | null>(null)
  let previewToken = 0
  let cancelPreview: (() => void) | undefined

  // Keep raw chapter data only until it can be handed to the reader.
  const loadedChapterCache = new Map<string, LoadedChapterInput>()
  let pendingPlayback: AbortController | undefined

  const throttledSaveProgress = useThrottleFn(
    () => {
      if (store.progressOwner === 'readAloud') {
        void store.saveBookProgress()
      }
    },
    60000,
    true,
  )

  const status = computed(() => snapshot.value.status)
  const settings = computed(() => snapshot.value.settings)
  const highlight = computed<ReadAloudHighlightEvent | null>(() => snapshot.value.highlight)
  const isActive = computed(
    () =>
      status.value === 'preparing' ||
      status.value === 'playing' ||
      status.value === 'buffering' ||
      status.value === 'paused' ||
      status.value === 'error',
  )
  const isPlayingOrBuffering = computed(
    () =>
      status.value === 'preparing' ||
      status.value === 'playing' ||
      status.value === 'buffering',
  )

  const edgeAvailability = computed<{ available: boolean; reason?: string }>(() => {
    if (capabilitiesStatus.value === 'failed') {
      return { available: false, reason: 'TTS 能力接口不可用' }
    }
    if (!capabilities.value) {
      return { available: true }
    }
    return capabilities.value.edge
  })

  const httpAvailability = computed<{ available: boolean; reason?: string }>(() => {
    if (capabilitiesStatus.value === 'failed') {
      return { available: false, reason: 'TTS 能力接口不可用' }
    }
    if (!capabilities.value) {
      return { available: true }
    }
    if (!capabilities.value.http.available || capabilities.value.http.sourceCount <= 0) {
      return { available: false, reason: '服务端未配置可用的 HTTP 朗读源' }
    }
    return { available: true }
  })

  const systemCapabilities = computed(() => systemEngine.getCapabilities())

  const systemLanguages = computed<string[]>(() => {
    const langs = new Set<string>()
    for (const v of systemVoices.value) {
      if (v.lang) langs.add(v.lang)
    }
    return Array.from(langs).sort()
  })

  const filteredSystemVoices = computed<SystemVoiceInfo[]>(() => {
    if (systemLangFilter.value === 'all') {
      return systemVoices.value
    }
    const prefix = systemLangFilter.value.toLowerCase()
    return systemVoices.value.filter((v) => v.lang.toLowerCase().startsWith(prefix))
  })

  const activeParagraphIndex = computed<number | null>(() => {
    if (!highlight.value) return null
    return highlight.value.paragraphIndex
  })

  const activeChapterIndex = computed<number | null>(() => {
    if (highlight.value) return highlight.value.chapterIndex
    return snapshot.value.cursor?.chapterIndex ?? null
  })

  // Media Session (P1)
  let mediaSessionBridge: ReadAloudMediaSessionBridge = {
    setMetadata: () => {},
    setPlaybackState: () => {},
    dispose: () => {},
  }
  if (!options.disableMediaSession) {
    mediaSessionBridge = createReadAloudMediaSession({
      onPlay: () => {
        if (status.value === 'paused') {
          void resume()
        } else if (status.value === 'idle' || status.value === 'ended') {
          void playFromCurrentPosition()
        }
      },
      onPause: () => {
        pause()
      },
      onStop: () => {
        void stop()
      },
      onPreviousTrack: () => {
        void prevSegment()
      },
      onNextTrack: () => {
        void nextSegment()
      },
    })
  }

  function updateMediaSessionFromSnapshot(snap: ControllerSnapshot) {
    if (snap.status === 'playing' || snap.status === 'buffering' || snap.status === 'preparing') {
      mediaSessionBridge.setPlaybackState('playing')
    } else if (snap.status === 'paused') {
      mediaSessionBridge.setPlaybackState('paused')
    } else {
      mediaSessionBridge.setPlaybackState('none')
    }

    const chIdx = snap.highlight?.chapterIndex ?? snap.cursor?.chapterIndex ?? options.currentChapterIndex.value
    const chTitle = options.catalog.value[chIdx]?.title || ''
    if (snap.status === 'idle' || snap.status === 'ended') {
      mediaSessionBridge.setMetadata(null)
    } else {
      mediaSessionBridge.setMetadata({
        title: chTitle || options.bookName.value,
        artist: options.bookAuthor.value,
        album: options.bookName.value,
        artworkUrl: options.bookCoverUrl?.value,
      })
    }
  }

  function cacheLoadedChapter(loaded: LoadedChapterInput) {
    const key = `${loaded.bookKey}:${loaded.chapterIndex}`
    loadedChapterCache.delete(key)
    loadedChapterCache.set(key, loaded)
    if (loadedChapterCache.size > MAX_CHAPTER_HANDOFFS) {
      const oldest = loadedChapterCache.keys().next()
      if (!oldest.done) loadedChapterCache.delete(oldest.value)
    }
  }

  controller.setChapterLoader(async (arrayIndex, signal) => {
    const loaded = await options.loadChapterForReadAloud(arrayIndex, signal)
    if (loaded && !signal.aborted && loaded.bookKey === options.bookUrl.value) {
      cacheLoadedChapter(loaded)
    }
    return loaded
  })

  function finishReadAloudProgress(flush = true): Promise<void> {
    const saved = flush ? store.saveBookProgress() : Promise.resolve()
    store.setProgressOwner('scroll')
    loadedChapterCache.clear()
    return saved
  }

  function clearSleepTimer() {
    sleepTimerMode.value = 'off'
    sleepDeadlineMs.value = null
    sleepRemainingMs.value = 0
    if (sleepIntervalTimer) {
      clearInterval(sleepIntervalTimer)
      sleepIntervalTimer = null
    }
  }

  function setSleepTimer(mode: SleepTimerMode) {
    clearSleepTimer()
    sleepTimerMode.value = mode
    if (mode === 'off' || mode === 'chapter') {
      return
    }
    const durationMs = mode * 60_000
    sleepDeadlineMs.value = now() + durationMs
    sleepRemainingMs.value = durationMs
    sleepIntervalTimer = setInterval(() => {
      if (sleepDeadlineMs.value === null) return
      const remaining = Math.max(0, sleepDeadlineMs.value - now())
      sleepRemainingMs.value = remaining
      if (remaining <= 0) {
        clearSleepTimer()
        void stop()
      }
    }, 1000)
  }

  // Subscribe controller events
  const unsubSnapshot = controller.on('snapshot', (snap) => {
    snapshot.value = snap
    updateMediaSessionFromSnapshot(snap)
  })

  const unsubProgress = controller.on('progress', (ev: ReadAloudProgressEvent) => {
    if (store.progressOwner !== 'readAloud' || ev.bookKey !== options.bookUrl.value) return
    if (ev.chapterIndex < 0 || ev.chapterIndex >= options.catalog.value.length) return

    store.recordReadingProgress(ev.chapterIndex, ev.approximate ? 0 : ev.durChapterPos, 'readAloud')

    if (ev.reason === 'chapter_completed' && sleepTimerMode.value === 'chapter') {
      clearSleepTimer()
      // Flush the completed chapter before stop emits its final cursor.
      void finishReadAloudProgress()
      controller.stop()
      return
    }

    if (ev.reason === 'paused' || ev.reason === 'chapter_completed' || ev.reason === 'seek') {
      void store.saveBookProgress()
    } else if (ev.reason === 'segment_completed') {
      throttledSaveProgress()
    }
  })

  const unsubHighlight = controller.on('highlight', async (hl) => {
    if (!hl) return
    const key = `${hl.bookKey}:${hl.chapterIndex}`
    const cached = loadedChapterCache.get(key)
    loadedChapterCache.delete(key)
    if (cached && hl.chapterIndex !== options.currentChapterIndex.value && options.syncDisplayedChapter) {
      await options.syncDisplayedChapter(hl.chapterIndex, cached)
      if (controller.getSnapshot().highlight?.segmentId !== hl.segmentId) return
    }
    if (snapshot.value.settings.follow && !followPausedByScroll.value) {
      options.scrollToParagraph?.(hl.chapterIndex, hl.paragraphIndex)
    }
  })

  const unsubEnded = controller.on('ended', () => {
    clearSleepTimer()
    void finishReadAloudProgress()
  })

  // System voices discovery
  async function loadSystemVoices() {
    if (typeof systemEngine.getVoices === 'function') {
      systemVoices.value = await systemEngine.getVoices()
    }
  }
  const unsubSystemVoices =
    typeof systemEngine.onVoicesChanged === 'function'
      ? systemEngine.onVoicesChanged((voices) => {
          systemVoices.value = voices
        })
      : () => {}

  async function refreshCapabilities() {
    capabilitiesStatus.value = 'loading'
    capabilitiesError.value = null
    edgeVoicesError.value = null
    httpSourcesError.value = null

    await loadSystemVoices()

    try {
      const caps = await (options.fetchCapabilities ?? getTtsCapabilities)()
      capabilities.value = caps
      capabilitiesStatus.value = 'ready'

      const tasks: Array<Promise<void>> = []
      if (caps.edge.available) {
        tasks.push(
          (options.fetchEdgeVoices ?? (() => getTtsVoices('edge')))()
            .then((voices) => {
              edgeVoices.value = voices
              // Only fill edgeVoiceId if currently empty and catalog is available
              if (!settings.value.edgeVoiceId && voices.length > 0) {
                void updateSettings({ edgeVoiceId: voices[0].id })
              }
            })
            .catch((err) => {
              edgeVoicesError.value =
                err instanceof Error ? err.message : '获取 Edge 声线列表失败'
            }),
        )
      }
      if (caps.http.available) {
        tasks.push(
          (options.fetchHttpSources ?? getHttpTtsSources)()
            .then((sources) => {
              httpSources.value = sources
              if (!settings.value.httpSourceId) {
                const firstAvail = sources.find((s) => s.available)
                if (firstAvail) {
                  void updateSettings({ httpSourceId: firstAvail.id })
                }
              }
            })
            .catch((err) => {
              httpSourcesError.value =
                err instanceof Error ? err.message : '获取 HTTP 朗读源失败'
            }),
        )
      }
      await Promise.allSettled(tasks)
    } catch {
      capabilities.value = null
      capabilitiesStatus.value = 'failed'
      capabilitiesError.value = '服务端 TTS 能力接口不可用，已降级为仅系统 TTS 可用'
    }
  }

  function openPanel() {
    panelOpen.value = true
    if (capabilitiesStatus.value === 'idle') {
      void refreshCapabilities()
    }
  }

  function closePanel() {
    // Closing/collapsing panel must NOT stop playback (plan §2 / §6).
    panelOpen.value = false
  }

  function togglePanel() {
    if (panelOpen.value) {
      closePanel()
    } else {
      openPanel()
    }
  }

  function toggleExpanded() {
    void updateSettings({
      panel: {
        ...settings.value.panel,
        expanded: !settings.value.panel.expanded,
      },
    })
  }

  function cancelPendingPlayback() {
    pendingPlayback?.abort()
    pendingPlayback = undefined
  }

  async function startPlayback(
    arrayIndex: number,
    start: StartPlaybackOptions,
    onUnavailable?: () => void,
  ) {
    cancelPendingPlayback()
    if (!options.isTextMode.value || options.catalog.value.length === 0) return
    stopPreview()
    followPausedByScroll.value = false

    const bookKey = options.bookUrl.value
    const intent = new AbortController()
    pendingPlayback = intent
    let loaded: LoadedChapterInput | null = null
    try {
      loaded = await options.loadChapterForReadAloud(arrayIndex, intent.signal)
    } catch (error) {
      if (!intent.signal.aborted && !onUnavailable) throw error
    } finally {
      if (pendingPlayback === intent) pendingPlayback = undefined
    }
    if (intent.signal.aborted || options.bookUrl.value !== bookKey || !options.isTextMode.value) return
    if (!loaded) {
      onUnavailable?.()
      return
    }
    if (loaded.bookKey !== bookKey) return
    cacheLoadedChapter(loaded)
    store.setProgressOwner('readAloud')
    if (start.paragraphIndex !== undefined && !panelOpen.value) openPanel()
    await controller.start(loaded, start)
  }

  function playFromCurrentPosition(
    arrayIndex = options.currentChapterIndex.value,
    startOffset = options.currentChapterPos.value,
    onUnavailable?: () => void,
  ) {
    return startPlayback(arrayIndex, { startOffset }, onUnavailable)
  }

  function playFromParagraph(paragraphIndex: number, targetChapterIndex = options.currentChapterIndex.value) {
    return startPlayback(targetChapterIndex, { paragraphIndex })
  }

  async function togglePlayPause() {
    if (status.value === 'playing' || status.value === 'buffering' || status.value === 'preparing') {
      pause()
    } else if (status.value === 'paused') {
      await resume()
    } else if (status.value === 'error') {
      await retry()
    } else {
      await playFromCurrentPosition()
    }
  }

  function pause() {
    cancelPendingPlayback()
    controller.pause()
  }

  async function resume() {
    cancelPendingPlayback()
    stopPreview()
    store.setProgressOwner('readAloud')
    await controller.resume()
  }

  async function retry() {
    cancelPendingPlayback()
    stopPreview()
    store.setProgressOwner('readAloud')
    await controller.retry()
  }

  async function stop(flush = true): Promise<void> {
    cancelPendingPlayback()
    stopPreview()
    clearSleepTimer()
    followPausedByScroll.value = false
    loadedChapterCache.clear()
    if (isActive.value || store.progressOwner === 'readAloud') {
      controller.stop()
      await finishReadAloudProgress(flush)
    }
  }

  function stopSyncForPageHide() {
    cancelPendingPlayback()
    stopPreview()
    clearSleepTimer()
    loadedChapterCache.clear()
    if (isActive.value || store.progressOwner === 'readAloud') {
      controller.stop()
      store.flushBookProgressBeacon()
      store.setProgressOwner('scroll')
    }
  }

  async function prevSegment() {
    cancelPendingPlayback()
    stopPreview()
    await controller.prevSegment()
  }

  async function nextSegment() {
    cancelPendingPlayback()
    stopPreview()
    await controller.nextSegment()
  }

  async function updateSettings(patch: Partial<ReadAloudSettings>) {
    await controller.updateSettings(patch)
  }

  async function selectEngine(engineId: ReadAloudEngineId) {
    await updateSettings({ engine: engineId })
  }

  function onUserScrollGesture() {
    if (isPlayingOrBuffering.value && settings.value.follow && !followPausedByScroll.value) {
      followPausedByScroll.value = true
    }
  }

  function resumeFollow() {
    followPausedByScroll.value = false
    if (!settings.value.follow) {
      void updateSettings({ follow: true })
    }
    if (highlight.value) {
      options.scrollToParagraph?.(highlight.value.chapterIndex, highlight.value.paragraphIndex)
    }
  }

  // P1 Audition: completely isolated from controller & bookStore progress
  function stopPreview() {
    cancelPreview?.()
  }

  async function previewVoice(sampleText = PREVIEW_SAMPLE_TEXT) {
    previewError.value = null
    cancelPendingPlayback()
    stopPreview()
    controller.pauseForPreview()

    const token = ++previewToken
    isPreviewing.value = true
    const current = settings.value
    const seg: Segment = {
      bookKey: '__preview__',
      chapterIndex: 0,
      contentRevision: 'preview',
      paragraphIndex: 0,
      subIndex: 0,
      subCount: 1,
      startOffset: 0,
      endOffsetExclusive: sampleText.length,
      exact: true,
      spokenText: sampleText,
      segmentId: `preview:${token}`,
    }
    const engine = current.engine === 'system' ? systemEngine : networkEngine
    const gen = -token // negative generation never collides with controller positive generations

    const unsubEnd = engine.on('ended', (ev) => {
      if (ev.generation !== gen || token !== previewToken) return
      cleanup()
    })
    const unsubErr = engine.on('error', (ev) => {
      if (ev.generation !== gen || token !== previewToken) return
      previewError.value = ev.error.message
      cleanup()
    })
    const unsubNeeds = engine.on('needsUserAction', (ev) => {
      if (ev.generation !== gen || token !== previewToken) return
      previewError.value = '浏览器阻止了试听自动播放，请再次点击试听'
      stopPreview()
    })

    function cleanup() {
      unsubEnd()
      unsubErr()
      unsubNeeds()
      cancelPreview = undefined
      isPreviewing.value = false
    }

    cancelPreview = () => {
      previewToken++
      cleanup()
      engine.stop()
    }

    try {
      await engine.play(
        seg,
        {
          engine: current.engine,
          rate: current.rate,
          edgeVoiceId: current.edgeVoiceId,
          systemVoiceURI: current.systemVoiceURI,
          systemLang: current.systemLang,
          httpSourceId: current.httpSourceId,
        },
        gen,
      )
    } catch (err) {
      if (token === previewToken) {
        previewError.value = err instanceof Error ? err.message : '试听失败'
        cleanup()
      }
    }
  }

  // Reset controller if book changes
  watch(options.bookUrl, (nextUrl, prevUrl) => {
    if (prevUrl && nextUrl !== prevUrl) {
      void stop(true)
    }
  }, { flush: 'sync' })

  // Reset if mode leaves text (e.g. switched to comic/audio/video)
  watch(options.isTextMode, (textMode) => {
    if (!textMode) {
      panelOpen.value = false
      void stop(true)
    }
  }, { flush: 'sync' })

  // Reload defaults cleanly if storage key external changes happen before mount
  if (!settings.value.version) {
    void updateSettings(loadReadAloudSettings(options.storage) ?? createDefaultReadAloudSettings())
  }

  function dispose() {
    cancelPendingPlayback()
    stopPreview()
    clearSleepTimer()
    if (isActive.value || store.progressOwner === 'readAloud') {
      controller.stop()
      void finishReadAloudProgress()
    }
    unsubSnapshot()
    unsubProgress()
    unsubHighlight()
    unsubEnded()
    unsubSystemVoices()
    mediaSessionBridge.dispose()
    controller.dispose()
    loadedChapterCache.clear()
  }

  if (getCurrentScope()) {
    onScopeDispose(dispose)
  }

  return {
    controller,
    panelOpen,
    snapshot,
    status,
    settings,
    highlight,
    isActive,
    isPlayingOrBuffering,
    activeChapterIndex,
    activeParagraphIndex,
    followPausedByScroll,
    capabilities,
    capabilitiesStatus,
    capabilitiesError,
    edgeAvailability,
    httpAvailability,
    systemCapabilities,
    edgeVoices,
    edgeVoicesError,
    httpSources,
    httpSourcesError,
    systemVoices,
    systemLanguages,
    systemLangFilter,
    filteredSystemVoices,
    sleepTimerMode,
    sleepRemainingMs,
    isPreviewing,
    previewError,
    openPanel,
    closePanel,
    togglePanel,
    toggleExpanded,
    refreshCapabilities,
    playFromCurrentPosition,
    playFromParagraph,
    togglePlayPause,
    pause,
    resume,
    retry,
    stop,
    stopSyncForPageHide,
    cancelPendingPlayback,
    prevSegment,
    nextSegment,
    updateSettings,
    selectEngine,
    setSleepTimer,
    onUserScrollGesture,
    resumeFollow,
    previewVoice,
    stopPreview,
    dispose,
  }
}
