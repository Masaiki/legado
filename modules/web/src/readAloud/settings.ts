import type { ReadAloudEngineId, ReadAloudPanelPreferences, ReadAloudSettings } from './types'

export const READ_ALOUD_SETTINGS_KEY = 'legado.web.readAloud.v1'
export const READ_ALOUD_SETTINGS_VERSION = 1 as const
export const MIN_READ_ALOUD_RATE = 0.5
export const MAX_READ_ALOUD_RATE = 3.0
export const READ_ALOUD_RATE_STEP = 0.1

export interface StorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem?(key: string): void
}

const VALID_ENGINES = new Set<ReadAloudEngineId>(['edge', 'system', 'http'])

let sessionFallbackRaw: string | null = null
let sessionClientId: string | null = null

export function createDefaultReadAloudSettings(): ReadAloudSettings {
  return {
    version: READ_ALOUD_SETTINGS_VERSION,
    engine: 'edge',
    edgeVoiceId: 'zh-CN-XiaoxiaoNeural',
    systemVoiceURI: '',
    systemLang: '',
    httpSourceId: '',
    rate: 1.0,
    follow: true,
    autoNext: true,
    panel: {
      expanded: false,
      position: 'bottom',
    },
  }
}

export function normalizeReadAloudRate(rate: unknown, fallback = 1.0): number {
  if (typeof rate !== 'number' || !Number.isFinite(rate)) {
    return fallback
  }
  const clamped = Math.min(MAX_READ_ALOUD_RATE, Math.max(MIN_READ_ALOUD_RATE, rate))
  return Math.round(clamped * 10) / 10
}

function normalizePanelPreferences(
  raw: unknown,
  defaults: ReadAloudPanelPreferences,
): ReadAloudPanelPreferences {
  if (!raw || typeof raw !== 'object') {
    return { ...defaults }
  }
  const obj = raw as Record<string, unknown>
  const expanded = typeof obj.expanded === 'boolean' ? obj.expanded : defaults.expanded
  const position =
    obj.position === 'bottom' || obj.position === 'floating' ? obj.position : defaults.position
  return { expanded, position }
}

function normalizeHttpSourceId(raw: unknown): string {
  if (typeof raw === 'string') {
    return raw.trim()
  }
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0) {
    return String(raw)
  }
  return ''
}

function migrateLegacyPayload(raw: Record<string, unknown>): Record<string, unknown> {
  // Handle unversioned or v0 legacy shapes cleanly
  const migrated: Record<string, unknown> = { ...raw }
  if (migrated.version === undefined || migrated.version === 0) {
    if (typeof migrated.voiceId === 'string' && typeof migrated.edgeVoiceId !== 'string') {
      migrated.edgeVoiceId = migrated.voiceId
    }
    if (typeof migrated.sourceId === 'string' && typeof migrated.httpSourceId !== 'string') {
      migrated.httpSourceId = migrated.sourceId
    }
    if (typeof migrated.panelExpanded === 'boolean' && !migrated.panel) {
      migrated.panel = { expanded: migrated.panelExpanded }
    }
  }
  return migrated
}

export function validateReadAloudSettings(raw: unknown): ReadAloudSettings {
  const defaults = createDefaultReadAloudSettings()
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return defaults
  }

  const record = migrateLegacyPayload(raw as Record<string, unknown>)

  const engine =
    typeof record.engine === 'string' && VALID_ENGINES.has(record.engine as ReadAloudEngineId)
      ? (record.engine as ReadAloudEngineId)
      : defaults.engine

  const edgeVoiceId =
    typeof record.edgeVoiceId === 'string' && record.edgeVoiceId.trim().length > 0
      ? record.edgeVoiceId.trim()
      : defaults.edgeVoiceId

  const systemVoiceURI =
    typeof record.systemVoiceURI === 'string' ? record.systemVoiceURI : defaults.systemVoiceURI

  const systemLang = typeof record.systemLang === 'string' ? record.systemLang : defaults.systemLang

  const httpSourceId = normalizeHttpSourceId(record.httpSourceId)

  const rate = normalizeReadAloudRate(record.rate, defaults.rate)

  const follow = typeof record.follow === 'boolean' ? record.follow : defaults.follow

  const autoNext = typeof record.autoNext === 'boolean' ? record.autoNext : defaults.autoNext

  const panel = normalizePanelPreferences(record.panel, defaults.panel)

  return {
    version: READ_ALOUD_SETTINGS_VERSION,
    engine,
    edgeVoiceId,
    systemVoiceURI,
    systemLang,
    httpSourceId,
    rate,
    follow,
    autoNext,
    panel,
  }
}

function resolveStorage(storage?: StorageLike | null): StorageLike | null {
  if (storage !== undefined) {
    return storage
  }
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null
  } catch {
    return null
  }
}

export function loadReadAloudSettings(storage?: StorageLike | null): ReadAloudSettings {
  const target = resolveStorage(storage)
  let rawString: string | null = null
  if (target) {
    try {
      rawString = target.getItem(READ_ALOUD_SETTINGS_KEY)
    } catch {
      rawString = sessionFallbackRaw
    }
  } else {
    rawString = sessionFallbackRaw
  }

  if (!rawString) {
    return createDefaultReadAloudSettings()
  }

  try {
    const parsed = JSON.parse(rawString) as unknown
    const validated = validateReadAloudSettings(parsed)
    // Persist migrated payload if version upgraded
    if (
      parsed &&
      typeof parsed === 'object' &&
      (parsed as Record<string, unknown>).version !== READ_ALOUD_SETTINGS_VERSION
    ) {
      saveReadAloudSettings(validated, target)
    }
    return validated
  } catch {
    return createDefaultReadAloudSettings()
  }
}

export function saveReadAloudSettings(
  settings: Partial<ReadAloudSettings> | ReadAloudSettings,
  storage?: StorageLike | null,
): ReadAloudSettings {
  const current =
    'version' in settings &&
    'engine' in settings &&
    'rate' in settings &&
    'panel' in settings &&
    settings.panel !== undefined
      ? validateReadAloudSettings(settings)
      : validateReadAloudSettings({
          ...loadReadAloudSettings(storage),
          ...settings,
          panel:
            settings.panel !== undefined
              ? {
                  ...loadReadAloudSettings(storage).panel,
                  ...settings.panel,
                }
              : loadReadAloudSettings(storage).panel,
        })

  const serialized = JSON.stringify(current)
  sessionFallbackRaw = serialized

  const target = resolveStorage(storage)
  if (target) {
    try {
      target.setItem(READ_ALOUD_SETTINGS_KEY, serialized)
    } catch {
      // Storage disabled / quota exceeded: retain session-only fallback
    }
  }

  return current
}

export function resetSessionSettingsFallback(): void {
  sessionFallbackRaw = null
}

export function getOrCreateTtsClientId(): string {
  if (sessionClientId) return sessionClientId
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    sessionClientId = crypto.randomUUID()
  } else {
    sessionClientId = `web-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
  }
  return sessionClientId
}
