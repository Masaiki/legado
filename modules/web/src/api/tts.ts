import ajax, { baseURL_localStorage_key } from './axios'

export type TtsEngineKind = 'edge' | 'http'

export type TtsServerErrorCode =
  | 'UNAVAILABLE'
  | 'INVALID_REQUEST'
  | 'SOURCE_NOT_FOUND'
  | 'SOURCE_NOT_ALLOWED'
  | 'RATE_LIMITED'
  | 'TIMEOUT'
  | 'UPSTREAM_ERROR'
  | 'UNSUPPORTED_AUDIO'

export type TtsClientErrorCode =
  | TtsServerErrorCode
  | 'NETWORK_ERROR'
  | 'ABORTED'
  | 'HTTP_ERROR'
  | 'INVALID_RESPONSE'

export interface TtsCapabilities {
  version: number
  edge: {
    available: boolean
    reason?: string
  }
  http: {
    available: boolean
    sourceCount: number
  }
  limits: {
    maxTextLength: number
    minRate: number
    maxRate: number
    rateStep: number
    perClientConcurrency: number
  }
}

export interface TtsVoice {
  id: string
  name: string
  locale: string
}

export interface HttpTtsSource {
  id: string
  name: string
  available: boolean
  reason?: string
}

export type SynthesizeTtsRequest =
  | {
      engine: 'edge'
      voiceId: string
      rate: number
      text: string
      clientId?: string
    }
  | {
      engine: 'http'
      sourceId: string
      rate: number
      text: string
      clientId?: string
    }

export interface SynthesizeTtsResult {
  data: ArrayBuffer
  mimeType: string
}

export interface TtsRequestOptions {
  baseURL?: string
  signal?: AbortSignal
  fetchImpl?: typeof fetch
}

interface LegadoApiEnvelope<T> {
  isSuccess: boolean
  errorMsg?: string
  data?: T
}

interface TtsErrorData {
  code?: string
}

export class TtsApiError extends Error {
  readonly code: TtsClientErrorCode
  readonly status?: number
  readonly retryAfterMs?: number
  readonly cause?: unknown

  constructor(
    code: TtsClientErrorCode,
    message: string,
    options: { status?: number; retryAfterMs?: number; cause?: unknown } = {},
  ) {
    super(message)
    this.name = 'TtsApiError'
    this.code = code
    this.status = options.status
    this.retryAfterMs = options.retryAfterMs
    this.cause = options.cause
  }
}

const KNOWN_SERVER_ERROR_CODES = new Set<string>([
  'UNAVAILABLE',
  'INVALID_REQUEST',
  'SOURCE_NOT_FOUND',
  'SOURCE_NOT_ALLOWED',
  'RATE_LIMITED',
  'TIMEOUT',
  'UPSTREAM_ERROR',
  'UNSUPPORTED_AUDIO',
])

function isAbortError(err: unknown): boolean {
  return (
    (err instanceof DOMException && err.name === 'AbortError') ||
    (err instanceof Error && err.name === 'AbortError')
  )
}

/**
 * Resolve TTS endpoint URL using the same baseURL convention as src/api/axios.ts
 * (which is kept synchronized with legado_http_entry_point by setApiEntryPoint).
 */
export function resolveTtsApiUrl(path: string, overrideBaseURL?: string): string {
  const cleanPath = path.replace(/^\/+/, '')
  let base = overrideBaseURL ?? ajax.defaults.baseURL ?? ''
  if (!base && typeof localStorage !== 'undefined') {
    try {
      base = localStorage.getItem(baseURL_localStorage_key) || ''
    } catch {
      base = ''
    }
  }
  if (!base && typeof location !== 'undefined') {
    base = location.origin
  }
  if (!base) {
    return '/' + cleanPath
  }
  const normalizedBase = base.endsWith('/') ? base : base + '/'
  return new URL(cleanPath, normalizedBase).toString()
}

function parseRetryAfterMs(headerValue: string | null): number | undefined {
  if (!headerValue) return undefined
  const trimmed = headerValue.trim()
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed)
    return Number.isFinite(seconds) && seconds >= 0 ? Math.round(seconds * 1000) : undefined
  }
  const dateMs = Date.parse(trimmed)
  if (!Number.isNaN(dateMs)) {
    return Math.max(0, dateMs - Date.now())
  }
  return undefined
}

function fallbackCodeForStatus(status: number): TtsClientErrorCode {
  if (status === 400) return 'INVALID_REQUEST'
  if (status === 403) return 'SOURCE_NOT_ALLOWED'
  if (status === 404) return 'SOURCE_NOT_FOUND'
  if (status === 429) return 'RATE_LIMITED'
  if (status === 503) return 'UNAVAILABLE'
  if (status === 504) return 'TIMEOUT'
  if (status === 502) return 'UPSTREAM_ERROR'
  return 'HTTP_ERROR'
}

function toTtsErrorFromPayload(
  status: number,
  retryAfterMs: number | undefined,
  payload: unknown,
  fallbackMessage: string,
): TtsApiError {
  if (payload && typeof payload === 'object') {
    const env = payload as LegadoApiEnvelope<TtsErrorData>
    const rawCode =
      env.data && typeof env.data === 'object' && typeof env.data.code === 'string'
        ? env.data.code
        : undefined
    const code: TtsClientErrorCode =
      rawCode && KNOWN_SERVER_ERROR_CODES.has(rawCode)
        ? (rawCode as TtsServerErrorCode)
        : fallbackCodeForStatus(status)
    const msg =
      typeof env.errorMsg === 'string' && env.errorMsg.trim().length > 0
        ? env.errorMsg.trim()
        : fallbackMessage
    return new TtsApiError(code, msg, { status, retryAfterMs })
  }
  return new TtsApiError(fallbackCodeForStatus(status), fallbackMessage, {
    status,
    retryAfterMs,
  })
}

