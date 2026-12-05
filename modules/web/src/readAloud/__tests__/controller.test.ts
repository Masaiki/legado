import { describe, expect, it, vi } from 'vitest'
import { ReadAloudController } from '../controller'
import { createDefaultReadAloudSettings } from '../settings'
import type {
  EngineCapabilities,
  EngineEventMap,
  EngineEventName,
  EngineSpeakOptions,
  LoadedChapterInput,
  ReadAloudEngine,
  ReadAloudError,
  ReadAloudHighlightEvent,
  ReadAloudProgressEvent,
  Segment,
} from '../types'

interface PlayCall {
  segment: Segment
  options: EngineSpeakOptions
  generation: number
}

class FakeEngine implements ReadAloudEngine {
  readonly id: string
  playCalls: PlayCall[] = []
  prepareCalls: PlayCall[] = []
  pauseCalls = 0
  resumeCalls = 0
  stopCalls = 0
  disposeCalls = 0

  private capabilities: EngineCapabilities = { available: true, supportsRate: true }
  private nextPlayAction: ((call: PlayCall) => Promise<void> | void) | null = null
  private listeners: { [K in EngineEventName]: Set<(payload: EngineEventMap[K]) => void> } = {
    ended: new Set(),
    error: new Set(),
    needsUserAction: new Set(),
    stateChange: new Set(),
  }

  constructor(id: string) {
    this.id = id
  }

  setNextPlayAction(fn: (call: PlayCall) => Promise<void> | void) {
    this.nextPlayAction = fn
  }

  getCapabilities(): EngineCapabilities {
    return this.capabilities
  }

  async prepare(segment: Segment, options: EngineSpeakOptions, generation: number): Promise<void> {
    this.prepareCalls.push({ segment, options, generation })
  }

