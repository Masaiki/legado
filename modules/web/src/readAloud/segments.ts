import type {
  BookContentOffsetMap,
  ChapterPlan,
  ParagraphGeometry,
  Segment,
} from './types'

export interface ChunkOptions {
  /** Minimum preferred sub-segment length (UTF-16) before using weaker splits. Default 100. */
  minLength?: number
  /** Target sub-segment length (UTF-16). Default 300. */
  targetLength?: number
  /** Hard upper bound (UTF-16), capped to <= 1000 per server contract. Default 500. */
  maxUtf16Length?: number
}

export interface BuildSegmentsFromOffsetMapInput {
  bookKey: string
  chapterIndex: number
  offsetMap: BookContentOffsetMap
  /** Optional revision override; defaults to offsetMap.revision. */
  contentRevision?: string
  chunkOptions?: ChunkOptions
}

export interface BuildApproximateSegmentsInput {
  bookKey: string
  chapterIndex: number
  contentRevision: string
  /** Web paragraph array (typically rawContent.split(/\n+/)). */
  paragraphs: readonly string[]
  /** Native offset of paragraph 0 char 0 (e.g. displayTitle.length + 1). Default 0. */
  bodyOffset?: number
  chunkOptions?: ChunkOptions
}

export type BuildChapterSegmentsInput =
  | BuildSegmentsFromOffsetMapInput
  | BuildApproximateSegmentsInput

export interface SegmentLocation {
  paragraphIndex: number
  segmentIndex: number
  segment: Segment
}

export interface LocateOffsetOptions {
  /**
   * When true and offset is at/past the last speakable segment, return the last speakable
   * segment instead of null. Default false (returns null at chapter end).
   */
  clampToEnd?: boolean
}

const DEFAULT_MIN_CHUNK = 100
const DEFAULT_TARGET_CHUNK = 300
const DEFAULT_MAX_CHUNK_UTF16 = 500
const SERVER_MAX_TEXT_UTF16 = 1000

/**
 * Matches <img> tags consistently with ChapterContent.vue's imgPattern (supporting
 * Legado's `src='url,{...}'` syntax) plus any generic `<img ...>` fallback.
 */
