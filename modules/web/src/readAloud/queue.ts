import {
  synthesizeTts,
  TtsApiError,
  type SynthesizeTtsRequest,
  type SynthesizeTtsResult,
} from '@/api/tts'
import { normalizeReadAloudRate } from './settings'
import type { Segment } from './types'

export type SynthEngineTarget =
  | {
      engine: 'edge'
      voiceId: string
      rate: number
      sourceVersion?: string
      clientId?: string
    }
  | {
      engine: 'http'
      sourceId: string
      rate: number
      sourceVersion?: string
      clientId?: string
    }

export interface ObjectUrlFactory {
  createObjectURL(blob: Blob): string
  revokeObjectURL(url: string): void
}

export type TtsSynthesizerFn = (
  request: SynthesizeTtsRequest,
  signal: AbortSignal,
) => Promise<SynthesizeTtsResult>

export interface AudioPrefetchQueueOptions {
  /** Number of upcoming segments to prefetch (clamped to 1..3). Default 2. */
  prefetchCount?: number
  /** Max concurrent synthesis requests per session. Default 2. */
  maxConcurrency?: number
  /** Max LRU cache size in bytes. Default 12 MiB. */
  maxBytes?: number
  /** Max LRU cache entries. Default 20. */
  maxEntries?: number
  synthesizer?: TtsSynthesizerFn
  urlFactory?: ObjectUrlFactory
}

export interface AcquiredAudio {
  cacheKey: string
  mimeType: string
  byteLength: number
  objectUrl: string
  fromCache: boolean
  release: () => void
}

export interface AudioQueueStats {
  entryCount: number
  totalBytes: number
  activeCount: number
  pendingCount: number
  activeObjectUrls: number
}

interface CacheEntry {
  key: string
  data: ArrayBuffer
  mimeType: string
  byteLength: number
  objectUrl: string | null
  pinCount: number
  evicted: boolean
}

interface PendingTask {
  key: string
  request: SynthesizeTtsRequest
  generation: number
  priority: number
  abortController: AbortController
  promise: Promise<SynthesizeTtsResult>
  resolve: (result: SynthesizeTtsResult) => void
  reject: (error: unknown) => void
  settled: boolean
}

const DEFAULT_PREFETCH_COUNT = 2
const DEFAULT_MAX_CONCURRENCY = 2
const DEFAULT_MAX_BYTES = 12 * 1024 * 1024
const DEFAULT_MAX_ENTRIES = 20

export function normalizeSpokenTextForCache(text: string): string {
  return text.trim().replace(/\s+/g, ' ')
}

/**
 * Deterministic synchronous 64-bit hash (dual FNV-1a) for cache key construction.
 * Avoids logging or embedding raw book text inside keys.
 */
export function hashNormalizedText(normalizedText: string): string {
  let h1 = 0x811c9dc5
  let h2 = 0x811c9dc5 ^ 0x9e3779b9
  for (let i = 0; i < normalizedText.length; i++) {
    const code = normalizedText.charCodeAt(i)
    h1 ^= code & 0xff
    h1 = Math.imul(h1, 0x01000193)
    h1 ^= (code >>> 8) & 0xff
    h1 = Math.imul(h1, 0x01000193)

    h2 ^= (code >>> 8) & 0xff
    h2 = Math.imul(h2, 0x01000193)
    h2 ^= code & 0xff
    h2 = Math.imul(h2, 0x01000193)
  }
  return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0')
}

export function buildAudioCacheKey(target: SynthEngineTarget, spokenText: string): string {
  const voiceOrSource = target.engine === 'edge' ? target.voiceId : target.sourceId
  const rate = normalizeReadAloudRate(target.rate)
  const sourceVersion = target.sourceVersion ?? ''
  const normalized = normalizeSpokenTextForCache(spokenText)
  const hash = hashNormalizedText(normalized)
  return `${target.engine}:${encodeURIComponent(voiceOrSource)}:${encodeURIComponent(sourceVersion)}:${rate.toFixed(1)}:${normalized.length}:${hash}`
}

