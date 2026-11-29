import { expect, it } from 'vitest'
import type { Job } from '@/api/contracts'
import { cleanupLabel, jobLabel } from './presentation'

it('describes the current operation rather than leaking raw or unfamiliar worker stages', () => {
  const job: Job = { id: 'j', project_id: 'p', type: 'export', status: 'running', stage: 'rendering', error: null, result: null }
  expect(jobLabel(job)).toBe('Rendering your video')
  expect(jobLabel({ ...job, stage: 'internal_upload_retry_v2' })).toBe('Preparing your export')
  expect(jobLabel({ ...job, type: 'suggest', stage: 'analyze' })).toBe('Finding suggested cuts')
  expect(jobLabel({ ...job, type: 'transcribe', stage: 'inspect' })).toBe('Checking your video')
})

it('does not present terminal success or failure as ongoing rendering', () => {
  const job: Job = { id: 'j', project_id: 'p', type: 'export', status: 'failed', stage: 'rendering', error: { code: 'worker_failed', message: 'Retry this export.' }, result: null }
  expect(jobLabel(job)).toBe('Export failed')
  expect(jobLabel({ ...job, status: 'succeeded', error: null })).toBe('Export complete')
  expect(jobLabel({ ...job, status: 'queued', error: null })).toBe('Export queued')
})

it('keeps cleanup pending without a phase and prioritizes receipt status over phase', () => {
  expect(cleanupLabel({ status: 'pending' })).toBe('Cleanup pending')
  expect(cleanupLabel({ status: 'pending', phase: null })).toBe('Cleanup pending')
  expect(cleanupLabel({ status: 'pending', phase: 'complete' })).toBe('Cleanup pending')
  expect(cleanupLabel({ status: 'failed', phase: 'initial_cleanup' })).toBe('Cleanup failed')
  expect(cleanupLabel({ status: 'deleted', phase: 'complete' })).toBe('Cleanup complete')
})