const IMG_TAG_REGEX =
  /<img[^>]*src=['"]([^'"]*(?:['"][^>]+\})?)['"][^>]*>|<img\b[^>]*>/gi

const HTML_COMMENT_REGEX = /^<!--[\s\S]*?-->/
const BLOCK_OR_BREAK_TAG_REGEX =
  /^<\/?(?:br|p|div|li|tr|td|th|h[1-6]|blockquote|hr)\b[^>]*\/?>/i
const INLINE_HTML_TAG_REGEX = /^<\/?[a-zA-Z][a-zA-Z0-9-]*(?:\s+[^>]*)?\/?>/
const HTML_ENTITY_REGEX = /^&(?:#x([0-9a-fA-F]{1,6})|#([0-9]{1,7})|([a-zA-Z][a-zA-Z0-9]{1,15}));/

const WHITESPACE_CHAR_REGEX = /[\t\n\v\f\r\x85\p{Z}]/u
const WHITESPACE_RUN_REGEX = /[\t\n\v\f\r\x85\p{Z}]+/gu
const IMAGE_PLACEHOLDER_CHAR_REGEX = /[\uFFFC\u25A9]/g
const NOT_READ_ALOUD_REGEX =
  /^(?:(?!\p{Extended_Pictographic})[\t\n\v\f\r\x85\p{Z}\p{C}\p{P}\p{S}])+$/u

const STRONG_BREAK_CHARS = new Set(['\n', '。', '！', '？', '!', '?', '…', '；', ';'])
const CLAUSE_BREAK_CHARS = new Set([
  '，',
  ',',
  '、',
  '：',
  ':',
  '—',
  '–',
  '）',
  ')',
  '」',
  '』',
  '”',
])
const TRAILING_ATTACH_CHARS = new Set([
  '”',
  '’',
  '"',
  "'",
  '」',
  '』',
  '）',
  ')',
  '】',
  ']',
  '》',
  '>',
  '。',
  '！',
  '？',
  '!',
  '?',
  '…',
])

const NAMED_ENTITIES: Record<string, string> = {
  nbsp: '\u00A0',
  ensp: '\u2002',
  emsp: '\u2003',
  thinsp: '\u2009',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  ldquo: '“',
  rdquo: '”',
  lsquo: '‘',
  rsquo: '’',
  mdash: '—',
  ndash: '–',
  hellip: '…',
  middot: '·',
  bull: '•',
  copy: '©',
  reg: '®',
  trade: '™',
  times: '×',
  divide: '÷',
  plusmn: '±',
  deg: '°',
  laquo: '«',
  raquo: '»',
  lsaquo: '‹',
  rsaquo: '›',
  zwj: '\u200D',
  zwnj: '\u200C',
}

interface GraphemeSlice {
  text: string
  start: number
  end: number
}

interface GraphemeSegmenterLike {
  segment(input: string): Iterable<{ segment: string; index: number }>
}

const IntlSegmenterCtor =
  typeof Intl !== 'undefined'
    ? (
        Intl as unknown as {
          Segmenter?: new (
            locale: string | undefined,
            options: { granularity: 'grapheme' },
          ) => GraphemeSegmenterLike
        }
      ).Segmenter
    : undefined

const graphemeSegmenter: GraphemeSegmenterLike | null =
  typeof IntlSegmenterCtor === 'function'
    ? new IntlSegmenterCtor(undefined, { granularity: 'grapheme' })
    : null

function segmentGraphemes(text: string): GraphemeSlice[] {
  if (!text) return []
  if (graphemeSegmenter) {
    const out: GraphemeSlice[] = []
    for (const part of graphemeSegmenter.segment(text)) {
      out.push({
        text: part.segment,
        start: part.index,
        end: part.index + part.segment.length,
      })
    }
    return out
  }
  const out: GraphemeSlice[] = []
  let i = 0
  while (i < text.length) {
    const start = i
    const cp = text.codePointAt(i)!
    i += cp > 0xffff ? 2 : 1
    while (i < text.length) {
      const nextCp = text.codePointAt(i)!
      const nextLen = nextCp > 0xffff ? 2 : 1
      const ch = text.slice(i, i + nextLen)
      if (/^\p{M}$/u.test(ch) || nextCp === 0x200d || (nextCp >= 0xfe00 && nextCp <= 0xfe0f)) {
        i += nextLen
        if (nextCp === 0x200d && i < text.length) {
          const joinedCp = text.codePointAt(i)!
          i += joinedCp > 0xffff ? 2 : 1
        }
      } else {
        break
      }
    }
    out.push({ text: text.slice(start, i), start, end: i })
  }
  return out
}

/**
 * Computes approximate paragraph length matching ChapterContent.vue's calculateWordCount
 * (each <img> tag counts as 1 character). Used only in approximate fallback mode.
 */
export function calculateParagraphLength(rawParagraph: string): number {
  return rawParagraph.replace(IMG_TAG_REGEX, ' ').length
}

/**
 * Convenience helper matching BookChapter.vue's paragraph splitting (`content.split(/\n+/)`).
 */
export function splitWebParagraphs(rawContent: string): string[] {
  return rawContent.split(/\n+/)
}

export function isNotReadAloudText(text: string): boolean {
  if (!text) return true
  return NOT_READ_ALOUD_REGEX.test(text)
}

interface CleanedParagraph {
  spokenText: string
  rawStartMap: number[]
  rawEndMap: number[]
  nativeLength: number
}

function decodeHtmlEntity(match: RegExpExecArray): string | null {
  const [, hex, dec, named] = match
  if (hex) {
    const cp = Number.parseInt(hex, 16)
    if (cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff)) {
      return String.fromCodePoint(cp)
    }
    return null
  }
  if (dec) {
    const cp = Number.parseInt(dec, 10)
    if (cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff)) {
      return String.fromCodePoint(cp)
    }
    return null
  }
  if (named) {
    return NAMED_ENTITIES[named] ?? NAMED_ENTITIES[named.toLowerCase()] ?? null
  }
  return null
}