async function parseErrorResponse(response: Response, fallbackMessage: string): Promise<TtsApiError> {
  const retryAfterMs = parseRetryAfterMs(response.headers.get('Retry-After'))
  const contentType = response.headers.get('content-type') || ''
  if (/json/i.test(contentType)) {
    try {
      const json = await response.json()
      return toTtsErrorFromPayload(response.status, retryAfterMs, json, fallbackMessage)
    } catch {
      return new TtsApiError(fallbackCodeForStatus(response.status), fallbackMessage, {
        status: response.status,
        retryAfterMs,
      })
    }
  }
  try {
    const text = await response.text()
    const trimmed = text.trim()
    if (trimmed.startsWith('{')) {
      const json = JSON.parse(trimmed)
      return toTtsErrorFromPayload(response.status, retryAfterMs, json, fallbackMessage)
    }
  } catch {
    // Ignore non-JSON body to avoid leaking raw HTML error pages
  }
  return new TtsApiError(fallbackCodeForStatus(response.status), fallbackMessage, {
    status: response.status,
    retryAfterMs,
  })
}

async function requestJson<T>(path: string, options: TtsRequestOptions = {}): Promise<T> {
  const fetchFn = options.fetchImpl ?? globalThis.fetch
  const url = resolveTtsApiUrl(path, options.baseURL)
  let response: Response
  try {
    response = await fetchFn(url, {
      method: 'GET',
      signal: options.signal,
      headers: {
        Accept: 'application/json',
      },
    })
  } catch (err) {
    if (isAbortError(err) || options.signal?.aborted) {
      throw new TtsApiError('ABORTED', '请求已取消', { cause: err })
    }
    throw new TtsApiError('NETWORK_ERROR', '网络连接失败', { cause: err })
  }

  if (!response.ok) {
    throw await parseErrorResponse(response, `TTS 请求失败 (${response.status})`)
  }

  let body: LegadoApiEnvelope<T>
  try {
    body = (await response.json()) as LegadoApiEnvelope<T>
  } catch (err) {
    throw new TtsApiError('INVALID_RESPONSE', '服务端返回了无效的 JSON 响应', {
      status: response.status,
      cause: err,
    })
  }

  if (!body || typeof body !== 'object' || typeof body.isSuccess !== 'boolean') {
    throw new TtsApiError('INVALID_RESPONSE', '服务端响应格式不符合约定', {
      status: response.status,
    })
  }

  if (!body.isSuccess) {
    throw toTtsErrorFromPayload(
      response.status,
      parseRetryAfterMs(response.headers.get('Retry-After')),
      body,
      'TTS 服务不可用',
    )
  }

  if (!('data' in body)) {
    throw new TtsApiError('INVALID_RESPONSE', '服务端响应缺少 data 字段', {
      status: response.status,
    })
  }

  return body.data as T
}

export function getTtsCapabilities(options?: TtsRequestOptions): Promise<TtsCapabilities> {
  return requestJson<TtsCapabilities>('getTtsCapabilities', options)
}

export function getTtsVoices(
  engine: 'edge' = 'edge',
  options?: TtsRequestOptions,
): Promise<TtsVoice[]> {
  const params = new URLSearchParams({ engine })
  return requestJson<TtsVoice[]>(`getTtsVoices?${params.toString()}`, options)
}

export function getHttpTtsSources(options?: TtsRequestOptions): Promise<HttpTtsSource[]> {
  return requestJson<HttpTtsSource[]>('getHttpTtsSources', options)
}

export async function synthesizeTts(
  payload: SynthesizeTtsRequest,
  options: TtsRequestOptions = {},
): Promise<SynthesizeTtsResult> {
  const fetchFn = options.fetchImpl ?? globalThis.fetch
  const url = resolveTtsApiUrl('synthesizeTts', options.baseURL)
  let response: Response
  try {
    response = await fetchFn(url, {
      method: 'POST',
      signal: options.signal,
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    })
  } catch (err) {
    if (isAbortError(err) || options.signal?.aborted) {
      throw new TtsApiError('ABORTED', '语音合成已取消', { cause: err })
    }
    throw new TtsApiError('NETWORK_ERROR', '语音合成网络请求失败', { cause: err })
  }

  const contentType = (response.headers.get('content-type') || '').trim()
  const mimeType = contentType.split(';')[0].trim().toLowerCase()

  if (!response.ok) {
    throw await parseErrorResponse(response, `语音合成失败 (${response.status})`)
  }

  if (!/^audio\//i.test(mimeType)) {
    // 200 OK with JSON error envelope or HTML error page must not be treated as audio
    if (/json/i.test(mimeType)) {
      const err = await parseErrorResponse(response, '服务端返回非音频响应')
      throw err
    }
    throw new TtsApiError('UNSUPPORTED_AUDIO', `不支持的音频响应类型: ${mimeType || 'unknown'}`, {
      status: response.status,
    })
  }

  let data: ArrayBuffer
  try {
    data = await response.arrayBuffer()
  } catch (err) {
    if (isAbortError(err) || options.signal?.aborted) {
      throw new TtsApiError('ABORTED', '语音合成已取消', { cause: err })
    }
    throw new TtsApiError('NETWORK_ERROR', '读取音频流失败', { cause: err })
  }

  if (data.byteLength === 0) {
    throw new TtsApiError('UNSUPPORTED_AUDIO', '服务端返回空音频数据', {
      status: response.status,
    })
  }

  return { data, mimeType }
}
