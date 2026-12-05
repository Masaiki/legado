import { normalizeReadAloudRate } from '../settings'
import type {
  EngineCapabilities,
  EngineEventMap,
  EngineEventName,
  EngineSpeakOptions,
  ReadAloudEngine,
  ReadAloudError,
  Segment,
} from '../types'

export interface SystemVoiceInfo {
  voiceURI: string
  name: string
  lang: string
  default: boolean
  localService: boolean
}

export interface SpeechSynthesisLike {
  readonly speaking: boolean
  readonly pending: boolean
  readonly paused: boolean
  getVoices(): SpeechSynthesisVoice[]
  speak(utterance: SpeechSynthesisUtterance): void
  cancel(): void
  pause(): void
  resume(): void
  addEventListener?(type: string, listener: EventListenerOrEventListenerObject): void
  removeEventListener?(type: string, listener: EventListenerOrEventListenerObject): void
  onvoiceschanged?: ((this: SpeechSynthesis, ev: Event) => unknown) | null
}

export type UtteranceFactory = (text: string) => SpeechSynthesisUtterance

export interface SystemTtsEngineOptions {
  speechSynthesis?: SpeechSynthesisLike | null
  utteranceFactory?: UtteranceFactory
  /**
   * Interval (ms) for Chromium's ~15s long-utterance stall workaround.
   * Set to 0 to disable. Default: 10000 on Chromium desktop, 0 otherwise.
   */
  keepAliveIntervalMs?: number
  /**
   * Delay (ms) after cancel() before calling speak() when interrupting an active utterance
   * (avoids Chromium dropping the new utterance). Default 15ms when active, 0ms when idle.
   */
  cancelDelayMs?: number
  /** Timeout (ms) waiting for async voiceschanged event. Default 1500ms. */
  voicesTimeoutMs?: number
}

type ListenerMap = {
  [K in EngineEventName]: Set<(payload: EngineEventMap[K]) => void>
}

interface ActiveUtteranceState {
  playToken: number
  generation: number
  segment: Segment
  options: EngineSpeakOptions
  utterance: SpeechSynthesisUtterance
  paused: boolean
  cancelledByUs: boolean
}

function detectChromiumDesktop(): boolean {
  if (typeof navigator === 'undefined') return false
  const ua = navigator.userAgent || ''
  return /(Chrome|Chromium|Edg)\//.test(ua) && !/Android/i.test(ua)
}

function mapSystemSpeechError(errorCode: string | undefined): ReadAloudError {
  switch (errorCode) {
    case 'not-allowed':
      return {
        code: 'AUTOPLAY_BLOCKED',
        message: '浏览器阻止了语音自动播放，请点击继续',
        recoverable: true,
      }
    case 'network':
      return {
        code: 'NETWORK_ERROR',
        message: '系统语音合成需要网络连接',
        recoverable: true,
      }
    case 'voice-unavailable':
    case 'language-unavailable':
      return {
        code: 'UNAVAILABLE',
        message: '所选系统声线不可用，请重新选择',
        recoverable: true,
      }
    case 'synthesis-unavailable':
    case 'audio-hardware':
      return {
        code: 'ENGINE_UNAVAILABLE',
        message: '当前设备系统语音引擎不可用',
        recoverable: false,
      }
    case 'text-too-long':
      return {
        code: 'INVALID_REQUEST',
        message: '文本片段过长，系统语音无法朗读',
        recoverable: true,
      }
    default:
      return {
        code: 'SYNTHESIS_FAILED',
        message: errorCode ? `系统语音朗读失败 (${errorCode})` : '系统语音朗读失败',
        recoverable: true,
      }
  }
}

export class SystemTtsEngine implements ReadAloudEngine {
  readonly id = 'system'

  private readonly synth: SpeechSynthesisLike | null
  private readonly utteranceFactory: UtteranceFactory | null
  private readonly keepAliveIntervalMs: number
  private readonly cancelDelayMs: number
  private readonly voicesTimeoutMs: number

  private readonly listeners: ListenerMap = {
    ended: new Set(),
    error: new Set(),
    needsUserAction: new Set(),
    stateChange: new Set(),
  }

  private playTokenCounter = 0
  private activeState: ActiveUtteranceState | null = null
  private keepAliveTimer: ReturnType<typeof setInterval> | null = null
  private pendingSpeakTimer: ReturnType<typeof setTimeout> | null = null
  private voicesListeners = new Set<(voices: SystemVoiceInfo[]) => void>()
  private synthVoicesHandler: (() => void) | null = null
  private disposed = false

  constructor(options: SystemTtsEngineOptions = {}) {
    if (options.speechSynthesis !== undefined) {
      this.synth = options.speechSynthesis
    } else if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      this.synth = window.speechSynthesis
    } else {
      this.synth = null
    }