/**
 * Legacy fallback cleaner for raw Web HTML paragraphs (without offsetMap=v1).
 */
export function cleanParagraphWithMapping(rawParagraph: string): CleanedParagraph {
  const nativeStr = rawParagraph.replace(IMG_TAG_REGEX, ' ')
  const nativeLength = nativeStr.length

  const chars: string[] = []
  const rawStarts: number[] = []
  const rawEnds: number[] = []

  const pushEmitted = (str: string, srcStart: number, srcEnd: number) => {
    for (let j = 0; j < str.length; j++) {
      chars.push(str[j])
      rawStarts.push(srcStart)
      rawEnds.push(srcEnd)
    }
  }

  let i = 0
  while (i < nativeStr.length) {
    const ch = nativeStr[i]
    if (ch === '<') {
      const rest = nativeStr.slice(i)
      const commentMatch = HTML_COMMENT_REGEX.exec(rest)
      if (commentMatch) {
        i += commentMatch[0].length
        continue
      }
      const blockMatch = BLOCK_OR_BREAK_TAG_REGEX.exec(rest)
      if (blockMatch) {
        pushEmitted(' ', i, i + blockMatch[0].length)
        i += blockMatch[0].length
        continue
      }
      const tagMatch = INLINE_HTML_TAG_REGEX.exec(rest)
      if (tagMatch) {
        i += tagMatch[0].length
        continue
      }
    } else if (ch === '&') {
      const rest = nativeStr.slice(i)
      const entityMatch = HTML_ENTITY_REGEX.exec(rest)
      if (entityMatch) {
        const decoded = decodeHtmlEntity(entityMatch)
        if (decoded !== null) {
          pushEmitted(decoded, i, i + entityMatch[0].length)
          i += entityMatch[0].length
          continue
        }
      }
    }

    pushEmitted(ch, i, i + 1)
    i += 1
  }

  const normChars: string[] = []
  const normStarts: number[] = []
  const normEnds: number[] = []

  let inSpace = false
  let spaceStart = 0
  let spaceEnd = 0

  for (let k = 0; k < chars.length; k++) {
    const c = chars[k]
    if (WHITESPACE_CHAR_REGEX.test(c)) {
      if (normChars.length === 0) continue
      if (!inSpace) {
        inSpace = true
        spaceStart = rawStarts[k]
      }
      spaceEnd = rawEnds[k]
    } else {
      if (inSpace) {
        normChars.push(' ')
        normStarts.push(spaceStart)
        normEnds.push(spaceEnd)
        inSpace = false
      }
      normChars.push(c)
      normStarts.push(rawStarts[k])
      normEnds.push(rawEnds[k])
    }
  }

  return {
    spokenText: normChars.join(''),
    rawStartMap: normStarts,
    rawEndMap: normEnds,
    nativeLength,
  }
}

export interface TextSliceRange {
  start: number
  end: number
}

function normalizeChunkOptions(options?: ChunkOptions): Required<ChunkOptions> {
  const maxUtf16 = Math.min(
    SERVER_MAX_TEXT_UTF16,
    Math.max(20, Math.floor(options?.maxUtf16Length ?? DEFAULT_MAX_CHUNK_UTF16)),
  )
  const target = Math.min(
    maxUtf16,
    Math.max(10, Math.floor(options?.targetLength ?? DEFAULT_TARGET_CHUNK)),
  )
  const min = Math.min(
    target,
    Math.max(1, Math.floor(options?.minLength ?? DEFAULT_MIN_CHUNK)),
  )
  return {
    minLength: min,
    targetLength: target,
    maxUtf16Length: maxUtf16,
  }
}

