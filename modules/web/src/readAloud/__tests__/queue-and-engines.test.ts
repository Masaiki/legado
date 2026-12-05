import { afterEach, describe, expect, it, vi } from 'vitest'
import { TtsApiError, type SynthesizeTtsRequest, type SynthesizeTtsResult } from '@/api/tts'
import { NetworkTtsEngine, type AudioElementLike } from '../engines/network'
import {
  SystemTtsEngine,
  type SpeechSynthesisLike,
} from '../engines/system'
import { AudioPrefetchQueue, buildAudioCacheKey } from '../queue'
import type { Segment } from '../types'

function makeSegment(index: number, text = `第${index}段文本`): Segment {
  return {
    bookKey: 'book-1',
    chapterIndex: 0,
    contentRevision: 'rev-1',
    paragraphIndex: index,
    subIndex: 0,
    subCount: 1,
    startOffset: index * 10,
    endOffsetExclusive: index * 10 + text.length,
    spokenText: text,
    segmentId: `book-1:0:rev-1:${index}:0`,
  }
}

function createFakeUrlFactory() {
  let seq = 0
  const live = new Set<string>()
  const created: string[] = []
  const revoked: string[] = []
  return {
    live,
    created,
    revoked,
    factory: {
      createObjectURL: () => {
        const url = `blob:fake-${++seq}`
        live.add(url)
        created.push(url)
        return url
      },
      revokeObjectURL: (url: string) => {
        live.delete(url)
        revoked.push(url)
      },
    },
  }
}

