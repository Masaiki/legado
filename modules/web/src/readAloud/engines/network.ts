import { TtsApiError } from '@/api/tts'
import { AudioPrefetchQueue, type AcquiredAudio, type SynthEngineTarget } from '../queue'
import { getOrCreateTtsClientId, normalizeReadAloudRate } from '../settings'
import type {
  EngineCapabilities,
  EngineEventMap,
  EngineEventName,
  EngineSpeakOptions,
  ReadAloudEngine,
  ReadAloudError,
  Segment,
} from '../types'

export interface AudioElementLike {
  src: string
  paused: boolean
  ended: boolean
  playbackRate: number
  defaultPlaybackRate?: number
  readonly error: { code?: number; message?: string } | null
  play(): Promise<void>
  pause(): void
  load(): void
  removeAttribute(name: string): void
  addEventListener(type: string, listener: EventListenerOrEventListenerObject): void
  removeEventListener(type: string, listener: EventListenerOrEventListenerObject): void
}

export interface NetworkTtsEngineOptions {
  queue?: AudioPrefetchQueue
  audioElement?: AudioElementLike
  audioFactory?: () => AudioElementLike
  capabilitiesProvider?: () => EngineCapabilities | Promise<EngineCapabilities>
}

type ListenerMap = {
  [K in EngineEventName]: Set<(payload: EngineEventMap[K]) => void>
}

interface ActiveAudioSession {
  playToken: number
  generation: number
  segmentId: string
  acquired: AcquiredAudio | null
  pausedByUs: boolean
  awaitingUserGesture: boolean
  stoppedByUs: boolean
}

function isAutoplayRejected(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const name = (err as { name?: string }).name
  if (name === 'NotAllowedError') return true
  const msg = String((err as { message?: string }).message || '').toLowerCase()
  return msg.includes('notallowed') || msg.includes('user gesture') || msg.includes('autoplay')
}

function isMediaAbortError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  return (err as { name?: string }).name === 'AbortError'
}

function toReadAloudError(err: unknown): ReadAloudError {
  if (err instanceof TtsApiError) {
    const nonRecoverable = err.code === 'SOURCE_NOT_ALLOWED' || err.code === 'SOURCE_NOT_FOUND'
    return {
      code: err.code,
      message: err.message,
      recoverable: !nonRecoverable,
      retryAfterMs: err.retryAfterMs,
      cause: err,
    }
  }
  return {
    code: 'SYNTHESIS_FAILED',
    message: err instanceof Error && err.message ? err.message : '音频合成或播放失败',
    recoverable: true,
    cause: err,
  }
}

export function toSynthEngineTarget(options: EngineSpeakOptions): SynthEngineTarget {
  const rate = normalizeReadAloudRate(options.rate)
  const clientId = options.clientId ?? getOrCreateTtsClientId()
  if (options.engine === 'http') {
    const sourceId = options.httpSourceId?.trim() ?? ''
    if (!sourceId) {
      throw new TtsApiError('INVALID_REQUEST', '尚未选择自定义 HTTP 朗读源')
    }
    return {
      engine: 'http',
      sourceId,
      rate,
      clientId,
    }
  }

  const voiceId = options.edgeVoiceId?.trim() ?? ''
  if (!voiceId) {
    throw new TtsApiError('INVALID_REQUEST', '尚未选择 Edge 朗读声线')
  }
  return {
    engine: 'edge',
    voiceId,
    rate,
    clientId,
  }
}

export class NetworkTtsEngine implements ReadAloudEngine {
  readonly id = 'network'
  readonly queue: AudioPrefetchQueue

  private readonly audio: AudioElementLike | null
  private readonly capabilitiesProvider?: () => EngineCapabilities | Promise<EngineCapabilities>

  private readonly listeners: ListenerMap = {
    ended: new Set(),
    error: new Set(),
    needsUserAction: new Set(),
    stateChange: new Set(),
  }

  private playTokenCounter = 0
  private activeSession: ActiveAudioSession | null = null
  private ignoringMediaResetError = false
  private disposed = false

  private readonly onEndedHandler = () => this.handleAudioEnded()
  private readonly onErrorHandler = () => this.handleAudioError()
  private readonly onPauseHandler = () => this.handleAudioPause()
  private readonly onWaitingHandler = () => this.handleAudioWaiting()
  private readonly onPlayingHandler = () => this.handleAudioPlaying()