function pickCandidate(
  candidates: number[],
  startOffset: number,
  minEnd: number,
  targetEnd: number,
  maxEnd: number,
): number | null {
  let bestInTarget: number | null = null
  let bestAboveTarget: number | null = null

  for (const pos of candidates) {
    if (pos <= startOffset || pos > maxEnd) continue
    if (pos >= minEnd && pos <= targetEnd) {
      if (bestInTarget === null || pos > bestInTarget) {
        bestInTarget = pos
      }
    } else if (pos > targetEnd) {
      if (bestAboveTarget === null || pos < bestAboveTarget) {
        bestAboveTarget = pos
      }
    }
  }

  return bestInTarget ?? bestAboveTarget
}

function pickFallbackCandidate(
  candidates: number[],
  startOffset: number,
  minEnd: number,
): number | null {
  let best: number | null = null
  for (const pos of candidates) {
    if (pos > startOffset && pos < minEnd) {
      if (best === null || pos > best) {
        best = pos
      }
    }
  }
  return best
}

/**
 * Splits paragraph text along punctuation, newlines, and grapheme boundaries without
 * ever breaking surrogate pairs, combining marks, or ZWJ emoji sequences.
 */
export function splitSpokenText(text: string, options?: ChunkOptions): TextSliceRange[] {
  const { minLength, targetLength, maxUtf16Length } = normalizeChunkOptions(options)
  if (!text) return []

  const graphemes = segmentGraphemes(text)
  if (graphemes.length === 0) return []

  let trimFirstG = 0
  while (trimFirstG < graphemes.length && WHITESPACE_CHAR_REGEX.test(graphemes[trimFirstG].text)) {
    trimFirstG++
  }
  if (trimFirstG >= graphemes.length) return []

  let trimEndPos = text.length
  while (trimEndPos > graphemes[trimFirstG].start && WHITESPACE_CHAR_REGEX.test(text[trimEndPos - 1])) {
    trimEndPos--
  }

  const trimmedLen = trimEndPos - graphemes[trimFirstG].start
  if (trimmedLen <= targetLength) {
    return [{ start: graphemes[trimFirstG].start, end: trimEndPos }]
  }

  const slices: TextSliceRange[] = []
  let gIdx = trimFirstG

  while (gIdx < graphemes.length) {
    while (gIdx < graphemes.length && WHITESPACE_CHAR_REGEX.test(graphemes[gIdx].text)) {
      gIdx++
    }
    if (gIdx >= graphemes.length) break

    const startOffset = graphemes[gIdx].start
    const remaining = trimEndPos - startOffset
    if (remaining <= 0) break
    if (remaining <= targetLength) {
      let endOffset = trimEndPos
      while (endOffset > startOffset && WHITESPACE_CHAR_REGEX.test(text[endOffset - 1])) {
        endOffset--
      }
      if (endOffset > startOffset) {
        slices.push({ start: startOffset, end: endOffset })
      }
      break
    }

    const minEnd = startOffset + minLength
    const targetEnd = startOffset + targetLength
    const maxEnd = startOffset + maxUtf16Length

    const tier1: number[] = []
    const tier2: number[] = []
    const tier3: number[] = []
    let hardTargetCut: number | null = null
    let hardMaxCut: number | null = null

    for (let k = gIdx; k < graphemes.length; k++) {
      const g = graphemes[k]
      if (g.start >= trimEndPos || g.end > maxEnd) break

      const effectiveEnd = Math.min(g.end, trimEndPos)
      hardMaxCut = effectiveEnd
      if (effectiveEnd <= targetEnd) {
        hardTargetCut = effectiveEnd
      }

      if (g.text === '\n') {
        if (g.start > startOffset) {
          tier1.push(g.start)
        }
        continue
      }

      if (WHITESPACE_CHAR_REGEX.test(g.text)) {
        if (g.start > startOffset) {
          tier3.push(g.start)
        }
        continue
      }

      const isStrong = STRONG_BREAK_CHARS.has(g.text)
      const isClause = !isStrong && CLAUSE_BREAK_CHARS.has(g.text)
      if (isStrong || isClause) {
        let attachIdx = k
        while (
          attachIdx + 1 < graphemes.length &&
          graphemes[attachIdx + 1].end <= Math.min(maxEnd, trimEndPos) &&
          TRAILING_ATTACH_CHARS.has(graphemes[attachIdx + 1].text)
        ) {
          attachIdx++
        }
        const cutPos = Math.min(trimEndPos, graphemes[attachIdx].end)
        if (isStrong) {
          tier1.push(cutPos)
        } else {
          tier2.push(cutPos)
        }
      }
    }

    let chosenEnd =
      pickCandidate(tier1, startOffset, minEnd, targetEnd, maxEnd) ??
      pickCandidate(tier2, startOffset, minEnd, targetEnd, maxEnd) ??
      pickCandidate(tier3, startOffset, minEnd, targetEnd, maxEnd) ??
      pickFallbackCandidate(tier1, startOffset, minEnd) ??
      pickFallbackCandidate(tier2, startOffset, minEnd) ??
      pickFallbackCandidate(tier3, startOffset, minEnd) ??
      hardTargetCut ??
      hardMaxCut ??
      graphemes[gIdx].end

    let nextGIdx = gIdx
    while (nextGIdx < graphemes.length && graphemes[nextGIdx].end <= chosenEnd) {
      nextGIdx++
    }
    if (nextGIdx === gIdx) {
      chosenEnd = graphemes[gIdx].end
      nextGIdx = gIdx + 1
    }

    let trimmedEnd = chosenEnd
    while (trimmedEnd > startOffset && WHITESPACE_CHAR_REGEX.test(text[trimmedEnd - 1])) {
      trimmedEnd--
    }
    if (trimmedEnd > startOffset) {
      slices.push({ start: startOffset, end: trimmedEnd })
    }

    gIdx = nextGIdx
  }

  return slices
}