describe('AudioPrefetchQueue', () => {
  it('bounds concurrency to 2 and prefetches 1..3 upcoming segments without reordering playback', async () => {
    let activeNow = 0
    let maxActiveObserved = 0
    const resolvers = new Map<string, (r: SynthesizeTtsResult) => void>()

    const synthesizer = vi.fn(
      (req: SynthesizeTtsRequest, signal: AbortSignal) =>
        new Promise<SynthesizeTtsResult>((resolve, reject) => {
          activeNow++
          maxActiveObserved = Math.max(maxActiveObserved, activeNow)
          signal.addEventListener('abort', () => {
            activeNow--
            reject(new DOMException('Aborted', 'AbortError'))
          })
          resolvers.set(req.text, (res) => {
            activeNow--
            resolve(res)
          })
        }),
    )

    const urls = createFakeUrlFactory()
    const queue = new AudioPrefetchQueue({
      prefetchCount: 2,
      maxConcurrency: 2,
      synthesizer,
      urlFactory: urls.factory,
    })

    const target = { engine: 'edge' as const, voiceId: 'v1', rate: 1.0 }
    const s0 = makeSegment(0)
    const s1 = makeSegment(1)
    const s2 = makeSegment(2)
    const s3 = makeSegment(3)

    // Acquire s0 immediately and schedule prefetch for [s1, s2, s3] (bounded to 2 -> s1, s2)
    const p0 = queue.acquire(s0, target, 1)
    queue.prefetch([s1, s2, s3], target, 1)

    expect(synthesizer).toHaveBeenCalledTimes(2) // s0 + s1 active; s2 queued; s3 ignored (prefetchCount=2)
    expect(maxActiveObserved).toBe(2)
    expect(resolvers.has(s0.spokenText)).toBe(true)
    expect(resolvers.has(s1.spokenText)).toBe(true)
    expect(resolvers.has(s2.spokenText)).toBe(false)

    // Complete s1 BEFORE s0 (out-of-order network response)
    resolvers.get(s1.spokenText)!({ data: new ArrayBuffer(10), mimeType: 'audio/mpeg' })
    await vi.waitFor(() => expect(synthesizer).toHaveBeenCalledTimes(3))
    // Now s2 starts
    expect(resolvers.has(s2.spokenText)).toBe(true)

    // Complete s2 before s0 as well
    resolvers.get(s2.spokenText)!({ data: new ArrayBuffer(12), mimeType: 'audio/mpeg' })
    await Promise.resolve()

    // Playback queue order: p0 still waits for s0!
    let p0Resolved = false
    void p0.then(() => {
      p0Resolved = true
    })
    await Promise.resolve()
    expect(p0Resolved).toBe(false)

    resolvers.get(s0.spokenText)!({ data: new ArrayBuffer(8), mimeType: 'audio/mpeg' })
    const a0 = await p0
    expect(a0.fromCache).toBe(false)
    expect(a0.byteLength).toBe(8)
    a0.release()

    // s1 & s2 are instant LRU cache hits
    const a1 = await queue.acquire(s1, target, 1)
    const a2 = await queue.acquire(s2, target, 1)
    expect(a1.fromCache).toBe(true)
    expect(a2.fromCache).toBe(true)
    a1.release()
    a2.release()

    queue.dispose()
    expect(urls.live.size).toBe(0)
  })

  it('keeps one slot for the playing segment when prefetch is scheduled first (cold start)', async () => {
    const started: string[] = []
    const resolvers = new Map<string, (r: SynthesizeTtsResult) => void>()
    const synthesizer = vi.fn(
      (req: SynthesizeTtsRequest) =>
        new Promise<SynthesizeTtsResult>((resolve) => {
          started.push(req.text)
          resolvers.set(req.text, resolve)
        }),
    )
    const urls = createFakeUrlFactory()
    const queue = new AudioPrefetchQueue({ prefetchCount: 3, maxConcurrency: 2, synthesizer, urlFactory: urls.factory })
    const target = { engine: 'edge' as const, voiceId: 'v1', rate: 1.0 }
    const [s0, s1, s2, s3] = [0, 1, 2, 3].map((i) => makeSegment(i))

    // 控制器先排预取再播放当前段：预取只能占一个槽位
    queue.prefetch([s1, s2, s3], target, 1)
    expect(started).toEqual([s1.spokenText])
    const p0 = queue.acquire(s0, target, 1)
    expect(started).toEqual([s1.spokenText, s0.spokenText])

    resolvers.get(s0.spokenText)!({ data: new ArrayBuffer(8), mimeType: 'audio/mpeg' })
    ;(await p0).release()
    // 当前段完成后，释放的槽位仍只给一个预取（s1 未完成，s2 继续排队）
    await Promise.resolve()
    expect(started).toEqual([s1.spokenText, s0.spokenText])
    resolvers.get(s1.spokenText)!({ data: new ArrayBuffer(8), mimeType: 'audio/mpeg' })
    await vi.waitFor(() => expect(started).toEqual([s1.spokenText, s0.spokenText, s2.spokenText]))

    queue.dispose()
  })

  it('builds distinct cache keys for engine, voice/sourceId, rate, and text', () => {
    const k1 = buildAudioCacheKey({ engine: 'edge', voiceId: 'v1', rate: 1.0 }, '你好  世界')
    const k2 = buildAudioCacheKey({ engine: 'edge', voiceId: 'v1', rate: 1.0 }, '你好 世界')
    const k3 = buildAudioCacheKey({ engine: 'edge', voiceId: 'v2', rate: 1.0 }, '你好 世界')
    const k4 = buildAudioCacheKey({ engine: 'edge', voiceId: 'v1', rate: 1.2 }, '你好 世界')
    const k5 = buildAudioCacheKey({ engine: 'http', sourceId: 'v1', rate: 1.0 }, '你好 世界')

    expect(k1).toBe(k2)
    expect(new Set([k1, k3, k4, k5]).size).toBe(4)
  })

  it('enforces LRU maxEntries and maxBytes and revokes evicted Object URLs after unpin', async () => {
    const urls = createFakeUrlFactory()
    const synthesizer = vi.fn(async (req: SynthesizeTtsRequest) => ({
      data: new ArrayBuffer(req.text.includes('big') ? 60 : 40),
      mimeType: 'audio/mpeg',
    }))

    const queue = new AudioPrefetchQueue({
      maxEntries: 3,
      maxBytes: 100,
      synthesizer,
      urlFactory: urls.factory,
    })
    const target = { engine: 'edge' as const, voiceId: 'v1', rate: 1.0 }

    const a0 = await queue.acquire(makeSegment(0, 'item0'), target, 1)
    const a1 = await queue.acquire(makeSegment(1, 'item1'), target, 1)
    expect(queue.getStats().totalBytes).toBe(80)

    // Pin a0 while adding a2 (40 bytes -> 120 > 100, so a0 is evicted from LRU map, URL stays alive until release)
    const a2 = await queue.acquire(makeSegment(2, 'item2'), target, 1)
    expect(queue.getStats().totalBytes).toBe(80) // item1 + item2
    expect(queue.hasCached(target, 'item0')).toBe(false)
    expect(urls.live.has(a0.objectUrl)).toBe(true)

    a0.release()
    expect(urls.live.has(a0.objectUrl)).toBe(false)
    a1.release()
    a2.release()

    // Test maxEntries bound (20 default, here 3) with small items
    const smallQueue = new AudioPrefetchQueue({
      maxEntries: 3,
      maxBytes: 1024 * 1024,
      synthesizer: vi.fn(async () => ({ data: new ArrayBuffer(4), mimeType: 'audio/mpeg' })),
      urlFactory: urls.factory,
    })
    for (let i = 0; i < 5; i++) {
      const a = await smallQueue.acquire(makeSegment(i, `s${i}`), target, 1)
      a.release()
    }
    expect(smallQueue.getStats().entryCount).toBe(3)
    expect(smallQueue.hasCached(target, 's0')).toBe(false)
    expect(smallQueue.hasCached(target, 's1')).toBe(false)
    expect(smallQueue.hasCached(target, 's4')).toBe(true)
    smallQueue.dispose()
    queue.dispose()
    expect(urls.live.size).toBe(0)
  })

  it('aborts pending requests when cancelPending is called', async () => {
    const abortedSignals: boolean[] = []
    const synthesizer = vi.fn(
      (_req: SynthesizeTtsRequest, signal: AbortSignal) =>
        new Promise<SynthesizeTtsResult>((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            abortedSignals.push(true)
            reject(new DOMException('Aborted', 'AbortError'))
          })
        }),
    )
    const queue = new AudioPrefetchQueue({ synthesizer })
    const target = { engine: 'edge' as const, voiceId: 'v1', rate: 1.0 }

    const p = queue.acquire(makeSegment(0), target, 1)
    queue.cancelPending(2) // cancels generation 1

    await expect(p).rejects.toMatchObject({ code: 'ABORTED' })
    expect(abortedSignals).toHaveLength(1)
    queue.dispose()
  })
})