  async play(segment: Segment, options: EngineSpeakOptions, generation: number): Promise<void> {
    const call = { segment, options, generation }
    this.playCalls.push(call)
    const action = this.nextPlayAction
    this.nextPlayAction = null
    if (action) {
      await action(call)
    } else {
      this.emit('stateChange', { generation, state: 'playing' })
    }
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

  dispose(): void {
    this.disposeCalls++
  }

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

function makeChapter(
  chapterIndex: number,
  paragraphs: string[],
  bookKey = 'book-1',
  bodyOffset = 0,
): LoadedChapterInput {
  let cursor = bodyOffset
  const mapped = paragraphs.map((text, index) => {
    const nativeStart = cursor
    const nativeEnd = nativeStart + text.length
    cursor = nativeEnd + 1
    return {
      index,
      text,
      nativeStart,
      nativeEnd,
      exact: true,
    }
  })

  return {
    bookKey,
    chapterIndex,
    offsetMap: {
      offsetVersion: 1,
      content: paragraphs.join('\n'),
      displayTitle: '',
      bodyOffset,
      revision: `rev-${bookKey}-${chapterIndex}`,
      exact: true,
      paragraphs: mapped,
    },
  }
}

describe('ReadAloudController state machine', () => {
  it('runs start -> pause -> resume -> stop lifecycle with frozen eventTime and real cursors', async () => {
    let clock = 1000
    const net = new FakeEngine('network')
    const sys = new FakeEngine('system')
    const controller = new ReadAloudController({
      settings: { ...createDefaultReadAloudSettings(), engine: 'edge', autoNext: false },
      networkEngine: net,
      systemEngine: sys,
      now: () => clock,
    })

    const progressEvents: ReadAloudProgressEvent[] = []
    const highlightEvents: Array<ReadAloudHighlightEvent | null> = []
    controller.on('progress', (e) => progressEvents.push(e))
    controller.on('highlight', (e) => highlightEvents.push(e))

    expect(controller.getSnapshot().status).toBe('idle')

    const ch0 = makeChapter(0, ['第一段。', '第二段。', '第三段。'])
    await controller.start(ch0)

    expect(controller.getSnapshot().status).toBe('playing')
    expect(net.playCalls).toHaveLength(1)
    expect(highlightEvents[0]?.paragraphIndex).toBe(0)
    // Prefetch 2 upcoming segments in current chapter
    expect(net.prepareCalls.map((c) => c.segment.paragraphIndex)).toEqual([1, 2])

    // Finish segment 0 at clock=2000
    clock = 2000
    const seg0 = net.playCalls[0].segment
    net.emit('ended', { segmentId: seg0.segmentId, generation: net.playCalls[0].generation })
    await Promise.resolve()

    expect(progressEvents[0]).toEqual({
      bookKey: 'book-1',
      chapterIndex: 0,
      durChapterPos: 5, // start of '第二段。' ("第一段。" len 4 + \n 1 = 5)
      eventTime: 2000,
      reason: 'segment_completed',
      exact: true,
      approximate: false,
    })
    expect(controller.getSnapshot().highlight?.paragraphIndex).toBe(1)

    // Pause during segment 1 at clock=3000 -> cursor stays at start of unfinished segment 1 (offset 5)
    clock = 3000
    controller.pause()
    expect(controller.getSnapshot().status).toBe('paused')
    expect(progressEvents[1]).toEqual({
      bookKey: 'book-1',
      chapterIndex: 0,
      durChapterPos: 5,
      eventTime: 3000,
      reason: 'paused',
      exact: true,
      approximate: false,
    })

    // Repeated pause is a no-op
    controller.pause()
    expect(progressEvents).toHaveLength(2)

    // Resume at clock=4000
    clock = 4000
    await controller.resume()
    expect(controller.getSnapshot().status).toBe('playing')
    expect(net.resumeCalls).toBe(1)
    // Previous eventTime was frozen at 2000 / 3000 and never mutated
    expect(progressEvents[0].eventTime).toBe(2000)
    expect(progressEvents[1].eventTime).toBe(3000)

    // Stop at clock=5000 -> emits real cursor & clears highlight back to idle
    clock = 5000
    controller.stop()
    expect(controller.getSnapshot().status).toBe('idle')
    expect(controller.getSnapshot().highlight).toBeNull()
    expect(progressEvents[2]).toEqual({
      bookKey: 'book-1',
      chapterIndex: 0,
      durChapterPos: 5,
      eventTime: 5000,
      reason: 'stopped',
      exact: true,
      approximate: false,
    })

    // Repeated stop is a no-op
    controller.stop()
    expect(progressEvents).toHaveLength(3)
    controller.dispose()
  })

  it('rejects stale generation callbacks after skip, stop, book switch, and engine/voice/rate change', async () => {
    const net = new FakeEngine('network')
    const sys = new FakeEngine('system')
    const controller = new ReadAloudController({
      settings: { ...createDefaultReadAloudSettings(), engine: 'edge' },
      networkEngine: net,
      systemEngine: sys,
    })

    const progressEvents: ReadAloudProgressEvent[] = []
    controller.on('progress', (e) => progressEvents.push(e))

    await controller.start(makeChapter(0, ['一。', '二。', '三。']))
    const gen1Call = net.playCalls[0]

    // Skip to segment 2 -> generation increments
    await controller.skipToSegment(2)
    const gen2Call = net.playCalls[1]
    expect(gen2Call.generation).toBeGreaterThan(gen1Call.generation)

    // Late ended/error from gen1 must be completely ignored
    net.emit('ended', { segmentId: gen1Call.segment.segmentId, generation: gen1Call.generation })
    net.emit('error', {
      segmentId: gen1Call.segment.segmentId,
      generation: gen1Call.generation,
      error: { code: 'NETWORK_ERROR', message: 'stale', recoverable: true },
    })
    expect(controller.getSnapshot().status).toBe('playing')
    expect(controller.getSnapshot().cursor?.paragraphIndex).toBe(2)

    // Change rate -> new generation and restarts current segment (paragraph 2)
    await controller.updateSettings({ rate: 1.6 })
    const gen3Call = net.playCalls[2]
    expect(gen3Call.generation).toBeGreaterThan(gen2Call.generation)
    expect(gen3Call.options.rate).toBe(1.6)
    expect(gen3Call.segment.paragraphIndex).toBe(2)

    // Change follow/autoNext -> must NOT increment generation or restart playback!
    const genBeforeUiPref = controller.getSnapshot().generation
    await controller.updateSettings({ follow: false })
    expect(controller.getSnapshot().generation).toBe(genBeforeUiPref)
    expect(net.playCalls).toHaveLength(3)

    // Switch engine to system -> new generation, old network callback ignored
    await controller.updateSettings({ engine: 'system' })
    expect(sys.playCalls).toHaveLength(1)
    net.emit('ended', { segmentId: gen3Call.segment.segmentId, generation: gen3Call.generation })
    expect(sys.playCalls).toHaveLength(1)

    // Switch book -> old system callback ignored
    await controller.switchBook(makeChapter(0, ['新书第一段。'], 'book-2'))
    const newBookCall = sys.playCalls[1]
    sys.emit('ended', {
      segmentId: sys.playCalls[0].segment.segmentId,
      generation: sys.playCalls[0].generation,
    })
    expect(controller.getSnapshot().cursor?.bookKey).toBe('book-2')
    expect(newBookCall.segment.bookKey).toBe('book-2')

    controller.dispose()
  })

  it('auto-advances chapters, skips empty chapters, stops at last chapter, and retries failed loads without skipping', async () => {
    const net = new FakeEngine('network')
    const sys = new FakeEngine('system')
    let failChapter3Once = true

    const chapterLoader = vi.fn(async (idx: number): Promise<LoadedChapterInput | null> => {
      if (idx === 1) return makeChapter(1, ['　　', '***']) // empty/punctuation chapter
      if (idx === 2) return makeChapter(2, ['第二章正文。'])
      if (idx === 3) {
        if (failChapter3Once) {
          failChapter3Once = false
          throw new Error('网络超时')
        }
        return makeChapter(3, ['第三章末章。'])
      }
      return null // end of book after chapter 3
    })

    const controller = new ReadAloudController({
      settings: { ...createDefaultReadAloudSettings(), engine: 'edge', autoNext: true },
      networkEngine: net,
      systemEngine: sys,
      chapterLoader,
      prefetchAheadChapters: false,
    })

    await controller.start(makeChapter(0, ['第零章。']))
    // Finish chapter 0 -> skips empty chapter 1 -> lands on chapter 2
    net.emit('ended', {
      segmentId: net.playCalls[0].segment.segmentId,
      generation: net.playCalls[0].generation,
    })
    await vi.waitFor(() => expect(net.playCalls).toHaveLength(2))
    expect(net.playCalls[1].segment.chapterIndex).toBe(2)
    expect(net.playCalls[1].segment.spokenText).toBe('第二章正文。')

    // Finish chapter 2 -> chapter 3 fails to load -> enters error preserving failedChapterIndex=3
    net.emit('ended', {
      segmentId: net.playCalls[1].segment.segmentId,
      generation: net.playCalls[1].generation,
    })
    await vi.waitFor(() => expect(controller.getSnapshot().status).toBe('error'))
    expect(controller.getSnapshot().error?.code).toBe('CHAPTER_LOAD_FAILED')
    expect(controller.getSnapshot().error?.failedChapterIndex).toBe(3)

    // Retry reloads chapter 3 (does NOT skip chapter 3!)
    await controller.retry()
    expect(net.playCalls).toHaveLength(3)
    expect(net.playCalls[2].segment.chapterIndex).toBe(3)
    expect(net.playCalls[2].segment.spokenText).toBe('第三章末章。')

    // Finish chapter 3 (last chapter) -> chapterLoader(4) returns null -> status 'ended'
    net.emit('ended', {
      segmentId: net.playCalls[2].segment.segmentId,
      generation: net.playCalls[2].generation,
    })
    await vi.waitFor(() => expect(controller.getSnapshot().status).toBe('ended'))
    expect(controller.getSnapshot().highlight).toBeNull()

    controller.dispose()
  })

  it('handles autoplay blocked state via needsUserAction and resumes cleanly on user click', async () => {
    const net = new FakeEngine('network')
    const sys = new FakeEngine('system')
    const controller = new ReadAloudController({
      settings: { ...createDefaultReadAloudSettings(), engine: 'edge' },
      networkEngine: net,
      systemEngine: sys,
    })

    net.setNextPlayAction((call) => {
      net.emit('needsUserAction', {
        segmentId: call.segment.segmentId,
        generation: call.generation,
        reason: 'autoplay_blocked',
      })
    })

    await controller.start(makeChapter(0, ['需要点击继续。']))
    const snap = controller.getSnapshot()
    expect(snap.status).toBe('paused')
    expect(snap.pauseReason).toBe('autoplay')
    expect(snap.needsUserAction).toBe(true)

    await controller.resume()
    expect(net.resumeCalls).toBe(1)
    expect(controller.getSnapshot().status).toBe('playing')
    expect(controller.getSnapshot().needsUserAction).toBe(false)

    controller.dispose()
  })

  it('recovers from playback failure on retry without skipping the failed segment', async () => {
    const net = new FakeEngine('network')
    const sys = new FakeEngine('system')
    const controller = new ReadAloudController({
      settings: { ...createDefaultReadAloudSettings(), engine: 'edge' },
      networkEngine: net,
      systemEngine: sys,
    })

    const errors: ReadAloudError[] = []
    controller.on('error', (e) => errors.push(e))

    net.setNextPlayAction((call) => {
      net.emit('error', {
        segmentId: call.segment.segmentId,
        generation: call.generation,
        error: { code: 'TIMEOUT', message: '合成超时', recoverable: true },
      })
    })

    await controller.start(makeChapter(0, ['第一段。', '第二段。']))
    expect(controller.getSnapshot().status).toBe('error')
    expect(errors[0].code).toBe('TIMEOUT')
    expect(controller.getSnapshot().cursor?.paragraphIndex).toBe(0)

    await controller.retry()
    expect(controller.getSnapshot().status).toBe('playing')
    expect(net.playCalls).toHaveLength(2)
    expect(net.playCalls[1].segment.paragraphIndex).toBe(0)

    controller.dispose()
  })

  it('auto-retries RATE_LIMITED with bounded backoff, then surfaces the error', async () => {
    vi.useFakeTimers()
    try {
      const net = new FakeEngine('network')
      const sys = new FakeEngine('system')
      const controller = new ReadAloudController({
        settings: { ...createDefaultReadAloudSettings(), engine: 'edge' },
        networkEngine: net,
        systemEngine: sys,
      })
      const errors: ReadAloudError[] = []
      controller.on('error', (e) => errors.push(e))

      let failuresLeft = 0
      const armRateLimit = () =>
        net.setNextPlayAction((call) => {
          if (failuresLeft-- <= 0) {
            net.emit('stateChange', { generation: call.generation, state: 'playing' })
            return
          }
          armRateLimit()
          net.emit('error', {
            segmentId: call.segment.segmentId,
            generation: call.generation,
            error: { code: 'RATE_LIMITED', message: '请求过于频繁', recoverable: true, retryAfterMs: 2000 },
          })
        })

      // 一次 429 后按 Retry-After 自动恢复，不进入错误态、不跳段
      failuresLeft = 1
      armRateLimit()
      await controller.start(makeChapter(0, ['第一段。', '第二段。']))
      expect(controller.getSnapshot().status).toBe('buffering')
      await vi.advanceTimersByTimeAsync(1999)
      expect(net.playCalls).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(controller.getSnapshot().status).toBe('playing')
      expect(net.playCalls).toHaveLength(2)
      expect(net.playCalls[1].segment.paragraphIndex).toBe(0)
      expect(errors).toHaveLength(0)

      // 主动跳段开启新的额度；连续 4 次 429 时最多自动重试 3 次再报错
      failuresLeft = 4
      armRateLimit()
      await controller.nextSegment()
      await vi.advanceTimersByTimeAsync(10_000)
      expect(controller.getSnapshot().status).toBe('error')
      expect(errors.map((e) => e.code)).toEqual(['RATE_LIMITED'])
      expect(net.playCalls).toHaveLength(2 + 4)

      // A new start gets a fresh budget even if the previous intent never recovered.
      failuresLeft = 1
      armRateLimit()
      await controller.start(makeChapter(1, ['新一章。']))
      expect(controller.getSnapshot().status).toBe('buffering')
      await vi.advanceTimersByTimeAsync(2000)
      expect(controller.getSnapshot().status).toBe('playing')
      expect(net.playCalls).toHaveLength(8)

      // Exhaust the next seek, then use a manual retry to check pause during backoff.
      failuresLeft = 4
      armRateLimit()
      await controller.skipToSegment(0)
      await vi.advanceTimersByTimeAsync(10_000)
      expect(controller.getSnapshot().status).toBe('error')

      // 退避期间暂停会取消定时重试
      failuresLeft = 1
      armRateLimit()
      await controller.retry()
      expect(controller.getSnapshot().status).toBe('buffering')
      controller.pause()
      await vi.advanceTimersByTimeAsync(10_000)
      expect(controller.getSnapshot().status).toBe('paused')
      expect(net.playCalls).toHaveLength(13)

      controller.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('ignores setting changes for engines other than the active one', async () => {
    const net = new FakeEngine('network')
    const sys = new FakeEngine('system')
    const controller = new ReadAloudController({
      settings: { ...createDefaultReadAloudSettings(), engine: 'edge' },
      networkEngine: net,
      systemEngine: sys,
    })
    await controller.start(makeChapter(0, ['第一段。', '第二段。']))
    expect(net.playCalls).toHaveLength(1)
    // 后台补全默认 HTTP 源 / 改系统声线不应重启正在进行的 Edge 合成
    await controller.updateSettings({ httpSourceId: 'src-1', systemVoiceURI: 'voice-x' })
    expect(net.playCalls).toHaveLength(1)
    expect(controller.getSnapshot().status).toBe('playing')
    // 当前引擎的声线变化仍会重新合成当前段
    await controller.updateSettings({ edgeVoiceId: 'zh-CN-YunxiNeural' })
    await vi.waitFor(() => expect(net.playCalls).toHaveLength(2))
    controller.dispose()
  })

  it('cancels in-flight chapterLoader when stop() is called during preparing', async () => {
    const net = new FakeEngine('network')
    const sys = new FakeEngine('system')
    let resolveLoader!: (v: LoadedChapterInput | null) => void
    let loaderAborted = false

    const chapterLoader = vi.fn(
      (_idx: number, signal: AbortSignal) =>
        new Promise<LoadedChapterInput | null>((resolve) => {
          signal.addEventListener('abort', () => {
            loaderAborted = true
          })
          resolveLoader = resolve
        }),
    )

    const controller = new ReadAloudController({
      settings: { ...createDefaultReadAloudSettings(), engine: 'edge', autoNext: true },
      networkEngine: net,
      systemEngine: sys,
      chapterLoader,
      prefetchAheadChapters: false,
    })

    await controller.start(makeChapter(0, ['末段。']))
    net.emit('ended', {
      segmentId: net.playCalls[0].segment.segmentId,
      generation: net.playCalls[0].generation,
    })
    await vi.waitFor(() => expect(controller.getSnapshot().status).toBe('preparing'))

    controller.stop()
    expect(loaderAborted).toBe(true)
    expect(controller.getSnapshot().status).toBe('idle')

    // Late resolution of aborted chapterLoader must not revive playback
    resolveLoader(makeChapter(1, ['不应该播放。']))
    await Promise.resolve()
    expect(controller.getSnapshot().status).toBe('idle')
    expect(net.playCalls).toHaveLength(1)

    controller.dispose()
  })

  it('supports rapid nextSegment / prevSegment navigation including prev across chapters', async () => {
    const net = new FakeEngine('network')
    const sys = new FakeEngine('system')
    const chapterLoader = vi.fn(async (idx: number) => {
      if (idx === 0) return makeChapter(0, ['零章第一段。', '零章末段。'])
      if (idx === 1) return makeChapter(1, ['一章第一段。', '一章第二段。'])
      return null
    })

    const controller = new ReadAloudController({
      settings: { ...createDefaultReadAloudSettings(), engine: 'edge', autoNext: true },
      networkEngine: net,
      systemEngine: sys,
      chapterLoader,
      prefetchAheadChapters: false,
    })

    await controller.start(makeChapter(1, ['一章第一段。', '一章第二段。']))
    await controller.nextSegment()
    expect(controller.getSnapshot().cursor?.paragraphIndex).toBe(1)

    await controller.prevSegment()
    expect(controller.getSnapshot().cursor?.paragraphIndex).toBe(0)

    // prevSegment at segment 0 of chapter 1 loads chapter 0's last speakable segment
    await controller.prevSegment()
    expect(controller.getSnapshot().cursor?.chapterIndex).toBe(0)
    expect(controller.getSnapshot().cursor?.paragraphIndex).toBe(1)

    controller.dispose()
  })

  it('propagates non-exact / approximate flags and keeps durChapterPos at paragraph nativeStart', async () => {
    const net = new FakeEngine('network')
    const sys = new FakeEngine('system')
    const controller = new ReadAloudController({
      settings: { ...createDefaultReadAloudSettings(), engine: 'edge', autoNext: false },
      networkEngine: net,
      systemEngine: sys,
    })

    const progressEvents: ReadAloudProgressEvent[] = []
    controller.on('progress', (e) => progressEvents.push(e))

    const longText = '非精确长句。'.repeat(60)
    await controller.start({
      bookKey: 'book-inexact',
      chapterIndex: 0,
      offsetMap: {
        offsetVersion: 1,
        content: longText,
        displayTitle: '标题',
        bodyOffset: 3,
        revision: 'rev-inexact',
        exact: false,
        paragraphs: [
          {
            index: 0,
            text: longText,
            nativeStart: 100,
            nativeEnd: 100 + longText.length,
            exact: false,
          },
        ],
      },
    })

    expect(net.playCalls.length).toBe(1)
    expect(controller.getSnapshot().cursor?.exact).toBe(false)
    expect(controller.getSnapshot().cursor?.durChapterPos).toBe(100)

    // Complete first sub-segment: durChapterPos stays at 100 (nativeStart)
    net.emit('ended', {
      segmentId: net.playCalls[0].segment.segmentId,
      generation: net.playCalls[0].generation,
    })
    await Promise.resolve()

    expect(progressEvents[0].durChapterPos).toBe(100)
    expect(progressEvents[0].exact).toBe(false)
    controller.dispose()
  })
})
