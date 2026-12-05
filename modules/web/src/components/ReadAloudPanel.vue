<template>
  <aside
    v-if="visible"
    ref="panelRef"
    class="read-aloud-panel"
    :class="{ night: isNight, expanded: settings.panel.expanded }"
    :style="panelStyle"
    role="region"
    aria-label="朗读控制面板"
    data-testid="read-aloud-panel"
    @click.stop
    @pointerdown.stop
    @touchmove.stop
    @wheel.stop
    @keydown.stop
    @keyup.stop
  >
    <!-- 折叠态主控制栏 -->
    <div class="ra-compact">
      <div class="ra-info">
        <div class="ra-title-row">
          <span class="ra-status-dot" :class="statusClass" aria-hidden="true"></span>
          <span class="ra-chapter-title" :title="chapterTitle">{{ chapterTitle || '当前章节' }}</span>
          <span class="ra-meta" data-testid="ra-position-label">{{ positionLabel }}</span>
          <span
            v-if="sleepTimerLabel"
            class="ra-timer-badge"
            data-testid="ra-timer-badge"
            :aria-label="`定时停止剩余 ${sleepTimerLabel}`"
          >
            {{ sleepTimerLabel }}
          </span>
        </div>
        <div class="ra-substatus" role="status" aria-live="polite">
          <span v-if="needsUserAction" class="ra-warn-text">浏览器限制自动播放，请点击继续</span>
          <span v-else-if="status === 'buffering' || status === 'preparing'">正在合成缓冲…</span>
          <span v-else-if="status === 'playing'">正在朗读（{{ engineLabel }} {{ settings.rate.toFixed(1) }}x）</span>
          <span v-else-if="status === 'paused'">已暂停（{{ engineLabel }}）</span>
          <span v-else-if="status === 'ended'">本章/本书朗读已结束</span>
          <span v-else-if="status === 'error'" class="ra-error-text">
            {{ error?.message || '朗读出错' }}
          </span>
          <span v-else>就绪 · {{ engineLabel }}</span>

          <button
            v-if="followPausedByScroll"
            type="button"
            class="ra-chip-btn ra-chip-btn--primary"
            data-testid="ra-resume-follow"
            aria-label="恢复自动跟随高亮段落"
            @click="emit('resumeFollow')"
          >
            恢复跟随
          </button>
        </div>
      </div>

      <div class="ra-actions">
        <button
          type="button"
          class="ra-icon-btn"
          aria-label="上一段"
          title="上一段"
          data-testid="ra-prev"
          :disabled="!isActive"
          @click="emit('prev')"
        >
          <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2">
            <polygon points="19 20 9 12 19 4 19 20" />
            <line x1="5" y1="19" x2="5" y2="5" />
          </svg>
        </button>

        <button
          type="button"
          class="ra-play-btn"
          :aria-label="playButtonLabel"
          :title="playButtonLabel"
          data-testid="ra-play-pause"
          @click="emit('togglePlay')"
        >
          <svg
            v-if="status === 'playing'"
            viewBox="0 0 24 24"
            width="18"
            height="18"
            fill="currentColor"
          >
            <rect x="6" y="5" width="4" height="14" rx="1" />
            <rect x="14" y="5" width="4" height="14" rx="1" />
          </svg>
          <svg v-else viewBox="0 0 24 24" width="18" height="18" fill="currentColor">
            <polygon points="6 4 20 12 6 20 6 4" />
          </svg>
          <span class="ra-play-text">{{ playButtonShortText }}</span>
        </button>

        <button
          type="button"
          class="ra-icon-btn"
          aria-label="下一段"
          title="下一段"
          data-testid="ra-next"
          :disabled="!isActive"
          @click="emit('next')"
        >
          <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2">
            <polygon points="5 4 15 12 5 20 5 4" />
            <line x1="19" y1="5" x2="19" y2="19" />
          </svg>
        </button>

        <button
          type="button"
          class="ra-icon-btn"
          aria-label="停止朗读"
          title="停止"
          data-testid="ra-stop"
          :disabled="!isActive"
          @click="emit('stop')"
        >
          <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor">
            <rect x="6" y="6" width="12" height="12" rx="1.5" />
          </svg>
        </button>

        <button
          type="button"
          class="ra-icon-btn"
          :aria-expanded="settings.panel.expanded"
          :aria-label="settings.panel.expanded ? '折叠朗读设置' : '展开朗读设置'"
          :title="settings.panel.expanded ? '折叠设置' : '展开设置'"
          data-testid="ra-toggle-expand"
          @click="emit('toggleExpand')"
        >
          <svg
            viewBox="0 0 24 24"
            width="18"
            height="18"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            :style="{ transform: settings.panel.expanded ? 'rotate(180deg)' : 'rotate(0deg)', transition: 'transform 0.2s ease' }"
          >
            <polyline points="18 15 12 9 6 15" />
          </svg>
        </button>

        <button
          type="button"
          class="ra-icon-btn"
          aria-label="隐藏面板（不停止朗读）"
          title="隐藏面板"
          data-testid="ra-close"
          @click="emit('close')"
        >
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2">
            <line x1="18" y1="6" x2="6" y2="18" />
            <line x1="6" y1="6" x2="18" y2="18" />
          </svg>
        </button>
      </div>
    </div>

    <!-- 错误或能力降级提示条 -->
    <div v-if="status === 'error' || engineWarningText" class="ra-banner" role="alert">
      <span class="ra-banner-msg">
        {{ status === 'error' ? error?.message || '朗读失败' : engineWarningText }}
      </span>
      <div class="ra-banner-actions">
        <button
          v-if="status === 'error'"
          type="button"
          class="ra-chip-btn"
          data-testid="ra-retry"
          @click="emit('retry')"
        >
          重试
        </button>
        <button
          v-if="settings.engine !== 'system' && systemAvailable"
          type="button"
          class="ra-chip-btn ra-chip-btn--primary"
          data-testid="ra-switch-system"
          @click="emit('selectEngine', 'system')"
        >
          切换为系统 TTS
        </button>
      </div>
    </div>

    <!-- 展开态配置面板 -->
    <div v-if="settings.panel.expanded" class="ra-expanded" data-testid="ra-expanded-section">
      <!-- 引擎选择 -->
      <div class="ra-row">
        <span class="ra-label">朗读引擎</span>
        <div class="ra-segmented" role="radiogroup" aria-label="朗读引擎">
          <button
            type="button"
            role="radio"
            :aria-checked="settings.engine === 'edge'"
            class="ra-seg-btn"
            :class="{ active: settings.engine === 'edge', disabled: capabilitiesFailed || !edgeAvailability.available }"
            data-testid="ra-engine-edge"
            :disabled="capabilitiesFailed"
            @click="emit('selectEngine', 'edge')"
          >
            Edge
          </button>
          <button
            type="button"
            role="radio"
            :aria-checked="settings.engine === 'system'"
            class="ra-seg-btn"
            :class="{ active: settings.engine === 'system', disabled: !systemAvailable }"
            data-testid="ra-engine-system"
            :disabled="!systemAvailable"
            @click="emit('selectEngine', 'system')"
          >
            系统 TTS
          </button>
          <button
            type="button"
            role="radio"
            :aria-checked="settings.engine === 'http'"
            class="ra-seg-btn"
            :class="{ active: settings.engine === 'http', disabled: capabilitiesFailed || !httpAvailability.available }"
            data-testid="ra-engine-http"
            :disabled="capabilitiesFailed"
            @click="emit('selectEngine', 'http')"
          >
            HTTP 源
          </button>
        </div>
      </div>

      <!-- 声线 / HTTP 源选择 -->
      <div v-if="settings.engine === 'edge'" class="ra-row">
        <label class="ra-label" for="ra-edge-voice">Edge 声线</label>
        <select
          id="ra-edge-voice"
          class="ra-select"
          data-testid="ra-edge-voice-select"
          :value="settings.edgeVoiceId"
          :disabled="!edgeAvailability.available"
          @change="onEdgeVoiceChange(($event.target as HTMLSelectElement).value)"
        >
          <option v-if="edgeVoices.length === 0" :value="settings.edgeVoiceId">
            {{ settings.edgeVoiceId || '默认声线' }}
          </option>
          <option v-for="v in edgeVoices" :key="v.id" :value="v.id">
            {{ v.name }} ({{ v.locale }})
          </option>
        </select>
      </div>

      <template v-else-if="settings.engine === 'system'">
        <div class="ra-row">
          <label class="ra-label" for="ra-system-lang">系统语言</label>
          <select
            id="ra-system-lang"
            class="ra-select"
            data-testid="ra-system-lang-select"
            :value="systemLangFilter"
            @change="emit('updateSystemLangFilter', ($event.target as HTMLSelectElement).value)"
          >
            <option value="all">全部语言 ({{ systemVoices.length }})</option>
            <option v-for="lang in systemLanguages" :key="lang" :value="lang">
              {{ lang }}
            </option>
          </select>
        </div>
        <div class="ra-row">
          <label class="ra-label" for="ra-system-voice">系统声线</label>
          <select
            id="ra-system-voice"
            class="ra-select"
            data-testid="ra-system-voice-select"
            :value="settings.systemVoiceURI"
            :disabled="filteredSystemVoices.length === 0"
            @change="onSystemVoiceChange(($event.target as HTMLSelectElement).value)"
          >
            <option value="" v-if="filteredSystemVoices.length === 0">
              当前浏览器未提供系统声线
            </option>
            <option value="" v-else>浏览器默认</option>
            <option v-for="v in filteredSystemVoices" :key="v.voiceURI" :value="v.voiceURI">
              {{ v.name }} ({{ v.lang }})
            </option>
          </select>
        </div>
      </template>

      <div v-else class="ra-row">
        <label class="ra-label" for="ra-http-source">HTTP 源</label>
        <select
          id="ra-http-source"
          class="ra-select"
          data-testid="ra-http-source-select"
          :value="settings.httpSourceId"
          @change="onHttpSourceChange(($event.target as HTMLSelectElement).value)"
        >
          <option value="" v-if="httpSources.length === 0">暂无已配置 HTTP 朗读源</option>
          <option
            v-for="src in httpSources"
            :key="src.id"
            :value="src.id"
            :disabled="!src.available"
          >
            {{ src.name }}{{ src.available ? '' : ` (${src.reason || '不可用'})` }}
          </option>
        </select>
      </div>

      <!-- 语速调节 -->
      <div class="ra-row">
        <label class="ra-label" for="ra-rate-range">朗读语速</label>
        <div class="ra-rate-box">
          <button
            type="button"
            class="ra-step-btn"
            aria-label="降低语速"
            @click="adjustRate(-0.1)"
          >
            −
          </button>
          <input
            id="ra-rate-range"
            class="ra-slider"
            type="range"
            min="0.5"
            max="3.0"
            step="0.1"
            :value="draftRate ?? settings.rate"
            data-testid="ra-rate-slider"
            @input="draftRate = Number(($event.target as HTMLInputElement).value)"
            @change="commitDraftRate"
          />
          <button
            type="button"
            class="ra-step-btn"
            aria-label="提高语速"
            @click="adjustRate(0.1)"
          >
            +
          </button>
          <span class="ra-rate-val" data-testid="ra-rate-value">{{ (draftRate ?? settings.rate).toFixed(1) }}x</span>
        </div>
      </div>

      <!-- 跟随 & 自动下一章 -->
      <div class="ra-row ra-row--toggles">
        <label class="ra-toggle-item">
          <input
            type="checkbox"
            :checked="settings.follow"
            data-testid="ra-follow-toggle"
            @change="emit('updateSettings', { follow: ($event.target as HTMLInputElement).checked })"
          />
          <span>自动跟随</span>
        </label>
        <label class="ra-toggle-item">
          <input
            type="checkbox"
            :checked="settings.autoNext"
            data-testid="ra-autonext-toggle"
            @change="emit('updateSettings', { autoNext: ($event.target as HTMLInputElement).checked })"
          />
          <span>自动下一章</span>
        </label>
        <button
          type="button"
          class="ra-chip-btn"
          data-testid="ra-preview-btn"
          @click="isPreviewing ? emit('stopPreview') : emit('preview')"
        >
          {{ isPreviewing ? '停止试听' : '试听' }}
        </button>
      </div>
      <div v-if="previewError" class="ra-preview-err">{{ previewError }}</div>

      <!-- P1 定时停止 -->
      <div class="ra-row">
        <span class="ra-label">定时停止</span>
        <div class="ra-timer-group" role="group" aria-label="定时停止">
          <button
            v-for="opt in timerOptions"
            :key="String(opt.value)"
            type="button"
            class="ra-chip-btn"
            :class="{ 'ra-chip-btn--primary': sleepTimerMode === opt.value }"
            :data-testid="`ra-timer-${opt.value}`"
            @click="emit('setSleepTimer', opt.value)"
          >
            {{ opt.label }}
          </button>
        </div>
      </div>
    </div>
  </aside>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import type { HttpTtsSource, TtsVoice } from '@/api/tts'
