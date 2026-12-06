<template>
  <div
    class="chapter-wrapper"
    :style="bodyTheme"
    :class="{ night: isNight, day: !isNight }"
    @click="handleWrapperClick"
  >
    <div class="tool-bar" :style="leftBarTheme" @click.stop>
      <div class="tools">
        <div class="tool-icon" title="返回上一页" @click.stop="goBack">
          <div class="iconfont">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" width="18" height="18" style="vertical-align: middle;">
              <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M10 19l-7-7m0 0l7-7m-7 7h18" />
            </svg>
          </div>
          <div class="icon-text">返回</div>
        </div>
        <div class="tool-icon" @click.stop="popCataVisible = !popCataVisible">
          <div class="iconfont">&#58905;</div>
          <div class="icon-text">目录</div>
        </div>
        <div class="tool-icon" @click.stop="readSettingsVisible = !readSettingsVisible">
          <div class="iconfont">&#58971;</div>
          <div class="icon-text">设置</div>
        </div>
        <div class="tool-icon" title="刷新正文" @click.stop="reParseCurrentChapter">
          <div class="iconfont">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" width="16" height="16" style="vertical-align: middle;">
              <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
            </svg>
          </div>
          <div class="icon-text">刷新</div>
        </div>
        <div class="tool-icon" :class="{ 'no-point': false }" @click="toTop">
          <div class="iconfont">&#58914;</div>
          <div class="icon-text">顶部</div>
        </div>
        <div class="tool-icon" :class="{ 'no-point': false }" @click="toBottom">
          <div class="iconfont">&#58915;</div>
          <div class="icon-text">底部</div>
        </div>
        <div
          v-if="effectiveMode === 'text'"
          class="tool-icon"
          :class="{ 'is-read-aloud-on': readAloud.isActive.value }"
          role="button"
          tabindex="0"
          aria-label="朗读"
          title="朗读"
          data-testid="read-aloud-entry"
          @click.stop="readAloud.togglePanel()"
          @keydown.enter.stop.prevent="readAloud.togglePanel()"
        >
          <div class="iconfont">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" width="16" height="16" style="vertical-align: middle;">
              <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M3 18v-6a9 9 0 0 1 18 0v6" />
              <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M21 19a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3zM3 19a2 2 0 0 0 2 2h1a2 2 0 0 0 2-2v-3a2 2 0 0 0-2-2H3z" />
            </svg>
          </div>
          <div class="icon-text">朗读</div>
        </div>
      </div>
    </div>
    <div class="read-bar" :style="rightBarTheme" @click.stop>
      <div class="tools">
        <div class="tool-icon" title="上一章" :class="{ 'no-point': noPoint }" @click.stop="toPreChapter">
          <div class="iconfont">&#58920;</div>
          <span v-if="miniInterface">上一章</span>
        </div>
        <div class="tool-icon" title="下一章" :class="{ 'no-point': noPoint }" @click.stop="toNextChapter">
          <span v-if="miniInterface">下一章</span>
          <div class="iconfont">&#58913;</div>
        </div>
      </div>
    </div>

    <BookCatalogDialog
      v-model:visible="popCataVisible"
      :catalog="catalog"
      :currentChapterIndex="chapterIndex"
      :isNight="isNight"
      @select="onSelectCatalogChapter"
    />

    <div v-if="readSettingsVisible" class="web-dialog-overlay" @click.self="readSettingsVisible = false">
      <div class="web-dialog popup" :style="{ background: popupColor, maxWidth: popupWidth + 'px' }">
        <read-settings />
      </div>
    </div>

    <div class="chapter" ref="content" :style="chapterTheme" :class="effectiveMode + '-mode'">
      <div class="content">
        <div class="top-bar" ref="top" :class="{ compact: effectiveMode !== 'text' }"></div>

        <!-- 漫画模式: 垂直瀑布流居中平铺 -->
        <comic-reader
          ref="comicRef"
          v-if="effectiveMode === 'comic'"
          :chapterIndex="chapterIndex"
          :title="currentChapterTitle"
          :contents="currentChapterRawContent"
          :bookUrl="store.readingBook.bookUrl"
          :origin="store.readingBook.origin"
          :hasImageDecode="hasImageDecode"
          :readWidth="store.config.readWidth"
          :initialPos="comicRestorePos"
          :progressEnabled="scrollProgressEnabled"
          @toggleToolbar="showToolBar = !showToolBar"
          @reParse="reParseCurrentChapter"
          @prevChapter="toPreChapter"
          @nextChapter="toNextChapter"
          @pageChange="onComicPageChange"
          @userScroll="allowUserScrollProgress"
        />

        <!-- 音频模式: 极简有声播放器 -->
        <audio-reader
          v-else-if="effectiveMode === 'audio'"
          :chapterIndex="chapterIndex"
          :title="currentChapterTitle"
          :contents="currentChapterRawContent"
          :bookName="store.readingBook.name"
          :author="store.readingBook.author"
          :coverUrl="store.readingBook.coverUrl"
          :origin="store.readingBook.origin"
          :catalog="catalog"
          :initialPos="chapterPos"
          @toggleToolbar="showToolBar = !showToolBar"
          @prevChapter="toPreChapter"
          @nextChapter="toNextChapter"
          @saveProgress="onAudioProgress"
          @reParse="reParseCurrentChapter"
        />

        <!-- 视频模式: 简单原生视频播放器 -->
        <video-reader
          v-else-if="effectiveMode === 'video'"
          :chapterIndex="chapterIndex"
          :title="currentChapterTitle"
          :contents="currentChapterRawContent"
          :bookName="store.readingBook.name"
          :origin="store.readingBook.origin"
          :catalog="catalog"
          @toggleToolbar="showToolBar = !showToolBar"
          @prevChapter="toPreChapter"
          @nextChapter="toNextChapter"
          @reParse="reParseCurrentChapter"
        />

        <!-- 文本模式 (默认) -->
        <template v-else>
          <div
            v-for="data in chapterData"
            :key="data.index"
            ref="chapter"
          >
            <chapter-content
              ref="chapterRef"
              :chapterIndex="data.index"
              :contents="data.content"
              :title="data.title"
              :offsetMap="data.offsetMap"
              :progressEnabled="scrollProgressEnabled"
              :spacing="store.config.spacing"
              :fontSize="fontSize"
              :fontFamily="fontFamily"
              :hasImageDecode="hasImageDecode"
              :activeParagraphIndex="
                readAloud.activeChapterIndex.value === data.index
                  ? readAloud.activeParagraphIndex.value
                  : null
              "
              :readAloudEnabled="effectiveMode === 'text'"
              :readAloudMode="readAloud.panelOpen.value || readAloud.isActive.value"
              @readedLengthChange="onReadedLengthChange"
              @startReadAloudFromParagraph="(cIdx, pIdx) => readAloud.playFromParagraph(pIdx, cIdx)"
              v-if="showContent"
            />
          </div>
          <div class="loading" ref="loading"></div>
        </template>

        <div
          class="bottom-bar"
          ref="bottom"
          :class="{
            compact: effectiveMode !== 'text',
            'with-read-aloud-panel': effectiveMode === 'text' && readAloud.panelOpen.value,
          }"
          :style="bottomBarStyle"
        ></div>
      </div>
    </div>

    <read-aloud-panel
      v-if="effectiveMode === 'text'"
      :visible="readAloud.panelOpen.value"
      :isNight="isNight"
      :popupColor="popupColor"
      :maxWidthPx="miniInterface ? undefined : store.config.readWidth"
      :status="readAloud.status.value"
      :needsUserAction="readAloud.snapshot.value.needsUserAction"
      :error="readAloud.snapshot.value.error"
      :settings="readAloud.settings.value"
      :chapterTitle="currentChapterTitle"
      :chapterIndex="readAloud.activeChapterIndex.value ?? chapterIndex"
      :totalChapters="catalog.length"
      :paragraphIndex="readAloud.activeParagraphIndex.value"
      :followPausedByScroll="readAloud.followPausedByScroll.value"
      :capabilitiesStatus="readAloud.capabilitiesStatus.value"
      :capabilitiesError="readAloud.capabilitiesError.value"
      :edgeAvailability="readAloud.edgeAvailability.value"
      :httpAvailability="readAloud.httpAvailability.value"
      :systemAvailable="readAloud.systemCapabilities.value.available"
      :edgeVoices="readAloud.edgeVoices.value"
      :httpSources="readAloud.httpSources.value"
      :systemVoices="readAloud.systemVoices.value"
      :systemLanguages="readAloud.systemLanguages.value"
      :systemLangFilter="readAloud.systemLangFilter.value"
      :filteredSystemVoices="readAloud.filteredSystemVoices.value"
      :sleepTimerMode="readAloud.sleepTimerMode.value"
      :sleepRemainingMs="readAloud.sleepRemainingMs.value"
      :isPreviewing="readAloud.isPreviewing.value"
      :previewError="readAloud.previewError.value"
      @togglePlay="readAloud.togglePlayPause()"
      @stop="readAloud.stop()"
      @prev="readAloud.prevSegment()"
      @next="readAloud.nextSegment()"
      @retry="readAloud.retry()"
      @toggleExpand="readAloud.toggleExpanded()"
      @close="readAloud.closePanel()"
      @resumeFollow="readAloud.resumeFollow()"
      @selectEngine="readAloud.selectEngine($event)"
      @updateSettings="readAloud.updateSettings($event)"
      @updateSystemLangFilter="readAloud.systemLangFilter.value = $event"
      @setSleepTimer="readAloud.setSleepTimer($event)"
      @preview="readAloud.previewVoice()"
      @stopPreview="readAloud.stopPreview()"
      @heightChange="onReadAloudPanelHeightChange"
    />
  </div>