function toSynthesizeRequest(target: SynthEngineTarget, spokenText: string): SynthesizeTtsRequest {
  const rate = normalizeReadAloudRate(target.rate)
  if (target.engine === 'edge') {
    return {
      engine: 'edge',
      voiceId: target.voiceId,
      rate,
      text: spokenText,
      ...(target.clientId ? { clientId: target.clientId } : {}),
    }
  }
  return {
    engine: 'http',
    sourceId: target.sourceId,
    rate,
    text: spokenText,
    ...(target.clientId ? { clientId: target.clientId } : {}),
  }
}

const defaultUrlFactory: ObjectUrlFactory = {
  createObjectURL(blob: Blob): string {
    return URL.createObjectURL(blob)
  },
  revokeObjectURL(url: string): void {
    URL.revokeObjectURL(url)
  },
}

export class AudioPrefetchQueue {
  readonly prefetchCount: number
  readonly maxConcurrency: number
  readonly maxBytes: number
  readonly maxEntries: number

  private readonly synthesizer: TtsSynthesizerFn
  private readonly urlFactory: ObjectUrlFactory

  private readonly cache = new Map<string, CacheEntry>()
  private totalBytes = 0
  private activeObjectUrls = 0

  private readonly inFlight = new Map<string, PendingTask>()
  private readonly pending: PendingTask[] = []
  private readonly active = new Set<PendingTask>()
  private disposed = false

  constructor(options: AudioPrefetchQueueOptions = {}) {
    this.prefetchCount = Math.min(
      3,
      Math.max(1, Math.floor(options.prefetchCount ?? DEFAULT_PREFETCH_COUNT)),
    )
    this.maxConcurrency = Math.max(
      1,
      Math.floor(options.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY),
    )
    this.maxBytes = Math.max(1, Math.floor(options.maxBytes ?? DEFAULT_MAX_BYTES))
    this.maxEntries = Math.max(1, Math.floor(options.maxEntries ?? DEFAULT_MAX_ENTRIES))
    this.synthesizer =
      options.synthesizer ?? ((req, signal) => synthesizeTts(req, { signal }))
    this.urlFactory = options.urlFactory ?? defaultUrlFactory
  }

  getStats(): AudioQueueStats {
    return {
      entryCount: this.cache.size,
      totalBytes: this.totalBytes,
      activeCount: this.active.size,
      pendingCount: this.pending.length,
      activeObjectUrls: this.activeObjectUrls,
    }
  }

  hasCached(target: SynthEngineTarget, spokenText: string): boolean {
    return this.cache.has(buildAudioCacheKey(target, spokenText))
  }

  /**
   * Acquires synthesized audio for immediate playback (cache hit or high-priority fetch).
   * Caller MUST invoke `release()` once the audio is no longer attached to the player.
   */
  async acquire(
    segment: Segment,
    target: SynthEngineTarget,
    generation: number,
    signal?: AbortSignal,
  ): Promise<AcquiredAudio> {
    if (this.disposed) {
      throw new TtsApiError('ABORTED', '音频队列已销毁')
    }
    if (signal?.aborted) {
      throw new TtsApiError('ABORTED', '请求已取消')
    }

    const key = buildAudioCacheKey(target, segment.spokenText)
    const cached = this.touchCacheEntry(key)
    if (cached) {
      return this.pinEntry(cached, true)
    }

    const result = await this.enqueueSynthesis(
      key,
      toSynthesizeRequest(target, segment.spokenText),
      generation,
      /* priority */ 0,
      signal,
    )

    if (this.disposed || signal?.aborted) {
      throw new TtsApiError('ABORTED', '请求已取消')
    }

    const entry = this.insertCacheEntry(key, result)
    return this.pinEntry(entry, false)
  }

  /**
   * Schedules bounded lookahead prefetching for up to `prefetchCount` upcoming segments.
   * Returned audio stays in the LRU cache and never triggers playback by itself.
   */
  prefetch(
    segments: readonly Segment[],
    target: SynthEngineTarget,
    generation: number,
  ): void {
    if (this.disposed) return
    const limit = Math.min(this.prefetchCount, segments.length)
    for (let i = 0; i < limit; i++) {
      const seg = segments[i]
      const key = buildAudioCacheKey(target, seg.spokenText)
      if (this.cache.has(key) || this.inFlight.has(key)) {
        continue
      }
      this.enqueueSynthesis(
        key,
        toSynthesizeRequest(target, seg.spokenText),
        generation,
        /* priority */ 1 + i,
      )
        .then((res) => {
          if (!this.disposed) {
            this.insertCacheEntry(key, res)
          }
        })
        .catch(() => {
          // Prefetch errors are silently ignored; acquire() will surface real playback errors.
        })
    }
  }

