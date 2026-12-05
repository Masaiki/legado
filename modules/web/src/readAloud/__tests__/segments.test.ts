import { describe, expect, it } from 'vitest'
import {
  buildApproximateChapterSegments,
  buildChapterSegments,
  buildChapterSegmentsFromOffsetMap,
  calculateParagraphLength,
  cleanParagraphWithMapping,
  completedSegmentToDurChapterPos,
  locateSegmentByOffset,
  locateSegmentByParagraph,
  splitWebParagraphs,
} from '../segments'
import type { BookContentOffsetMap } from '../types'

describe('offsetMap=v1 segments geometry and offset mapping', () => {
  it('aligns with web-read-aloud-offset.json fixture (title replace, inline/block image, blank/punc, <br> newline)', () => {
    // Mirrors ui/src/jvmTest/resources/web-read-aloud-offset.json
    const longBody = '甲乙丙丁戊己庚辛壬癸'.repeat(6) // 60 chars
    const offsetMap: BookContentOffsetMap = {
      offsetVersion: 1,
      content: [
        "　　甲 A😀<img src='inline.jpg' style='TEXT'>乙",
        ' ',
        '　　？！',
        "<img src='block.jpg'>",
        `  ${longBody}`,
        '　　尾&amp;End<br>末',
      ].join('\n'),
      displayTitle: '第一章 🌟',
      bodyOffset: 7,
      revision: 'fixture-rev-1',
      exact: true,
      paragraphs: [
        {
          index: 0,
          text: '　　甲 A😀▩乙',
          nativeStart: 7,
          nativeEnd: 16,
          exact: true,
        },
        {
          index: 1,
          text: '　　',
          nativeStart: 17,
          nativeEnd: 19,
          exact: true,
        },
        {
          index: 2,
          text: '　　？！',
          nativeStart: 20,
          nativeEnd: 24,
          exact: true,
        },
        {
          index: 3,
          text: ' ',
          nativeStart: 25,
          nativeEnd: 26,
          exact: true,
        },
        {
          index: 4,
          text: `　　${longBody}`,
          nativeStart: 26,
          nativeEnd: 88,
          exact: true,
        },
        {
          index: 5,
          text: '　　尾&End\n　　末',
          nativeStart: 89,
          nativeEnd: 100,
          exact: true,
        },
      ],
    }

    const plan = buildChapterSegmentsFromOffsetMap({
      bookKey: 'book-fixture',
      chapterIndex: 0,
      offsetMap,
    })

    expect(plan.mode).toBe('offsetMap')
    expect(plan.approximate).toBe(false)
    expect(plan.exact).toBe(true)
    expect(plan.paragraphs.map((p) => p.speakable)).toEqual([
      true,
      false,
      false,
      false,
      true,
      true,
    ])

    // Image placeholder ▩ is silenced without corrupting offsets
    expect(plan.segments[0].spokenText).toBe('甲 A😀 乙')
    expect(plan.segments[0].startOffset).toBe(9) // 7 + 2 full-width indent chars
    expect(plan.segments[0].endOffsetExclusive).toBe(16)
    expect(plan.segments[1].spokenText).toBe(longBody)
    expect(plan.segments[1].startOffset).toBe(28) // 26 + 2 indent chars
    expect(plan.segments[2].spokenText).toBe('尾&End 末')
    expect(plan.segments[2].startOffset).toBe(91) // 89 + 2 indent chars
    expect(plan.segments[2].endOffsetExclusive).toBe(100)

    // Native position recovery: find last paragraph with nativeStart <= pos
    expect(locateSegmentByOffset(plan, 0)?.paragraphIndex).toBe(0) // title
    expect(locateSegmentByOffset(plan, 7)?.paragraphIndex).toBe(0) // para 0 start
    expect(locateSegmentByOffset(plan, 12)?.paragraphIndex).toBe(0) // para 0 mid
    // Skipped whitespace (17), punctuation (20), block image (25) advance to para 4
    expect(locateSegmentByOffset(plan, 17)?.paragraphIndex).toBe(4)
    expect(locateSegmentByOffset(plan, 20)?.paragraphIndex).toBe(4)
    expect(locateSegmentByOffset(plan, 25)?.paragraphIndex).toBe(4)
    // <br> second line start (97) falls inside para 5 [89, 100)
    expect(locateSegmentByOffset(plan, 97)?.paragraphIndex).toBe(5)
    // Past chapter end (100) returns null
    expect(locateSegmentByOffset(plan, 100)).toBeNull()

    // durChapterPos after completing segment 0 skips un-speakable 1..3 and jumps to segment 1 start (28)
    expect(completedSegmentToDurChapterPos(plan, 0)).toBe(28)
    expect(completedSegmentToDurChapterPos(plan, 2)).toBe(100)
  })

  it('skips empty text:"" paragraphs (nativeStart === nativeEnd) and selects the last matching paragraph on restore', () => {
    const offsetMap: BookContentOffsetMap = {
      offsetVersion: 1,
      content: '不存在的段\n真正第一段\n真正第二段',
      displayTitle: '标题',
      bodyOffset: 3,
      revision: 'rev-empty-para',
      exact: true,
      paragraphs: [
        { index: 0, text: '', nativeStart: 3, nativeEnd: 3, exact: true },
        { index: 1, text: '真正第一段', nativeStart: 3, nativeEnd: 8, exact: true },
        { index: 2, text: '真正第二段', nativeStart: 9, nativeEnd: 14, exact: true },
      ],
    }

    const plan = buildChapterSegments({
      bookKey: 'book-absent',
      chapterIndex: 1,
      offsetMap,
    })

    expect(plan.paragraphs[0].speakable).toBe(false)
    expect(plan.segments).toHaveLength(2)
    // At pos=3, BOTH paragraph 0 and paragraph 1 have nativeStart <= 3 -> LAST match is paragraph 1
    expect(locateSegmentByOffset(plan, 3)?.paragraphIndex).toBe(1)
    expect(locateSegmentByOffset(plan, 10)?.paragraphIndex).toBe(2)
    expect(locateSegmentByParagraph(plan, 0)?.paragraphIndex).toBe(1)
  })

  it('computes exact sub-segment offsets when exact=true and clamps to nativeStart when exact=false', () => {
    const pExactText =
      '第一句话足够长以便测试段内精确切分逻辑。'.repeat(10) +
      '第二句话同样需要被分到后续的子片段当中。'.repeat(10)
    const pNonExactText =
      '非精确段第一句。'.repeat(25) + '非精确段第二句。'.repeat(25)

    const offsetMap: BookContentOffsetMap = {
      offsetVersion: 1,
      content: 'exact\ninexact',
      displayTitle: '',
      bodyOffset: 0,
      revision: 'rev-exact-rule',
      exact: false,
      paragraphs: [
        {
          index: 0,
          text: pExactText,
          nativeStart: 0,
          nativeEnd: pExactText.length,
          exact: true,
        },
        {
          index: 1,
          text: pNonExactText,
          nativeStart: 1000,
          nativeEnd: 1000 + pNonExactText.length + 5,
          exact: false,
        },
      ],
    }

    const plan = buildChapterSegmentsFromOffsetMap({
      bookKey: 'book-exact',
      chapterIndex: 0,
      offsetMap,
    })

    const p0Segs = plan.segments.filter((s) => s.paragraphIndex === 0)
    const p1Segs = plan.segments.filter((s) => s.paragraphIndex === 1)
    expect(p0Segs.length).toBeGreaterThan(1)
    expect(p1Segs.length).toBeGreaterThan(1)

    // exact=true: sub-segments carry exact nativeStart + k offsets
    expect(p0Segs[0].exact).toBe(true)
    expect(p0Segs[1].exact).toBe(true)
    expect(p0Segs[1].startOffset).toBeGreaterThan(0)
    expect(locateSegmentByOffset(plan, p0Segs[1].startOffset + 2)?.segment.segmentId).toBe(
      p0Segs[1].segmentId,
    )

    // exact=false: ALL sub-segments clamp to nativeStart (1000), never nativeStart + k
    for (const seg of p1Segs) {
      expect(seg.exact).toBe(false)
      expect(seg.startOffset).toBe(1000)
    }
    expect(locateSegmentByOffset(plan, 1250)?.segment.segmentId).toBe(p1Segs[0].segmentId)

    // Completing p1 sub-segment 0 must still emit 1000 (paragraph start), NOT 1000 + k
    const p1Seg0Index = plan.segments.indexOf(p1Segs[0])
    expect(completedSegmentToDurChapterPos(plan, p1Seg0Index)).toBe(1000)
    expect(completedSegmentToDurChapterPos(plan, plan.segments.length - 1)).toBe(1000)
  })

  it('splits ultra-long offsetMap paragraphs along \\n and punctuation without breaking emoji/surrogate clusters', () => {
    const unit = '𠮷e\u0301👍🏽👨‍👩‍👧‍👦'
    const longEmojiText = Array.from({ length: 40 }, () => unit).join('')
    const offsetMap: BookContentOffsetMap = {
      offsetVersion: 1,
      content: longEmojiText,
      displayTitle: '',
      bodyOffset: 10,
      revision: 'rev-emoji',
      exact: true,
      paragraphs: [
        {
          index: 0,
          text: longEmojiText,
          nativeStart: 10,
          nativeEnd: 10 + longEmojiText.length,
          exact: true,
        },
      ],
    }

    const plan = buildChapterSegmentsFromOffsetMap({
      bookKey: 'book-emoji',
      chapterIndex: 0,
      offsetMap,
    })

    expect(plan.segments.length).toBeGreaterThan(1)
    const allowedClusters = new Set(['𠮷', 'e\u0301', '👍🏽', '👨‍👩‍👧‍👦'])
    const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    let reconstructed = ''
    for (let i = 0; i < plan.segments.length; i++) {
      const seg = plan.segments[i]
      expect(seg.spokenText.length).toBeLessThanOrEqual(500)
      const firstCode = seg.spokenText.charCodeAt(0)
      const lastCode = seg.spokenText.charCodeAt(seg.spokenText.length - 1)
      expect(firstCode < 0xdc00 || firstCode > 0xdfff).toBe(true)
      expect(lastCode < 0xd800 || lastCode > 0xdbff).toBe(true)
      for (const part of segmenter.segment(seg.spokenText)) {
        expect(allowedClusters.has(part.segment)).toBe(true)
      }
      if (i > 0) {
        expect(seg.startOffset).toBe(plan.segments[i - 1].endOffsetExclusive)
      }
      reconstructed += seg.spokenText
    }
    expect(reconstructed).toBe(longEmojiText)

    // <br> newlines inside ultra-long paragraph prefer breaking cleanly at \n
    const partA = '甲'.repeat(160)
    const partB = '乙'.repeat(160)
    const brMap: BookContentOffsetMap = {
      offsetVersion: 1,
      content: `${partA}<br>${partB}`,
      displayTitle: '',
      bodyOffset: 0,
      revision: 'rev-br',
      exact: true,
      paragraphs: [
        {
          index: 0,
          text: `${partA}\n${partB}`,
          nativeStart: 0,
          nativeEnd: partA.length + 1 + partB.length,
          exact: true,
        },
      ],
    }
    const brPlan = buildChapterSegmentsFromOffsetMap({
      bookKey: 'book-br',
      chapterIndex: 0,
      offsetMap: brMap,
    })
    expect(brPlan.segments).toHaveLength(2)
    expect(brPlan.segments[0].spokenText).toBe(partA)
    expect(brPlan.segments[1].spokenText).toBe(partB)
    expect(brPlan.segments[1].startOffset).toBe(partA.length + 1)
  })
})

