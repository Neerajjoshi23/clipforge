import { useState } from 'react'
import type { FormEvent } from 'react'
import { FileVideo, Upload } from 'lucide-react'
import { api, errorMessage, supabase } from '@/lib/api'
import type { Job, Project } from '@/lib/contracts'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '@/components/ui/dialog'
import { ErrorNotice } from './auth'
import { toast } from 'sonner'
import { uploadValidationError } from '@/lib/upload-validation'

export function UploadDialog({ open, onOpenChange, onUploaded, resumeProject = null, deletedProjectId = null }: {
  open: boolean; onOpenChange: (open: boolean) => void; onUploaded: (project: Project, job: Job) => void
  resumeProject?: Project | null; deletedProjectId?: string | null
}) {
  const [file, setFile] = useState<File | null>(null)
  const [name, setName] = useState(resumeProject?.name ?? '')
  const [error, setError] = useState<string | null>(null)
  const [stage, setStage] = useState<string | null>(null)
  const [created, setCreated] = useState<Project | null>(resumeProject)
  const [uploaded, setUploaded] = useState(false)
  const [completeKey, setCompleteKey] = useState(() => crypto.randomUUID())
  const [requestedProjectId, setRequestedProjectId] = useState<string | null>(resumeProject?.id ?? null)
  const [lastDeletedProjectId, setLastDeletedProjectId] = useState(deletedProjectId)
  const busy = stage !== null
  const fileError = file ? uploadValidationError(file) ?? (created && file.name !== created.source_filename ? `Choose ${created.source_filename} to resume this project.` : null) : null
  if (open && !busy && requestedProjectId !== (resumeProject?.id ?? null)) {
    setRequestedProjectId(resumeProject?.id ?? null)
    setCreated(resumeProject); setFile(null); setName(resumeProject?.name ?? ''); setError(null)
    setUploaded(false); setCompleteKey(crypto.randomUUID())
  }
  if (lastDeletedProjectId !== deletedProjectId) {
    setLastDeletedProjectId(deletedProjectId)
    if (deletedProjectId && created?.id === deletedProjectId) {
      setCreated(null); setFile(null); setName(''); setError(null)
      setUploaded(false); setRequestedProjectId(null); setCompleteKey(crypto.randomUUID())
    }
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!file || !supabase) { setError('Select an MP4 file to upload.'); return }
    if (fileError) { setError(fileError); return }
    setError(null)
    let currentProject = created
    try {
      setStage('Creating private project...')
      const project = created ?? await api.create(name.trim(), file.name)
      currentProject = project
      setCreated(project)
      if (!uploaded) {
        setStage('Uploading source MP4. Keep this window open...')
        const access = await api.uploadAccess(project.id)
        const result = await supabase.storage.from(access.bucket).uploadToSignedUrl(access.path, access.token, file, { contentType: 'video/mp4', upsert: false })
        if (result.error) {
          const sourceExists = 'statusCode' in result.error && Number(result.error.statusCode) === 409 && result.error.message === 'The resource already exists'
          if (!sourceExists) throw result.error
        }
        setUploaded(true)
      }
      setStage('Queuing transcription...')
      const job = await api.uploadComplete(project.id, completeKey)
      onUploaded(project, job)
      onOpenChange(false)
      setCreated(null); setUploaded(false); setFile(null); setName('')
      setCompleteKey(crypto.randomUUID())
    } catch (cause) {
      const message = `${errorMessage(cause)}${currentProject || uploaded ? ' Retry resumes this upload.' : ''}`
      setError(message); toast.error(message)
    } finally { setStage(null) }
  }
  return <Dialog open={open} onOpenChange={value => { if (!busy) onOpenChange(value) }}><DialogContent className="upload-dialog">
    <DialogHeader><DialogTitle>{created ? 'Resume your upload.' : 'Start with your original.'}</DialogTitle><DialogDescription>One MP4, up to 40 MB. Your original stays unchanged.</DialogDescription></DialogHeader>
    <form onSubmit={submit}>
      <div className="field"><Label htmlFor="project-name">Project name</Label><Input id="project-name" value={name} onChange={event => setName(event.target.value)} maxLength={120} disabled={busy || Boolean(created)} placeholder="A story worth telling" required /></div>
      <label className={`upload-dropzone ${file ? 'has-file' : ''}`} htmlFor="source-file"><FileVideo size={32} /><strong>{file?.name ?? 'Choose your source MP4'}</strong><span>{file ? `${(file.size / 1024 / 1024).toFixed(1)} MB / MP4` : 'Private upload / original aspect ratio'}</span>
        <Input id="source-file" type="file" accept=".mp4,video/mp4" disabled={busy || uploaded} aria-invalid={Boolean(fileError)} aria-describedby={error ? 'upload-error' : 'upload-limit'} onChange={event => {
          const selected = event.target.files?.[0] ?? null
          setFile(selected); setError(selected ? uploadValidationError(selected) ?? (created && selected.name !== created.source_filename ? `Choose ${created.source_filename} to resume this project.` : null) : null)
          if (!name && selected) setName(selected.name.replace(/\.mp4$/i, ''))
        }} /></label>
      <p id="upload-limit" className="fine-print">MP4 only / Maximum 40 MB</p>
      {error && <div id="upload-error"><ErrorNotice message={error} /></div>}
      {stage && <p className="job-status" role="status">{stage}</p>}
      {created && !busy && <p className="fine-print">Continue with the same file. Your existing project will be reused.</p>}
      <DialogFooter><Button type="button" variant="outline" disabled={busy} onClick={() => onOpenChange(false)}>Close</Button><Button type="submit" disabled={busy || !file || Boolean(fileError) || !name.trim()}><Upload size={16} />{busy ? 'Working...' : created ? 'Resume upload' : 'Upload & transcribe'}</Button></DialogFooter>
    </form>
  </DialogContent></Dialog>
}
