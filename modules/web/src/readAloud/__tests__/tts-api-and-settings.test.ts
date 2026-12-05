import { describe, expect, it, vi } from 'vitest'
import ajax from '@/api/axios'
import { getBookContentWithOffsetMap } from '@/api/bookContent'
import {
  getHttpTtsSources,
  getTtsCapabilities,
  getTtsVoices,
  resolveTtsApiUrl,
  synthesizeTts,
  TtsApiError,
} from '@/api/tts'
import {
  createDefaultReadAloudSettings,
  loadReadAloudSettings,
  READ_ALOUD_SETTINGS_KEY,
  resetSessionSettingsFallback,
  saveReadAloudSettings,
  type StorageLike,
} from '../settings'

it('proxies all four TTS routes in development while preserving the browser Host', async () => {
  const { loadConfigFromFile } = await import('vite')
  const config = await loadConfigFromFile({ command: 'serve', mode: 'development' })
  const proxies = Object.entries(config?.config.server?.proxy ?? {})
  for (const path of ['/getTtsCapabilities', '/getTtsVoices?engine=edge', '/getHttpTtsSources', '/synthesizeTts']) {
    const proxy = proxies.find(([pattern]) => new RegExp(pattern).test(path))?.[1]
    expect(proxy, path).toMatchObject({ target: 'http://127.0.0.1:1122', changeOrigin: false })
  }
})