describe('approximate fallback geometry (legacy without offsetMap)', () => {
  it('marks plan as approximate/non-exact and restricts progress offsets to chapter/paragraph starts', () => {
    const longPara = '长段测试句子。'.repeat(60)
    const paragraphs = ['　　第一段。', '<img src="cover.jpg">', longPara]
    const plan = buildApproximateChapterSegments({
      bookKey: 'book-approx',
      chapterIndex: 0,
      contentRevision: 'rev-approx',
      paragraphs,
      bodyOffset: 5,
    })

    expect(plan.mode).toBe('approximate')
    expect(plan.approximate).toBe(true)
    expect(plan.exact).toBe(false)
    expect(plan.paragraphs[1]).toMatchObject({
      rawLength: 1,
      speakable: false,
    })

    const longSegs = plan.segments.filter((s) => s.paragraphIndex === 2)
    expect(longSegs.length).toBeGreaterThan(1)
    const p2Start = plan.paragraphs[2].nativeStart
    for (const seg of longSegs) {
      expect(seg.exact).toBe(false)
      expect(seg.startOffset).toBe(p2Start)
    }

    // Even mid-paragraph restore clamps to paragraph start
    expect(locateSegmentByOffset(plan, p2Start + 100)?.segment.segmentId).toBe(
      longSegs[0].segmentId,
    )
    // durChapterPos after first sub-segment stays at p2Start (no unverified intra-paragraph pos)
    expect(completedSegmentToDurChapterPos(plan, 1)).toBe(p2Start)
  })

  it('retains HTML/entity/image cleaning utilities for legacy fallback', () => {
    expect(splitWebParagraphs('甲\n\n\n乙')).toEqual(['甲', '乙'])
    expect(calculateParagraphLength('前<img src="a.jpg,{&quot;h&quot;:1}">后')).toBe(3)
    const cleaned = cleanParagraphWithMapping('　　&ldquo;你好&amp;世界&rdquo;<b>加粗</b><br/>末&#x21;')
    expect(cleaned.spokenText).toBe('“你好&世界”加粗 末!')
  })
})