describe('SystemTtsEngine', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  function createFakeSpeechSynthesis(initialVoices: SpeechSynthesisVoice[] = []) {
    let voices = initialVoices
    const listeners = new Map<string, Set<EventListener>>()
    const utterances: Array<{
      text: string
      rate: number
      lang: string
      voice: SpeechSynthesisVoice | null
      onend: (() => void) | null
      onerror: ((ev: { error: string }) => void) | null
      onboundary: (() => void) | null
    }> = []

    const synth: SpeechSynthesisLike & {
      speaking: boolean
      pending: boolean
      paused: boolean
      emitVoicesChanged: (nextVoices: SpeechSynthesisVoice[]) => void
    } = {
      speaking: false,
      pending: false,
      paused: false,
      getVoices: () => voices,
      speak: vi.fn((u) => {
        synth.speaking = true
        synth.paused = false
        utterances.push(u as unknown as (typeof utterances)[number])
      }),
      cancel: vi.fn(() => {
        synth.speaking = false
        synth.pending = false
        synth.paused = false
      }),
      pause: vi.fn(() => {
        synth.paused = true
      }),
      resume: vi.fn(() => {
        synth.paused = false
      }),
      addEventListener: (type, listener) => {
        if (!listeners.has(type)) listeners.set(type, new Set())
        listeners.get(type)!.add(listener as EventListener)
      },
      removeEventListener: (type, listener) => {
        listeners.get(type)?.delete(listener as EventListener)
      },
      emitVoicesChanged: (nextVoices) => {
        voices = nextVoices
        for (const fn of listeners.get('voiceschanged') ?? []) {
          fn(new Event('voiceschanged'))
        }
      },
    }

    const utteranceFactory = (text: string) =>
      ({
        text,
        rate: 1,
        lang: '',
        voice: null,
        onend: null,
        onerror: null,
        onboundary: null,
      }) as unknown as SpeechSynthesisUtterance

    return { synth, utteranceFactory, utterances }
  }

  it('reports unavailable capability when SpeechSynthesis is missing', () => {
    const engine = new SystemTtsEngine({ speechSynthesis: null })
    expect(engine.getCapabilities().available).toBe(false)
    engine.dispose()
  })

  it('waits for async voiceschanged, ignores boundary, handles pause/resume & keepalive', async () => {
    vi.useFakeTimers()
    const { synth, utteranceFactory, utterances } = createFakeSpeechSynthesis([])
    const engine = new SystemTtsEngine({
      speechSynthesis: synth,
      utteranceFactory,
      keepAliveIntervalMs: 10_000,
      cancelDelayMs: 0,
      voicesTimeoutMs: 1000,
    })

    const voicesPromise = engine.getVoices()
    synth.emitVoicesChanged([
      {
        voiceURI: 'zh-voice',
        name: 'Ting-Ting',
        lang: 'zh-CN',
        default: true,
        localService: true,
      },
    ])
    const voices = await voicesPromise
    expect(voices).toHaveLength(1)
    expect(voices[0].voiceURI).toBe('zh-voice')

    const ended = vi.fn()
    engine.on('ended', ended)

    await engine.play(
      makeSegment(0, '测试语音'),
      { engine: 'system', rate: 1.5, systemVoiceURI: 'zh-voice', systemLang: 'zh-CN' },
      1,
    )

    expect(utterances).toHaveLength(1)
    expect(utterances[0].rate).toBe(1.5)
    expect(utterances[0].onboundary).toBeNull()

    // Keepalive fires at 10s without ending or resetting
    vi.advanceTimersByTime(10_000)
    expect(synth.pause).toHaveBeenCalledTimes(1)
    expect(synth.resume).toHaveBeenCalledTimes(1)
    expect(ended).not.toHaveBeenCalled()

    // Boundary events (if browser fires) do not advance segment
    utterances[0].onboundary?.()
    expect(ended).not.toHaveBeenCalled()

    // Stop invalidates active utterance so late onend or canceled error are ignored
    engine.stop()
    utterances[0].onerror?.({ error: 'canceled' })
    utterances[0].onend?.()
    expect(ended).not.toHaveBeenCalled()

    // Play again and finish cleanly
    await engine.play(makeSegment(1, '第二段'), { engine: 'system', rate: 1.0 }, 2)
    utterances[1].onend?.()
    expect(ended).toHaveBeenCalledWith({ segmentId: 'book-1:0:rev-1:1:0', generation: 2 })

    engine.dispose()
  })
})

