<template>
  <div class="title" data-chapterpos="0" ref="titleRef">{{ title }}</div>
  <div
    v-for="(para, index) in contents"
    :key="index"
    ref="paragraphRef"
    class="chapter-para"
    :class="{ 'is-read-aloud-active': isActiveParagraph(index) }"
    :data-paragraph-index="index"
    :data-chapterpos="canSyncParagraphs ? offsetMap?.paragraphs[index]?.nativeStart : undefined"
    @pointerdown="onParaPointerDown($event, index)"
    @pointermove="onParaPointerMove($event)"
    @pointercancel="paraTap = null"
    @click="onParaClick($event, index)"
  >
    <img
      class="full"
      v-if="/^\s*<img[^>]*src[^>]+>$/.test(String(para))"
      :src="getImageSrc(para)"
      @error.once="proxyImage"
      loading="lazy"
    />
    <p v-else :style="{ fontFamily, fontSize }" v-html="replaceImage(para)" @error.capture="handleImgLoadError" />
    <!-- 仅朗读状态下渲染：鼠标设备悬停时出现在正文栏外侧，触屏设备改用点段落弹出的浮层 -->
    <button
      v-if="readAloudEnabled && readAloudMode"
      type="button"
      class="para-read-aloud-btn"
      aria-label="从该段开始朗读"
      title="从该段开始朗读"
      :data-testid="`para-read-btn-${index}`"
      @click.stop="emit('startReadAloudFromParagraph', props.chapterIndex, index)"
    >
      <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2">
        <path stroke-linecap="round" stroke-linejoin="round" d="M3 18v-6a9 9 0 0 1 18 0v6" />
        <path stroke-linecap="round" stroke-linejoin="round" d="M21 19a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3zM3 19a2 2 0 0 0 2 2h1a2 2 0 0 0 2-2v-3a2 2 0 0 0-2-2H3z" />
      </svg>
    </button>
    <button
      v-if="readAloudChip?.index === index"
      type="button"
      class="para-read-chip"
      data-testid="para-read-chip"
      :style="{ top: `${readAloudChip.top}px`, left: `${readAloudChip.left}px` }"
      @click.stop="startFromChip(index)"
    >
      ▶ 从这段读
    </button>
  </div>
</template>

<script setup lang="ts">
import { isLegadoUrl } from '@/utils/utils'
import API from '@api'
import type { BookContentOffsetMap } from '@/api/api'
import jump from '@/plugins/jump'
import type { webReadConfig } from '@/web'

const store = useBookStore()
const readWidth = computed(() => store.config.readWidth)
const _fontSize = computed(() => store.config.fontSize)
const bookUrl = computed(() => store.readingBook.bookUrl)

const props = defineProps<{
  chapterIndex: number
  contents: Array<string>
  title: string
  offsetMap?: BookContentOffsetMap
  progressEnabled: boolean
  spacing: webReadConfig['spacing']
  fontFamily: string
  fontSize: string
  hasImageDecode?: boolean
  activeParagraphIndex?: number | null
  readAloudEnabled?: boolean
  /** 朗读面板已打开或正在朗读：只有此时才提供"从某段开始读"的入口 */
  readAloudMode?: boolean
}>()

watch(
  () => props.readAloudMode,
  mode => {
    if (!mode) hideChip()
  },
)

const imgPattern = /<img[^>]*src=['"]([^'"]*(?:['"][^>]+\})?)['"][^>]*>/g

const replaceImage = (content: string) => {
  return content.replace(imgPattern, (match, src) => {
    if (src.startsWith('/image?') || src.startsWith('image?')) {
      const absSrc = API.getProxyImageUrl(bookUrl.value, src)
      return match.replace(src, absSrc)
    }
    if (props.hasImageDecode || isLegadoUrl(src)) {
      const proxySrc = API.getProxyImageUrl(
        bookUrl.value,
        src,
      )
      return match.replace(src, proxySrc)
    }
    return match
  })
}

const getImageSrc = (content: string) => {
  const imgPattern = /<img[^>]*src=['"]([^'"]*(?:['"][^>]+\})?)['"][^>]*>/
  const match = content.match(imgPattern)
  if (!match) return ''
  const src = match[1] //reg tested in template
  if (src.startsWith('/image?') || src.startsWith('image?')) {
    return API.getProxyImageUrl(bookUrl.value, src)
  }
  if (props.hasImageDecode || isLegadoUrl(src))
    return API.getProxyImageUrl(
      bookUrl.value,
      src,
    )
  return src
}
const proxyImage = (event: Event) => {
  /* 获取IMG标签原始的src
    <img src="/test" />
    假设location.href = http://example.com
    event.target.src 返回 http://example.com/test
    (event.target as HTMLImageElement)?.getAttribute("src")  返回/test
  */
  const src = (event.target as HTMLImageElement)?.getAttribute("src")
  if (src != null && src.length > 0) {
    (event.target as HTMLImageElement).src = API.getProxyImageUrl(
      bookUrl.value,
      src,
      readWidth.value,
    )
  }
}