function normalizeNativePlainSliceForSpeech(slice: string): string {
  return slice
    .replace(IMAGE_PLACEHOLDER_CHAR_REGEX, ' ')
    .replace(WHITESPACE_RUN_REGEX, ' ')
    .trim()
}

/**
 * Primary path (contract §2): builds segments and coordinates directly from server
 * `getBookContent?offsetMap=v1` payload.
 * - Reads `paragraphs[].text` directly as plain text (no HTML stripping/decoding).
 * - When `paragraph.exact === true`, sub-segment char offset k maps to `nativeStart + k`.
 * - When `paragraph.exact === false`, all segments of the paragraph clamp to `nativeStart`.
 */
export function buildChapterSegmentsFromOffsetMap(
  input: BuildSegmentsFromOffsetMapInput,
): ChapterPlan {
  const { bookKey, chapterIndex, offsetMap, chunkOptions } = input
  const contentRevision = input.contentRevision ?? offsetMap.revision
  const geometries: ParagraphGeometry[] = []
  const segments: Segment[] = []

  let maxNativeEnd = Math.max(0, Math.floor(offsetMap.bodyOffset))

  for (const para of offsetMap.paragraphs) {
    const rawText = para.text ?? ''
    const nativeStart = Math.max(0, Math.floor(para.nativeStart))
    const nativeEnd = Math.max(nativeStart, Math.floor(para.nativeEnd))
    if (nativeEnd > maxNativeEnd) {
      maxNativeEnd = nativeEnd
    }

    const paraExact =
      Boolean(para.exact) && nativeEnd - nativeStart === rawText.length

    const normalizedFull = normalizeNativePlainSliceForSpeech(rawText)
    if (!normalizedFull || isNotReadAloudText(normalizedFull)) {
      geometries.push({
        paragraphIndex: para.index,
        rawText,
        rawLength: rawText.length,
        nativeStart,
        nativeEnd,
        startOffset: nativeStart,
        endOffsetExclusive: nativeEnd,
        exact: paraExact,
        speakable: false,
      })
      continue
    }

    const rawSlices = splitSpokenText(rawText, chunkOptions)
    const spokenSlices: Array<{ start: number; end: number; spokenText: string }> = []
    for (const slice of rawSlices) {
      const spokenText = normalizeNativePlainSliceForSpeech(
        rawText.slice(slice.start, slice.end),
      )
      if (spokenText && !isNotReadAloudText(spokenText)) {
        spokenSlices.push({ start: slice.start, end: slice.end, spokenText })
      }
    }

    if (spokenSlices.length === 0) {
      geometries.push({
        paragraphIndex: para.index,
        rawText,
        rawLength: rawText.length,
        nativeStart,
        nativeEnd,
        startOffset: nativeStart,
        endOffsetExclusive: nativeEnd,
        exact: paraExact,
        speakable: false,
      })
      continue
    }

    geometries.push({
      paragraphIndex: para.index,
      rawText,
      rawLength: rawText.length,
      nativeStart,
      nativeEnd,
      startOffset: nativeStart,
      endOffsetExclusive: nativeEnd,
      exact: paraExact,
      speakable: true,
    })

    const subCount = spokenSlices.length
    for (let sIdx = 0; sIdx < subCount; sIdx++) {
      const item = spokenSlices[sIdx]
      const startOffset = paraExact ? nativeStart + item.start : nativeStart
      const endOffsetExclusive = paraExact ? nativeStart + item.end : nativeEnd
      segments.push({
        bookKey,
        chapterIndex,
        contentRevision,
        paragraphIndex: para.index,
        subIndex: sIdx,
        subCount,
        startOffset,
        endOffsetExclusive,
        exact: paraExact,
        spokenText: item.spokenText,
        segmentId: `${bookKey}:${chapterIndex}:${contentRevision}:${para.index}:${sIdx}`,
      })
    }
  }

  return {
    bookKey,
    chapterIndex,
    contentRevision,
    mode: 'offsetMap',
    approximate: !offsetMap.exact,
    exact: offsetMap.exact,
    bodyOffset: Math.max(0, Math.floor(offsetMap.bodyOffset)),
    chapterEndOffset: maxNativeEnd,
    paragraphs: geometries,
    segments,
  }
}

