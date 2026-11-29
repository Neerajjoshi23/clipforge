import { useRef, useState } from 'react'
import { RefreshCw } from 'lucide-react'
import { api, errorMessage } from '@/api/client'
import type { Job, Project } from '@/api/contracts'
import { Button } from '@/components/ui/button'
import { ErrorNotice } from '@/components/shared/error-notice'
import { toast } from 'sonner'

export function RetryProcessing({ project, onQueued }: {
  project: Project; onQueued: (project: Project, job: Job) => void
}) {
  const key = useRef(crypto.randomUUID())
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  async function retry() {
    if (busy) return
    setBusy(true); setError(null)
    try {
      const job = await api.uploadComplete(project.id, key.current)
      key.current = crypto.randomUUID()
      onQueued(project, job)
    } catch (cause) { const message = errorMessage(cause); setError(message); toast.error(message) } finally { setBusy(false) }
  }
  return <>
    {error && <ErrorNotice message={error} />}
    {busy && <p className="job-status" role="status">Submitting processing retry for your existing source...</p>}
    <Button disabled={busy} onClick={() => void retry()}><RefreshCw size={16} />{busy ? 'Queueing retry...' : 'Retry processing'}</Button>
    <span className="fine-print">Uses the original uploaded MP4. No re-upload or new project.</span>
  </>
}