describe('NetworkTtsEngine', () => {
  function createFakeAudio() {
    const listeners = new Map<string, Set<EventListener>>()
    let playImpl: () => Promise<void> = async () => {}

    const audio: AudioElementLike & {
      trigger: (type: string) => void
      setPlayImpl: (fn: () => Promise<void>) => void
      playCalls: number
    } = {
      src: '',
      paused: true,
      ended: false,
      playbackRate: 1,
      defaultPlaybackRate: 1,
      error: null,
      playCalls: 0,
      setPlayImpl(fn) {
        playImpl = fn
      },
      play: async () => {
        audio.playCalls++
        audio.paused = false
        audio.ended = false
        return playImpl()
      },
      pause: () => {
        audio.paused = true
      },
      load: () => {},
      removeAttribute: (name) => {
        if (name === 'src') audio.src = ''
      },
      addEventListener: (type, listener) => {
        if (!listeners.has(type)) listeners.set(type, new Set())
        listeners.get(type)!.add(listener as EventListener)
      },
      removeEventListener: (type, listener) => {
        listeners.get(type)?.delete(listener as EventListener)
      },
      trigger: (type) => {
        if (type === 'ended') {
          audio.ended = true
          audio.paused = true
        }
        for (const fn of listeners.get(type) ?? []) {
          fn(new Event(type))
        }
      },
    }
    return audio
  }

  it('reuses a single HTMLAudioElement without playbackRate stacking and handles autoplay rejection', async () => {
    const audio = createFakeAudio()
    const urls = createFakeUrlFactory()
    const queue = new AudioPrefetchQueue({
      synthesizer: vi.fn(async () => ({ data: new ArrayBuffer(16), mimeType: 'audio/mpeg' })),
      urlFactory: urls.factory,
    })

    const engine = new NetworkTtsEngine({ queue, audioElement: audio })
    const needsAction = vi.fn()
    const ended = vi.fn()
    engine.on('needsUserAction', needsAction)
    engine.on('ended', ended)

    // Autoplay rejected once: must NOT loop-retry!
    const notAllowed = Object.assign(new Error('Autoplay blocked'), { name: 'NotAllowedError' })
    audio.setPlayImpl(async () => {
      throw notAllowed
    })

    await engine.play(
      makeSegment(0, '首段'),
      { engine: 'edge', edgeVoiceId: 'v1', rate: 1.8 },
      1,
    )
    expect(audio.playCalls).toBe(1)
    expect(audio.playbackRate).toBe(1)
    expect(needsAction).toHaveBeenCalledTimes(1)

    // User clicks resume: plays cleanly without re-synthesizing
    audio.setPlayImpl(async () => {})
    await engine.resume()
    expect(audio.playCalls).toBe(2)
    expect(audio.playbackRate).toBe(1)

    audio.trigger('ended')
    expect(ended).toHaveBeenCalledWith({ segmentId: 'book-1:0:rev-1:0:0', generation: 1 })

    // Switch to HTTP engine on same HTMLAudioElement
    await engine.play(
      makeSegment(1, 'HTTP段'),
      { engine: 'http', httpSourceId: '1700000000000', rate: 2.2 },
      2,
    )
    expect(audio.playbackRate).toBe(1)
    audio.trigger('ended')
    expect(ended).toHaveBeenCalledWith({ segmentId: 'book-1:0:rev-1:1:0', generation: 2 })

    engine.dispose()
    expect(urls.live.size).toBe(0)
  })

  it('surfaces structured TtsApiError when synthesis fails', async () => {
    const audio = createFakeAudio()
    const queue = new AudioPrefetchQueue({
      synthesizer: vi.fn(async () => {
        throw new TtsApiError('SOURCE_NOT_ALLOWED', '该 HTTP 源禁止在 Web 使用', { status: 403 })
      }),
    })
    const engine = new NetworkTtsEngine({ queue, audioElement: audio })
    const errors: unknown[] = []
    engine.on('error', (ev) => errors.push(ev))

    await engine.play(
      makeSegment(0, '禁止源'),
      { engine: 'http', httpSourceId: '123', rate: 1.0 },
      1,
    )

    expect(errors).toHaveLength(1)
    expect(errors[0]).toMatchObject({
      generation: 1,
      error: {
        code: 'SOURCE_NOT_ALLOWED',
        recoverable: false,
      },
    })
    engine.dispose()
  })
})
