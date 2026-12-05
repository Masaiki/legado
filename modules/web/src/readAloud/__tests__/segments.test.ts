import { describe, expect, it } from 'vitest'
import {
  buildChapterSegments,
  calculateParagraphLength,
  cleanParagraphWithMapping,
  completedSegmentToDurChapterPos,
  locateSegmentByOffset,
  locateSegmentByParagraph,
  splitWebParagraphs,
} from '../segments'

describe('segments geometry and offset mapping', () => {
  it('handles Chinese-English mixed paragraphs with bodyOffset and punctuation', () => {
    const paragraphs = ['第一段 Hello world！', 'Second paragraph，第二段。']
    const bodyOffset = 10 // e.g. "第一章 标题\n"
    const plan = buildChapterSegments({
      bookKey: 'book-1',
      chapterIndex: 0,
      contentRevision: 'rev-1',
      paragraphs,
      bodyOffset,
    })

    expect(plan.paragraphs).toHaveLength(2)
    expect(plan.paragraphs[0]).toMatchObject({
      paragraphIndex: 0,
      rawLength: paragraphs[0].length,
      startOffset: 10,
      endOffsetExclusive: 10 + paragraphs[0].length,
      speakable: true,
    })
    expect(plan.paragraphs[1]).toMatchObject({
      paragraphIndex: 1,
      rawLength: paragraphs[1].length,
      startOffset: 10 + paragraphs[0].length + 1,
      endOffsetExclusive: 10 + paragraphs[0].length + 1 + paragraphs[1].length,
      speakable: true,
    })
    expect(plan.segments.map((s) => s.spokenText)).toEqual([
      '第一段 Hello world！',
      'Second paragraph，第二段。',
    ])
    expect(plan.chapterEndOffset).toBe(
      10 + paragraphs[0].length + 1 + paragraphs[1].length + 1,
    )
  })

  it('handles consecutive newlines (splitWebParagraphs vs empty strings)', () => {
    const webSplit = splitWebParagraphs('第一段\n\n\n第二段')
    expect(webSplit).toEqual(['第一段', '', '', '第二段'].filter(Boolean))

    // Also verify raw empty paragraphs preserve +1 newline offsets accurately
    const planWithEmpty = buildChapterSegments({
      bookKey: 'book-1',
      chapterIndex: 0,
      contentRevision: 'rev-1',
      paragraphs: ['第一段', '', '第二段'],
      bodyOffset: 0,
    })
    expect(planWithEmpty.paragraphs.map((p) => [p.startOffset, p.endOffsetExclusive, p.speakable])).toEqual([
      [0, 3, true],
      [4, 4, false],
      [5, 8, true],
    ])
    expect(planWithEmpty.segments).toHaveLength(2)
    expect(planWithEmpty.segments[1].paragraphIndex).toBe(2)
    expect(planWithEmpty.segments[1].startOffset).toBe(5)
  })

  it('skips whitespace and pure-punctuation paragraphs while preserving offset mapping', () => {
    const paragraphs = ['　　', '***', '……！？', '——◆◇——', '正文开始。', '   ', '正文结束。']
    const plan = buildChapterSegments({
      bookKey: 'book-1',
      chapterIndex: 2,
      contentRevision: 'rev-punc',
      paragraphs,
      bodyOffset: 6,
    })

    expect(plan.paragraphs.map((p) => p.speakable)).toEqual([
      false,
      false,
      false,
      false,
      true,
      false,
      true,
    ])
    expect(plan.segments).toHaveLength(2)
    expect(plan.segments[0].spokenText).toBe('正文开始。')
    // offset = 6 + (2+1) + (3+1) + (4+1) + (6+1) = 6 + 3 + 4 + 5 + 7 = 25
    expect(plan.segments[0].startOffset).toBe(25)
    expect(plan.segments[0].endOffsetExclusive).toBe(30)
    // "正文开始。" [25, 30) + \n -> 31, "   " [31, 34) + \n -> 35
    expect(plan.segments[1].startOffset).toBe(35)
    expect(plan.segments[1].endOffsetExclusive).toBe(40)

    // When segment 0 completes, durChapterPos jumps directly to next speakable offset (35), skipping "   "
    expect(completedSegmentToDurChapterPos(plan, 0)).toBe(35)
    // When last segment completes, durChapterPos equals chapterEndOffset (41)
    expect(completedSegmentToDurChapterPos(plan, 1)).toBe(41)
  })

  it('counts <img> tags as 1 char (matching ChapterContent.vue) and strips them from spokenText', () => {
    const imgPara = '<img src="https://example.com/a.jpg,{&quot;headers&quot;:{}}"> '
    const inlineImgPara = '前面<img src="/image?path=x&url=y">后面'
    const onlyImg = '<img src="cover.png">'

    expect(calculateParagraphLength(onlyImg)).toBe(1)
    expect(calculateParagraphLength(inlineImgPara)).toBe(5) // '前面 后面'.length

    const plan = buildChapterSegments({
      bookKey: 'book-img',
      chapterIndex: 0,
      contentRevision: 'rev-img',
      paragraphs: [onlyImg, inlineImgPara, imgPara],
      bodyOffset: 0,
    })

    expect(plan.paragraphs[0]).toMatchObject({
      rawLength: 1,
      startOffset: 0,
      endOffsetExclusive: 1,
      speakable: false,
    })
    expect(plan.paragraphs[1]).toMatchObject({
      rawLength: 5,
      startOffset: 2,
      endOffsetExclusive: 7,
      speakable: true,
    })
    expect(plan.paragraphs[2].speakable).toBe(false)
    expect(plan.segments).toHaveLength(1)
    expect(plan.segments[0].spokenText).toBe('前面 后面')
    expect(plan.segments[0].startOffset).toBe(2)
    expect(plan.segments[0].endOffsetExclusive).toBe(7)
  })

  it('cleans HTML tags and decodes named/numeric entities with accurate offsets', () => {
    const p = '　　&ldquo;你好&amp;世界&rdquo;<b>加粗</b><br/>下一句&#x21;&#63; &unknown;'
    const cleaned = cleanParagraphWithMapping(p)
    expect(cleaned.spokenText).toBe('“你好&世界”加粗 下一句!? &unknown;')

    const plan = buildChapterSegments({
      bookKey: 'book-html',
      chapterIndex: 0,
      contentRevision: 'rev-html',
      paragraphs: [p, '第二段'],
      bodyOffset: 0,
    })

    expect(plan.segments).toHaveLength(2)
    // Leading 2 full-width spaces skipped in startOffset
    expect(plan.segments[0].startOffset).toBe(2)
    expect(plan.segments[0].endOffsetExclusive).toBe(p.length)
    expect(plan.segments[1].startOffset).toBe(p.length + 1)
  })

  it('keeps literal < comparisons and preserves indentation offset mapping', () => {
    const plan = buildChapterSegments({
      bookKey: 'book-indent',
      chapterIndex: 0,
      contentRevision: 'rev-indent',
      paragraphs: ['　　如果 a < b 且 x > y。  '],
      bodyOffset: 5,
    })

    expect(plan.segments).toHaveLength(1)
    expect(plan.segments[0].spokenText).toBe('如果 a < b 且 x > y。')
    expect(plan.segments[0].startOffset).toBe(5 + 2) // skips 2 indent chars
    expect(plan.segments[0].endOffsetExclusive).toBe(5 + '　　如果 a < b 且 x > y。'.length)
  })

  it('never breaks surrogate pairs, combining marks, or ZWJ emoji sequences when chunking', () => {
    // Mix surrogate-pair CJK extension B (𠮷), combining mark (e\u0301), skin-tone (👍🏽), and ZWJ family (👨‍👩‍👧‍👦)
    const unit = '𠮷e\u0301👍🏽👨‍👩‍👧‍👦'
    const longEmojiText = Array.from({ length: 40 }, () => unit).join('')
    expect(longEmojiText.length).toBeGreaterThan(500)

    const plan = buildChapterSegments({
      bookKey: 'book-emoji',
      chapterIndex: 0,
      contentRevision: 'rev-emoji',
      paragraphs: [longEmojiText],
      bodyOffset: 0,
    })

    expect(plan.segments.length).toBeGreaterThan(1)
    const allowedClusters = new Set(['𠮷', 'e\u0301', '👍🏽', '👨‍👩‍👧‍👦'])
    const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    let reconstructed = ''
    for (const seg of plan.segments) {
      expect(seg.spokenText.length).toBeLessThanOrEqual(500)
      expect(seg.spokenText.length).toBeGreaterThan(0)
      // Verify no lone surrogate at start or end of any chunk
      const firstCode = seg.spokenText.charCodeAt(0)
      const lastCode = seg.spokenText.charCodeAt(seg.spokenText.length - 1)
      expect(firstCode < 0xdc00 || firstCode > 0xdfff).toBe(true)
      expect(lastCode < 0xd800 || lastCode > 0xdbff).toBe(true)
      // Every grapheme cluster inside the chunk must remain intact
      for (const part of segmenter.segment(seg.spokenText)) {
        expect(allowedClusters.has(part.segment)).toBe(true)
      }
      reconstructed += seg.spokenText
    }
    expect(reconstructed).toBe(longEmojiText)
  })

  it('splits ultra-long paragraphs along punctuation without losing, duplicating, or reordering text', () => {
    const sentences = Array.from(
      { length: 20 },
      (_, i) => `第${i + 1}句话包含足够多的中文内容用来测试超长段落按句读拆分逻辑是否准确无误。`,
    )
    const longPara = sentences.join('')
    const plan = buildChapterSegments({
      bookKey: 'book-long',
      chapterIndex: 1,
      contentRevision: 'rev-long',
      paragraphs: [longPara],
      bodyOffset: 100,
    })

    expect(plan.segments.length).toBeGreaterThan(2)
    for (let i = 0; i < plan.segments.length; i++) {
      const seg = plan.segments[i]
      expect(seg.spokenText.length).toBeLessThanOrEqual(500)
      expect(seg.subIndex).toBe(i)
      expect(seg.subCount).toBe(plan.segments.length)
      if (i > 0) {
        expect(seg.startOffset).toBeGreaterThanOrEqual(plan.segments[i - 1].endOffsetExclusive)
      }
      // Punctuation split should keep sentence period attached to end of non-final chunks
      if (i < plan.segments.length - 1) {
        expect(seg.spokenText.endsWith('。')).toBe(true)
      }
    }
    expect(plan.segments.map((s) => s.spokenText).join('')).toBe(longPara)
  })

  it('keeps closing quotes attached to sentence punctuation when splitting', () => {
    const s1 = '他说：「' + '测试句子内容'.repeat(25) + '！」'
    const s2 = '然后她回答：「' + '另一段测试句子'.repeat(25) + '。」'
    const para = s1 + s2
    const plan = buildChapterSegments({
      bookKey: 'book-quote',
      chapterIndex: 0,
      contentRevision: 'rev-q',
      paragraphs: [para],
    })
    expect(plan.segments.length).toBeGreaterThanOrEqual(2)
    expect(plan.segments[0].spokenText).toBe(s1)
    expect(plan.segments[1].spokenText).toBe(s2)
  })

  it('locates chapter start, mid-paragraph, paragraph end, and chapter end offsets accurately', () => {
    const p0 = '　　第一段很短。'
    const p1 = 'A'.repeat(180) + '。' + 'B'.repeat(180) + '。'
    const p2 = '第三段结尾。'
    const plan = buildChapterSegments({
      bookKey: 'book-loc',
      chapterIndex: 0,
      contentRevision: 'rev-loc',
      paragraphs: [p0, p1, p2],
      bodyOffset: 8,
    })

    // Chapter start (before bodyOffset and at bodyOffset) -> segment 0
    expect(locateSegmentByOffset(plan, 0)?.segmentIndex).toBe(0)
    expect(locateSegmentByOffset(plan, 8)?.segmentIndex).toBe(0)

    // Mid-p0 -> segment 0
    expect(locateSegmentByOffset(plan, 11)?.segmentIndex).toBe(0)

    // Exact p0 endOffsetExclusive (the \n after p0) -> advances to p1 first sub-segment
    const p0End = plan.paragraphs[0].endOffsetExclusive
    expect(locateSegmentByOffset(plan, p0End)?.paragraphIndex).toBe(1)
    expect(locateSegmentByOffset(plan, p0End)?.segment.subIndex).toBe(0)

    // Mid p1 second sub-segment -> subIndex 1
    const sub1 = plan.segments.find((s) => s.paragraphIndex === 1 && s.subIndex === 1)!
    expect(locateSegmentByOffset(plan, sub1.startOffset + 5)?.segment.segmentId).toBe(
      sub1.segmentId,
    )

    // Exact last char of p2 -> last segment
    const lastPara = plan.paragraphs[2]
    expect(locateSegmentByOffset(plan, lastPara.endOffsetExclusive - 1)?.paragraphIndex).toBe(2)

    // At or past chapter end -> null by default, last segment when clampToEnd: true
    expect(locateSegmentByOffset(plan, lastPara.endOffsetExclusive)).toBeNull()
    expect(locateSegmentByOffset(plan, plan.chapterEndOffset)).toBeNull()
    expect(
      locateSegmentByOffset(plan, plan.chapterEndOffset, { clampToEnd: true })?.paragraphIndex,
    ).toBe(2)

    // locateSegmentByParagraph
    expect(locateSegmentByParagraph(plan, 1)?.segment.subIndex).toBe(0)
    expect(locateSegmentByParagraph(plan, 99)).toBeNull()
  })
})