import type { SleepTimerMode } from '@/composables/useReadAloud'
import type {
  PlaybackStatus,
  ReadAloudEngineId,
  ReadAloudError,
  ReadAloudSettings,
  SystemVoiceInfo,
} from '@/readAloud'

const props = defineProps<{
  visible: boolean
  isNight: boolean
  popupColor?: string
  maxWidthPx?: number
  status: PlaybackStatus
  needsUserAction: boolean
  error: ReadAloudError | null
  settings: ReadAloudSettings
  chapterTitle: string
  chapterIndex: number
  totalChapters: number
  paragraphIndex: number | null
  followPausedByScroll: boolean
  capabilitiesStatus: 'idle' | 'loading' | 'ready' | 'failed'
  capabilitiesError: string | null
  edgeAvailability: { available: boolean; reason?: string }
  httpAvailability: { available: boolean; reason?: string }
  systemAvailable: boolean
  edgeVoices: TtsVoice[]
  httpSources: HttpTtsSource[]
  systemVoices: SystemVoiceInfo[]
  systemLanguages: string[]
  systemLangFilter: string
  filteredSystemVoices: SystemVoiceInfo[]
  sleepTimerMode: SleepTimerMode
  sleepRemainingMs: number
  isPreviewing: boolean
  previewError: string | null
}>()

