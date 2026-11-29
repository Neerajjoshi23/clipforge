import { useEffect, useRef, useState } from 'react'
import type { DeletionStatus, Project } from '@/api/contracts'
import { errorMessage } from '@/api/client'
import { useDeletion } from '@/hooks/use-deletion'
import { cleanupDeadline, cleanupLabel } from '@/utils/presentation'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '@/components/ui/dialog'
import { ErrorNotice } from '@/components/shared/error-notice'
import { toast } from 'sonner'

export type DeletionTarget = Pick<Project, 'id' | 'name'>
const phaseDescriptions: Partial<Record<NonNullable<DeletionStatus['phase']>, string>> = {
  queued: 'The worker can start cleanup now, without waiting for the final safety window.',
  initial_cleanup: 'The worker is removing stored files now. A later safety sweep checks for late-arriving uploads.',
  waiting_for_expiry: 'The first cleanup pass finished. Final verification follows after existing upload links expire.',
  final_cleanup: 'Checking for late-arriving uploads before confirming permanent removal.',
}

export function DeleteProjectDialog({ project, hasUnsavedChanges, onCancel, onConfirm }: {
  project: DeletionTarget; hasUnsavedChanges: boolean
  onCancel: () => void; onConfirm: () => Promise<void>
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const submitting = useRef(false)
  async function confirm() {
    if (submitting.current) return
    submitting.current = true; setBusy(true); setError(null)
    try { await onConfirm() }
    catch (cause) {
      const message = errorMessage(cause)
      setError(message); toast.error(message, { id: `delete-error-${project.id}` })
    } finally { submitting.current = false; setBusy(false) }
  }
  return <Dialog open onOpenChange={open => { if (!open && !busy) onCancel() }}>
    <DialogContent showCloseButton={!busy}>
      <DialogHeader>
        <DialogTitle>Delete "{project.name}"?</DialogTitle>
        <DialogDescription>Remove this project from your active workspace and request deletion of its original video, saved edits and exports. This cannot be undone. Safe cleanup may continue in the background while existing upload links remain valid.{hasUnsavedChanges ? ' Your unsaved changes will also be discarded.' : ''}</DialogDescription>
      </DialogHeader>
      {error && <ErrorNotice message={error} />}
      {busy && <p role="status" className="muted">Submitting deletion request...</p>}
      <DialogFooter>
        <Button variant="outline" disabled={busy} onClick={onCancel}>Cancel</Button>
        <Button variant="destructive" disabled={busy} onClick={() => void confirm()}>{busy ? 'Requesting...' : 'Delete project'}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
}

export function DeletionWatcher({ projectId, onDeleted, onFenced }: { projectId: string; onDeleted: (id: string) => void; onFenced: (id: string) => void }) {
  const removal = useDeletion(projectId)
  useEffect(() => {
    if (removal.data?.status === 'deleted') onDeleted(projectId)
    else if (removal.data?.status === 'pending' || removal.data?.status === 'failed') onFenced(projectId)
  }, [removal.data?.status, projectId, onDeleted, onFenced])
  return null
}

export function ProjectDeletionStatus({ name, message, waitingUntil, phase, failure, networkError, onRetry, onRefresh }: {
  name: string; message: string; waitingUntil: Date | null; failure: string | null
  phase?: DeletionStatus['phase']
  networkError: string | null; onRetry: () => void; onRefresh: () => void
}) {
  return <div className="empty-state panel">
    <div className="eyebrow">Project removal</div><h1>{name}</h1>
    <h2>{failure ? 'Cleanup needs attention' : cleanupLabel({ status: 'pending', phase })}</h2>
    <p role="status">{message}</p>
    <p>Removed from your active workspace. Cleanup is not yet confirmed complete; you can check its status here.</p>
    {!failure && phase && phaseDescriptions[phase] && <p>{phaseDescriptions[phase]}</p>}
    {waitingUntil && <div className="deletion-deadline"><span className="eyebrow">Final cleanup window</span><strong>{cleanupDeadline(waitingUntil)}</strong><p>{phase ? 'This is the earliest safe final verification, not the initial cleanup start or a completion estimate.' : 'Cleanup timing depends on existing upload links. This is not a completion estimate.'}</p></div>}
    {failure && <><ErrorNotice message={failure} /><Button variant="destructive" onClick={onRetry}>Retry cleanup</Button></>}
    {networkError && <ErrorNotice message={networkError} retry={onRefresh} />}
    <Button variant="outline" onClick={onRefresh}>Refresh removal status</Button>
  </div>
}
