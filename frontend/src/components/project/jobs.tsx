import { LoaderCircle, CheckCircle2, CircleAlert } from 'lucide-react'
import { errorMessage } from '@/api/client'
import type { Job } from '@/api/contracts'
import { jobLabel } from '@/utils/presentation'
import { ErrorNotice } from '@/components/shared/error-notice'

export function JobStatus({ job, error, retry }: { job?: Job; error: unknown; retry: () => void }) {
  if (error) return <ErrorNotice message={errorMessage(error)} retry={retry} />
  if (!job) return <div className="job-status pending" role="status"><LoaderCircle className="spin" size={16} /> Checking progress...</div>
  const failed = job.status === 'failed'
  return <div className={`job-status ${failed ? 'failed' : job.status === 'succeeded' ? 'complete' : 'pending'}`} role="status">
    {failed ? <CircleAlert size={16} /> : job.status === 'succeeded' ? <CheckCircle2 size={16} /> : <LoaderCircle className="spin" size={16} />}
    <span><strong>{jobLabel(job)}</strong>{failed && <span className="job-detail">{job.error?.message ?? 'The operation could not finish. Retry or check the service connection.'}</span>}</span>
  </div>
}