const emit = defineEmits<{
  togglePlay: []
  stop: []
  prev: []
  next: []
  retry: []
  toggleExpand: []
  close: []
  resumeFollow: []
  selectEngine: [engine: ReadAloudEngineId]
  updateSettings: [patch: Partial<ReadAloudSettings>]
  updateSystemLangFilter: [lang: string]
  setSleepTimer: [mode: SleepTimerMode]
  preview: []
  stopPreview: []
  heightChange: [height: number]
}>()

const panelRef = ref<HTMLElement | null>(null)
let resizeObserver: ResizeObserver | null = null
let lastEmittedHeight = -1

function emitPanelHeight() {
  const nextHeight = props.visible && panelRef.value
    ? Math.ceil(panelRef.value.getBoundingClientRect().height)
    : 0
  if (nextHeight !== lastEmittedHeight) {
    lastEmittedHeight = nextHeight
    emit('heightChange', nextHeight)
  }
}

function attachObserver() {
  resizeObserver?.disconnect()
  resizeObserver = null
  if (props.visible && panelRef.value && typeof ResizeObserver === 'function') {
    resizeObserver = new ResizeObserver(() => emitPanelHeight())
    resizeObserver.observe(panelRef.value)
  }
  emitPanelHeight()
}

watch(
  () => [props.visible, props.settings.panel.expanded, props.status, props.error?.message],
  async () => {
    await nextTick()
    attachObserver()
  },
)

