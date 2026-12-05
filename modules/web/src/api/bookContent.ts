import { resolveTtsApiUrl, TtsApiError, type TtsRequestOptions } from './tts'
import type { BookContentOffsetMap } from '@/readAloud/types'

interface LegadoApiEnvelope<T> {
  isSuccess: boolean
  errorMsg?: string
  data?: T
}

export interface GetBookContentOffsetMapOptions extends TtsRequestOptions {
  refresh?: boolean
}

export type BookContentWithOffsetMapResult =
  | {
      kind: 'offsetMap'
      data: BookContentOffsetMap
    }
  | {
      kind: 'legacy'
      content: string
    }

function isAbortError(err: unknown): boolean {
  return (
    (err instanceof DOMException && err.name === 'AbortError') ||
    (err instanceof Error && err.name === 'AbortError')
  )
}

function isBookContentOffsetMap(value: unknown): value is BookContentOffsetMap {
  if (!value || typeof value !== 'object') return false
  const obj = value as Record<string, unknown>
  return (
    obj.offsetVersion === 1 &&
    typeof obj.content === 'string' &&
    typeof obj.revision === 'string' &&
    typeof obj.bodyOffset === 'number' &&
    typeof obj.exact === 'boolean' &&
    Array.isArray(obj.paragraphs)
  )
}

/**
 * Fetches chapter content with `offsetMap=v1` without modifying legacy `src/api/api.ts`.
 * Gracefully degrades to `{ kind: 'legacy', content }` if an older server returns a plain string.
 */
export async function getBookContentWithOffsetMap(
  bookUrl: string,
  origin: string | undefined,
  chapterIndex: number,
  options: GetBookContentOffsetMapOptions = {},
): Promise<BookContentWithOffsetMapResult> {
  const params = new URLSearchParams({
    url: bookUrl,
    index: String(chapterIndex),
    offsetMap: 'v1',
  })
  if (origin) params.set('origin', origin)
  if (options.refresh) params.set('refresh', 'true')

  const fetchFn = options.fetchImpl ?? globalThis.fetch
  const url = resolveTtsApiUrl(`getBookContent?${params.toString()}`, options.baseURL)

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
      throw new TtsApiError('ABORTED', '获取章节偏移映射已取消', { cause: err })
    }
    throw new TtsApiError('NETWORK_ERROR', '获取章节内容网络失败', { cause: err })
  }

  if (!response.ok) {
    throw new TtsApiError('HTTP_ERROR', `获取章节内容失败 (${response.status})`, {
      status: response.status,
    })
  }

  let body: LegadoApiEnvelope<unknown>
  try {
    body = (await response.json()) as LegadoApiEnvelope<unknown>
  } catch (err) {
    throw new TtsApiError('INVALID_RESPONSE', '章节响应不是有效的 JSON', {
      status: response.status,
      cause: err,
    })
  }

  if (!body || typeof body !== 'object' || typeof body.isSuccess !== 'boolean') {
    throw new TtsApiError('INVALID_RESPONSE', '章节响应格式不符合约定', {
      status: response.status,
    })
  }

  if (!body.isSuccess) {
    throw new TtsApiError('HTTP_ERROR', body.errorMsg || '获取章节内容失败', {
      status: response.status,
    })
  }

  if (isBookContentOffsetMap(body.data)) {
    return { kind: 'offsetMap', data: body.data }
  }

  if (typeof body.data === 'string') {
    return { kind: 'legacy', content: body.data }
  }

  throw new TtsApiError('INVALID_RESPONSE', '章节响应缺少有效正文数据', {
    status: response.status,
  })
}
