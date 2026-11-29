import { Check, CircleAlert, Film, LoaderCircle } from 'lucide-react'
import { motion } from 'motion/react'
import { errorMessage } from '@/api/client'
import type { Job, Project } from '@/api/contracts'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { ErrorNotice } from '@/components/shared/error-notice'
import { JobStatus } from '@/components/project/jobs'
import { RetryProcessing } from '@/components/project/retry-processing'
import { processingSteps } from '@/utils/processing'
import { projectStateLabel } from '@/utils/presentation'

export function ProcessingPanel({ project, job, jobError, onRefreshJob, jobsError, onRefreshJobs, onRefreshProject, onResume, onRetryQueued }: {
  project: Project; job?: Job; jobError: unknown; onRefreshJob: () => void
  jobsError: unknown; onRefreshJobs: () => void; onRefreshProject: () => void
  onResume: () => void; onRetryQueued: (project: Project, job: Job) => void
}) {
  const steps = processingSteps(project.status, job)
  return <div className="empty-state panel processing-panel">
    <Film size={38} className="mint" />
    <div className="eyebrow">{project.status === 'uploading' ? 'Upload incomplete' : 'Preparing your video'}</div>
    <h1>{project.name}</h1>
    <Badge variant={project.status === 'failed' ? 'destructive' : 'secondary'}>{projectStateLabel(project.status)}</Badge>
    <p>{project.status === 'failed' ? 'Processing could not finish. Review the error below, then retry using the same video.' : project.status === 'uploading' ? 'Choose your original MP4 to resume this project. No new project is needed.' : 'We are checking your video and transcribing speech. Editing will be available when it is ready.'}</p>
    <ol className="step-list" aria-label="Processing steps">
      {steps.map(step => <li key={step.key} className={`step ${step.state}`} aria-current={step.state === 'active' ? 'step' : undefined}>
        <motion.span key={step.state} className="step-icon" aria-hidden="true" initial={{ scale: 0.6, opacity: 0.4 }} animate={{ scale: 1, opacity: 1 }} transition={{ type: 'spring', stiffness: 500, damping: 24 }}>{step.state === 'done' ? <Check size={14} /> : step.state === 'active' ? <LoaderCircle size={14} className="spin" /> : step.state === 'failed' ? <CircleAlert size={14} /> : null}</motion.span>
        <span>{step.label}<span className="sr-only"> — {{ done: 'complete', active: 'in progress', failed: 'failed', pending: 'waiting' }[step.state]}</span></span>
      </li>)}
    </ol>
    {jobsError ? <ErrorNotice message={errorMessage(jobsError)} retry={onRefreshJobs} /> : null}
    {job && <JobStatus job={job} error={jobError} retry={onRefreshJob} />}
    <div className="panel-actions">
      {project.status === 'failed' && <RetryProcessing key={project.id} project={project} onQueued={onRetryQueued} />}
      {project.status === 'uploading' && <Button onClick={onResume}>Resume upload</Button>}
      <Button variant="outline" onClick={onRefreshProject}>{project.status === 'uploading' ? 'Refresh project status' : 'Refresh processing status'}</Button>
    </div>
  </div>
}
