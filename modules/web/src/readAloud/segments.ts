import type { ChapterPlan, ParagraphGeometry, Segment } from './types'

export interface ChunkOptions {
  /** Minimum preferred sub-segment length (UTF-16) before using weaker splits. Default 100. */
  minLength?: number
  /** Target sub-segment length (UTF-16). Default 300. */
  targetLength?: number
  /** Hard upper bound (UTF-16), capped to <= 1000 per server contract. Default 500. */
  maxUtf16Length?: number
}

export interface BuildChapterSegmentsInput {
  bookKey: string
  chapterIndex: number
  contentRevision: string
  /** Web paragraph array (typically rawContent.split(/\n+/)). */
  paragraphs: readonly string[]
  /** Native offset of paragraph 0 char 0 (e.g. title.length + 1). Default 0. */
  bodyOffset?: number
  chunkOptions?: ChunkOptions
}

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
const NOT_READ_ALOUD_REGEX =
  /^(?:(?!\p{Extended_Pictographic})[\t\n\v\f\r\x85\p{Z}\p{C}\p{P}\p{S}])+$/u

const STRONG_BREAK_CHARS = new Set(['。', '！', '？', '!', '?', '…', '；', ';'])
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

const IntlSegmenterCtor = (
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
)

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
  // Fallback keeping surrogate pairs & combining marks intact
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
 * Computes native paragraph length matching ChapterContent.vue's calculateWordCount
 * (each <img> tag counts as 1 character).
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
  /** Normalized text ready for speech (trimmed edges, collapsed internal spaces). */
  spokenText: string
  /** For each UTF-16 index k in spokenText, start offset inside nativeStr (<img> as 1 char). */
  rawStartMap: number[]
  /** For each UTF-16 index k in spokenText, exclusive end offset inside nativeStr. */
  rawEndMap: number[]
  /** Length of nativeStr (<img> counted as 1 char). */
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
 * Cleans HTML tags, <img> placeholders, and HTML entities from a raw Web paragraph while
 * maintaining an exact UTF-16 index mapping back to the native-coordinate paragraph string
 * (where each <img> is 1 char).
 */
