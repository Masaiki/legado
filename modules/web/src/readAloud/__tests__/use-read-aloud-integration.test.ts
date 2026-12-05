import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { effectScope, ref } from 'vue'
import API from '@/api'
import type { BookChapter } from '@/book'
import { useBookStore } from '@/store'
import { useReadAloud } from '@/composables/useReadAloud'
import {
  createReadAloudMediaSession,
  NetworkTtsEngine,
  ReadAloudController,
  resetSessionSettingsFallback,
  SystemTtsEngine,
  type EngineCapabilities,
  type EngineEventMap,
  type EngineEventName,
  type EngineSpeakOptions,
  type LoadedChapterInput,
  type MediaSessionLike,
  type ReadAloudEngine,
  type Segment,
} from '@/readAloud'

class MockEngine implements ReadAloudEngine {
  readonly id: string
  playCalls: Array<{ segment: Segment; options: EngineSpeakOptions; generation: number }> = []
  pauseCalls = 0
  resumeCalls = 0
  stopCalls = 0

  private listeners: { [K in EngineEventName]: Set<(payload: EngineEventMap[K]) => void> } = {
    ended: new Set(),
    error: new Set(),
    needsUserAction: new Set(),
    stateChange: new Set(),
  }

  constructor(id: string) {
    this.id = id
  }

  getCapabilities(): EngineCapabilities {
    return { available: true, supportsRate: true }
  }

  async prepare(): Promise<void> {}

  async play(segment: Segment, options: EngineSpeakOptions, generation: number): Promise<void> {
    this.playCalls.push({ segment, options, generation })
    this.emit('stateChange', { generation, state: 'playing' })
  }

  pause(): void {
    this.pauseCalls++
  }

  resume(): void {
    this.resumeCalls++
  }

  stop(): void {
    this.stopCalls++
  }

  dispose(): void {}

  emit<K extends EngineEventName>(event: K, payload: EngineEventMap[K]): void {
    for (const fn of this.listeners[event]) {
      fn(payload)
    }
  }

  on<K extends EngineEventName>(
    event: K,
    listener: (payload: EngineEventMap[K]) => void,
  ): () => void {
    const set = this.listeners[event] as Set<(payload: EngineEventMap[K]) => void>
    set.add(listener)
    return () => set.delete(listener)
  }
}

function makeLoadedChapter(chapterIndex: number, paragraphs: string[], bookKey = 'book-1'): LoadedChapterInput {
  let cursor = 7
  return {
    bookKey,
    chapterIndex,
    offsetMap: {
      offsetVersion: 1,
      content: paragraphs.join('\n'),
      displayTitle: `第${chapterIndex + 1}章`,
      bodyOffset: 7,
      revision: `rev-${chapterIndex}`,
      exact: true,
      paragraphs: paragraphs.map((text, index) => {
        const nativeStart = cursor
        const nativeEnd = nativeStart + text.length
        cursor = nativeEnd + 1
        return { index, text, nativeStart, nativeEnd, exact: true }
      }),
    },
  }
}