onMounted(() => {
  attachObserver()
})

onUnmounted(() => {
  resizeObserver?.disconnect()
  resizeObserver = null
  if (lastEmittedHeight !== 0) {
    lastEmittedHeight = 0
    emit('heightChange', 0)
  }
})

const timerOptions: Array<{ value: SleepTimerMode; label: string }> = [
  { value: 'off', label: '关闭' },
  { value: 15, label: '15分' },
  { value: 30, label: '30分' },
  { value: 45, label: '45分' },
  { value: 60, label: '60分' },
  { value: 'chapter', label: '章末' },
]

const isActive = computed(
  () =>
    props.status === 'preparing' ||
    props.status === 'playing' ||
    props.status === 'buffering' ||
    props.status === 'paused' ||
    props.status === 'error',
)

const capabilitiesFailed = computed(() => props.capabilitiesStatus === 'failed')

const panelStyle = computed(() => {
  const style: Record<string, string> = {}
  if (props.popupColor) {
    style.background = props.popupColor
  }
  if (props.maxWidthPx && props.maxWidthPx > 0) {
    style['--ra-max-width'] = `${props.maxWidthPx}px`
  }
  return style
})

const statusClass = computed(() => {
  if (props.status === 'playing') return 'is-playing'
  if (props.status === 'buffering' || props.status === 'preparing') return 'is-buffering'
  if (props.status === 'error') return 'is-error'
  if (props.status === 'paused') return 'is-paused'
  return 'is-idle'
})

const engineLabel = computed(() => {
  if (props.settings.engine === 'system') return '系统 TTS'
  if (props.settings.engine === 'http') return 'HTTP 源'
  return 'Edge'
})