</template>

<script setup lang="ts">
import jump from '@/plugins/jump'
import settings from '@/config/themeConfig'
import API from '@api'
import type { BookContentOffsetMap } from '@/api/api'
import { getBookContentWithOffsetMap } from '@/api/bookContent'
import { useLoading } from '@/hooks/loading'
import { useReadAloud } from '@/composables/useReadAloud'
import type { LoadedChapterInput } from '@/readAloud'
import { useThrottleFn } from '@vueuse/shared'
import { isNullOrBlank } from '@/utils/utils'
import { toast } from '@/utils/toast'
import { msgbox } from '@/utils/toast'
import ComicReader from '@/components/ComicReader.vue'
import AudioReader from '@/components/AudioReader.vue'
import VideoReader from '@/components/VideoReader.vue'
import ChapterContent from '@/components/ChapterContent.vue'
import BookCatalogDialog from '@/components/BookCatalogDialog.vue'
import ReadAloudPanel from '@/components/ReadAloudPanel.vue'

const content = ref()
const { isLoading, loadingWrapper } = useLoading(content, '正在获取信息')
const store = useBookStore()

const {
  catalog,
  miniInterface,
  showContent,
  progressConflict,
  theme,
  isNight,
} = storeToRefs(store)

const popCataVisible = ref(false)
const readSettingsVisible = ref(false)

const onSelectCatalogChapter = (index: number) => {
  popCataVisible.value = false
  if (readAloud.isActive.value) void readAloud.stop()
  navigateToChapter(index)
}

const bookType = ref<number>(0)
const bookSourceType = ref<number | undefined>(undefined)
const currentBookSource = ref<any>(null)
const hasImageDecode = computed(() => {
  const decode = currentBookSource.value?.contentRule?.imageDecode
  return Boolean(decode && typeof decode === 'string' && decode.trim().length > 0)
})

const chapterPos = computed({
  get: () => store.readingBook.chapterPos,
  set: value => (store.readingBook.chapterPos = value),
})
const chapterIndex = computed({
  get: () => store.readingBook.chapterIndex,
  set: value => (store.readingBook.chapterIndex = value),
})
const isSeachBook = computed({
  get: () => store.readingBook.isSeachBook,
  set: value => (store.readingBook.isSeachBook = value),
})

watch(
  () => store.readingBook,
  book => {
    localStorage.setItem('readingRecent', JSON.stringify(book))
    sessionStorage.setItem('chapterIndex', book.chapterIndex.toString())
    sessionStorage.setItem('chapterPos', book.chapterPos.toString())
  },
  { deep: 1 },
)

const chapterData = ref<{
  index: number
  content: string[]
  title: string
  rawContent?: string
  offsetMap?: BookContentOffsetMap
}[]>([])
const userScrolling = ref(false)
const scrollProgressEnabled = computed(() => userScrolling.value && store.progressOwner === 'scroll')
let progressEpoch = 0
watch(() => store.progressOwner, () => {
  userScrolling.value = false
  progressEpoch++
}, { flush: 'sync' })
let mappingWarningShown = false

const onScrollbarPointer = (event: PointerEvent) => {
  if (event.clientX >= document.documentElement.clientWidth) allowUserScrollProgress()
}

const allowUserScrollProgress = () => {
  if (store.progressOwner === 'scroll' && showContent.value) userScrolling.value = true
  if (store.progressOwner === 'readAloud') readAloud.onUserScrollGesture()
}

const currentChapterItem = computed(() => {
  return chapterData.value.find(c => c.index === chapterIndex.value) || chapterData.value[0]
})
const currentChapterTitle = computed(() => {
  return currentChapterItem.value?.title || catalog.value[chapterIndex.value]?.title || ''
})
const currentChapterRawContent = computed(() => {
  return currentChapterItem.value?.rawContent || currentChapterItem.value?.content || []
})

const effectiveMode = computed<'text' | 'comic' | 'audio' | 'video'>(() => {
  // 1. 严格依据书籍类型标志位 (BookType 掩码，对齐 Legado 原版: 2048 视频, 32 音频, 64 图片/漫画, 8 文本)
  const bType = bookType.value || store.readingBook.type || 0
  if (bType > 0) {
    if ((bType & 2048) !== 0) return 'video'
    if ((bType & 32) !== 0) return 'audio'
    if ((bType & 64) !== 0) return 'comic'
    if ((bType & 8) !== 0) return 'text'
  }

  // 2. 兜底依据书源声明类型 (BookSourceType: 0: 文本, 1: 音频, 2: 漫画, 4: 视频)
  if (typeof bookSourceType.value === 'number') {
    if (bookSourceType.value === 1) return 'audio'
    if (bookSourceType.value === 2) return 'comic'
    if (bookSourceType.value === 4) return 'video'
    if (bookSourceType.value === 0) return 'text'
  }

  // 默认文本模式 (小说)
  return 'text'
})