/**
 * Legacy fallback when `offsetMap=v1` is unavailable: marks plan `approximate: true`
 * (`exact: false`) and restricts all progress offsets to chapter/paragraph starts only.
 */
export function buildApproximateChapterSegments(
  input: BuildApproximateSegmentsInput,
): ChapterPlan {
  const {
    bookKey,
    chapterIndex,
    contentRevision,
    paragraphs,
    bodyOffset = 0,
    chunkOptions,
  } = input

  const normalizedBodyOffset = Math.max(0, Math.floor(bodyOffset))
  const geometries: ParagraphGeometry[] = []
  const segments: Segment[] = []

  let cursorOffset = normalizedBodyOffset

  for (let pIdx = 0; pIdx < paragraphs.length; pIdx++) {
    const rawText = paragraphs[pIdx] ?? ''
    const cleaned = cleanParagraphWithMapping(rawText)
    const rawLength = cleaned.nativeLength
    const paraStart = cursorOffset
    const paraEndExclusive = paraStart + rawLength
    cursorOffset = paraEndExclusive + 1

    const hasSpeakableText =
      cleaned.spokenText.length > 0 && !isNotReadAloudText(cleaned.spokenText)

    if (!hasSpeakableText) {
      geometries.push({
        paragraphIndex: pIdx,
        rawText,
        rawLength,
        nativeStart: paraStart,
        nativeEnd: paraEndExclusive,
        startOffset: paraStart,
        endOffsetExclusive: paraEndExclusive,
        exact: false,
        speakable: false,
      })
      continue
    }

    const rawSlices = splitSpokenText(cleaned.spokenText, chunkOptions)
    const validSlices = rawSlices.filter((slice) => {
      const sub = cleaned.spokenText.slice(slice.start, slice.end)
      return sub.length > 0 && !isNotReadAloudText(sub)
    })

    if (validSlices.length === 0) {
      geometries.push({
        paragraphIndex: pIdx,
        rawText,
        rawLength,
        nativeStart: paraStart,
        nativeEnd: paraEndExclusive,
        startOffset: paraStart,
        endOffsetExclusive: paraEndExclusive,
        exact: false,
        speakable: false,
      })
      continue
    }

    geometries.push({
      paragraphIndex: pIdx,
      rawText,
      rawLength,
      nativeStart: paraStart,
      nativeEnd: paraEndExclusive,
      startOffset: paraStart,
      endOffsetExclusive: paraEndExclusive,
      exact: false,
      speakable: true,
    })

    // Approximate mode: never emit intra-paragraph offsets; restrict to paragraph start.
    const subCount = validSlices.length
    for (let sIdx = 0; sIdx < subCount; sIdx++) {
      const slice = validSlices[sIdx]
      const spokenText = cleaned.spokenText.slice(slice.start, slice.end)
      segments.push({
        bookKey,
        chapterIndex,
        contentRevision,
        paragraphIndex: pIdx,
        subIndex: sIdx,
        subCount,
        startOffset: paraStart,
        endOffsetExclusive: paraEndExclusive,
        exact: false,
        spokenText,
        segmentId: `${bookKey}:${chapterIndex}:${contentRevision}:${pIdx}:${sIdx}`,
      })
    }
  }

  return {
    bookKey,
    chapterIndex,
    contentRevision,
    mode: 'approximate',
    approximate: true,
    exact: false,
    bodyOffset: normalizedBodyOffset,
    chapterEndOffset: cursorOffset,
    paragraphs: geometries,
    segments,
  }
}