  /**
   * Aborts all in-flight and queued tasks whose generation !== `activeGeneration`
   * (or all tasks when omitted).
   */
  cancelPending(activeGeneration?: number): void {
    for (let i = this.pending.length - 1; i >= 0; i--) {
      const task = this.pending[i]
      if (activeGeneration === undefined || task.generation !== activeGeneration) {
        this.pending.splice(i, 1)
        this.abortTask(task)
      }
    }
    for (const task of Array.from(this.active)) {
      if (activeGeneration === undefined || task.generation !== activeGeneration) {
        this.abortTask(task)
      }
    }
  }

  /**
   * Cancels all pending/in-flight syntheses, clears the LRU cache, and revokes all
   * unpinned Object URLs (pinned ones revoke on release()).
   */
  clear(): void {
    this.cancelPending()
    for (const entry of this.cache.values()) {
      entry.evicted = true
      if (entry.pinCount === 0) {
        this.revokeEntryUrl(entry)
      }
    }
    this.cache.clear()
    this.totalBytes = 0
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.clear()
  }

  private enqueueSynthesis(
    key: string,
    request: SynthesizeTtsRequest,
    generation: number,
    priority: number,
    externalSignal?: AbortSignal,
  ): Promise<SynthesizeTtsResult> {
    const existing = this.inFlight.get(key)
    if (existing && !existing.abortController.signal.aborted) {
      // Promote priority if an explicit acquire joins an active prefetch
      if (priority < existing.priority) {
        existing.priority = priority
        this.sortPending()
      }
      return this.wrapWithAbortSignal(existing, externalSignal)
    }

    const abortController = new AbortController()
    let taskResolve!: (r: SynthesizeTtsResult) => void
    let taskReject!: (e: unknown) => void
    const promise = new Promise<SynthesizeTtsResult>((resolve, reject) => {
      taskResolve = resolve
      taskReject = reject
    })

    const task: PendingTask = {
      key,
      request,
      generation,
      priority,
      abortController,
      promise,
      resolve: taskResolve,
      reject: taskReject,
      settled: false,
    }
    this.inFlight.set(key, task)
    this.pending.push(task)
    this.sortPending()
    this.pumpQueue()

    return this.wrapWithAbortSignal(task, externalSignal)
  }

  private wrapWithAbortSignal(
    task: PendingTask,
    externalSignal?: AbortSignal,
  ): Promise<SynthesizeTtsResult> {
    if (!externalSignal) {
      return task.promise
    }
    return new Promise<SynthesizeTtsResult>((resolve, reject) => {
      if (externalSignal.aborted) {
        reject(new TtsApiError('ABORTED', '请求已取消'))
        return
      }
      const onAbort = () => {
        if (task.priority === 0) {
          this.abortTask(task)
        }
        reject(new TtsApiError('ABORTED', '请求已取消'))
      }
      externalSignal.addEventListener('abort', onAbort, { once: true })
      task.promise.then(
        (res) => {
          externalSignal.removeEventListener('abort', onAbort)
          resolve(res)
        },
        (err) => {
          externalSignal.removeEventListener('abort', onAbort)
          reject(err)
        },
      )
    })
  }

  private sortPending(): void {
    this.pending.sort((a, b) => a.priority - b.priority)
  }

  private pumpQueue(): void {
    // 预取最多占 maxConcurrency-1 个槽位，给当前段的 acquire 留一个：正在执行的预取不会被抢占，
    // 否则冷缓存首播时当前段要排在已占满并发的预取之后
    const prefetchLimit = this.maxConcurrency > 1 ? this.maxConcurrency - 1 : this.maxConcurrency
    while (this.active.size < this.maxConcurrency && this.pending.length > 0 && !this.disposed) {
      const head = this.pending[0]
      if (head.priority > 0 && !head.settled && !head.abortController.signal.aborted) {
        let activePrefetches = 0
        for (const t of this.active) if (t.priority > 0) activePrefetches++
        if (activePrefetches >= prefetchLimit) break
      }
      const task = this.pending.shift()!
      if (task.settled || task.abortController.signal.aborted) {
        if (this.inFlight.get(task.key) === task) {
          this.inFlight.delete(task.key)
        }
        continue
      }
      this.active.add(task)
      this.runTask(task)
    }
  }

