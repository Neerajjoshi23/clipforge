export const MAX_SOURCE_BYTES = 40 * 1024 * 1024

export function uploadValidationError(file: Pick<File, 'name' | 'size' | 'type'>): string | null {
  if (!/\.mp4$/i.test(file.name) || !['', 'video/mp4', 'application/mp4'].includes(file.type) || file.size === 0) {
    return 'Choose a non-empty MP4 video.'
  }
  if (file.size > MAX_SOURCE_BYTES) {
    return `This file is ${(file.size / 1024 / 1024).toFixed(1)} MB. The upload limit is 40 MB. Choose a smaller video.`
  }
  return null
}