export function buildChapterSegments(input: BuildChapterSegmentsInput): ChapterPlan {
  if ('offsetMap' in input) {
    return buildChapterSegmentsFromOffsetMap(input)
  }
  return buildApproximateChapterSegments(input)
}

/**
 * Restores playback location from a native `durChapterPos`:
 * - Finds the LAST paragraph with `nativeStart <= pos` (per contract §2).
 * - When `para.exact` is true, maps intra-paragraph offset to the matching sub-segment.
 * - When `para.exact` is false (or in approximate mode), maps to the paragraph's start segment.
 * - Skips un-speakable paragraphs (`text: ""` / whitespace / punctuation) forward.
 * - Returns `null` when `pos` is past the end of all speakable content unless `clampToEnd` is true.
 */
export function locateSegmentByOffset(
  plan: ChapterPlan,
  offset: number,
  options: LocateOffsetOptions = {},
): SegmentLocation | null {
  const { segments, paragraphs } = plan
  if (segments.length === 0) return null

  const pos = Number.isFinite(offset) ? Math.max(0, Math.floor(offset)) : 0
  const lastSegIdx = segments.length - 1
  const lastSeg = segments[lastSegIdx]

  if (paragraphs.length === 0) {
    return {
      paragraphIndex: segments[0].paragraphIndex,
      segmentIndex: 0,
      segment: segments[0],
    }
  }

  let matchedParaPos = -1
  for (let i = 0; i < paragraphs.length; i++) {
    if (paragraphs[i].nativeStart <= pos) {
      matchedParaPos = i
    }
  }

  // Before the first paragraph (e.g. title offset): start from the first speakable segment.
  if (matchedParaPos === -1) {
    return {
      paragraphIndex: segments[0].paragraphIndex,
      segmentIndex: 0,
      segment: segments[0],
    }
  }

  const matchedPara = paragraphs[matchedParaPos]
  const lastSpeakableParaIndex = lastSeg.paragraphIndex
  const lastSpeakablePara = paragraphs.find(
    (p) => p.paragraphIndex === lastSpeakableParaIndex,
  )

  if (
    lastSpeakablePara &&
    (matchedPara.paragraphIndex > lastSpeakableParaIndex ||
      (matchedPara.paragraphIndex === lastSpeakableParaIndex &&
        pos >= lastSpeakablePara.nativeEnd &&
        pos > lastSpeakablePara.nativeStart))
  ) {
    if (options.clampToEnd) {
      return {
        paragraphIndex: lastSeg.paragraphIndex,
        segmentIndex: lastSegIdx,
        segment: lastSeg,
      }
    }
    return null
  }

  if (matchedPara.speakable) {
    if (matchedPara.exact) {
      for (let i = 0; i < segments.length; i++) {
        const seg = segments[i]
        if (seg.paragraphIndex === matchedPara.paragraphIndex && pos < seg.endOffsetExclusive) {
          return {
            paragraphIndex: seg.paragraphIndex,
            segmentIndex: i,
            segment: seg,
          }
        }
      }
    } else {
      for (let i = 0; i < segments.length; i++) {
        const seg = segments[i]
        if (seg.paragraphIndex === matchedPara.paragraphIndex) {
          return {
            paragraphIndex: seg.paragraphIndex,
            segmentIndex: i,
            segment: seg,
          }
        }
      }
    }
  }

  // Advance to the next speakable paragraph after matchedPara.
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]
    if (seg.paragraphIndex > matchedPara.paragraphIndex) {
      return {
        paragraphIndex: seg.paragraphIndex,
        segmentIndex: i,
        segment: seg,
      }
    }
  }

  if (options.clampToEnd) {
    return {
      paragraphIndex: lastSeg.paragraphIndex,
      segmentIndex: lastSegIdx,
      segment: lastSeg,
    }
  }
  return null
}