describe('useReadAloud + bookStore progress ownership integration', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    resetSessionSettingsFallback()
    localStorage.clear()
    sessionStorage.clear()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('claims readAloud progressOwner, blocks scroll writes, and flushes then restores scroll on stop', async () => {
    const store = useBookStore()
    const catalog: BookChapter[] = [
      { index: 0, title: '第一章', url: 'c0', isVolume: false, baseUrl: 'b', bookUrl: 'book-1' },
      { index: 1, title: '第二章', url: 'c1', isVolume: false, baseUrl: 'b', bookUrl: 'book-1' },
    ]
    store.catalog = catalog
    store.setReadingBook(
      {
        bookUrl: 'book-1',
        name: '测试书',
        author: '作者',
        chapterIndex: 0,
        chapterPos: 0,
      },
      1000,
    )

    // Pre-existing scroll pending snapshot must be discarded when readAloud claims ownership
    store.recordReadingProgress(0, 5, 'scroll')
    expect(store.progressOwner).toBe('scroll')

    const saveSpy = vi.spyOn(API, 'saveBookProgress').mockResolvedValue({
      data: {
        isSuccess: true,
        errorMsg: '',
        data: {
          status: 'saved',
          progress: {
            name: '测试书',
            author: '作者',
            durChapterIndex: 0,
            durChapterPos: 12,
            durChapterTime: 2000,
            durChapterTitle: '第一章',
          },
          cloud: 'disabled',
        },
      },
      status: 200,
      headers: new Headers(),
      config: { url: 'saveBookProgress' },
    })

    const sys = new MockEngine('system') as unknown as SystemTtsEngine
    const net = new MockEngine('network')
    const controller = new ReadAloudController({
      systemEngine: sys,
      networkEngine: net,
    })

    const scrollSpy = vi.fn()
    const scope = effectScope()
    const ra = scope.run(() =>
      useReadAloud({
        isTextMode: ref(true),
        bookUrl: ref('book-1'),
        bookName: ref('测试书'),
        bookAuthor: ref('作者'),
        catalog: ref(catalog),
        currentChapterIndex: ref(0),
        currentChapterPos: ref(0),
        loadChapterForReadAloud: async (idx) => makeLoadedChapter(idx, ['第一段。', '第二段。']),
        scrollToParagraph: scrollSpy,
        systemEngine: sys,
        networkEngine: net as unknown as NetworkTtsEngine,
        controller,
        disableMediaSession: true,
      }),
    )!

    await ra.playFromCurrentPosition()
    expect(store.progressOwner).toBe('readAloud')
    expect(scrollSpy).toHaveBeenCalledWith(0, 0)

    // Scroll updates are ignored while readAloud owns progress (stays at prior pos 5, not 999)
    store.recordReadingProgress(0, 999, 'scroll')
    expect(store.readingBook.chapterPos).toBe(5)

    // Complete segment 0 -> advances durChapterPos to paragraph 1 start (12)
    net.emit('ended', {
      segmentId: net.playCalls[0].segment.segmentId,
      generation: net.playCalls[0].generation,
    })
    await Promise.resolve()
    expect(store.readingBook.chapterPos).toBe(12)

    // Manual scroll pauses follow without stopping playback or writing progress
    ra.onUserScrollGesture()
    expect(ra.followPausedByScroll.value).toBe(true)
    expect(ra.status.value).toBe('playing')
    ra.resumeFollow()
    expect(ra.followPausedByScroll.value).toBe(false)
    expect(scrollSpy).toHaveBeenLastCalledWith(0, 1)

    // Stop records real cursor, flushes saveBookProgress, and restores scroll ownership
    // before the save round-trip completes (otherwise chapter navigation is ignored meanwhile)
    const stopping = ra.stop(true)
    expect(store.progressOwner).toBe('scroll')
    await stopping
    expect(saveSpy).toHaveBeenCalled()
    expect(store.readingBook.chapterPos).toBe(12)

    scope.stop()
  })

  it('degrades capabilities gracefully without silently overwriting saved engine', async () => {
    const store = useBookStore()
    store.catalog = [
      { index: 0, title: '第一章', url: 'c0', isVolume: false, baseUrl: 'b', bookUrl: 'book-1' },
    ]
    store.setReadingBook({
      bookUrl: 'book-1',
      name: '测试书',
      author: '作者',
      chapterIndex: 0,
      chapterPos: 0,
    })

    const sys = new MockEngine('system') as unknown as SystemTtsEngine
    const net = new MockEngine('network')
    const controller = new ReadAloudController({
      systemEngine: sys,
      networkEngine: net,
    })

    const scope = effectScope()
    const ra = scope.run(() =>
      useReadAloud({
        isTextMode: ref(true),
        bookUrl: ref('book-1'),
        bookName: ref('测试书'),
        bookAuthor: ref('作者'),
        catalog: ref(store.catalog),
        currentChapterIndex: ref(0),
        currentChapterPos: ref(0),
        loadChapterForReadAloud: async (idx) => makeLoadedChapter(idx, ['测试正文。']),
        systemEngine: sys,
        networkEngine: net as unknown as NetworkTtsEngine,
        controller,
        fetchCapabilities: async () => {
          throw new Error('404 Not Found')
        },
        disableMediaSession: true,
      }),
    )!

    ra.openPanel()
    await vi.waitFor(() => expect(ra.capabilitiesStatus.value).toBe('failed'))
    expect(ra.edgeAvailability.value.available).toBe(false)
    expect(ra.httpAvailability.value.available).toBe(false)
    // Must NOT silently switch user's saved engine away from 'edge'
    expect(ra.settings.value.engine).toBe('edge')

    // Manual switch to system works explicitly
    await ra.selectEngine('system')
    expect(ra.settings.value.engine).toBe('system')

    scope.stop()
  })

  it('runs sleep timer by wall-clock time and chapter-end stop, and isolates voice audition from progress', async () => {
    vi.useFakeTimers()
    let clock = 10_000
    const store = useBookStore()
    const catalog: BookChapter[] = [
      { index: 0, title: '第一章', url: 'c0', isVolume: false, baseUrl: 'b', bookUrl: 'book-1' },
      { index: 1, title: '第二章', url: 'c1', isVolume: false, baseUrl: 'b', bookUrl: 'book-1' },
    ]
    store.catalog = catalog
    store.setReadingBook({
      bookUrl: 'book-1',
      name: '测试书',
      author: '作者',
      chapterIndex: 0,
      chapterPos: 0,
    })

    vi.spyOn(API, 'saveBookProgress').mockResolvedValue({
      data: { isSuccess: true, errorMsg: '', data: '' },
      status: 200,
      headers: new Headers(),
      config: { url: 'saveBookProgress' },
    })

    const sys = new MockEngine('system') as unknown as SystemTtsEngine
    const net = new MockEngine('network')
    const controller = new ReadAloudController({
      systemEngine: sys,
      networkEngine: net,
      now: () => clock,
    })

    const scope = effectScope()
    const ra = scope.run(() =>
      useReadAloud({
        isTextMode: ref(true),
        bookUrl: ref('book-1'),
        bookName: ref('测试书'),
        bookAuthor: ref('作者'),
        catalog: ref(catalog),
        currentChapterIndex: ref(0),
        currentChapterPos: ref(0),
        loadChapterForReadAloud: async (idx) => makeLoadedChapter(idx, ['单段。']),
        systemEngine: sys,
        networkEngine: net as unknown as NetworkTtsEngine,
        controller,
        now: () => clock,
        disableMediaSession: true,
      }),
    )!

    // Audition preview must not touch progressOwner or book readingBook.chapterPos
    await ra.previewVoice('试听')
    expect(ra.isPreviewing.value).toBe(true)
    expect(store.progressOwner).toBe('scroll')
    expect(net.playCalls).toHaveLength(1)
    net.emit('ended', {
      segmentId: net.playCalls[0].segment.segmentId,
      generation: net.playCalls[0].generation,
    })
    expect(ra.isPreviewing.value).toBe(false)

    // Timed stop (15 minutes) stops even if paused (wall-clock time)
    await ra.playFromCurrentPosition()
    ra.setSleepTimer(15)
    ra.pause()
    clock += 15 * 60_000
    vi.advanceTimersByTime(15 * 60_000)
    await vi.waitFor(() => {
      expect(ra.status.value).toBe('idle')
      expect(store.progressOwner).toBe('scroll')
    })

    // End-of-chapter sleep timer stops at end of chapter 0 without advancing to chapter 1
    await ra.playFromCurrentPosition()
    ra.setSleepTimer('chapter')
    const latestPlay = net.playCalls[net.playCalls.length - 1]
    net.emit('ended', {
      segmentId: latestPlay.segment.segmentId,
      generation: latestPlay.generation,
    })
    await vi.waitFor(() => expect(ra.status.value).toBe('idle'))
    expect(store.readingBook.chapterIndex).toBe(0)

    scope.stop()
  })

  it('wires Media Session metadata, playbackState, and action handlers cleanly', () => {
    const handlers = new Map<string, (() => void) | null>()
    const fakeMediaSession: MediaSessionLike = {
      metadata: null,
      playbackState: 'none',
      setActionHandler(action, handler) {
        handlers.set(action, handler)
      },
    }

    const onPlay = vi.fn()
    const onPause = vi.fn()
    const onNextTrack = vi.fn()
    const bridge = createReadAloudMediaSession(
      { onPlay, onPause, onNextTrack },
      fakeMediaSession,
    )

    bridge.setMetadata({ title: '第一章', artist: '作者', album: '测试书' })
    bridge.setPlaybackState('playing')
    expect(fakeMediaSession.playbackState).toBe('playing')
    expect(fakeMediaSession.metadata).toBeTruthy()

    handlers.get('pause')?.()
    handlers.get('nexttrack')?.()
    expect(onPause).toHaveBeenCalledTimes(1)
    expect(onNextTrack).toHaveBeenCalledTimes(1)

    bridge.dispose()
    expect(fakeMediaSession.playbackState).toBe('none')
    expect(fakeMediaSession.metadata).toBeNull()
    expect(handlers.get('play')).toBeNull()
  })
})