/**
 * 处理传入的IMG标签错误事件，自动替换图片的代理链接
 */
const handleImgLoadError = (event: Event) => {
  if ((event.target as HTMLElement)?.tagName === "IMG") {
    console.log("[ChapterContent]: IMG Load Error, replace src:",
      (event.target as HTMLImageElement)?.getAttribute("src"), "=>",
      API.getProxyImageUrl(
        bookUrl.value,
        (event.target as HTMLImageElement)?.getAttribute("src") ?? "",
        readWidth.value,
      )
    )
    proxyImage(event)
  }
}

const canSyncParagraphs = computed(() =>
  props.offsetMap?.exact === true && props.offsetMap.paragraphs.length === props.contents.length,
)

const titleRef = ref<HTMLElement>()
const paragraphRef = ref<HTMLParagraphElement[]>()
const scrollToReadedLength = (length: number) => {
  if (!length || !canSyncParagraphs.value) return
  const paragraphs = props.offsetMap!.paragraphs
  for (let index = paragraphs.length - 1; index >= 0; index--) {
    const { nativeStart, nativeEnd } = paragraphs[index]
    if (nativeStart <= Math.abs(length) && nativeEnd > nativeStart) {
      const target = paragraphRef.value?.[index]
      if (target) jump(target, { duration: 0 })
      return
    }
  }
}
const isActiveParagraph = (index: number) =>
  props.readAloudEnabled === true && props.activeParagraphIndex === index

const scrollToParagraphVisible = (paragraphIndex: number, bottomObstructionPx = 96) => {
  const target = paragraphRef.value?.[paragraphIndex]
  if (!target) return
  const rect = target.getBoundingClientRect()
  const topSafe = 68
  const bottomSafe = Math.max(topSafe + 60, window.innerHeight - bottomObstructionPx)
  if (rect.top >= topSafe && rect.bottom <= bottomSafe) {
    return
  }
  const rawDelta =
    rect.top < topSafe
      ? rect.top - topSafe - 16
      : rect.bottom - bottomSafe + 16
  const maxDownDelta = Math.max(0, rect.top - topSafe - 8)
  const delta = rawDelta > 0 ? Math.min(rawDelta, maxDownDelta) : rawDelta
  if (Math.abs(delta) < 1) return
  window.scrollBy({ top: delta, behavior: 'smooth' })
}

// 触屏在朗读状态下点段落：弹出"从这段读"浮层（不占版面），并吞掉这次点击的翻页/工具栏切换
const CHIP_AUTO_HIDE_MS = 4000
const readAloudChip = ref<{ index: number; top: number; left: number } | null>(null)
let paraTap: { index: number; x: number; y: number } | null = null
let chipTimer: ReturnType<typeof setTimeout> | null = null

const hideChip = () => {
  if (chipTimer) clearTimeout(chipTimer)
  chipTimer = null
  if (!readAloudChip.value) return
  readAloudChip.value = null
  window.removeEventListener('scroll', hideChip)
  document.removeEventListener('pointerdown', onDocumentPointerDown, true)
}

// 捕获阶段先于浮层自身的点击：落在浮层上的按下不能收起浮层
const onDocumentPointerDown = (event: PointerEvent) => {
  if ((event.target as HTMLElement | null)?.closest?.('.para-read-chip')) return
  hideChip()
}

const onParaPointerDown = (event: PointerEvent, index: number) => {
  paraTap = null
  if (!props.readAloudEnabled || !props.readAloudMode || event.pointerType === 'mouse') return
  if ((event.target as HTMLElement)?.closest('a, .para-read-aloud-btn, .para-read-chip')) return
  paraTap = { index, x: event.clientX, y: event.clientY }
}

const onParaPointerMove = (event: PointerEvent) => {
  if (paraTap && (Math.abs(event.clientX - paraTap.x) > 8 || Math.abs(event.clientY - paraTap.y) > 8)) {
    paraTap = null
  }
}