const infiniteLoading = computed(() => store.config.infiniteLoading)
let scrollObserver: IntersectionObserver | null
const loading = ref()
watchEffect(() => {
  if (effectiveMode.value !== 'text' || !infiniteLoading.value) {
    scrollObserver?.disconnect()
  } else {
    if (loading.value) scrollObserver?.observe(loading.value)
  }
})
const loadMore = () => {
  const index = chapterData.value.slice(-1)[0].index
  if (catalog.value.length - 1 > index) {
    getContent(index + 1, false)
  }
}
const onReachBottom = (entries: IntersectionObserverEntry[]) => {
  if (isLoading.value) return
  for (const { isIntersecting } of entries) {
    if (!isIntersecting) return
    loadMore()
  }
}

const fontFamily = computed(() => {
  if (store.config.font >= 0) {
    return settings.fonts[store.config.font]
  }
  return store.config.customFontName
})
const fontSize = computed(() => {
  return store.config.fontSize + 'px'
})

const bodyColor = computed(() => settings.themes[theme.value].body)
const chapterColor = computed(() => settings.themes[theme.value].content)
const popupColor = computed(() => settings.themes[theme.value].popup)

const readWidth = computed(() => {
  if (!miniInterface.value) {
    return store.config.readWidth - 130 + 'px'
  } else {
    return window.innerWidth + 'px'
  }
})
const popupWidth = computed(() => {
  if (!miniInterface.value) {
    return store.config.readWidth - 33
  } else {
    return window.innerWidth - 33
  }
})
const bodyTheme = computed(() => {
  return { background: bodyColor.value }
})
const chapterTheme = computed(() => {
  if (effectiveMode.value === 'comic') {
    return {
      background: chapterColor.value,
      width: '100%',
      maxWidth: `${store.config.readWidth}px`,
    }
  }
  if (effectiveMode.value !== 'text') {
    return {
      background: chapterColor.value,
      width: '100%',
      maxWidth: '100%',
    }
  }
  return { background: chapterColor.value, width: readWidth.value }
})
const showToolBar = ref(false)

const scrollPageUp = () => {
  const currentScroll = document.documentElement.scrollTop || window.scrollY
  if (currentScroll <= 10) {
    toPreChapter()
  } else {
    allowUserScrollProgress()
    jump(0 - document.documentElement.clientHeight + 100, {
      duration: store.config.jumpDuration || 300,
    })
  }
}

const scrollPageDown = () => {
  const currentScroll = document.documentElement.scrollTop || window.scrollY
  const maxScroll = document.documentElement.scrollHeight - document.documentElement.clientHeight
  if (currentScroll >= maxScroll - 10) {
    toNextChapter()
  } else {
    allowUserScrollProgress()
    jump(document.documentElement.clientHeight - 100, {
      duration: store.config.jumpDuration || 300,
    })
  }
}

const handleWrapperClick = (e: MouseEvent) => {
  const target = e.target as HTMLElement
  if (
    target.closest(
      '.tool-bar, .read-bar, .web-dialog, .web-dialog-overlay, .catalog-dialog-mask, .comic-reader, .audio-reader, .video-reader, .read-aloud-panel, .para-read-aloud-btn, .para-read-chip'
    )
  ) {
    return
  }

  // 漫画模式已由 comic-reader 内部自行处理左中右点击
  if (effectiveMode.value === 'comic') {
    return
  }

  // 音频和视频模式点击外层空白区域直接切换工具栏，不触发翻页滚动
  if (effectiveMode.value === 'audio' || effectiveMode.value === 'video') {
    showToolBar.value = !showToolBar.value
    return
  }

  const clickX = e.clientX
  const clickY = e.clientY
  const windowWidth = window.innerWidth
  const leftThreshold = windowWidth * 0.33
  const rightThreshold = windowWidth * 0.67

  // 1. 若在宽屏下点击视口绝对左上角 (用户习惯寻找返回按钮的区域)，直接触发返回
  if (clickY <= 64 && clickX <= 140) {
    goBack()
    return
  }

  // 2. 屏幕顶部 48px 内属于操作栏安全区，不误触翻页，仅切换工具栏显隐
  if (clickY <= 48) {
    showToolBar.value = !showToolBar.value
    return
  }

  if (clickX < leftThreshold) {
    // 点击左侧：上一页 / 向上翻页
    scrollPageUp()
  } else if (clickX > rightThreshold) {
    // 点击右侧：下一页 / 向下翻页
    scrollPageDown()
  } else {
    // 点击中间：呼出 / 隐藏工具栏
    showToolBar.value = !showToolBar.value
  }
}
const leftBarTheme = computed(() => {
  return {
    background: popupColor.value,
    marginLeft: miniInterface.value
      ? 0
      : -(store.config.readWidth / 2 + 68) + 'px',
    display: miniInterface.value && !showToolBar.value ? 'none' : 'block',
  }
})
const rightBarTheme = computed(() => {
  return {
    background: popupColor.value,
    marginRight: miniInterface.value
      ? 0
      : -(store.config.readWidth / 2 + 52) + 'px',
    display: miniInterface.value && !showToolBar.value ? 'none' : 'block',
  }
})

const onResize = () => {
  store.setMiniInterface(window.innerWidth < 776)
  const width = store.config.readWidth
  checkPageWidth(width)
  reensureActiveParagraphVisible()
}
const checkPageWidth = (readWidth: number) => {
  if (store.miniInterface) return
  if (readWidth < 640) store.config.readWidth = 640
  if (readWidth + 2 * 68 > window.innerWidth) store.config.readWidth -= 160
}
watch(
  () => store.config.readWidth,
  width => checkPageWidth(width),
)
const top = ref()
const bottom = ref()
const toTop = () => {
  allowUserScrollProgress()
  jump(top.value)
}
const toBottom = () => {
  allowUserScrollProgress()
  jump(bottom.value)
}

const router = useRouter()
const toShelf = () => router.push('/shelf')
const goBack = () => {
  if (window.history.state?.back) {
    router.back()
  } else {
    router.push('/shelf')
  }
}

let contentGeneration = 0