  constructor(options: NetworkTtsEngineOptions = {}) {
    this.queue = options.queue ?? new AudioPrefetchQueue()
    this.capabilitiesProvider = options.capabilitiesProvider

    if (options.audioElement) {
      this.audio = options.audioElement
    } else if (options.audioFactory) {
      this.audio = options.audioFactory()
    } else if (typeof Audio !== 'undefined') {
      this.audio = new Audio() as unknown as AudioElementLike
    } else {
      this.audio = null
    }

    if (this.audio) {
      // Never stack playbackRate on top of server-synthesized speech rate.
      this.audio.playbackRate = 1
      if (this.audio.defaultPlaybackRate !== undefined) {
        this.audio.defaultPlaybackRate = 1
      }
      this.audio.addEventListener('ended', this.onEndedHandler)
      this.audio.addEventListener('error', this.onErrorHandler)
      this.audio.addEventListener('pause', this.onPauseHandler)
      this.audio.addEventListener('waiting', this.onWaitingHandler)
      this.audio.addEventListener('playing', this.onPlayingHandler)
    }
  }

  getCapabilities(): EngineCapabilities | Promise<EngineCapabilities> {
    if (!this.audio) {
      return {
        available: false,
        reason: '当前运行环境不支持 HTMLAudioElement',
        supportsRate: true,
      }
    }
    if (this.capabilitiesProvider) {
      return this.capabilitiesProvider()
    }
    return {
      available: true,
      supportsRate: true,
    }
  }

  async prepare(
    segment: Segment,
    options: EngineSpeakOptions,
    generation: number,
  ): Promise<void> {
    this.prefetchSegments([segment], options, generation)
  }

  prefetchSegments(
    segments: readonly Segment[],
    options: EngineSpeakOptions,
    generation: number,
  ): void {
    if (this.disposed || segments.length === 0) return
    try {
      const target = toSynthEngineTarget(options)
      this.queue.prefetch(segments, target, generation)
    } catch {
      // Missing voice/source is surfaced when play() is invoked.
    }
  }

  cancelPending(activeGeneration?: number): void {
    this.queue.cancelPending(activeGeneration)
  }

  async play(
    segment: Segment,
    options: EngineSpeakOptions,
    generation: number,
    signal?: AbortSignal,
  ): Promise<void> {
    if (this.disposed || signal?.aborted) return

    if (!this.audio) {
      this.emit('error', {
        segmentId: segment.segmentId,
        generation,
        error: {
          code: 'ENGINE_UNAVAILABLE',
          message: '当前运行环境不支持 HTMLAudioElement',
          recoverable: false,
        },
      })
      return
    }

    let target: SynthEngineTarget
    try {
      target = toSynthEngineTarget(options)
    } catch (err) {
      const code = options.engine === 'http' ? 'NO_HTTP_SOURCE' : 'NO_VOICE_SELECTED'
      const baseErr = toReadAloudError(err)
      this.emit('error', {
        segmentId: segment.segmentId,
        generation,
        error: { ...baseErr, code, recoverable: true },
      })
      return
    }

    // Stop previous active audio cleanly before starting the next segment.
    this.resetAudioElement()
    const playToken = ++this.playTokenCounter
    const session: ActiveAudioSession = {
      playToken,
      generation,
      segmentId: segment.segmentId,
      acquired: null,
      pausedByUs: false,
      awaitingUserGesture: false,
      stoppedByUs: false,
    }
    this.activeSession = session

    if (!this.queue.hasCached(target, segment.spokenText)) {
      this.emit('stateChange', { generation, state: 'buffering' })
    }

    let acquired: AcquiredAudio
    try {
      acquired = await this.queue.acquire(segment, target, generation, signal)
    } catch (err) {
      if (this.disposed || session.stoppedByUs || signal?.aborted) return
      if (this.activeSession?.playToken !== playToken) return
      this.activeSession = null
      if (err instanceof TtsApiError && err.code === 'ABORTED') return
      this.emit('error', {
        segmentId: segment.segmentId,
        generation,
        error: toReadAloudError(err),
      })
      return
    }

    if (this.disposed || session.stoppedByUs || signal?.aborted || this.activeSession?.playToken !== playToken) {
      acquired.release()
      return
    }

    session.acquired = acquired
    this.audio.playbackRate = 1
    this.audio.src = acquired.objectUrl

    try {
      await this.audio.play()
      if (this.disposed || session.stoppedByUs || this.activeSession?.playToken !== playToken) {
        return
      }
      this.emit('stateChange', { generation, state: 'playing' })
    } catch (err) {
      if (this.disposed || session.stoppedByUs || this.activeSession?.playToken !== playToken) {
        return
      }
      if (isMediaAbortError(err)) {
        return
      }
      if (isAutoplayRejected(err)) {
        // Keep audio loaded and wait for explicit user click via resume() — do NOT retry in a loop.
        session.awaitingUserGesture = true
        this.emit('needsUserAction', {
          segmentId: segment.segmentId,
          generation,
          reason: 'autoplay_blocked',
        })
        return
      }
      this.releaseSessionAudio(session)
      this.activeSession = null
      this.emit('error', {
        segmentId: segment.segmentId,
        generation,
        error: {
          code: 'MEDIA_ERROR',
          message: '音频播放失败',
          recoverable: true,
          cause: err,
        },
      })
    }
  }

