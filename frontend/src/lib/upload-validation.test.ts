import { describe, expect, it } from 'vitest'
import { MAX_SOURCE_BYTES, uploadValidationError } from './upload-validation'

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
})