    if (options.utteranceFactory) {
      this.utteranceFactory = options.utteranceFactory
    } else if (typeof SpeechSynthesisUtterance !== 'undefined') {
      this.utteranceFactory = (text) => new SpeechSynthesisUtterance(text)
    } else {
      this.utteranceFactory = null
    }

    this.keepAliveIntervalMs =
      options.keepAliveIntervalMs ?? (detectChromiumDesktop() ? 10_000 : 0)
    this.cancelDelayMs = options.cancelDelayMs ?? 15
    this.voicesTimeoutMs = options.voicesTimeoutMs ?? 1500
  }

  getCapabilities(): EngineCapabilities {
    if (!this.synth || !this.utteranceFactory) {
      return {
        available: false,
        reason: '当前浏览器不支持 SpeechSynthesis 系统语音',
        supportsRate: true,
      }
    }
    return {
      available: true,
      supportsRate: true,
    }
  }

  async getVoices(): Promise<SystemVoiceInfo[]> {
    if (!this.synth) return []
    const immediate = this.readMappedVoices()
    if (immediate.length > 0) {
      return immediate
    }

    // Chrome populates voices asynchronously via voiceschanged
    return new Promise<SystemVoiceInfo[]>((resolve) => {
      if (!this.synth || this.disposed) {
        resolve([])
        return
      }
      let settled = false
      let timer: ReturnType<typeof setTimeout> | null = null

      const finish = () => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        this.synth?.removeEventListener?.('voiceschanged', onChanged)
        resolve(this.readMappedVoices())
      }

      const onChanged = () => {
        if (this.readMappedVoices().length > 0) {
          finish()
        }
      }

      this.synth.addEventListener?.('voiceschanged', onChanged)
      timer = setTimeout(finish, this.voicesTimeoutMs)
    })
  }

  onVoicesChanged(listener: (voices: SystemVoiceInfo[]) => void): () => void {
    this.voicesListeners.add(listener)
    this.ensureSynthVoicesListener()
    return () => {
      this.voicesListeners.delete(listener)
    }
  }

  async prepare(): Promise<void> {
    // System TTS does not fetch remote audio; prime voices if API is present.
    if (this.synth) {
      this.synth.getVoices()
    }
  }

  async play(
    segment: Segment,
    options: EngineSpeakOptions,
    generation: number,
    signal?: AbortSignal,
  ): Promise<void> {
    if (this.disposed || signal?.aborted) return

    if (!this.synth || !this.utteranceFactory) {
      this.emit('error', {
        segmentId: segment.segmentId,
        generation,
        error: {
          code: 'ENGINE_UNAVAILABLE',
          message: '当前浏览器不支持 SpeechSynthesis 系统语音',
          recoverable: false,
        },
      })
      return
    }

    const wasActive = Boolean(this.activeState || this.synth.speaking || this.synth.pending)
    this.cancelCurrentUtterance()

    const playToken = ++this.playTokenCounter
    const state = this.createUtteranceState(playToken, generation, segment, options)
    this.activeState = state

    const startSpeak = () => {
      if (this.disposed || signal?.aborted) return
      if (this.activeState !== state || state.cancelledByUs) return
      try {
        this.synth!.speak(state.utterance)
        this.startKeepAlive(state)
        this.emit('stateChange', { generation, state: 'playing' })
      } catch (err) {
        if (this.activeState === state) {
          this.activeState = null
        }
        this.emit('error', {
          segmentId: segment.segmentId,
          generation,
          error: {
            code: 'SYNTHESIS_FAILED',
            message: '系统语音启动失败',
            recoverable: true,
            cause: err,
          },
        })
      }
    }

    if (wasActive && this.cancelDelayMs > 0) {
      await new Promise<void>((resolve) => {
        this.pendingSpeakTimer = setTimeout(() => {
          this.pendingSpeakTimer = null
          resolve()
        }, this.cancelDelayMs)
      })
    }

    startSpeak()
  }

  pause(): void {
    if (!this.synth || !this.activeState || this.activeState.paused) return
    this.activeState.paused = true
    this.stopKeepAlive()
    try {
      this.synth.pause()
    } catch {
      // Ignore platform-specific pause quirks
    }
  }

  resume(): void {
    if (!this.synth || !this.activeState || !this.activeState.paused || this.disposed) return
    const state = this.activeState
    state.paused = false

    if (this.synth.paused) {
      try {
        this.synth.resume()
        this.startKeepAlive(state)
        return
      } catch {
        // Fall through to re-speak segment start
      }
    }

    if (!this.synth.speaking && !this.synth.pending) {
      // Some browsers silently drop paused utterances after a timeout: re-speak current segment
      const replacement = this.createUtteranceState(
        ++this.playTokenCounter,
        state.generation,
        state.segment,
        state.options,
      )
      state.cancelledByUs = true
      this.activeState = replacement
      this.synth.speak(replacement.utterance)
      this.startKeepAlive(replacement)
    } else {
      this.startKeepAlive(state)
    }
  }

  stop(): void {
    this.cancelCurrentUtterance()
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.stop()
    if (this.synth && this.synthVoicesHandler) {
      this.synth.removeEventListener?.('voiceschanged', this.synthVoicesHandler)
      this.synthVoicesHandler = null
    }
    this.voicesListeners.clear()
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

  private readMappedVoices(): SystemVoiceInfo[] {
    if (!this.synth) return []
    return this.synth.getVoices().map((v) => ({
      voiceURI: v.voiceURI,
      name: v.name,
      lang: v.lang,
      default: v.default,
      localService: v.localService,
    }))
  }

  private ensureSynthVoicesListener(): void {
    if (!this.synth || this.synthVoicesHandler) return
    this.synthVoicesHandler = () => {
      const voices = this.readMappedVoices()
      for (const listener of Array.from(this.voicesListeners)) {
        listener(voices)
      }
    }
    this.synth.addEventListener?.('voiceschanged', this.synthVoicesHandler)
  }

  private createUtteranceState(
    playToken: number,
    generation: number,
    segment: Segment,
    options: EngineSpeakOptions,
  ): ActiveUtteranceState {
    const utterance = this.utteranceFactory!(segment.spokenText)
    utterance.rate = normalizeReadAloudRate(options.rate)

    if (this.synth) {
      const voices = this.synth.getVoices()
      const matchedByUri = options.systemVoiceURI
        ? voices.find((v) => v.voiceURI === options.systemVoiceURI)
        : undefined
      const matchedByLang =
        !matchedByUri && options.systemLang
          ? voices.find((v) =>
              v.lang.toLowerCase().startsWith(options.systemLang!.toLowerCase()),
            )
          : undefined
      const selectedVoice = matchedByUri ?? matchedByLang
      if (selectedVoice) {
        utterance.voice = selectedVoice
        utterance.lang = selectedVoice.lang
      } else if (options.systemLang) {
        utterance.lang = options.systemLang
      }
    } else if (options.systemLang) {
      utterance.lang = options.systemLang
    }

    const state: ActiveUtteranceState = {
      playToken,
      generation,
      segment,
      options,
      utterance,
      paused: false,
      cancelledByUs: false,
    }

    // Do NOT attach onboundary for P0 progress: only genuine onend advances segments.
    utterance.onend = () => {
      if (this.disposed || state.cancelledByUs) return
      if (this.activeState?.playToken !== playToken) return
      this.stopKeepAlive()
      this.activeState = null
      this.emit('ended', {
        segmentId: segment.segmentId,
        generation,
      })
    }

    utterance.onerror = (ev) => {
      if (this.disposed || state.cancelledByUs) return
      if (this.activeState?.playToken !== playToken) return
      const errCode = (ev as { error?: string } | undefined)?.error
      if (errCode === 'canceled' || errCode === 'interrupted') {
        return
      }
      this.stopKeepAlive()
      this.activeState = null
      if (errCode === 'not-allowed') {
        this.emit('needsUserAction', {
          segmentId: segment.segmentId,
          generation,
          reason: 'autoplay_blocked',
        })
        return
      }
      this.emit('error', {
        segmentId: segment.segmentId,
        generation,
        error: mapSystemSpeechError(errCode),
      })
    }

    return state
  }

  private cancelCurrentUtterance(): void {
    if (this.pendingSpeakTimer) {
      clearTimeout(this.pendingSpeakTimer)
      this.pendingSpeakTimer = null
    }
    this.stopKeepAlive()
    if (this.activeState) {
      this.activeState.cancelledByUs = true
      this.activeState = null
    }
    if (this.synth) {
      try {
        this.synth.cancel()
      } catch {
        // Ignore cancel errors in restricted environments
      }
    }
  }

  private startKeepAlive(state: ActiveUtteranceState): void {
    this.stopKeepAlive()
    if (this.keepAliveIntervalMs <= 0 || !this.synth) return
    this.keepAliveTimer = setInterval(() => {
      if (
        this.disposed ||
        this.activeState !== state ||
        state.paused ||
        state.cancelledByUs ||
        !this.synth
      ) {
        this.stopKeepAlive()
        return
      }
      if (this.synth.speaking && !this.synth.paused) {
        try {
          this.synth.pause()
          this.synth.resume()
        } catch {
          // Ignore keepalive failure
        }
      }
    }, this.keepAliveIntervalMs)
  }

  private stopKeepAlive(): void {
    if (this.keepAliveTimer) {
      clearInterval(this.keepAliveTimer)
      this.keepAliveTimer = null
    }
  }
}
