import API from '@api'
import defaultCoverImg from '@/assets/imgs/image_cover_default.jpg'
import { isLegadoUrl } from './utils'

export type CoverBookLike = {
  bookUrl?: string
  coverUrl?: string | null
  customCoverUrl?: string | null
}

export const DEFAULT_COVER_URL = defaultCoverImg

export const getBookDisplayCover = (book?: CoverBookLike | null): string => {
  if (!book) return ''
  return (book.customCoverUrl || book.coverUrl || '').trim()
}

/**
 * 解析封面初始展示地址：
 * - 无封面地址时直接展示内置默认封面（与 Android/iOS 对齐，避免拿 bookUrl 网页当图片请求）
 * - Legado 本地/相对/带请求头参数链接直接走后端 /cover 代理
 * - 普通 http(s)/data/blob 链接优先直连，失败后再经 onBookCoverError 降级代理与默认封面
 */
export const getBookCoverSrc = (book?: CoverBookLike | null): string => {
  const rawCover = getBookDisplayCover(book)
  if (!rawCover) return DEFAULT_COVER_URL
  return isLegadoUrl(rawCover) ? API.getProxyCoverUrl(rawCover) : rawCover
}

/**
 * 封面加载失败降级链：直连地址 -> /cover 后端代理 -> 内置默认封面
 */
export const onBookCoverError = (
  evt: Event,
  book?: CoverBookLike | null,
): void => {
  const img = evt.target as HTMLImageElement | null
  if (!img) return
  if (img.dataset.coverStep === 'default') return

  const rawCover = getBookDisplayCover(book)
  if (rawCover && img.dataset.coverStep !== 'proxy') {
    const proxyUrl = API.getProxyCoverUrl(rawCover)
    if (img.src !== proxyUrl && !isLegadoUrl(rawCover)) {
      img.dataset.coverStep = 'proxy'
      img.src = proxyUrl
      return
    }
  }

  img.dataset.coverStep = 'default'
  img.src = DEFAULT_COVER_URL
}
