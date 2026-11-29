export const MAX_SOURCE_BYTES = 40 * 1024 * 1024
export const MAX_SOURCE_DURATION_MS = 5 * 60 * 1000
const PROBE_TIMEOUT_MS = 10_000

// The backend inspects the real file and stays authoritative; this browser check is an early, approximate guard.
export function durationValidationError(seconds: number): string | null {
  if (!Number.isFinite(seconds) || seconds <= 0) return 'The video length could not be read. Choose a valid MP4 video.'
  const ms = Math.round(seconds * 1000)
  if (ms > MAX_SOURCE_DURATION_MS) return `This video is ${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')} long. The limit is 5 minutes. Choose a shorter video.`
  return null
}

export function probeVideoSeconds(file: File, signal: AbortSignal): Promise<number> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file)
    const video = document.createElement('video')
    let timer = 0
    const finish = (settle: () => void) => {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      video.removeEventListener('loadedmetadata', onLoaded)
      video.removeEventListener('error', onError)
      video.removeAttribute('src'); video.load()
      URL.revokeObjectURL(url)
      settle()
    }
    const onLoaded = () => {
      const seconds = video.duration // load() in cleanup resets duration to NaN
      finish(() => resolve(seconds))
    }
    const onError = () => finish(() => reject(new Error('This video could not be read in your browser. Choose a valid MP4 video.')))
    const onAbort = () => finish(() => reject(new DOMException('Cancelled', 'AbortError')))
    if (signal.aborted) { URL.revokeObjectURL(url); reject(new DOMException('Cancelled', 'AbortError')); return }
    signal.addEventListener('abort', onAbort)
    video.addEventListener('loadedmetadata', onLoaded)
    video.addEventListener('error', onError)
    timer = window.setTimeout(() => finish(() => reject(new Error('Reading the video length took too long. Choose the file again or try another MP4.'))), PROBE_TIMEOUT_MS)
    video.preload = 'metadata'
    video.src = url
  })
}

export function uploadValidationError(file: Pick<File, 'name' | 'size' | 'type'>): string | null {
  if (!/\.mp4$/i.test(file.name) || !['', 'video/mp4', 'application/mp4'].includes(file.type) || file.size === 0) {
    return 'Choose a non-empty MP4 video.'
  }
  if (file.size > MAX_SOURCE_BYTES) {
    return `This file is ${(file.size / 1024 / 1024).toFixed(1)} MB. The upload limit is 40 MB. Choose a smaller video.`
  }
  return null
}