const onParaClick = (event: MouseEvent, index: number) => {
  const tap = paraTap
  paraTap = null
  if (!tap || tap.index !== index || !props.readAloudMode) return
  event.stopPropagation()
  hideChip()
  const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
  const halfChip = 56
  readAloudChip.value = {
    index,
    top: tap.y - rect.top,
    left: Math.min(Math.max(tap.x - rect.left, halfChip), Math.max(rect.width - halfChip, halfChip)),
  }
  window.addEventListener('scroll', hideChip, { passive: true })
  // 下一次在浮层以外的按下（点别的段落、点空白）先收起浮层
  document.addEventListener('pointerdown', onDocumentPointerDown, true)
  chipTimer = setTimeout(hideChip, CHIP_AUTO_HIDE_MS)
}

const startFromChip = (index: number) => {
  hideChip()
  emit('startReadAloudFromParagraph', props.chapterIndex, index)
}

defineExpose({
  scrollToReadedLength,
  scrollToParagraphVisible,
})
let intersectionObserver: IntersectionObserver | null = null
const emit = defineEmits<{
  readedLengthChange: [chapterIndex: number, position: number]
  startReadAloudFromParagraph: [chapterIndex: number, paragraphIndex: number]
}>()
onMounted(() => {
  intersectionObserver = new IntersectionObserver(
    entries => {
      for (const { target, isIntersecting } of entries) {
        const position = (target as HTMLElement).dataset.chapterpos
        if (isIntersecting && position !== undefined && props.progressEnabled) {
          emit('readedLengthChange', props.chapterIndex, Number(position))
        }
      }
    },
    {
      rootMargin: `0px 0px -${window.innerHeight - 24}px 0px`,
    },
  )
  intersectionObserver.observe(titleRef.value!)
  paragraphRef.value!.forEach(element => {
    intersectionObserver!.observe(element)
  })
})

onUnmounted(() => {
  hideChip()
  intersectionObserver?.disconnect()
  intersectionObserver = null
})
</script>

<style lang="scss" scoped>
.chapter-para {
  position: relative;
  /* 左右对称的内边距/负外边距只为朗读高亮留出底色边缘，不改变正文宽度 */
  padding: 2px 10px;
  margin: 0 -10px;
  border-radius: 6px;
  transition: background-color 0.2s ease;

  &.is-read-aloud-active {
    background: rgba(64, 158, 255, 0.14);
    box-shadow: inset 3px 0 0 var(--web-primary, #409eff);
  }

  &:hover .para-read-aloud-btn,
  &:focus-within .para-read-aloud-btn,
  &.is-read-aloud-active .para-read-aloud-btn {
    opacity: 0.85;
  }
}

.para-read-aloud-btn {
  position: absolute;
  top: 4px;
  right: 4px;
  width: 24px;
  height: 24px;
  padding: 0;
  border: 1px solid rgba(128, 128, 128, 0.28);
  border-radius: 50%;
  background: rgba(255, 255, 255, 0.8);
  color: var(--web-primary, #409eff);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  opacity: 0;
  transition: opacity 0.15s ease;

  &:focus-visible {
    opacity: 1;
    outline: 2px solid var(--web-primary, #409eff);
  }

  /* 宽屏放进正文栏外侧的页边（.chapter 两侧 65px），不遮挡也不挤压正文 */
  @media screen and (min-width: 777px) {
    right: -34px;
  }

  /* 无悬停能力的触屏设备不显示：改用点段落弹出的浮层 */
  @media (hover: none) {
    display: none;
  }
}

.para-read-chip {
  position: absolute;
  z-index: 5;
  transform: translate(-50%, calc(-100% - 10px));
  padding: 6px 14px;
  border: none;
  border-radius: 16px;
  background: var(--web-primary, #409eff);
  color: #fff;
  font-size: 14px;
  line-height: 20px;
  white-space: nowrap;
  box-shadow: 0 2px 10px rgba(0, 0, 0, 0.18);
  cursor: pointer;
}
.title {
  margin-bottom: 57px;
  font:
    24px / 32px PingFangSC-Regular,
    HelveticaNeue-Light,
    'Helvetica Neue Light',
    'Microsoft YaHei',
    sans-serif;
}

p {
  display: block;
  word-wrap: break-word;
  /*   word-break: break-all; */
  letter-spacing: calc(v-bind('props.spacing.letter') * 1em);
  line-height: calc(1 + v-bind('props.spacing.line'));
  margin: calc(v-bind('props.spacing.paragraph') * 1em) 0;

  :deep(img) {
    height: 1em;
  }
}

.full {
  display: block;
  width: 100%;
}
</style>