export function cleanParagraphWithMapping(rawParagraph: string): CleanedParagraph {
  // Step 1: Replace <img> tags with a single space placeholder so indices match native coordinates.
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

  // Step 2: Collapse consecutive whitespace to a single ' ' and trim leading/trailing whitespace.
  const normChars: string[] = []
  const normStarts: number[] = []
  const normEnds: number[] = []

  let inSpace = false
  let spaceStart = 0
  let spaceEnd = 0

  for (let k = 0; k < chars.length; k++) {
    const c = chars[k]
    if (WHITESPACE_CHAR_REGEX.test(c)) {
      if (normChars.length === 0) {
        // Leading whitespace: skip
        continue
      }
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

interface TextSliceRange {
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

function pickFallbackCandidate(candidates: number[], startOffset: number, minEnd: number): number | null {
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
 * Splits normalized paragraph text along punctuation and grapheme boundaries without ever
 * breaking surrogate pairs, combining marks, or ZWJ emoji sequences.
 */
export function splitSpokenText(text: string, options?: ChunkOptions): TextSliceRange[] {
  const { minLength, targetLength, maxUtf16Length } = normalizeChunkOptions(options)
  if (!text) return []
  if (text.length <= targetLength) {
    return [{ start: 0, end: text.length }]
  }

  const graphemes = segmentGraphemes(text)
  const slices: TextSliceRange[] = []
  let gIdx = 0

  while (gIdx < graphemes.length) {
    // Skip leading whitespace at the start of the next slice
    while (gIdx < graphemes.length && WHITESPACE_CHAR_REGEX.test(graphemes[gIdx].text)) {
      gIdx++
    }
    if (gIdx >= graphemes.length) break

    const startOffset = graphemes[gIdx].start
    const remaining = text.length - startOffset
    if (remaining <= targetLength) {
      let endOffset = text.length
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
      if (g.end > maxEnd) break

      hardMaxCut = g.end
      if (g.end <= targetEnd) {
        hardTargetCut = g.end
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
          graphemes[attachIdx + 1].end <= maxEnd &&
          TRAILING_ATTACH_CHARS.has(graphemes[attachIdx + 1].text)
        ) {
          attachIdx++
        }
        const cutPos = graphemes[attachIdx].end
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

    // Advance gIdx to the first grapheme at or after chosenEnd
    let nextGIdx = gIdx
    while (nextGIdx < graphemes.length && graphemes[nextGIdx].end <= chosenEnd) {
      nextGIdx++
    }
    if (nextGIdx === gIdx) {
      // Safety guard if a single grapheme cluster exceeded maxEnd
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

/**
 * Builds native-coordinate paragraph geometry and speakable segments for a Web chapter.
 */
export function buildChapterSegments(input: BuildChapterSegmentsInput): ChapterPlan {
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
    cursorOffset = paraEndExclusive + 1 // +1 for newline separator

    const hasSpeakableText =
      cleaned.spokenText.length > 0 && !isNotReadAloudText(cleaned.spokenText)

    if (!hasSpeakableText) {
      geometries.push({
        paragraphIndex: pIdx,
        rawText,
        rawLength,
        startOffset: paraStart,
        endOffsetExclusive: paraEndExclusive,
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
        startOffset: paraStart,
        endOffsetExclusive: paraEndExclusive,
        speakable: false,
      })
      continue
    }

    geometries.push({
      paragraphIndex: pIdx,
      rawText,
      rawLength,
      startOffset: paraStart,
      endOffsetExclusive: paraEndExclusive,
      speakable: true,
    })

    const subCount = validSlices.length
    for (let sIdx = 0; sIdx < subCount; sIdx++) {
      const slice = validSlices[sIdx]
      const spokenText = cleaned.spokenText.slice(slice.start, slice.end)
      const startOffset = paraStart + cleaned.rawStartMap[slice.start]
      const endOffsetExclusive = paraStart + cleaned.rawEndMap[slice.end - 1]
      segments.push({
        bookKey,
        chapterIndex,
        contentRevision,
        paragraphIndex: pIdx,
        subIndex: sIdx,
        subCount,
        startOffset,
        endOffsetExclusive,
        spokenText,
        segmentId: `${bookKey}:${chapterIndex}:${contentRevision}:${pIdx}:${sIdx}`,
      })
    }
  }

  return {
    bookKey,
    chapterIndex,
    contentRevision,
    bodyOffset: normalizedBodyOffset,
    chapterEndOffset: cursorOffset,
    paragraphs: geometries,
    segments,
  }
}

/**
 * Locates the (paragraphIndex, segmentIndex, segment) corresponding to a native chapter offset.
 * - Offsets before the first speakable segment map to segment 0.
 * - Offsets at a paragraph's trailing newline (`para.endOffsetExclusive`) advance to the next
 *   speakable segment (matching ReadAloudPlanBuilder.kt).
 * - Offsets at or past the last speakable segment's end return `null` unless `clampToEnd` is true.
 */
export function locateSegmentByOffset(
  plan: ChapterPlan,
  offset: number,
  options: LocateOffsetOptions = {},
): SegmentLocation | null {
  const { segments } = plan
  if (segments.length === 0) return null

  const pos = Number.isFinite(offset) ? Math.max(0, Math.floor(offset)) : 0

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]
    if (pos < seg.endOffsetExclusive) {
      return {
        paragraphIndex: seg.paragraphIndex,
        segmentIndex: i,
        segment: seg,
      }
    }
  }

  if (options.clampToEnd) {
    const last = segments[segments.length - 1]
    return {
      paragraphIndex: last.paragraphIndex,
      segmentIndex: segments.length - 1,
      segment: last,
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
 * Computes the `durChapterPos` to persist after `completedSegmentIndex` has genuinely finished
 * playing: returns the start offset of the next speakable segment in the chapter, or
 * `plan.chapterEndOffset` when the last speakable segment of the chapter has finished.
 */
export function completedSegmentToDurChapterPos(
  plan: ChapterPlan,
  completedSegmentIndex: number,
): number {
  if (plan.segments.length === 0) return plan.chapterEndOffset
  if (completedSegmentIndex < 0) return plan.segments[0].startOffset
  if (completedSegmentIndex + 1 < plan.segments.length) {
    return plan.segments[completedSegmentIndex + 1].startOffset
  }
  return plan.chapterEndOffset
}