const noPoint = ref(true)
const comicRef = ref<InstanceType<typeof ComicReader> | null>(null)
const comicRestorePos = ref(0)
const getContent = (
  index: number, reloadChapter = true, position = 0, refresh = false, recordChapter = false,
): Promise<boolean> => {
  if (catalog.value.length === 0) {
    console.warn('[BookChapter] 目录尚未就绪，暂不获取正文')
    return Promise.resolve(false)
  }
  const currentGeneration = ++contentGeneration
  const loadingProgressEpoch = progressEpoch
  if (reloadChapter) {
    userScrolling.value = false
    store.setShowContent(false)
  }
  const bookUrl = store.readingBook.bookUrl
  // 后端 (GSON) 省略零值字段: 首章 index:0 不出现在 JSON → 用目录行号兜底
  const chapterItem = catalog.value[index]
  const title = chapterItem?.title || ''
  const targetChapterIndex = chapterItem?.index ?? index

  const load = effectiveMode.value === 'text' ? API.getBookContentWithOffsetMap : API.getBookContent
  return loadingWrapper(
    load(bookUrl, store.readingBook.origin, targetChapterIndex, refresh).then(
      res => {
        if (currentGeneration !== contentGeneration || bookUrl !== store.readingBook.bookUrl) {
          return false
        }
        if (res.data.isSuccess) {
          const result = res.data.data
          const offsetMap = typeof result === 'string' ? undefined : result
          const data = offsetMap?.content ?? String(result)
          const content = data.split(/\n+/)
          if (reloadChapter) {
            chapterData.value = []
            comicRestorePos.value = Math.abs(position)
            if (store.progressOwner === 'scroll') {
              chapterIndex.value = index
              chapterPos.value = position
            }
            jump(top.value, { duration: 0 })
          }
          chapterData.value.push({ index, content, title: offsetMap?.displayTitle ?? title, rawContent: data, offsetMap })
          if (reloadChapter && effectiveMode.value === 'text') {
            if (!offsetMap?.exact && !mappingWarningShown) {
              mappingWarningShown = true
              toast.warning('该书进度只能按章同步')
            }
            toChapterPos(position)
          } else if (reloadChapter && effectiveMode.value === 'comic') {
            nextTick(() => comicRef.value?.scrollToPage(position))
          }
          if (recordChapter && store.progressOwner === 'scroll' && loadingProgressEpoch === progressEpoch) {
            store.recordReadingProgress(index, position)
            void store.saveBookProgress()
          }
          store.setContentLoading(true)
          noPoint.value = false
          store.setShowContent(true)
          return true
        } else {
          toast.error(res.data.errorMsg)
          if (chapterData.value.length === 0) {
            const content = [res.data.errorMsg]
            chapterData.value.push({ index, content, title, rawContent: res.data.errorMsg })
          }
          store.setContentLoading(true)
          noPoint.value = false
          store.setShowContent(true)
          return false
        }
      },
      () => {
        if (currentGeneration !== contentGeneration || bookUrl !== store.readingBook.bookUrl) {
          return false
        }
        toast.error('获取章节内容失败！')
        if (chapterData.value.length === 0) {
          const content = ['获取章节内容失败！']
          chapterData.value.push({ index, content, title, rawContent: '获取章节内容失败！' })
        }
        store.setShowContent(true)
        return false
      },
    ),
  ) as Promise<boolean>
}

const reParseCurrentChapter = () => {
  if (catalog.value.length === 0) return
  void readAloud.stop()
  toast.info('正在刷新当前章节正文...')
  // 保留当前阅读位置（stop 已同步把朗读的最终位置写回 readingBook），否则刷新会把进度覆盖为章首
  getContent(chapterIndex.value, true, store.readingBook.chapterPos, true)
}

const chapter = ref()
const chapterRef = ref()
const toChapterPos = (pos: number) => {
  nextTick(() => {
    if (chapterRef.value && chapterRef.value.length === 1 && chapterRef.value[0]?.scrollToReadedLength)
      chapterRef.value[0].scrollToReadedLength(pos)
  })
}

const readAloudPanelHeight = ref(0)

const bottomBarStyle = computed(() => {
  if (effectiveMode.value === 'text' && readAloud.panelOpen.value && readAloudPanelHeight.value > 0) {
    return { height: `${readAloudPanelHeight.value + 32}px` }
  }
  return undefined
})

const scrollToActiveReadAloudParagraph = (targetChapterIdx: number, paragraphIdx: number) => {
  nextTick(() => {
    const comp = Array.isArray(chapterRef.value)
      ? chapterRef.value.find(
          (c: { scrollToParagraphVisible?: (p: number, b: number) => void } | null, i: number) =>
            chapterData.value[i]?.index === targetChapterIdx,
        )
      : chapterRef.value
    const fallbackReserve = readAloud.settings.value.panel.expanded ? 360 : 112
    const bottomReserve = readAloud.panelOpen.value
      ? Math.max(32, (readAloudPanelHeight.value || fallbackReserve) + 16)
      : 32
    comp?.scrollToParagraphVisible?.(paragraphIdx, bottomReserve)
  })
}

const reensureActiveParagraphVisible = () => {
  if (
    effectiveMode.value !== 'text' ||
    !readAloud.settings.value.follow ||
    readAloud.followPausedByScroll.value ||
    readAloud.activeParagraphIndex.value === null
  ) {
    return
  }
  const targetChapterIdx = readAloud.activeChapterIndex.value ?? chapterIndex.value
  scrollToActiveReadAloudParagraph(targetChapterIdx, readAloud.activeParagraphIndex.value)
}

const onReadAloudPanelHeightChange = (height: number) => {
  readAloudPanelHeight.value = height
  nextTick(() => {
    reensureActiveParagraphVisible()
  })
}

const loadChapterForReadAloud = async (
  arrayIndex: number,
  signal: AbortSignal,
): Promise<LoadedChapterInput | null> => {
  const chapItem = catalog.value[arrayIndex]
  if (!chapItem) return null
  const bookKey = store.readingBook.bookUrl
  const existing = chapterData.value.find(c => c.index === arrayIndex)
  if (existing) {
    if (existing.offsetMap) {
      return {
        bookKey,
        chapterIndex: arrayIndex,
        offsetMap: existing.offsetMap,
        title: existing.title,
      }
    }
    return {
      bookKey,
      chapterIndex: arrayIndex,
      contentRevision: `legacy-${arrayIndex}-${existing.content.length}`,
      paragraphs: existing.content,
      bodyOffset: 0,
      title: existing.title,
    }
  }

  const targetChapterIndex = chapItem.index ?? arrayIndex
  const res = await getBookContentWithOffsetMap(
    bookKey,
    store.readingBook.origin,
    targetChapterIndex,
    { signal },
  )
  if (res.kind === 'offsetMap') {
    return {
      bookKey,
      chapterIndex: arrayIndex,
      offsetMap: res.data,
      title: res.data.displayTitle || chapItem.title,
    }
  }
  return {
    bookKey,
    chapterIndex: arrayIndex,
    contentRevision: `legacy-${arrayIndex}-${res.content.length}`,
    paragraphs: res.content.split(/\n+/),
    bodyOffset: 0,
    title: chapItem.title,
  }
}

const syncDisplayedChapterForReadAloud = async (
  arrayIndex: number,
  loaded: LoadedChapterInput,
) => {
  const chapTitle = loaded.title || catalog.value[arrayIndex]?.title || ''
  contentGeneration++
  chapterIndex.value = arrayIndex
  if ('offsetMap' in loaded) {
    const content = loaded.offsetMap.content.split(/\n+/)
    chapterData.value = [
      {
        index: arrayIndex,
        content,
        title: loaded.offsetMap.displayTitle || chapTitle,
        rawContent: loaded.offsetMap.content,
        offsetMap: loaded.offsetMap,
      },
    ]
  } else {
    chapterData.value = [
      {
        index: arrayIndex,
        content: [...loaded.paragraphs],
        title: chapTitle,
        rawContent: loaded.paragraphs.join('\n'),
      },
    ]
  }
  store.setContentLoading(true)
  noPoint.value = false
  store.setShowContent(true)
  await nextTick()
  jump(top.value, { duration: 0 })
}

const readAloud = useReadAloud({
  isTextMode: computed(() => effectiveMode.value === 'text'),
  bookUrl: computed(() => store.readingBook.bookUrl),
  bookName: computed(() => store.readingBook.name),
  bookAuthor: computed(() => store.readingBook.author),
  bookCoverUrl: computed(() => store.readingBook.coverUrl),
  catalog,
  currentChapterIndex: chapterIndex,
  currentChapterPos: chapterPos,
  loadChapterForReadAloud,
  syncDisplayedChapter: syncDisplayedChapterForReadAloud,
  scrollToParagraph: scrollToActiveReadAloudParagraph,
})

