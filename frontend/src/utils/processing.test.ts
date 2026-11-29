import { describe, expect, it } from 'vitest'
import { processingSteps } from './processing'

const states = (steps: ReturnType<typeof processingSteps>) => steps.map(step => step.state)

describe('processingSteps', () => {
  it('follows the reported job stage', () => {
    expect(states(processingSteps('processing', { type: 'transcribe', status: 'running', stage: 'transcribing' }))).toEqual(['done', 'done', 'active', 'pending'])
    expect(states(processingSteps('processing', { type: 'transcribe', status: 'running', stage: 'download' }))).toEqual(['done', 'active', 'pending', 'pending'])
  })
  it('does not invent progress without a known stage', () => {
    expect(states(processingSteps('processing', { type: 'transcribe', status: 'queued', stage: 'queued' }))).toEqual(['done', 'pending', 'pending', 'pending'])
    expect(states(processingSteps('processing'))).toEqual(['done', 'pending', 'pending', 'pending'])
  })
  it('marks the failed stage and incomplete uploads', () => {
    expect(states(processingSteps('failed', { type: 'transcribe', status: 'failed', stage: 'transcribe' }))).toEqual(['done', 'done', 'failed', 'pending'])
    expect(states(processingSteps('uploading'))).toEqual(['active', 'pending', 'pending', 'pending'])
  })
})
