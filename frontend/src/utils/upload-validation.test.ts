import { describe, expect, it, vi } from 'vitest'
import { MAX_SOURCE_BYTES, durationValidationError, probeVideoSeconds, uploadValidationError } from './upload-validation'

const video = { name: 'recording.mp4', type: 'video/mp4', size: MAX_SOURCE_BYTES }

describe('upload validation', () => {
  it('accepts the exact source limit and rejects one byte over it', () => {
    expect(uploadValidationError(video)).toBeNull()
    expect(uploadValidationError({ ...video, size: MAX_SOURCE_BYTES + 1 })).toContain('40 MB')
    expect(uploadValidationError({ ...video, size: 72 * 1024 * 1024 })).toContain('72.0 MB')
  })

  it('rejects empty files, other extensions and conflicting MIME types', () => {
    expect(uploadValidationError({ ...video, size: 0 })).not.toBeNull()
    expect(uploadValidationError({ ...video, name: 'recording.mov' })).not.toBeNull()
    expect(uploadValidationError({ ...video, type: 'text/html' })).not.toBeNull()
  })

  it('accepts an MP4 when the file picker supplies no MIME type', () => {
    expect(uploadValidationError({ ...video, type: '', name: 'recording.MP4' })).toBeNull()
  })

  it('uses the backend millisecond rounding for the 5 minute limit and rejects unreadable durations', () => {
    expect(durationValidationError(300)).toBeNull()
    expect(durationValidationError(300.0004)).toBeNull()
    expect(durationValidationError(300.0006)).toContain('5 minutes')
    for (const bad of [0, -1, Infinity, NaN]) expect(durationValidationError(bad)).toContain('could not be read')
  })

  it('reads the metadata duration before cleanup, because load() resets it to NaN', async () => {
    const listeners: Record<string, () => void> = {}
    const fake = {
      duration: Number.NaN,
      preload: '',
      addEventListener: (name: string, fn: () => void) => { listeners[name] = fn },
      removeEventListener: () => {},
      removeAttribute: () => {},
      load() { this.duration = Number.NaN },
      set src(_value: string) { this.duration = 42; queueMicrotask(() => listeners.loadedmetadata()) },
    }
    const revoked: string[] = []
    vi.stubGlobal('document', { createElement: () => fake })
    vi.stubGlobal('window', { setTimeout })
    vi.stubGlobal('URL', { createObjectURL: () => 'blob:x', revokeObjectURL: (u: string) => revoked.push(u) })
    try {
      await expect(probeVideoSeconds({} as File, new AbortController().signal)).resolves.toBe(42)
      expect(revoked).toEqual(['blob:x'])
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
