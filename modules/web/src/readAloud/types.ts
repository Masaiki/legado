import type { TtsClientErrorCode } from '@/api/tts'

export type ReadAloudEngineId = 'edge' | 'system' | 'http'

export interface ReadAloudPanelPreferences {
  expanded: boolean
  position?: 'bottom' | 'floating'
}

export interface ReadAloudSettings {
  version: 1
  engine: ReadAloudEngineId
  edgeVoiceId: string
  systemVoiceURI: string
  systemLang: string
  httpSourceId: string
  rate: number
  follow: boolean
  autoNext: boolean
  panel: ReadAloudPanelPreferences
}

export interface OffsetMapParagraph {
  /** Web paragraph index (`content.split(/\n+/)`, including image paragraphs). */
  index: number
  /** Native plain text for this Web paragraph (image = 1 placeholder char, <br> = \n, "" if absent). */
  text: string
  /** Native inclusive start offset (UTF-16, 0-based). */
  nativeStart: number
  /** Native exclusive end offset (UTF-16). */
  nativeEnd: number
  /** True iff char k inside text maps 1:1 to nativeStart + k. */
  exact: boolean
}

export interface BookContentOffsetMap {
  offsetVersion: 1
  content: string
  displayTitle: string
  bodyOffset: number
  revision: string
  exact: boolean
  paragraphs: OffsetMapParagraph[]
}

export interface ParagraphGeometry {
  paragraphIndex: number
  rawText: string
  /** Length in native coordinates (when approximate, each <img> counts as 1 char). */
  rawLength: number
  /** Native inclusive start offset. */
  nativeStart: number
  /** Native exclusive end offset. */
  nativeEnd: number
  /** Alias matching nativeStart for downstream consumers. */
  startOffset: number
  /** Alias matching nativeEnd for downstream consumers. */
  endOffsetExclusive: number
  /** Whether intra-paragraph offsets (nativeStart + k) are exact. */
  exact: boolean
  /** Whether this paragraph produced at least one spoken segment. */
  speakable: boolean
}

export interface Segment {
  bookKey: string
  chapterIndex: number
  contentRevision: string
  paragraphIndex: number
  subIndex: number
  subCount: number
  startOffset: number
  endOffsetExclusive: number
  /** Whether startOffset/endOffsetExclusive represent exact character coordinates. */
  exact: boolean
  spokenText: string
  segmentId: string
}

export interface ChapterPlan {
  bookKey: string
  chapterIndex: number
  contentRevision: string
  /** 'offsetMap' uses server getBookContent?offsetMap=v1; 'approximate' is legacy fallback. */
  mode: 'offsetMap' | 'approximate'
  approximate: boolean
  exact: boolean
  bodyOffset: number
  /** End boundary of the chapter in native coordinates. */
  chapterEndOffset: number
  paragraphs: ParagraphGeometry[]
  segments: Segment[]
}

export type ReadAloudErrorCode =
  | TtsClientErrorCode
  | 'AUTOPLAY_BLOCKED'
  | 'ENGINE_UNAVAILABLE'
  | 'NO_VOICE_SELECTED'
  | 'NO_HTTP_SOURCE'
  | 'CHAPTER_LOAD_FAILED'
  | 'EMPTY_BOOK'
  | 'MEDIA_ERROR'
  | 'SYNTHESIS_FAILED'

export interface ReadAloudError {
  code: ReadAloudErrorCode
  message: string
  recoverable: boolean
  retryAfterMs?: number
  failedChapterIndex?: number
  cause?: unknown
}

export interface EngineCapabilities {
  available: boolean
  reason?: string
  requiresUserGesture?: boolean
  supportsRate: boolean
}

export interface EngineSpeakOptions {
  engine: ReadAloudEngineId
  rate: number
  edgeVoiceId?: string
  systemVoiceURI?: string
  systemLang?: string
  httpSourceId?: string
  clientId?: string
}

export interface EngineEndedEvent {
  segmentId: string
  generation: number
}

export interface EngineErrorEvent {
  segmentId?: string
  generation: number
  error: ReadAloudError
}

export interface EngineNeedsUserActionEvent {
  segmentId: string
  generation: number
  reason: 'autoplay_blocked'
}

export interface EngineStateChangeEvent {
  generation: number
  state: 'buffering' | 'playing' | 'paused'
  external?: boolean
}

export interface EngineEventMap {
  ended: EngineEndedEvent
  error: EngineErrorEvent
  needsUserAction: EngineNeedsUserActionEvent
  stateChange: EngineStateChangeEvent
}

export type EngineEventName = keyof EngineEventMap

export interface ReadAloudEngine {
  readonly id: string
  getCapabilities(): EngineCapabilities | Promise<EngineCapabilities>
  prepare(
    segment: Segment,
    options: EngineSpeakOptions,
    generation: number,
    signal?: AbortSignal,
  ): Promise<void>
  play(
    segment: Segment,
    options: EngineSpeakOptions,
    generation: number,
    signal?: AbortSignal,
  ): Promise<void>
  pause(): void
  resume(): Promise<void> | void
  stop(): void
  dispose(): void
  on<K extends EngineEventName>(event: K, listener: (payload: EngineEventMap[K]) => void): () => void
}

export type PlaybackStatus =
  | 'idle'
  | 'preparing'
  | 'playing'
  | 'paused'
  | 'buffering'
  | 'ended'
  | 'error'

export type PauseReason = 'user' | 'autoplay' | 'interrupted'

export interface ReadAloudCursor {
  bookKey: string
  chapterIndex: number
  contentRevision: string
  durChapterPos: number
  paragraphIndex: number
  segmentIndex: number
  segmentId: string | null
  exact: boolean
  approximate: boolean
}

export interface ReadAloudHighlightEvent {
  bookKey: string
  chapterIndex: number
  contentRevision: string
  paragraphIndex: number
  segmentId: string
  startOffset: number
  endOffsetExclusive: number
  exact: boolean
}

export interface ReadAloudProgressEvent {
  bookKey: string
  chapterIndex: number
  durChapterPos: number
  eventTime: number
  reason: 'segment_completed' | 'chapter_completed' | 'paused' | 'stopped' | 'seek'
  exact: boolean
  approximate: boolean
}

export type LoadedChapterInput =
  | {
      bookKey: string
      chapterIndex: number
      offsetMap: BookContentOffsetMap
      contentRevision?: string
      title?: string
    }
  | {
      bookKey: string
      chapterIndex: number
      contentRevision: string
      paragraphs: string[]
      bodyOffset?: number
      title?: string
    }

export type ChapterLoader = (
  chapterIndex: number,
  signal: AbortSignal,
) => Promise<LoadedChapterInput | null>

export interface ControllerSnapshot {
  status: PlaybackStatus
  generation: number
  pauseReason: PauseReason | null
  needsUserAction: boolean
  cursor: ReadAloudCursor | null
  highlight: ReadAloudHighlightEvent | null
  error: ReadAloudError | null
  settings: ReadAloudSettings
}
