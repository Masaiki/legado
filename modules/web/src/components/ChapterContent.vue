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
    @pointerup="cancelParaLongPress"
    @pointercancel="cancelParaLongPress"
  >
    <img
      class="full"
      v-if="/^\s*<img[^>]*src[^>]+>$/.test(String(para))"
      :src="getImageSrc(para)"
      @error.once="proxyImage"
      loading="lazy"
    />
    <p v-else :style="{ fontFamily, fontSize }" v-html="replaceImage(para)" @error.capture="handleImgLoadError" />
    <button
      v-if="readAloudEnabled"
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
}>()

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

let longPressTimer: ReturnType<typeof setTimeout> | null = null
let longPressOrigin: { x: number; y: number } | null = null

const cancelParaLongPress = () => {
  if (longPressTimer) {
    clearTimeout(longPressTimer)
    longPressTimer = null
  }
  longPressOrigin = null
}

const onParaPointerDown = (event: PointerEvent, index: number) => {
  if (!props.readAloudEnabled || event.button !== 0) return
  if ((event.target as HTMLElement)?.closest('.para-read-aloud-btn')) return
  cancelParaLongPress()
  longPressOrigin = { x: event.clientX, y: event.clientY }
  longPressTimer = setTimeout(() => {
    cancelParaLongPress()
    emit('startReadAloudFromParagraph', props.chapterIndex, index)
  }, 550)
}

const onParaPointerMove = (event: PointerEvent) => {
  if (!longPressOrigin) return
  if (
    Math.abs(event.clientX - longPressOrigin.x) > 8 ||
    Math.abs(event.clientY - longPressOrigin.y) > 8
  ) {
    cancelParaLongPress()
  }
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
  cancelParaLongPress()
  intersectionObserver?.disconnect()
  intersectionObserver = null
})
</script>

<style lang="scss" scoped>
.chapter-para {
  position: relative;
  padding: 2px 28px 2px 10px;
  margin-left: -10px;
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