const onComicPageChange = (_cIndex: number, pageIndex: number) => {
  store.recordReadingProgress(chapterIndex.value, pageIndex)
  saveBookProgressThrottle()
}

const onAudioProgress = (posSec: number, targetChapterIndex?: number) => {
  if (typeof targetChapterIndex === 'number' && targetChapterIndex !== chapterIndex.value) return
  store.recordReadingProgress(chapterIndex.value, posSec)
  saveBookProgressThrottle()
}

const saveBookProgressThrottle = useThrottleFn(
  () => store.saveBookProgress(),
  60000,
  true,
)

const onReadedLengthChange = (index: number, pos: number) => {
  if (!scrollProgressEnabled.value) return
  store.recordReadingProgress(index, pos)
  saveBookProgressThrottle()
}

watchEffect(() => {
  document.title = currentChapterTitle.value || document.title
})

const onPageHide = () => {
  readAloud.stopSyncForPageHide()
  store.flushBookProgressBeacon()
}
// 切后台只落盘进度、不停止朗读（浏览器允许时继续后台播放）；回前台检查服务端是否有其他设备的新进度
const onVisibilityChange = () => {
  if (document.visibilityState === 'hidden') {
    void store.saveBookProgress()
  } else if (document.visibilityState === 'visible') {
    if (!progressReady.value) return
    if (store.progressConflict) {
      // 上次跳转失败保留冲突时，回前台允许重新触发一次提示
      promptedConflict = undefined
      void nextTick(() => {
        if (store.progressConflict && progressReady.value) {
          void promptConflictDialog(store.progressConflict)
        }
      })
      return
    }
    void store.checkForegroundProgressConflict()
  }
}

const navigateToChapter = (index: number) => {
  if (!catalog.value[index] || store.progressOwner !== 'scroll') return
  readAloud.cancelPendingPlayback()
  void store.saveBookProgress()
  store.setContentLoading(true)
  getContent(index, true, 0, false, true)
}

const toNextChapter = () => {
  if (chapterIndex.value + 1 < catalog.value.length) navigateToChapter(chapterIndex.value + 1)
  else toast.info('本章是最后一章')
}
const toPreChapter = () => {
  if (chapterIndex.value > 0) navigateToChapter(chapterIndex.value - 1)
  else toast.info('本章是第一章')
}

const formatConflictTime = (ts: number): string => {
  if (!ts || !Number.isFinite(ts)) return '--:--'
  const date = new Date(ts)
  const mm = String(date.getMonth() + 1).padStart(2, '0')
  const dd = String(date.getDate()).padStart(2, '0')
  const hh = String(date.getHours()).padStart(2, '0')
  const min = String(date.getMinutes()).padStart(2, '0')
  return `${mm}-${dd} ${hh}:${min}`
}

const progressReady = ref(false)
let promptedConflict: typeof progressConflict.value
let conflictDialogRunning = false

const promptConflictDialog = async (progress: NonNullable<typeof progressConflict.value>) => {
  if (!progress || progress === promptedConflict || !progressReady.value || conflictDialogRunning) return
  promptedConflict = progress
  conflictDialogRunning = true
  try {
    const promptSessionToken = store.currentSessionToken()
    const promptBookUrl = store.readingBook.bookUrl
    const promptOrigin = store.readingBook.origin || ''
    const wasReadAloudOwner = store.progressOwner === 'readAloud'
    if (wasReadAloudOwner && readAloud.isPlayingOrBuffering.value) {
      readAloud.pause()
    }
    let remoteIndex = catalog.value.findIndex((chapter, i) => (chapter.index ?? i) === progress.durChapterIndex)
    const remoteChapterTitle =
      progress.durChapterTitle?.trim() ||
      (remoteIndex >= 0 ? catalog.value[remoteIndex]?.title : '') ||
      `第 ${progress.durChapterIndex + 1} 章`
    const localChapterTitle =
      currentChapterTitle.value?.trim() ||
      catalog.value[chapterIndex.value]?.title ||
      `第 ${chapterIndex.value + 1} 章`
    const message = `另一设备在 ${formatConflictTime(progress.durChapterTime)} 读到《${remoteChapterTitle}》，当前在《${localChapterTitle}》`
    const decision = await msgbox.confirm(message, '阅读进度', {
      confirmButtonText: '跳过去',
      cancelButtonText: '留在这里',
      closeOnClickModal: false,
    }).catch(reason => (reason === 'cancel' ? 'cancel' : 'dismiss'))

    if (
      store.progressConflict !== progress ||
      store.readingBook.bookUrl !== promptBookUrl ||
      store.currentSessionToken() !== promptSessionToken
    ) return

    if (decision === 'dismiss') {
      store.clearProgressConflict(progress)
      return
    }
    if (decision === 'cancel') {
      if (isComponentMounted) {
        await store.keepProgressConflict(progress)
      } else {
        store.clearProgressConflict(progress)
      }
      return
    }
    if (!isComponentMounted) {
      store.clearProgressConflict(progress)
      return
    }

    if (remoteIndex < 0 && !store.readingBook.isSeachBook) {
      // 远端章节不在本地缓存目录时，尝试刷新一次目录再查找
      try {
        const tocRes = await API.refreshToc(store.readingBook)
        if (
          tocRes.data.isSuccess &&
          Array.isArray(tocRes.data.data) &&
          isComponentMounted &&
          store.readingBook.bookUrl === promptBookUrl &&
          (store.readingBook.origin || '') === promptOrigin &&
          store.progressConflict === progress &&
          store.currentSessionToken() === promptSessionToken
        ) {
          store.catalog = tocRes.data.data
          store.catalogIdentity = `${promptBookUrl}\u0000${promptOrigin}`
          store.catalogGeneration++
          remoteIndex = catalog.value.findIndex((chapter, i) => (chapter.index ?? i) === progress.durChapterIndex)
        }
      } catch {
        // ignore
      }
    }
    if (
      !isComponentMounted ||
      store.progressConflict !== progress ||
      store.readingBook.bookUrl !== promptBookUrl ||
      store.currentSessionToken() !== promptSessionToken
    ) return

    if (remoteIndex < 0) {
      toast.warning('当前目录找不到另一设备的章节')
      store.markUnresolvableConflict(progress)
      return
    }

    // R2-04: 无论滚动或朗读模式，均以正文加载定位成功作为提交点；朗读模式先停旧播、定位并提交游标与基准后再从该位置启动 TTS
    if (wasReadAloudOwner) {
      await readAloud.stop(false)
      if (
        !isComponentMounted ||
        store.progressConflict !== progress ||
        store.readingBook.bookUrl !== promptBookUrl ||
        store.currentSessionToken() !== promptSessionToken
      ) return
      const ok = await getContent(remoteIndex, true, progress.durChapterPos)
      if (!ok) {
        toast.error('跳转进度加载失败，已保留当前位置')
        return
      }
      if (
        !isComponentMounted ||
        store.progressConflict !== progress ||
        store.readingBook.bookUrl !== promptBookUrl ||
        store.currentSessionToken() !== promptSessionToken
      ) return
      store.acceptProgressConflict(progress, remoteIndex)
      await nextTick()
      if (
        !isComponentMounted ||
        store.readingBook.bookUrl !== promptBookUrl ||
        store.currentSessionToken() !== promptSessionToken
      ) return
      if (effectiveMode.value === 'text') {
        await readAloud.playFromCurrentPosition(remoteIndex, Math.abs(progress.durChapterPos), () => {
          toast.warning('朗读启动失败，已定位到目标位置')
        })
        if (readAloud.status.value === 'error') {
          toast.warning(readAloud.snapshot.value.error || '朗读启动失败，已定位到目标位置')
        }
      }
      return
    }

    readAloud.cancelPendingPlayback()
    const ok = await getContent(remoteIndex, true, progress.durChapterPos)
    if (
      ok &&
      isComponentMounted &&
      store.progressConflict === progress &&
      store.readingBook.bookUrl === promptBookUrl &&
      store.currentSessionToken() === promptSessionToken
    ) {
      store.acceptProgressConflict(progress, remoteIndex)
    } else if (!ok) {
      toast.error('跳转进度加载失败，已保留当前位置')
    }
  } finally {
    conflictDialogRunning = false
  }
}