describe('src/api/tts', () => {
  it('resolves endpoint URLs relative to ajax.defaults.baseURL without losing subpath', () => {
    const prev = ajax.defaults.baseURL
    try {
      ajax.defaults.baseURL = 'http://127.0.0.1:1122/legado/'
      expect(resolveTtsApiUrl('getTtsCapabilities')).toBe(
        'http://127.0.0.1:1122/legado/getTtsCapabilities',
      )
      expect(resolveTtsApiUrl('/synthesizeTts', 'https://read.example.com')).toBe(
        'https://read.example.com/synthesizeTts',
      )
    } finally {
      ajax.defaults.baseURL = prev
    }
  })

  it('fetches capabilities, voices, and HTTP sources using envelope validation', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('getTtsCapabilities')) {
        return new Response(
          JSON.stringify({
            isSuccess: true,
            data: {
              version: 1,
              edge: { available: true },
              http: { available: true, sourceCount: 2 },
              limits: {
                maxTextLength: 1000,
                minRate: 0.5,
                maxRate: 3.0,
                rateStep: 0.1,
                perClientConcurrency: 2,
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (url.includes('getTtsVoices')) {
        return new Response(
          JSON.stringify({
            isSuccess: true,
            data: [{ id: 'zh-CN-XiaoxiaoNeural', name: '晓晓', locale: 'zh-CN' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return new Response(
        JSON.stringify({
          isSuccess: true,
          data: [{ id: '1700000000000', name: '自定义源', available: true }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    })

    const caps = await getTtsCapabilities({
      baseURL: 'http://localhost:8080',
      fetchImpl: fetchMock as unknown as typeof fetch,
    })
    expect(caps.edge.available).toBe(true)
    expect(caps.http.sourceCount).toBe(2)

    const voices = await getTtsVoices('edge', {
      baseURL: 'http://localhost:8080',
      fetchImpl: fetchMock as unknown as typeof fetch,
    })
    expect(voices).toHaveLength(1)
    expect(voices[0].id).toBe('zh-CN-XiaoxiaoNeural')

    const sources = await getHttpTtsSources({
      baseURL: 'http://localhost:8080',
      fetchImpl: fetchMock as unknown as typeof fetch,
    })
    expect(sources[0].id).toBe('1700000000000')
  })

  it('validates audio/* Content-Type and parses JSON errors + Retry-After in synthesizeTts', async () => {
    const audioBytes = new Uint8Array([1, 2, 3, 4]).buffer
    const okFetch = vi.fn(async () => {
      return new Response(audioBytes, {
        status: 200,
        headers: { 'Content-Type': 'audio/mpeg' },
      })
    })
    const res = await synthesizeTts(
      { engine: 'edge', voiceId: 'zh-CN-XiaoxiaoNeural', rate: 1.2, text: '你好' },
      { baseURL: 'http://localhost:8080', fetchImpl: okFetch as unknown as typeof fetch },
    )
    expect(res.mimeType).toBe('audio/mpeg')
    expect(res.data.byteLength).toBe(4)

    // 429 RATE_LIMITED with JSON envelope and Retry-After
    const rateLimitedFetch = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          isSuccess: false,
          errorMsg: '请求过于频繁',
          data: { code: 'RATE_LIMITED' },
        }),
        {
          status: 429,
          headers: { 'Content-Type': 'application/json; charset=utf-8', 'Retry-After': '3' },
        },
      )
    })
    await expect(
      synthesizeTts(
        { engine: 'http', sourceId: '1700000000000', rate: 1.0, text: '你好' },
        { baseURL: 'http://localhost:8080', fetchImpl: rateLimitedFetch as unknown as typeof fetch },
      ),
    ).rejects.toMatchObject({
      name: 'TtsApiError',
      code: 'RATE_LIMITED',
      status: 429,
      retryAfterMs: 3000,
    })

    // 200 OK with HTML / non-audio Content-Type must be rejected as UNSUPPORTED_AUDIO
    const html200Fetch = vi.fn(async () => {
      return new Response('<html>login</html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      })
    })
    await expect(
      synthesizeTts(
        { engine: 'edge', voiceId: 'zh-CN-XiaoxiaoNeural', rate: 1.0, text: '你好' },
        { baseURL: 'http://localhost:8080', fetchImpl: html200Fetch as unknown as typeof fetch },
      ),
    ).rejects.toBeInstanceOf(TtsApiError)
    await expect(
      synthesizeTts(
        { engine: 'edge', voiceId: 'zh-CN-XiaoxiaoNeural', rate: 1.0, text: '你好' },
        { baseURL: 'http://localhost:8080', fetchImpl: html200Fetch as unknown as typeof fetch },
      ),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_AUDIO' })
  })
})

describe('src/api/bookContent getBookContentWithOffsetMap', () => {
  it('parses offsetMap=v1 payload and gracefully degrades when server returns legacy string', async () => {
    const v1Fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      expect(url).toContain('offsetMap=v1')
      return new Response(
        JSON.stringify({
          isSuccess: true,
          data: {
            offsetVersion: 1,
            content: '第一段',
            displayTitle: '第一章',
            bodyOffset: 4,
            revision: 'abcdef0123456789',
            exact: true,
            paragraphs: [
              { index: 0, text: '第一段', nativeStart: 4, nativeEnd: 7, exact: true },
            ],
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    })

    const v1Res = await getBookContentWithOffsetMap('https://book/1', 'src', 0, {
      baseURL: 'http://localhost:8080',
      fetchImpl: v1Fetch as unknown as typeof fetch,
    })
    expect(v1Res.kind).toBe('offsetMap')
    if (v1Res.kind === 'offsetMap') {
      expect(v1Res.data.paragraphs[0].nativeStart).toBe(4)
    }

    const legacyFetch = vi.fn(async () => {
      return new Response(
        JSON.stringify({ isSuccess: true, data: '旧版正文\n第二段' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    })

    const legacyRes = await getBookContentWithOffsetMap('https://book/1', undefined, 0, {
      baseURL: 'http://localhost:8080',
      fetchImpl: legacyFetch as unknown as typeof fetch,
    })
    expect(legacyRes).toEqual({ kind: 'legacy', content: '旧版正文\n第二段' })
  })
})

describe('src/readAloud/settings', () => {
  function createMemoryStorage(): StorageLike {
    const map = new Map<string, string>()
    return {
      getItem: (k) => map.get(k) ?? null,
      setItem: (k, v) => {
        map.set(k, v)
      },
      removeItem: (k) => {
        map.delete(k)
      },
    }
  }

  it('validates schema, clamps rate, migrates legacy payload, and fills defaults', () => {
    resetSessionSettingsFallback()
    const storage = createMemoryStorage()
    storage.setItem(
      READ_ALOUD_SETTINGS_KEY,
      JSON.stringify({
        engine: 'http',
        sourceId: '9007199254740993123',
        rate: 4.5,
        follow: 'invalid',
        panelExpanded: true,
      }),
    )

    const loaded = loadReadAloudSettings(storage)
    expect(loaded).toEqual({
      ...createDefaultReadAloudSettings(),
      version: 1,
      engine: 'http',
      httpSourceId: '9007199254740993123',
      rate: 3.0,
      follow: true,
      panel: { expanded: true, position: 'bottom' },
    })

    // Corrupted JSON recovers cleanly to defaults
    storage.setItem(READ_ALOUD_SETTINGS_KEY, '{broken json')
    expect(loadReadAloudSettings(storage)).toEqual(createDefaultReadAloudSettings())
  })

  it('falls back to in-memory session defaults when storage throws', () => {
    resetSessionSettingsFallback()
    const brokenStorage: StorageLike = {
      getItem() {
        throw new Error('SecurityError')
      },
      setItem() {
        throw new Error('QuotaExceededError')
      },
    }

    expect(loadReadAloudSettings(brokenStorage)).toEqual(createDefaultReadAloudSettings())
    const saved = saveReadAloudSettings({ engine: 'system', rate: 1.44 }, brokenStorage)
    expect(saved.engine).toBe('system')
    expect(saved.rate).toBe(1.4)
    expect(loadReadAloudSettings(brokenStorage).engine).toBe('system')
  })
})
