import type { Job, Project } from '@/api/contracts'

export type StepState = 'done' | 'active' | 'pending' | 'failed'
export type ProcessingStep = { key: 'upload' | 'check' | 'transcribe' | 'ready'; label: string; state: StepState }

const stageStep: Record<string, 'check' | 'transcribe'> = {
  inspect: 'check', inspecting: 'check', download: 'check', downloading: 'check',
  transcribe: 'transcribe', transcribing: 'transcribe',
}

// Derived only from reported project status and job stage; unknown stages leave steps pending rather than guessing.
export function processingSteps(status: Project['status'], job?: Pick<Job, 'type' | 'status' | 'stage'> | null): ProcessingStep[] {
  const order = ['upload', 'check', 'transcribe', 'ready'] as const
  const labels = { upload: 'Upload received', check: 'Checking your video', transcribe: 'Transcribing speech', ready: 'Ready to edit' }
  const current = job?.type === 'transcribe' ? stageStep[job.stage] : undefined
  const currentIndex = current ? order.indexOf(current) : -1
  return order.map((key, index): ProcessingStep => {
    let state: StepState = 'pending'
    if (status === 'ready') state = 'done'
    else if (status === 'uploading') state = key === 'upload' ? 'active' : 'pending'
    else if (key === 'upload') state = 'done'
    else if (currentIndex >= 0 && (status === 'processing' || status === 'failed')) {
      if (index < currentIndex) state = 'done'
      else if (index === currentIndex) state = status === 'failed' ? 'failed' : 'active'
    }
    return { key, label: labels[key], state }
  })
}