watch([progressConflict, progressReady], ([progress, ready]) => {
  if (!progress) {
    promptedConflict = undefined
    return
  }
  if (!ready) return
  void promptConflictDialog(progress)
})

const isEditableElement = (target: EventTarget | null): boolean => {
  if (!(target instanceof HTMLElement)) return false
  const tag = target.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable
}

let canJump = true
const handleKeyPress = (event: KeyboardEvent) => {
  if (store.progressConflict || isEditableElement(event.target) || event.ctrlKey || event.metaKey || event.altKey) {
    return
  }
  if (effectiveMode.value === 'text') {
    if (event.key === 'r' || event.key === 'R') {
      event.stopPropagation()
      event.preventDefault()
      readAloud.togglePanel()
      return
    }
    if ((event.key === 'k' || event.key === 'K') && (readAloud.panelOpen.value || readAloud.isActive.value)) {
      event.stopPropagation()
      event.preventDefault()
      void readAloud.togglePlayPause()
      return
    }
    if (event.key === '[' && readAloud.isActive.value) {
      event.stopPropagation()
      event.preventDefault()
      void readAloud.prevSegment()
      return
    }
    if (event.key === ']' && readAloud.isActive.value) {
      event.stopPropagation()
      event.preventDefault()
      void readAloud.nextSegment()
      return
    }
  }
  if (!canJump) return
  switch (event.key) {
    case 'ArrowLeft':
      event.stopPropagation()
      event.preventDefault()
      toPreChapter()
      break
    case 'ArrowRight':
      event.stopPropagation()
      event.preventDefault()
      toNextChapter()
      break
    case 'ArrowUp':
      event.stopPropagation()
      event.preventDefault()
      if (document.documentElement.scrollTop === 0) {
        toast.warning('已到达页面顶部')
      } else {
        canJump = false
        allowUserScrollProgress()
        jump(0 - document.documentElement.clientHeight + 100, {
          duration: store.config.jumpDuration,
          callback: () => (canJump = true),
        })
      }
      break
    case 'ArrowDown':
      event.stopPropagation()
      event.preventDefault()
      if (
        document.documentElement.clientHeight +
          document.documentElement.scrollTop ===
        document.documentElement.scrollHeight
      ) {
        toast.warning('已到达页面底部')
      } else {
        canJump = false
        allowUserScrollProgress()
        jump(document.documentElement.clientHeight - 100, {
          duration: store.config.jumpDuration,
          callback: () => (canJump = true),
        })
      }
      break
  }
}

