import type { Range } from '@/api/contracts'

export function normalizeCuts(cuts: readonly Range[], duration: number): Range[] {
  if (!Number.isInteger(duration) || duration <= 0) throw new Error('The source duration is not available.')
  const sorted = cuts.map(r => {
    if (!Number.isInteger(r.start_ms) || !Number.isInteger(r.end_ms) ||
      r.start_ms < 0 || r.end_ms > duration || r.end_ms <= r.start_ms) {
      throw new Error('Cut boundaries must be whole milliseconds within the source, with start before end.')
    }
    return { ...r }
  }).sort((a, b) => a.start_ms - b.start_ms)
  const merged: Range[] = []
  for (const range of sorted) {
    const last = merged.at(-1)
    if (last && range.start_ms <= last.end_ms) last.end_ms = Math.max(last.end_ms, range.end_ms)
    else merged.push(range)
  }
  if (merged.length === 1 && merged[0].start_ms === 0 && merged[0].end_ms === duration) {
    throw new Error('Keep at least some of the video. Removing the entire source is not allowed.')
  }
  return merged
}

export function retainedRanges(cuts: readonly Range[], duration: number): Range[] {
  const kept: Range[] = []
  let start = 0
  for (const cut of normalizeCuts(cuts, duration)) {
    if (cut.start_ms > start) kept.push({ start_ms: start, end_ms: cut.start_ms })
    start = cut.end_ms
  }
  if (start < duration) kept.push({ start_ms: start, end_ms: duration })
  return kept
}

export const rangeDuration = (ranges: readonly Range[]) => ranges.reduce((sum, r) => sum + r.end_ms - r.start_ms, 0)

// At a join, choose the next retained source interval (half-open boundaries).
export function outputToSource(time: number, kept: readonly Range[]): number {
  let offset = 0
  const position = Math.max(0, time)
  for (const r of kept) {
    const length = r.end_ms - r.start_ms
    if (position < offset + length) return r.start_ms + position - offset
    offset += length
  }
  return kept.at(-1)?.end_ms ?? 0
}

export function sourceToOutput(time: number, kept: readonly Range[]): number {
  let offset = 0
  for (const r of kept) {
    if (time < r.start_ms) return offset
    if (time < r.end_ms) return offset + Math.max(0, time - r.start_ms)
    offset += r.end_ms - r.start_ms
  }
  return offset
}

export function nextRetainedSource(time: number, kept: readonly Range[]): number | null {
  for (const r of kept) {
    if (time < r.start_ms) return r.start_ms
    if (time < r.end_ms) return time
  }
  return null
}

export function formatTime(ms: number): string {
  const seconds = Math.floor(Math.max(0, ms) / 1000)
  return `${Math.floor(seconds / 60).toString().padStart(2, '0')}:${(seconds % 60).toString().padStart(2, '0')}`
}