const playButtonShortText = computed(() => {
  if (props.needsUserAction) return '继续'
  if (props.status === 'playing') return '暂停'
  if (props.status === 'paused') return '继续'
  return '播放'
})

const playButtonLabel = computed(() => {
  if (props.needsUserAction) return '点击继续朗读'
  if (props.status === 'playing') return '暂停朗读'
  if (props.status === 'paused') return '继续朗读'
  return '开始朗读'
})

const positionLabel = computed(() => {
  const chapPart =
    props.totalChapters > 0 ? `${props.chapterIndex + 1}/${props.totalChapters}章` : ''
  const paraPart = props.paragraphIndex !== null ? `第${props.paragraphIndex + 1}段` : ''
  return [chapPart, paraPart].filter(Boolean).join(' · ')
})

const sleepTimerLabel = computed(() => {
  if (props.sleepTimerMode === 'off') return ''
  if (props.sleepTimerMode === 'chapter') return '章末停'
  const totalSec = Math.max(0, Math.ceil(props.sleepRemainingMs / 1000))
  const mins = Math.floor(totalSec / 60)
  const secs = totalSec % 60
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
})

const engineWarningText = computed(() => {
  if (capabilitiesFailed.value) {
    return props.capabilitiesError || '服务端 TTS 能力接口不可用，当前仅可使用系统 TTS'
  }
  if (props.settings.engine === 'edge' && !props.edgeAvailability.available) {
    return props.edgeAvailability.reason || 'Edge 语音服务当前不可用，可手动切换为系统 TTS'
  }
  if (props.settings.engine === 'http' && !props.httpAvailability.available) {
    return props.httpAvailability.reason || '当前无可用的 HTTP 朗读源'
  }
  return ''
})

function onEdgeVoiceChange(voiceId: string) {
  emit('updateSettings', { edgeVoiceId: voiceId })
}

function onSystemVoiceChange(voiceURI: string) {
  const matched = props.systemVoices.find((v) => v.voiceURI === voiceURI)
  emit('updateSettings', {
    systemVoiceURI: voiceURI,
    ...(matched?.lang ? { systemLang: matched.lang } : {}),
  })
}

function onHttpSourceChange(sourceId: string) {
  emit('updateSettings', { httpSourceId: sourceId })
}

// 拖动滑条只更新显示值，松手（change）才提交：每次提交都会作废并重新合成当前段，
// 逐步提交会在服务端堆积来不及释放的合成请求，触发每客户端并发限制（429）
const draftRate = ref<number | null>(null)
function commitDraftRate() {
  if (draftRate.value !== null) onRateChange(draftRate.value)
  draftRate.value = null
}

function onRateChange(rate: number) {
  const clamped = Math.round(Math.min(3.0, Math.max(0.5, rate)) * 10) / 10
  emit('updateSettings', { rate: clamped })
}

function adjustRate(delta: number) {
  onRateChange(props.settings.rate + delta)
}
</script>

