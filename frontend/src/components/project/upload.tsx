import { useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { CircleAlert, FileVideo, Upload } from 'lucide-react'
import { motion, useReducedMotion } from 'motion/react'
import { api, errorMessage, supabase } from '@/api/client'
import type { Job, Project } from '@/api/contracts'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '@/components/ui/dialog'
import { ErrorNotice } from '@/components/shared/error-notice'
import { toast } from 'sonner'
import { durationValidationError, probeVideoSeconds, uploadValidationError } from '@/utils/upload-validation'

export function UploadDialog({ open, onOpenChange, onUploaded, resumeProject = null, deletedProjectId = null }: {
  open: boolean; onOpenChange: (open: boolean) => void; onUploaded: (project: Project, job: Job) => void
  resumeProject?: Project | null; deletedProjectId?: string | null
}) {
  const [file, setFile] = useState<File | null>(null)
  const [name, setName] = useState(resumeProject?.name ?? '')
  const [error, setError] = useState<string | null>(null)
  const [dragging, setDragging] = useState(false)
  const reduceMotion = useReducedMotion()
  const [stage, setStage] = useState<string | null>(null)
  const [created, setCreated] = useState<Project | null>(resumeProject)
  const [uploaded, setUploaded] = useState(false)
  const [completeKey, setCompleteKey] = useState(() => crypto.randomUUID())
  const [requestedProjectId, setRequestedProjectId] = useState<string | null>(resumeProject?.id ?? null)
  const [lastDeletedProjectId, setLastDeletedProjectId] = useState(deletedProjectId)
  const [probe, setProbe] = useState<{ file: File; state: 'checking' | 'ok' | 'error'; message?: string } | null>(null)
  const probeAbort = useRef<AbortController | null>(null)
  const busy = stage !== null
  const probeState = file && probe?.file === file ? probe : null
  const fileError = file ? uploadValidationError(file) ?? (created && file.name !== created.source_filename ? `Choose ${created.source_filename} to resume this project.` : null) ?? (probeState?.state === 'error' ? probeState.message ?? null : null) : null
  const verifying = Boolean(file) && !fileError && probeState?.state !== 'ok'
  useEffect(() => { if (!file || !open) probeAbort.current?.abort() }, [file, open])
  useEffect(() => () => probeAbort.current?.abort(), [])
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
  function choose(selected: File | null) {
    probeAbort.current?.abort()
    const immediate = selected ? uploadValidationError(selected) ?? (created && selected.name !== created.source_filename ? `Choose ${created.source_filename} to resume this project.` : null) : null
    setFile(selected); setError(immediate); setProbe(null)
    if (!name && selected) setName(selected.name.replace(/\.mp4$/i, ''))
    if (!selected || immediate) return
    const controller = new AbortController()
    probeAbort.current = controller
    setProbe({ file: selected, state: 'checking' })
    probeVideoSeconds(selected, controller.signal).then(seconds => {
      if (controller.signal.aborted) return
      const message = durationValidationError(seconds)
      setProbe({ file: selected, state: message ? 'error' : 'ok', message: message ?? undefined })
      if (message) setError(message)
    }, (cause: unknown) => {
      if (controller.signal.aborted) return
      const message = errorMessage(cause)
      setProbe({ file: selected, state: 'error', message }); setError(message)
    })
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!file || !supabase) { setError('Select an MP4 file to upload.'); return }
    if (fileError) { setError(fileError); return }
    if (verifying) { setError('Still checking the video length. Try again in a moment.'); return }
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
    <DialogHeader><DialogTitle>{created ? 'Resume your upload.' : 'Start with your original.'}</DialogTitle><DialogDescription>One MP4, up to 5 minutes and 40 MB. Your original stays unchanged.</DialogDescription></DialogHeader>
    <form onSubmit={submit}>
      <div className="field"><Label htmlFor="project-name">Project name</Label><Input id="project-name" value={name} onChange={event => setName(event.target.value)} maxLength={120} disabled={busy || Boolean(created)} placeholder="A story worth telling" required /></div>
      <motion.label animate={{ scale: dragging && !reduceMotion ? 1.02 : 1 }} transition={{ type: 'spring', stiffness: 400, damping: 28 }} className={`upload-dropzone ${file ? 'has-file' : ''} ${dragging ? 'dragging' : ''} ${fileError ? 'invalid' : ''}`} htmlFor="source-file"
        onDragOver={event => { if (!busy && !uploaded) { event.preventDefault(); setDragging(true) } }}
        onDragLeave={() => setDragging(false)}
        onDrop={event => { event.preventDefault(); setDragging(false); if (!busy && !uploaded) choose(event.dataTransfer.files[0] ?? null) }}>
        {fileError ? <CircleAlert size={32} /> : <FileVideo size={32} />}<strong>{file?.name ?? (dragging ? 'Drop your MP4 here' : 'Choose or drop your source MP4')}</strong><span>{file ? `${(file.size / 1024 / 1024).toFixed(1)} MB / MP4${busy || uploaded ? '' : ' · Select to replace'}` : 'Private upload / original aspect ratio'}</span>
        <Input id="source-file" className="sr-only" type="file" accept=".mp4,video/mp4" disabled={busy || uploaded} aria-invalid={Boolean(fileError)} aria-describedby={error ? 'upload-error' : 'upload-limit'} onChange={event => choose(event.target.files?.[0] ?? null)} /></motion.label>
      <p id="upload-limit" className="fine-print">MP4 only / Maximum 5 minutes / Maximum 40 MB</p>
      {verifying && !error && <p className="job-status" role="status">Checking video length...</p>}
      {error && <div id="upload-error"><ErrorNotice message={error} /></div>}
      {stage && <p className="job-status" role="status">{stage}</p>}
      {created && !busy && <p className="fine-print">Continue with the same file. Your existing project will be reused.</p>}
      <DialogFooter><Button type="button" variant="outline" disabled={busy} onClick={() => onOpenChange(false)}>Close</Button><Button type="submit" disabled={busy || !file || Boolean(fileError) || verifying || !name.trim()}><Upload size={16} />{busy ? 'Working...' : created ? 'Resume upload' : 'Upload & transcribe'}</Button></DialogFooter>
    </form>
  </DialogContent></Dialog>
}
