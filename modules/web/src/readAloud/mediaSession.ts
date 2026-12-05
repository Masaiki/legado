export type MediaSessionPlaybackState = 'none' | 'paused' | 'playing'

export interface MediaSessionMetadataInput {
  title: string
  artist?: string
  album?: string
  artworkUrl?: string
}

export interface MediaSessionHandlers {
  onPlay?: () => void
  onPause?: () => void
  onStop?: () => void
  onPreviousTrack?: () => void
  onNextTrack?: () => void
}

export interface MediaSessionLike {
  metadata: unknown
  playbackState: MediaSessionPlaybackState
  setActionHandler(action: string, handler: (() => void) | null): void
}

export interface ReadAloudMediaSessionBridge {
  setMetadata(info: MediaSessionMetadataInput | null): void
  setPlaybackState(state: MediaSessionPlaybackState): void
  dispose(): void
}

function getNavigatorMediaSession(): MediaSessionLike | null {
  if (typeof navigator === 'undefined') return null
  const ms = (navigator as unknown as { mediaSession?: MediaSessionLike }).mediaSession
  return ms ?? null
}

function createMediaMetadata(info: MediaSessionMetadataInput): unknown {
  const artwork =
    info.artworkUrl && info.artworkUrl.trim().length > 0
      ? [{ src: info.artworkUrl.trim() }]
      : []

  if (typeof MediaMetadata === 'function') {
    return new MediaMetadata({
      title: info.title,
      artist: info.artist ?? '',
      album: info.album ?? '',
      artwork,
    })
  }

  return {
    title: info.title,
    artist: info.artist ?? '',
    album: info.album ?? '',
    artwork,
  }
}

const SUPPORTED_ACTIONS = ['play', 'pause', 'stop', 'previoustrack', 'nexttrack'] as const

export function createReadAloudMediaSession(
  handlers: MediaSessionHandlers,
  mediaSession: MediaSessionLike | null = getNavigatorMediaSession(),
): ReadAloudMediaSessionBridge {
  if (!mediaSession) {
    return {
      setMetadata: () => {},
      setPlaybackState: () => {},
      dispose: () => {},
    }
  }

  const bindAction = (action: string, fn: (() => void) | undefined) => {
    try {
      mediaSession.setActionHandler(action, fn ?? null)
    } catch {
      // Some browsers throw for unsupported action names (e.g. 'stop').
    }
  }

  bindAction('play', handlers.onPlay)
  bindAction('pause', handlers.onPause)
  bindAction('stop', handlers.onStop)
  bindAction('previoustrack', handlers.onPreviousTrack)
  bindAction('nexttrack', handlers.onNextTrack)

  return {
    setMetadata(info) {
      try {
        mediaSession.metadata = info ? createMediaMetadata(info) : null
      } catch {
        // Ignore platform metadata quirks
      }
    },
    setPlaybackState(state) {
      try {
        mediaSession.playbackState = state
      } catch {
        // Ignore platform playbackState quirks
      }
    },
    dispose() {
      for (const action of SUPPORTED_ACTIONS) {
        bindAction(action, undefined)
      }
      try {
        mediaSession.playbackState = 'none'
        mediaSession.metadata = null
      } catch {
        // Ignore cleanup errors
      }
    },
  }
}