  private runTask(task: PendingTask): void {
    let synthPromise: Promise<SynthesizeTtsResult>
    try {
      synthPromise = this.synthesizer(task.request, task.abortController.signal)
    } catch (syncErr) {
      synthPromise = Promise.reject(syncErr)
    }

    synthPromise.then(
      (result) => {
        this.finishTask(task)
        if (!task.settled) {
          task.settled = true
          task.resolve(result)
        }
        this.pumpQueue()
      },
      (err) => {
        this.finishTask(task)
        if (!task.settled) {
          task.settled = true
          task.reject(err)
        }
        this.pumpQueue()
      },
    )
  }

  private finishTask(task: PendingTask): void {
    this.active.delete(task)
    if (this.inFlight.get(task.key) === task) {
      this.inFlight.delete(task.key)
    }
  }

  private abortTask(task: PendingTask): void {
    if (this.inFlight.get(task.key) === task) {
      this.inFlight.delete(task.key)
    }
    this.active.delete(task)
    if (!task.abortController.signal.aborted) {
      task.abortController.abort()
    }
    if (!task.settled) {
      task.settled = true
      task.reject(new TtsApiError('ABORTED', '请求已取消'))
    }
  }

  private touchCacheEntry(key: string): CacheEntry | undefined {
    const entry = this.cache.get(key)
    if (!entry) return undefined
    // Promote to MRU
    this.cache.delete(key)
    this.cache.set(key, entry)
    return entry
  }

  private insertCacheEntry(key: string, result: SynthesizeTtsResult): CacheEntry {
    const existing = this.cache.get(key)
    if (existing) {
      return this.touchCacheEntry(key)!
    }

    const byteLength = result.data.byteLength
    // Oversized single item bypasses persistent LRU and is cleaned up on release
    if (byteLength > this.maxBytes) {
      return {
        key,
        data: result.data,
        mimeType: result.mimeType,
        byteLength,
        objectUrl: null,
        pinCount: 0,
        evicted: true,
      }
    }

    const entry: CacheEntry = {
      key,
      data: result.data,
      mimeType: result.mimeType,
      byteLength,
      objectUrl: null,
      pinCount: 0,
      evicted: false,
    }

    this.cache.set(key, entry)
    this.totalBytes += byteLength
    this.evictIfNeeded(key)
    return entry
  }

  private evictIfNeeded(protectedKey?: string): void {
    while (this.cache.size > this.maxEntries || this.totalBytes > this.maxBytes) {
      let victimKey: string | null = null
      for (const candidateKey of this.cache.keys()) {
        if (candidateKey !== protectedKey) {
          victimKey = candidateKey
          break
        }
      }
      if (!victimKey) break

      const victim = this.cache.get(victimKey)!
      this.cache.delete(victimKey)
      this.totalBytes = Math.max(0, this.totalBytes - victim.byteLength)
      victim.evicted = true
      if (victim.pinCount === 0) {
        this.revokeEntryUrl(victim)
      }
    }
  }

  private pinEntry(entry: CacheEntry, fromCache: boolean): AcquiredAudio {
    if (!entry.objectUrl) {
      const blob = new Blob([entry.data], { type: entry.mimeType || 'audio/mpeg' })
      entry.objectUrl = this.urlFactory.createObjectURL(blob)
      this.activeObjectUrls++
    }
    entry.pinCount++
    let released = false

    return {
      cacheKey: entry.key,
      mimeType: entry.mimeType,
      byteLength: entry.byteLength,
      objectUrl: entry.objectUrl,
      fromCache,
      release: () => {
        if (released) return
        released = true
        entry.pinCount = Math.max(0, entry.pinCount - 1)
        if (entry.pinCount === 0 && (entry.evicted || this.disposed)) {
          this.revokeEntryUrl(entry)
        }
      },
    }
  }

  private revokeEntryUrl(entry: CacheEntry): void {
    if (entry.objectUrl) {
      this.urlFactory.revokeObjectURL(entry.objectUrl)
      entry.objectUrl = null
      this.activeObjectUrls = Math.max(0, this.activeObjectUrls - 1)
    }
  }
}
