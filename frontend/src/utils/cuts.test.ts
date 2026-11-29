import { describe, expect, it } from 'vitest'
import { nextRetainedSource, normalizeCuts, outputToSource, retainedRanges, sourceToOutput } from './cuts'
import { createDraft, draftReducer, isDirty } from './draft'
import type { Version } from '@/api/contracts'

const cut = (start_ms: number, end_ms: number) => ({ start_ms, end_ms })
const version: Version = { id: 'v1', project_id: 'p1', base_version_id: null, removals: [cut(200, 400)], created_at: '2026-01-01T00:00:00Z' }
describe('source-preserving cuts', () => {
  it('merges overlapping and adjacent accepted ranges without mutating input', () => {
    const input = [cut(500, 600), cut(200, 400), cut(350, 500)]
    expect(normalizeCuts(input, 1000)).toEqual([cut(200, 600)])
    expect(input[1]).toEqual(cut(200, 400))
    expect(retainedRanges(input, 1000)).toEqual([cut(0, 200), cut(600, 1000)])
  })
  it('rejects full-content removal, invalid and fractional boundaries', () => {
    expect(() => normalizeCuts([cut(0, 500), cut(500, 1000)], 1000)).toThrow('entire source')
    for (const range of [cut(-1, 10), cut(2, 2), cut(10, 1001), cut(0.1, 20)]) {
      expect(() => normalizeCuts([range], 1000)).toThrow()
    }
  })
  it('maps join boundaries to the next source interval and skips removals', () => {
    const kept = retainedRanges([cut(0, 100), cut(300, 500), cut(900, 1000)], 1000)
    expect(outputToSource(0, kept)).toBe(100)
    expect(outputToSource(199, kept)).toBe(299)
    expect(outputToSource(200, kept)).toBe(500)
    expect(outputToSource(600, kept)).toBe(900)
    expect(sourceToOutput(400, kept)).toBe(200)
    expect(sourceToOutput(500, kept)).toBe(200)
    expect(nextRetainedSource(300, kept)).toBe(500)
    expect(nextRetainedSource(900, kept)).toBeNull()
  })
})
describe('explicit-save local draft', () => {
  it('keeps acceptance local, preserves it on refetch and supports undo/redo', () => {
    const base = createDraft('p1', 1000, version)
    const edited = draftReducer(base, { type: 'edit', cuts: [...base.cuts, cut(500, 600)] })
    expect(isDirty(edited)).toBe(true)
    expect(edited.saved).toEqual(version.removals)
    const refreshed = draftReducer(edited, { type: 'refetch', projectId: 'p1', duration: 1000, version: { ...version, id: 'v2', removals: [] } })
    expect(refreshed).toBe(edited)
    const undone = draftReducer(edited, { type: 'undo' })
    expect(isDirty(undone)).toBe(false)
    expect(draftReducer(undone, { type: 'redo' }).cuts).toEqual(edited.cuts)
  })
  it('retains newer edits when an in-flight explicit save completes', () => {
    const base = createDraft('p1', 1000, version)
    const edited = draftReducer(base, { type: 'edit', cuts: [cut(600, 700)] })
    const newer = draftReducer(edited, { type: 'edit', cuts: [cut(700, 800)] })
    const saved = draftReducer(newer, { type: 'saved', version: { ...version, id: 'v2', removals: edited.cuts }, submittedRevision: edited.revision })
    expect(saved.cuts).toEqual(newer.cuts)
    expect(saved.baseVersionId).toBe('v2')
    expect(isDirty(saved)).toBe(true)
  })
  it('does not replace a historical selection on refresh and rejects invalid accept-all atomically', () => {
    const base = createDraft('p1', 1000, version)
    expect(draftReducer(base, { type: 'refetch', projectId: 'p1', duration: 1000, version: null })).toBe(base)
    expect(() => draftReducer(base, { type: 'edit', cuts: [cut(0, 1000)] })).toThrow()
    expect(base.cuts).toEqual(version.removals)
  })
  it('reverts to the uploaded original as an undoable edit without changing saved history', () => {
    const base = createDraft('p1', 1000, version)
    const edited = draftReducer(base, { type: 'edit', cuts: [...base.cuts, cut(500, 600)] })
    const reverted = draftReducer(edited, { type: 'edit', cuts: [] })
    expect(reverted.cuts).toEqual([])
    expect(reverted.saved).toEqual(version.removals)
    expect(reverted.baseVersionId).toBe(version.id)
    expect(isDirty(reverted)).toBe(true)
    expect(draftReducer(reverted, { type: 'undo' }).cuts).toEqual(edited.cuts)
    const redone = draftReducer(draftReducer(reverted, { type: 'undo' }), { type: 'redo' })
    expect(redone.cuts).toEqual([])
    const savedOriginal = { ...version, id: 'v2', base_version_id: version.id, removals: [] }
    const saved = draftReducer(redone, { type: 'saved', version: savedOriginal, submittedRevision: redone.revision })
    expect(isDirty(saved)).toBe(false)
    expect(saved.baseVersionId).toBe('v2')
    expect(version.removals).toEqual([cut(200, 400)])
  })
})