<style lang="scss" scoped>
.read-aloud-panel {
  position: fixed;
  left: 50%;
  bottom: 0;
  transform: translateX(-50%);
  width: min(100vw, var(--ra-max-width, 760px));
  box-sizing: border-box;
  z-index: 220;
  border: 1px solid rgba(0, 0, 0, 0.12);
  border-bottom: none;
  border-radius: 12px 12px 0 0;
  padding: 10px 14px calc(10px + env(safe-area-inset-bottom, 0px));
  box-shadow: 0 -4px 20px rgba(0, 0, 0, 0.12);
  color: #262626;
  background: var(--web-bg-white, #fff);
  font-size: 13px;
  user-select: none;

  &.night {
    border-color: #444;
    color: #d6d6d6;
    box-shadow: 0 -4px 20px rgba(0, 0, 0, 0.55);
  }
}

.ra-compact {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

.ra-info {
  min-width: 0;
  flex: 1;
}

.ra-title-row {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.ra-status-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  flex-shrink: 0;
  background: var(--web-info, #909399);

  &.is-playing {
    background: var(--web-success, #67c23a);
  }
  &.is-buffering {
    background: var(--web-warning, #e6a23c);
  }
  &.is-error {
    background: var(--web-danger, #f56c6c);
  }
  &.is-paused {
    background: var(--web-primary, #409eff);
  }
}

.ra-chapter-title {
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.ra-meta {
  font-size: 12px;
  opacity: 0.72;
  white-space: nowrap;
}

.ra-timer-badge {
  font-size: 11px;
  padding: 1px 6px;
  border-radius: 10px;
  background: rgba(64, 158, 255, 0.14);
  color: var(--web-primary, #409eff);
  white-space: nowrap;
}

.ra-substatus {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 3px;
  font-size: 12px;
  opacity: 0.85;
  flex-wrap: wrap;
}

.ra-error-text {
  color: var(--web-danger, #f56c6c);
}

.ra-warn-text {
  color: var(--web-warning, #e6a23c);
}

.ra-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.ra-icon-btn,
.ra-play-btn,
.ra-step-btn,
.ra-chip-btn,
.ra-seg-btn {
  border: 1px solid rgba(128, 128, 128, 0.3);
  background: rgba(255, 255, 255, 0.4);
  color: inherit;
  border-radius: 6px;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  transition: opacity 0.15s ease, background 0.15s ease;

  &:disabled {
    opacity: 0.4;
    cursor: not-allowed;
  }
}

.night .ra-icon-btn,
.night .ra-step-btn,
.night .ra-chip-btn,
.night .ra-seg-btn {
  background: rgba(255, 255, 255, 0.06);
  border-color: #555;
}

.ra-icon-btn {
  width: 32px;
  height: 32px;
  padding: 0;
}

.ra-play-btn {
  height: 32px;
  padding: 0 11px;
  gap: 4px;
  background: var(--web-primary, #409eff);
  border-color: var(--web-primary, #409eff);
  color: #fff;
  font-weight: 500;
}

.ra-banner {
  margin-top: 8px;
  padding: 6px 10px;
  border-radius: 6px;
  background: rgba(230, 162, 60, 0.14);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 12px;
  flex-wrap: wrap;
}

.ra-banner-actions {
  display: flex;
  gap: 6px;
}

.ra-expanded {
  margin-top: 10px;
  padding-top: 10px;
  border-top: 1px solid rgba(128, 128, 128, 0.25);
  display: flex;
  flex-direction: column;
  gap: 8px;
  max-height: 55vh;
  overflow-y: auto;
}

.ra-row {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}

.ra-row--toggles {
  justify-content: flex-start;
  gap: 14px;
}

.ra-label {
  min-width: 64px;
  font-size: 12px;
  opacity: 0.85;
}

.ra-segmented {
  display: inline-flex;
  gap: 6px;
  flex-wrap: wrap;
}

.ra-seg-btn {
  padding: 4px 10px;
  font-size: 12px;

  &.active {
    background: var(--web-primary, #409eff);
    border-color: var(--web-primary, #409eff);
    color: #fff;
  }
}

.ra-select {
  flex: 1;
  min-width: 160px;
  height: 30px;
  padding: 0 8px;
  border-radius: 6px;
  border: 1px solid rgba(128, 128, 128, 0.35);
  background: rgba(255, 255, 255, 0.7);
  color: inherit;
  font-size: 12px;
}

.night .ra-select {
  background: #242424;
  border-color: #555;
  color: #e0e0e0;
}

.ra-rate-box {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: 1;
}

.ra-slider {
  flex: 1;
  min-width: 110px;
}

.ra-step-btn {
  width: 26px;
  height: 26px;
  font-size: 15px;
  line-height: 1;
}

.ra-rate-val {
  min-width: 38px;
  text-align: right;
  font-variant-numeric: tabular-nums;
}

.ra-toggle-item {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 12px;
  cursor: pointer;
}

.ra-chip-btn {
  padding: 3px 9px;
  font-size: 12px;

  &.ra-chip-btn--primary {
    background: var(--web-primary, #409eff);
    border-color: var(--web-primary, #409eff);
    color: #fff;
  }
}

.ra-timer-group {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.ra-preview-err {
  font-size: 12px;
  color: var(--web-danger, #f56c6c);
}

@media screen and (max-width: 776px) {
  .read-aloud-panel {
    width: 100vw;
    border-radius: 12px 12px 0 0;
    padding: 9px 10px calc(10px + env(safe-area-inset-bottom, 0px));
  }

  .ra-compact {
    flex-direction: column;
    align-items: stretch;
    gap: 8px;
  }

  .ra-actions {
    justify-content: space-between;
  }

  .ra-play-text {
    display: inline;
  }
}
</style>