const ignoreKeyPress = (event: KeyboardEvent) => {
  if (store.progressConflict) return
  if (['PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) allowUserScrollProgress()
  if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
    event.preventDefault()
    event.stopPropagation()
  }
}

// 书源 jsLib 动态挂载管理
let jsLibGeneration = 0
let isComponentMounted = false
const currentJsLibElements: HTMLElement[] = []

const cleanJsLib = () => {
  document.querySelectorAll('[data-legado-jslib]').forEach(el => el.remove())
  currentJsLibElements.length = 0
  if ((window as any).__LEGADO_SOURCE__) {
    delete (window as any).__LEGADO_SOURCE__
  }
}

const loadSourceJsLib = async (originUrl: string) => {
  cleanJsLib()
  if (!originUrl || originUrl.startsWith('loc_')) return

  const currentGen = ++jsLibGeneration

  try {
    let source: any = undefined
    try {
      const resp = await API.getSource(originUrl)
      if (resp.data.isSuccess && resp.data.data) {
        source = resp.data.data
      }
    } catch {
      // ignore
    }

    if (!source) {
      const allResp = await API.getSources()
      if (allResp.data.isSuccess && Array.isArray(allResp.data.data)) {
        source = allResp.data.data.find((s: any) => s.bookSourceUrl === originUrl)
      }
    }

    if (!isComponentMounted || currentGen !== jsLibGeneration) return

    if (source) {
      currentBookSource.value = source
      bookSourceType.value = source.bookSourceType
    }

    const jsLib = source?.jsLib?.trim()
    if (!jsLib) return

    ;(window as any).__LEGADO_SOURCE__ = {
      bookSourceUrl: source?.bookSourceUrl,
      bookSourceName: source?.bookSourceName,
      bookSourceGroup: source?.bookSourceGroup,
    }

    console.log(`[Legado Web] 正在加载书源《${source?.bookSourceName || originUrl}》的 jsLib`)

    // 1. 若包含完整 <script> 标签
    if (/<script[^>]*>/i.test(jsLib)) {
      const parser = new DOMParser()
      const doc = parser.parseFromString(jsLib, 'text/html')
      const scripts = doc.querySelectorAll('script')
      scripts.forEach(s => {
        if (!isComponentMounted || currentGen !== jsLibGeneration) return
        const scriptEl = document.createElement('script')
        scriptEl.setAttribute('data-legado-jslib', 'true')
        if (s.src) {
          scriptEl.src = s.src
          scriptEl.async = false
        } else {
          scriptEl.textContent = s.textContent
        }
        document.head.appendChild(scriptEl)
        currentJsLibElements.push(scriptEl)
      })
      return
    }

    // 2. 若是纯脚本 URL 列表
    const lines = jsLib.split('\n').map((l: string) => l.trim()).filter(Boolean)
    const isAllUrls = lines.length > 0 && lines.every((l: string) => /^https?:\/\//i.test(l))
    if (isAllUrls) {
      lines.forEach((url: string) => {
        if (!isComponentMounted || currentGen !== jsLibGeneration) return
        const scriptEl = document.createElement('script')
        scriptEl.setAttribute('data-legado-jslib', 'true')
        scriptEl.src = url
        scriptEl.async = false
        document.head.appendChild(scriptEl)
        currentJsLibElements.push(scriptEl)
      })
      return
    }

    // 3. 否则作为内联 JS 脚本动态执行注入
    if (!isComponentMounted || currentGen !== jsLibGeneration) return
    const scriptEl = document.createElement('script')
    scriptEl.setAttribute('data-legado-jslib', 'true')
    scriptEl.type = 'text/javascript'
    scriptEl.textContent = `
      try {
        ${jsLib}
      } catch (err) {
        console.error('[Legado jsLib 执行错误]:', err);
      }
    `
    document.head.appendChild(scriptEl)
    currentJsLibElements.push(scriptEl)
  } catch (e) {
    console.warn('[Legado Web] 书源 jsLib 加载失败:', e)
  }
}

onMounted(async () => {
  isComponentMounted = true
  await store.loadWebConfig()
  const bookUrl = sessionStorage.getItem('bookUrl')
  const name = sessionStorage.getItem('bookName')
  const author = sessionStorage.getItem('bookAuthor')
  const chapterIndex = Number(sessionStorage.getItem('chapterIndex') || 0)
  const chapterPos = Number(sessionStorage.getItem('chapterPos') || 0)
  const isSeachBook = sessionStorage.getItem('isSeachBook') === 'true'
  const origin = sessionStorage.getItem('bookOrigin') || store.shelf.find(b => b.bookUrl === bookUrl)?.origin || ''

  const storedBookType = Number(sessionStorage.getItem('bookType') || 0)
  const storedBookCover = sessionStorage.getItem('bookCover') || ''
  const shelfBook = store.shelf.find(b => b.bookUrl === bookUrl)
  const base = Number(sessionStorage.getItem('baseDurChapterTime') ?? shelfBook?.durChapterTime ?? 0)

  bookType.value = storedBookType || shelfBook?.type || 0
  const cover = storedBookCover || shelfBook?.customCoverUrl || shelfBook?.coverUrl || ''

  if (origin) {
    loadSourceJsLib(origin)
  }

  if (isNullOrBlank(bookUrl) || isNullOrBlank(name) || author === null) {
    toast.warning('书籍信息为空，即将自动返回书架页面...')
    return setTimeout(toShelf, 500)
  }
  const book: typeof store.readingBook = {
    bookUrl: bookUrl!,
    name: name!,
    author: author!,
    chapterIndex,
    chapterPos,
    isSeachBook,
    type: bookType.value,
    coverUrl: cover,
    origin,
  }
  const explicitTarget = sessionStorage.getItem('explicitChapterTarget') === '1'
  sessionStorage.removeItem('explicitChapterTarget')
  const targetChapterRaw = sessionStorage.getItem('targetChapterIndex')
  sessionStorage.removeItem('targetChapterIndex')
  const serverIndexRaw = sessionStorage.getItem('serverChapterIndex')
  sessionStorage.removeItem('serverChapterIndex')

  onResize()
  window.addEventListener('resize', onResize)
  // 先登记当前书：loadWebCatalog 以 readingBook 判定响应是否过期，刷新/直开章节页时内存里的
  // readingBook 是空的，不先登记会把唯一的目录响应当成过期丢弃（"目录请求已失效"）
  store.setReadingBook(book, base)
  loadingWrapper(
    store.loadWebCatalog(book).then(async chapters => {
      if (!isComponentMounted || book.bookUrl !== store.readingBook.bookUrl) return
      let resolvedBase = base
      let confirmedIdx = 0
      let confirmedPos = 0

      const findCatalogIndex = (rawServerIndex: number) =>
        chapters.findIndex((chapter, idx) => (chapter.index ?? idx) === rawServerIndex)

      const serverBook = !isSeachBook ? await store.fetchShelfBook(book.bookUrl) : undefined
      if (!isComponentMounted || book.bookUrl !== store.readingBook.bookUrl) return

      if (serverBook) {
        resolvedBase = serverBook.durChapterTime ?? base
        sessionStorage.setItem('baseDurChapterTime', String(resolvedBase))
        if (!storedBookType && serverBook.type) {
          bookType.value = serverBook.type
        }
        const mapped = findCatalogIndex(serverBook.durChapterIndex ?? 0)
        confirmedIdx = mapped >= 0 ? mapped : 0
        confirmedPos = mapped >= 0 ? (serverBook.durChapterPos ?? 0) : 0
      } else if (shelfBook && !isSeachBook) {
        const mapped = findCatalogIndex(shelfBook.durChapterIndex ?? 0)
        confirmedIdx = mapped >= 0 ? mapped : 0
        confirmedPos = mapped >= 0 ? (shelfBook.durChapterPos ?? 0) : 0
      } else if (serverIndexRaw !== null) {
        // R2-06: 回退路径严格按服务端章节序号查找目录数组下标，不把服务端序号直接当下标用
        const mapped = findCatalogIndex(Number(serverIndexRaw))
        confirmedIdx = mapped >= 0 ? mapped : 0
        confirmedPos = mapped >= 0 ? chapterPos : 0
      } else {
        confirmedIdx = chapters[chapterIndex] ? chapterIndex : 0
        confirmedPos = confirmedIdx === chapterIndex ? chapterPos : 0
      }

      const confirmedServerPos = serverBook
        ? { index: serverBook.durChapterIndex ?? 0, pos: serverBook.durChapterPos ?? 0 }
        : shelfBook && !isSeachBook
          ? { index: shelfBook.durChapterIndex ?? 0, pos: shelfBook.durChapterPos ?? 0 }
          : serverIndexRaw !== null
            ? { index: Number(serverIndexRaw), pos: chapterPos }
            : undefined

      // 始终以已确认书架游标（或尚未送达服务端的同书待保存移动）建立会话，并用真实服务端序号判定是否已确认
      store.setReadingBook(
        { ...book, chapterIndex: confirmedIdx, chapterPos: confirmedPos, type: bookType.value },
        resolvedBase,
        confirmedServerPos,
      )
      const pendingCursor = !explicitTarget ? store.pendingAutoCursor() : undefined
      const targetIdxNum = targetChapterRaw !== null ? Number(targetChapterRaw) : chapterIndex
      const loadIndex = explicitTarget
        ? (chapters[targetIdxNum] ? targetIdxNum : 0)
        : (pendingCursor ? pendingCursor.index : confirmedIdx)
      const loadPos = explicitTarget ? 0 : (pendingCursor ? pendingCursor.pos : confirmedPos)

      progressReady.value = true
      window.addEventListener('keyup', handleKeyPress)
      window.addEventListener('keydown', ignoreKeyPress)
      document.addEventListener('visibilitychange', onVisibilityChange)
      window.addEventListener('pagehide', onPageHide)
      window.addEventListener('wheel', allowUserScrollProgress, { passive: true })
      window.addEventListener('touchmove', allowUserScrollProgress, { passive: true })
      window.addEventListener('pointerdown', onScrollbarPointer, { passive: true })
      scrollObserver = new IntersectionObserver(onReachBottom, {
        rootMargin: '-100% 0% 20% 0%',
      })
      if (infiniteLoading.value === true && effectiveMode.value === 'text') {
        scrollObserver.observe(loading.value)
      }
      const loadedOk = await getContent(loadIndex, true, loadPos, false, explicitTarget && !isSeachBook)
      if (!isComponentMounted) return
      if (loadedOk && !isSeachBook && !explicitTarget && pendingCursor) {
        // 恢复待保存本地移动后立即补发；若服务端已更新他端进度会收到 conflict 并弹窗
        void store.saveBookProgress()
      }
      document.title = '...'
      const titleIdx = loadedOk ? loadIndex : confirmedIdx
      document.title = name + ' | ' + (chapters[titleIdx]?.title ?? '')
    }),
  )
})

onUnmounted(() => {
  isComponentMounted = false
  jsLibGeneration++
  contentGeneration++
  cleanJsLib()
  window.removeEventListener('keyup', handleKeyPress)
  window.removeEventListener('keydown', ignoreKeyPress)
  window.removeEventListener('resize', onResize)
  document.removeEventListener('visibilitychange', onVisibilityChange)
  window.removeEventListener('pagehide', onPageHide)
  window.removeEventListener('wheel', allowUserScrollProgress)
  window.removeEventListener('touchmove', allowUserScrollProgress)
  window.removeEventListener('pointerdown', onScrollbarPointer)
  void store.saveBookProgress()
  readSettingsVisible.value = false
  popCataVisible.value = false
  scrollObserver?.disconnect()
  scrollObserver = null
})

let isConfirming = false
const addToBookShelfConfirm = async () => {
  if (isConfirming) return
  const book = store.readingBook
  const isAlreadyInShelf = store.shelf.some(b => b.bookUrl === book.bookUrl)
  if (isAlreadyInShelf) {
    book.isSeachBook = false
    isSeachBook.value = false
    sessionStorage.removeItem('isSeachBook')
    return
  }
  if (book.isSeachBook === true || isSeachBook.value === true) {
    isConfirming = true
    try {
      try {
        await msgbox.confirm(
          `是否将《${book.name}》放入书架？`,
          '放入书架',
          { closeOnHashChange: false },
        )
      } catch {
        const resp = await API.deleteBook(book)
        if (!resp.data.isSuccess) {
          toast.error(resp.data.errorMsg || '清理临时书籍失败')
          return
        }
        book.isSeachBook = false
        isSeachBook.value = false
        sessionStorage.removeItem('isSeachBook')
        return
      }

      try {
        const chapter = catalog.value[book.chapterIndex]
        const payload = (book.chapterIndex > 0 || book.chapterPos > 0)
          ? {
              ...book,
              durChapterIndex: chapter?.index ?? book.chapterIndex,
              durChapterPos: book.chapterPos,
              durChapterTitle: chapter?.title ?? '',
              durChapterTime: Date.now(),
            }
          : book
        const resp = await API.saveBook(payload)
        if (!resp.data.isSuccess) throw new Error(resp.data.errorMsg || '保存书籍失败')
        book.isSeachBook = false
        isSeachBook.value = false
        sessionStorage.removeItem('isSeachBook')
        await store.loadBookShelf(undefined, true)
      } catch (error: any) {
        toast.error(error?.message || '保存书籍失败，临时记录已保留')
      }
    } finally {
      isConfirming = false
    }
  }
}
onBeforeRouteLeave(async () => {
  window.removeEventListener('keyup', handleKeyPress)
  await readAloud.stop(true)
  await addToBookShelfConfirm()
})
</script>

<style lang="scss" scoped>
.chapter-wrapper {
  padding: 0 4%;
  overflow-x: hidden;

  .no-point {
    pointer-events: none;
  }

  .tool-bar {
    position: fixed;
    top: 0;
    left: 50%;
    z-index: 100;

    .tools {
      display: flex;
      flex-direction: column;

      .tool-icon {
        font-size: 18px;
        width: 58px;
        height: 48px;
        text-align: center;
        padding-top: 12px;
        cursor: pointer;
        outline: none;

        .iconfont {
          font-family: iconfont;
          width: 16px;
          height: 16px;
          font-size: 16px;
          margin: 0 auto 6px;
        }

        .icon-text {
          font-size: 12px;
        }
      }
    }
  }

  .read-bar {
    position: fixed;
    bottom: 0;
    right: 50%;
    z-index: 100;

    .tools {
      display: flex;
      flex-direction: column;

      .tool-icon {
        font-size: 18px;
        width: 42px;
        height: 31px;
        padding-top: 12px;
        text-align: center;
        align-items: center;
        cursor: pointer;
        outline: none;
        margin-top: -1px;

        .iconfont {
          font-family: iconfont;
          width: 16px;
          height: 16px;
          font-size: 16px;
          margin: 0 auto 6px;
        }
      }
    }
  }

  .chapter {
    font-family: 'Microsoft YaHei', PingFangSC-Regular, HelveticaNeue-Light,
      'Helvetica Neue Light', sans-serif;
    text-align: left;
    padding: 0 65px;
    min-height: 100vh;
    width: 670px;
    margin: 0 auto;

    &.comic-mode {
      padding: 0 !important;
      border: none !important;
      width: 100% !important;
      box-sizing: border-box;
      margin: 0 auto;
    }

    &.audio-mode,
    &.video-mode {
      padding: 0 !important;
      border: none !important;
      width: 100% !important;
      max-width: 100% !important;
      box-sizing: border-box;
      margin: 0 auto;
    }

    .content {
      font-size: 18px;
      line-height: 1.8;
      font-family: 'Microsoft YaHei', PingFangSC-Regular, HelveticaNeue-Light,
        'Helvetica Neue Light', sans-serif;

      .bottom-bar,
      .top-bar {
        height: 64px;

        &.compact {
          height: 16px;
        }

        &.with-read-aloud-panel {
          height: calc(140px + env(safe-area-inset-bottom, 0px));
        }
      }
    }
  }
}

.day {
  .popup {
    box-shadow: 0 2px 4px rgba(0, 0, 0, 0.12), 0 0 6px rgba(0, 0, 0, 0.04);
  }

  .tool-icon {
    border: 1px solid rgba(0, 0, 0, 0.1);
    margin-top: -1px;
    color: #000;

    .icon-text {
      color: rgba(0, 0, 0, 0.4);
    }
  }

  .chapter {
    border: 1px solid #d8d8d8;
    color: #262626;

    &.comic-mode,
    &.audio-mode,
    &.video-mode {
      border: none !important;
    }
  }
  .tool-icon.is-read-aloud-on {
    color: var(--web-primary, #409eff);
  }
}

.night {
  .popup {
    box-shadow: 0 2px 4px rgba(0, 0, 0, 0.48), 0 0 6px rgba(0, 0, 0, 0.16);
  }

  .tool-icon {
    border: 1px solid #444;
    margin-top: -1px;
    color: #666;

    &.is-read-aloud-on {
      color: var(--web-primary, #409eff);
    }

    .icon-text {
      color: #666;
    }
  }

  .chapter {
    border: 1px solid #444;
    color: #666;

    &.comic-mode,
    &.audio-mode,
    &.video-mode {
      border: none !important;
    }
  }
}

@media screen and (max-width: 776px) {
  .chapter-wrapper {
    padding: 0;

    .tool-bar {
      left: 0;
      width: 100vw;
      margin-left: 0 !important;

      .tools {
        flex-direction: row;
        justify-content: space-between;

        .tool-icon {
          border: none;
          flex: 1;
          min-width: 0;
          width: auto;
        }
      }
    }

    .read-bar {
      right: 0;
      width: 100vw;
      margin-right: 0 !important;

      .tools {
        flex-direction: row;
        justify-content: space-between;
        padding: 0 15px;

        .tool-icon {
          border: none;
          width: auto;

          .iconfont {
            display: inline-block;
          }
        }
      }
    }

    .chapter {
      width: 100vw !important;
      padding: 0 20px;
      box-sizing: border-box;
    }
  }
}
</style>