/**
 * Locates the first speakable segment at or after `paragraphIndex`.
 */
export function locateSegmentByParagraph(
  plan: ChapterPlan,
  paragraphIndex: number,
): SegmentLocation | null {
  if (plan.segments.length === 0) return null
  const idx = Math.max(0, Math.floor(paragraphIndex))
  for (let i = 0; i < plan.segments.length; i++) {
    const seg = plan.segments[i]
    if (seg.paragraphIndex >= idx) {
      return {
        paragraphIndex: seg.paragraphIndex,
        segmentIndex: i,
        segment: seg,
      }
    }
  }
  return null
}

/**
 * Computes `durChapterPos` after `completedSegmentIndex` finishes playing:
 * - Advances to `nextSegment.startOffset` (already exact `nativeStart + k` when exact,
 *   or `nativeStart` when non-exact/approximate).
 * - At chapter end: returns `plan.chapterEndOffset` when exact, or the last paragraph's
 *   `nativeStart` when non-exact/approximate (never writing an unverified offset).
 */
export function completedSegmentToDurChapterPos(
  plan: ChapterPlan,
  completedSegmentIndex: number,
): number {
  if (plan.segments.length === 0) {
    return plan.exact && !plan.approximate ? plan.chapterEndOffset : plan.bodyOffset
  }
  if (completedSegmentIndex < 0) {
    return plan.segments[0].startOffset
  }
  if (completedSegmentIndex + 1 < plan.segments.length) {
    return plan.segments[completedSegmentIndex + 1].startOffset
  }
  const lastSeg = plan.segments[plan.segments.length - 1]
  if (lastSeg.exact && plan.exact && !plan.approximate) {
    return plan.chapterEndOffset
  }
  return lastSeg.startOffset
}