  pause(): void {
    const session = this.activeSession
    if (!this.audio || !session || session.stoppedByUs) return
    session.pausedByUs = true
    try {
      this.audio.pause()
    } catch {
      // Ignore audio element pause errors
    }
  }

  async resume(): Promise<void> {
    const session = this.activeSession
    if (!this.audio || !session || session.stoppedByUs || this.disposed) return

    session.pausedByUs = false
    this.audio.playbackRate = 1

    try {
      await this.audio.play()
      if (this.disposed || session.stoppedByUs || this.activeSession !== session) return
      session.awaitingUserGesture = false
      this.emit('stateChange', { generation: session.generation, state: 'playing' })
    } catch (err) {
      if (this.disposed || session.stoppedByUs || this.activeSession !== session) return
      if (isMediaAbortError(err)) return
      if (isAutoplayRejected(err)) {
        session.awaitingUserGesture = true
        this.emit('needsUserAction', {
          segmentId: session.segmentId,
          generation: session.generation,
          reason: 'autoplay_blocked',
        })
        return
      }
      this.releaseSessionAudio(session)
      this.activeSession = null
      this.emit('error', {
        segmentId: session.segmentId,
        generation: session.generation,
        error: {
          code: 'MEDIA_ERROR',
          message: '恢复播放失败',
          recoverable: true,
          cause: err,
        },
      })
    }
  }

  stop(): void {
    this.queue.cancelPending()
    this.resetAudioElement()
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.resetAudioElement()
    this.queue.dispose()
    if (this.audio) {
      this.audio.removeEventListener('ended', this.onEndedHandler)
      this.audio.removeEventListener('error', this.onErrorHandler)
      this.audio.removeEventListener('pause', this.onPauseHandler)
      this.audio.removeEventListener('waiting', this.onWaitingHandler)
      this.audio.removeEventListener('playing', this.onPlayingHandler)
    }
    for (const set of Object.values(this.listeners)) {
      set.clear()
    }
  }

  on<K extends EngineEventName>(
    event: K,
    listener: (payload: EngineEventMap[K]) => void,
  ): () => void {
    const set = this.listeners[event] as Set<(payload: EngineEventMap[K]) => void>
    set.add(listener)
    return () => {
      set.delete(listener)
    }
  }

  private emit<K extends EngineEventName>(event: K, payload: EngineEventMap[K]): void {
    const set = this.listeners[event] as Set<(payload: EngineEventMap[K]) => void>
    for (const listener of Array.from(set)) {
      listener(payload)
    }
  }

  private resetAudioElement(): void {
    const prev = this.activeSession
    if (prev) {
      prev.stoppedByUs = true
      this.activeSession = null
    }
    if (this.audio) {
      this.ignoringMediaResetError = true
      try {
        this.audio.pause()
        this.audio.removeAttribute('src')
        this.audio.load()
      } catch {
        // Ignore reset errors in test/headless DOM environments
      } finally {
        this.ignoringMediaResetError = false
      }
    }
    if (prev) {
      this.releaseSessionAudio(prev)
    }
  }

  private releaseSessionAudio(session: ActiveAudioSession): void {
    if (session.acquired) {
      const acquired = session.acquired
      session.acquired = null
      acquired.release()
    }
  }

  private handleAudioEnded(): void {
    const session = this.activeSession
    if (!session || session.stoppedByUs || this.disposed) return
    this.activeSession = null
    this.releaseSessionAudio(session)
    this.emit('ended', {
      segmentId: session.segmentId,
      generation: session.generation,
    })
  }

  private handleAudioError(): void {
    if (this.ignoringMediaResetError) return
    const session = this.activeSession
    if (!session || session.stoppedByUs || this.disposed) return
    this.activeSession = null
    this.releaseSessionAudio(session)
    this.emit('error', {
      segmentId: session.segmentId,
      generation: session.generation,
      error: {
        code: 'UNSUPPORTED_AUDIO',
        message: '音频解码失败或格式不受支持',
        recoverable: true,
      },
    })
  }

  private handleAudioPause(): void {
    const session = this.activeSession
    if (!this.audio || !session || session.stoppedByUs || this.disposed) return
    if (this.audio.ended || session.pausedByUs || session.awaitingUserGesture) return
    // External pause (lock screen / OS interruption / headphone unplug)
    this.emit('stateChange', {
      generation: session.generation,
      state: 'paused',
      external: true,
    })
  }

  private handleAudioWaiting(): void {
    const session = this.activeSession
    if (!session || session.stoppedByUs || this.disposed) return
    this.emit('stateChange', {
      generation: session.generation,
      state: 'buffering',
    })
  }

  private handleAudioPlaying(): void {
    const session = this.activeSession
    if (!session || session.stoppedByUs || this.disposed) return
    session.pausedByUs = false
    session.awaitingUserGesture = false
    this.emit('stateChange', {
      generation: session.generation,
      state: 'playing',
    })
  }
}
