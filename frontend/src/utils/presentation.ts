import type { DeletionStatus, Job, Project, Version } from '@/api/contracts'

const jobLabels: Record<Job['type'], Record<Job['status'], string>> = {
  transcribe: { queued: 'Video processing queued', running: 'Processing your video', succeeded: 'Transcription complete', failed: 'Video processing failed' },
  suggest: { queued: 'Analysis queued', running: 'Analyzing your transcript', succeeded: 'Analysis complete', failed: 'Analysis failed' },
  export: { queued: 'Export queued', running: 'Preparing your export', succeeded: 'Export complete', failed: 'Export failed' },
}
const stageLabels: Record<Job['type'], Record<string, string>> = {
  transcribe: { inspect: 'Checking your video', inspecting: 'Checking your video', download: 'Loading your video', downloading: 'Loading your video', transcribe: 'Transcribing speech', transcribing: 'Transcribing speech' },
  suggest: { analyze: 'Finding suggested cuts', analyzing: 'Finding suggested cuts', validating: 'Checking suggested cuts' },
  export: { render: 'Rendering your video', rendering: 'Rendering your video', uploading: 'Preparing your download', validating: 'Checking your export' },
}
export function jobLabel(job: Job): string {
  return job.status === 'running' ? stageLabels[job.type][job.stage] ?? jobLabels[job.type].running : jobLabels[job.type][job.status]
}
export function jobStateLabel(status: Job['status']): string {
  return { queued: 'Queued', running: 'In progress', succeeded: 'Ready', failed: 'Failed' }[status]
}
export function projectStateLabel(status: Project['status']): string {
  return { uploading: 'Upload incomplete', processing: 'Processing video', ready: 'Ready to edit', failed: 'Processing failed', deleting: 'Deletion scheduled' }[status]
}
export function countLabel(count: number, singular: string): string {
  return `${count} ${singular}${count === 1 ? '' : 's'}`
}
export function versionName(index: number, total: number): string { return `Version ${total - index}` }
export function savedVersionName(id: string | undefined, versions: readonly Version[]): string {
  if (!id) return 'Export'
  const index = versions.findIndex(version => version.id === id)
  return index >= 0 ? versionName(index, versions.length) : 'Saved version'
}
export function savedDate(value: string): string {
  return new Date(value).toLocaleString(undefined, { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' })
}
export function cleanupDeadline(value: Date): string {
  return value.toLocaleString(undefined, { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' })
}
export function cleanupLabel(deletion?: Pick<DeletionStatus, 'status' | 'phase'>): string {
  if (deletion?.status === 'failed') return 'Cleanup failed'
  if (deletion?.status === 'deleted') return 'Cleanup complete'
  switch (deletion?.phase) {
    case 'queued': return 'Cleanup queued'
    case 'initial_cleanup': return 'Cleaning up files'
    case 'waiting_for_expiry': return 'Waiting for safety sweep'
    case 'final_cleanup': return 'Verifying final cleanup'
    default: return 'Cleanup pending'
  }
}
