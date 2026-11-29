import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { motion } from 'motion/react'
import { Check, Download, History, RotateCcw, RotateCw, Save, Scissors, Sparkles, Trash2, MessageSquareText } from 'lucide-react'
import { api, ApiError, errorMessage } from '@/api/client'
import type { Project, Range, Suggestion, Version } from '@/api/contracts'
import { formatTime, normalizeCuts, rangeDuration, retainedRanges } from '@/utils/cuts'
import { countLabel, jobStateLabel, savedDate, savedVersionName, versionName } from '@/utils/presentation'
import { createDraft, draftReducer, isDirty, sameCuts } from '@/utils/draft'
import { Button } from '@/components/ui/button'
import { Tip } from '@/components/ui/tooltip'
import { Badge } from '@/components/ui/badge'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Tabs, TabsList, TabsTrigger, TabsContent } from '@/components/ui/tabs'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '@/components/ui/dialog'
import { ErrorNotice } from '@/components/shared/error-notice'
import { JobStatus } from '@/components/project/jobs'
import { useJob } from '@/hooks/use-job'
import { useProjectJobs } from '@/hooks/use-project-jobs'
import { Player } from './player'
import { toast } from 'sonner'

export function Editor({ project, onDirty }: { project: Project; onDirty: (dirty: boolean) => void }) {
  const versions = useQuery({ queryKey: ['versions', project.id], queryFn: ({ signal }) => api.versions(project.id, signal), retry: 1 })
  const [initial, setInitial] = useState<{ version: Version | null } | null>(null)
  if (versions.isPending) return <div className="empty-state panel"><History /><h2>Loading saved versions...</h2></div>
  if (!versions.data) return <ErrorNotice message={errorMessage(versions.error)} retry={() => void versions.refetch()} />
  if (!project.duration_ms || !project.transcript) return <ErrorNotice message="The API marked this project ready without a source duration or transcript. Processing must complete before editing." />
  const latest = versions.data.find(v => v.id === project.latest_version_id) ?? null
  let validationError: string | null = null
  try {
    for (const version of versions.data) normalizeCuts(version.removals, project.duration_ms)
    if (project.latest_version_id && !latest) throw new Error('The latest saved version is missing from the version list. Refresh the project and versions or check the backend.')
  } catch (cause) { validationError = errorMessage(cause) }
  if (!initial && !validationError) {
    setInitial({ version: latest })
    return <p className="muted" role="status">Opening saved version...</p>
  }
  if (!initial) return <ErrorNotice message={validationError ?? 'Saved versions are unavailable.'} retry={() => void versions.refetch()} />
  return <>
    {validationError && <ErrorNotice message={validationError} retry={() => void versions.refetch()} />}
    {versions.error && <ErrorNotice message={errorMessage(versions.error)} retry={() => void versions.refetch()} />}
    <Workspace key={project.id} project={project} duration={project.duration_ms} versions={versions.data} initialVersion={initial.version} onDirty={onDirty} />
  </>
}

function Workspace({ project, duration, versions, initialVersion, onDirty }: {
  project: Project; duration: number; versions: Version[]; initialVersion: Version | null; onDirty: (dirty: boolean) => void
}) {
  const [draft, dispatch] = useReducer(draftReducer, undefined, () => createDraft(project.id, duration, initialVersion))
  const dirty = isDirty(draft)
  const matchesLatest = versions.some(version => version.id === project.latest_version_id && sameCuts(draft.cuts, version.removals))
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<'save' | 'suggest' | 'export' | null>(null)
  const [suggestId, setSuggestId] = useState<string | null>(null)
  const [exportId, setExportId] = useState<string | null>(null)
  const [exportVersion, setExportVersion] = useState<string>(initialVersion?.id ?? '')
  const [pendingVersion, setPendingVersion] = useState<string | null>(null)
  const [time, setTime] = useState(0)
  const [seek, setSeek] = useState<{ time: number; serial: number } | null>(null)
  const [rejected, setRejected] = useState<Set<string>>(new Set())
  const [tab, setTab] = useState('transcript')
  const keys = useRef(new Map<string, { signature: string; key: string }>())
  const initiatedJobs = useRef(new Set<string>())
  const notifiedJobs = useRef(new Set<string>())
  const resetToastId = useRef<string | number | null>(null)
  const queryClient = useQueryClient()
  const recentJobs = useProjectJobs(project.id)
  const recoveredSuggestId = suggestId ?? recentJobs.data?.find(job => job.type === 'suggest')?.id ?? null
  const recoveredExportId = exportId ?? recentJobs.data?.find(job => job.type === 'export')?.id ?? null
  const suggestionJob = useJob(recoveredSuggestId)
  const exportJob = useJob(recoveredExportId)
  const download = useQuery({
    queryKey: ['download', recoveredExportId], queryFn: ({ signal }) => api.download(recoveredExportId!, signal),
    meta: { projectId: project.id },
    enabled: Boolean(recoveredExportId && exportJob.data?.status === 'succeeded' && exportJob.data.result?.version_id),
    retry: 1,
    refetchInterval: query => query.state.status !== 'error' && query.state.data ? Math.max(1000, Date.parse(query.state.data.expires_at) - Date.now() - 30000) : false,
    refetchOnWindowFocus: true,
  })
  const kept = useMemo(() => retainedRanges(draft.cuts, duration), [draft.cuts, duration])
  const removedDuration = duration - rangeDuration(kept)
  const suggestions = suggestionJob.data?.result?.suggestions ?? []
  const invalidSuggestions = suggestions.filter(s => s.end_ms > duration || (s.start_ms === 0 && s.end_ms === duration))
  const available = suggestions.filter(s => !rejected.has(s.id))
  const accepted = (s: Suggestion) => draft.cuts.some(c => c.start_ms <= s.start_ms && c.end_ms >= s.end_ms)
  const onTime = useCallback((position: number) => setTime(position), [])
  function dismissResetToast() {
    if (resetToastId.current !== null) {
      toast.dismiss(resetToastId.current)
      resetToastId.current = null
    }
  }
  function showError(message: string) {
    setError(message)
    toast.error(message, { id: `editor-error-${project.id}` })
  }
  useEffect(() => { onDirty(dirty); return () => onDirty(false) }, [dirty, onDirty])
  useEffect(() => {
    for (const job of [suggestionJob.data, exportJob.data]) {
      if (!job || !initiatedJobs.current.has(job.id) || notifiedJobs.current.has(job.id) ||
        (job.status !== 'succeeded' && job.status !== 'failed')) continue
      notifiedJobs.current.add(job.id)
      if (job.status === 'failed') {
        toast.error(job.error?.message ?? 'Processing failed. Check the job details.', { id: `job-${job.id}` })
      } else if (job.type === 'suggest' && job.result?.suggestions) {
        if (job.result.suggestions.some(range => range.end_ms > duration || (range.start_ms === 0 && range.end_ms === duration))) {
          toast.error('Some suggestions do not fit this video. Request a new analysis.', { id: `job-${job.id}` })
        } else toast.success(job.result.suggestions.length ? 'Suggestions ready' : 'No cuts suggested', { id: `job-${job.id}` })
      } else if (job.type === 'export' && job.result?.version_id) {
        toast.success('Export ready to download', { id: `job-${job.id}` })
      } else {
        toast.error('The job finished without usable results. Check the details below.', { id: `job-${job.id}` })
      }
    }
  }, [suggestionJob.data, exportJob.data, duration])
  useEffect(() => () => {
    if (resetToastId.current !== null) toast.dismiss(resetToastId.current)
  }, [])
  function edit(cuts: Range[]) {
    setError(null)
    try {
      const normalized = normalizeCuts(cuts, duration)
      dismissResetToast()
      dispatch({ type: 'edit', cuts: normalized })
    } catch (cause) { showError(errorMessage(cause)) }
  }
  function undo() {
    dismissResetToast()
    dispatch({ type: 'undo' })
  }
  function redo() {
    dismissResetToast()
    dispatch({ type: 'redo' })
  }
  function revertToOriginal() {
    edit([])
    resetToastId.current = toast.success('Original restored', { action: { label: 'Undo', onClick: undo } })
  }
  function commandKey(operation: string, payload: unknown): string {
    const signature = JSON.stringify(payload)
    const existing = keys.current.get(operation)
    if (existing?.signature === signature) return existing.key
    const key = crypto.randomUUID()
    keys.current.set(operation, { signature, key })
    return key
  }
  function openVersion(id: string) {
    const version = id === 'original' ? null : versions.find(v => v.id === id)
    if (id !== 'original' && !version) { showError('This version is unavailable. Refresh the version list.'); return }
    try { normalizeCuts(version?.removals ?? [], duration) }
    catch (cause) { showError(errorMessage(cause)); setPendingVersion(null); return }
    dismissResetToast()
    dispatch({ type: 'open', projectId: project.id, duration, version: version ?? null })
    setExportVersion(version?.id ?? '')
    setPendingVersion(null); setError(null)
  }
  async function save() {
    setBusy('save'); setError(null); dismissResetToast()
    const submittedRevision = draft.revision
    const payload = { base: draft.baseVersionId, latest: project.latest_version_id, cuts: draft.cuts }
    try {
      const version = await api.save(project.id, payload.base, payload.latest, payload.cuts, commandKey('save', payload))
      dispatch({ type: 'saved', version, submittedRevision })
      setExportVersion(version.id)
      keys.current.delete('save')
      toast.success('Version saved', { id: `save-${version.id}` })
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['project', project.id] }),
        queryClient.invalidateQueries({ queryKey: ['versions', project.id] }),
        queryClient.invalidateQueries({ queryKey: ['projects'] }),
      ])
    } catch (cause) {
      showError(cause instanceof ApiError && cause.status === 409
        ? `${cause.message} Your draft is safe. Review the latest version, then try saving again.`
        : errorMessage(cause))
      if (cause instanceof ApiError && cause.status === 409) {
        keys.current.delete('save')
        await queryClient.invalidateQueries({ queryKey: ['project', project.id] })
        await queryClient.invalidateQueries({ queryKey: ['versions', project.id] })
      }
    } finally { setBusy(null) }
  }
  async function suggest() {
    setBusy('suggest'); setError(null)
    try {
      const job = await api.suggest(project.id, commandKey('suggest', project.id))
      initiatedJobs.current.add(job.id)
      if (job.status === 'queued' || job.status === 'running') toast.info('Finding suggestions...', { id: `job-${job.id}` })
      setSuggestId(job.id); setRejected(new Set()); setTab('suggestions')
      queryClient.setQueryData(['job', job.id], job)
      void queryClient.invalidateQueries({ queryKey: ['project-jobs', project.id] })
      keys.current.delete('suggest')
    } catch (cause) { showError(errorMessage(cause)) } finally { setBusy(null) }
  }
  async function exportSaved() {
    if (!exportVersion) { showError('Save a version before exporting.'); return }
    setBusy('export'); setError(null)
    try {
      const job = await api.export(project.id, exportVersion, commandKey('export', exportVersion))
      initiatedJobs.current.add(job.id)
      if (job.status === 'queued' || job.status === 'running') toast.info('Preparing your export...', { id: `job-${job.id}` })
      setExportId(job.id); queryClient.setQueryData(['job', job.id], job)
      void queryClient.invalidateQueries({ queryKey: ['project-jobs', project.id] })
      keys.current.delete('export')
    } catch (cause) { showError(errorMessage(cause)) } finally { setBusy(null) }
  }
  const suggesting = suggestionJob.data?.status === 'queued' || suggestionJob.data?.status === 'running'
  const exporting = exportJob.data?.status === 'queued' || exportJob.data?.status === 'running'
  const versionOptions = versions.map((version, index) => ({ value: version.id, label: versionName(index, versions.length) }))
  const editingVersion = dirty && !draft.cuts.length ? 'original' : draft.baseVersionId ?? 'original'
  function exportLabel(id: string | undefined) {
    return savedVersionName(id, versions)
  }
  return <div className="workspace">
    <header className="workspace-header"><div className="workspace-title"><div className="eyebrow">Current edit</div><h1>{project.name}</h1><p className="muted">{project.source_filename}</p></div>
      <div className="header-actions"><Badge className={dirty ? 'unsaved-badge' : undefined} variant={dirty ? 'outline' : 'secondary'}>{dirty && <span className="unsaved-dot" aria-hidden="true" />}<motion.span key={dirty ? 'dirty' : 'clean'} initial={{ opacity: 0, y: -3 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.15 }}>{dirty ? 'Unsaved changes' : draft.baseVersionId ? 'Saved' : 'Original video'}</motion.span></Badge>
        <Tip label="Undo last cut edit"><Button size="icon" variant="outline" aria-label="Undo last cut edit" disabled={!draft.past.length || busy === 'save'} onClick={undo}><RotateCcw size={16} /></Button></Tip>
        <Tip label="Redo cut edit"><Button size="icon" variant="outline" aria-label="Redo cut edit" disabled={!draft.future.length || busy === 'save'} onClick={redo}><RotateCw size={16} /></Button></Tip>
        <Tip label="Remove every edit and return to the full original"><Button variant="outline" disabled={!draft.cuts.length || Boolean(busy)} onClick={revertToOriginal}>Revert to original</Button></Tip>
        <Tip label="Save these cuts as a new version"><Button disabled={Boolean(busy) || (!dirty && (Boolean(draft.baseVersionId) || matchesLatest))} onClick={() => void save()}><Save size={16} />{busy === 'save' ? 'Saving...' : 'Save'}</Button></Tip></div>
    </header>
    {error && <ErrorNotice message={error} />}
    {recentJobs.error && <ErrorNotice message={errorMessage(recentJobs.error)} retry={() => void recentJobs.refetch()} />}
    <div className="workspace-grid">
      <div className="editor-main">
        <Player projectId={project.id} duration={duration} kept={kept} cuts={draft.cuts} seek={seek} onTime={onTime} onEditCuts={edit} />
        <div className="stat-strip"><div><span className="eyebrow">Original length</span><strong>{formatTime(duration)}</strong></div><div><span className="eyebrow">Removed</span><strong className="coral">{formatTime(removedDuration)}</strong></div><div><span className="eyebrow">Edited length</span><strong className="mint">{formatTime(rangeDuration(kept))}</strong></div></div>
        <section className="panel cuts-panel"><div className="panel-heading"><div><span className="eyebrow">Your changes</span><h2>Removal ranges <Badge variant="secondary">{draft.cuts.length}</Badge></h2></div><Scissors size={18} className="muted" /></div>
          {!draft.cuts.length && <p className="muted compact-empty">Nothing removed yet. Use "Select range to cut" on the timeline, accept a suggestion, or type a range below.</p>}
          {draft.cuts.map((range, index) => <CutForm key={`${range.start_ms}-${range.end_ms}`} range={range} index={index} duration={duration}
            onChange={r => edit(draft.cuts.map((c, i) => i === index ? r : c))}
            onRemove={() => edit(draft.cuts.filter((_, i) => i !== index))} />)}
          <CutForm duration={duration} onChange={r => edit([...draft.cuts, r])} />
          <p className="fine-print">Times refer to the original video. Overlapping cuts are combined.</p>
        </section>
      </div>
      <div className="side-column">
        <section className="panel versions-panel"><div className="panel-heading"><div><span className="eyebrow">Saved versions</span><h2>Choose what to edit and export.</h2></div><History size={18} className="muted" /></div>
          <div className="version-controls"><div className="field"><Label>Edit from</Label><Select items={[{ value: 'original', label: 'Original video' }, ...versionOptions]} value={editingVersion} disabled={busy === 'save'} onValueChange={id => { if (id !== null) { if (id === 'original' && draft.cuts.length) revertToOriginal(); else if (dirty) setPendingVersion(id); else openVersion(id) } }}>
            <SelectTrigger aria-label="Version to edit"><SelectValue /></SelectTrigger><SelectContent><SelectItem value="original">Original video</SelectItem>{versions.map((v, i) => <SelectItem key={v.id} value={v.id}><span className="version-option"><span>{versionName(i, versions.length)}{v.id === project.latest_version_id && <span className="option-tag">Latest</span>}</span><small>{savedDate(v.created_at)}</small></span></SelectItem>)}</SelectContent></Select></div>
            <div className="field"><Label>Version to export</Label><Select items={versionOptions} value={exportVersion || null} onValueChange={id => { if (id !== null) setExportVersion(id) }}><SelectTrigger aria-label="Saved version to export"><SelectValue placeholder="Save a version first" /></SelectTrigger><SelectContent>{versions.map((v, i) => <SelectItem key={v.id} value={v.id}><span className="version-option"><span>{versionName(i, versions.length)}{v.id === project.latest_version_id && <span className="option-tag">Latest</span>}</span><small>{savedDate(v.created_at)}</small></span></SelectItem>)}</SelectContent></Select></div>
            <Button variant="outline" disabled={!exportVersion || Boolean(busy) || exporting} onClick={() => void exportSaved()}><Download size={16} />{exporting ? 'Rendering...' : 'Export MP4'}</Button>
          </div>
          {dirty && <p className="fine-print coral">{exportVersion ? `Export uses ${exportLabel(exportVersion)}. Save to include these changes.` : 'Save your changes before exporting.'}</p>}
          {recoveredExportId && <div className="export-result"><h3>{exportJob.data?.result?.version_id ? `Export of ${exportLabel(exportJob.data.result.version_id)}` : 'Export status'}</h3><JobStatus job={exportJob.data} error={exportJob.error} retry={() => void exportJob.refetch()} /></div>}
          {exportJob.data?.status === 'succeeded' && !exportJob.data.result?.version_id && <ErrorNotice message="This export is missing its saved version, so a download is not available. Refresh export history or try exporting again." />}
          {download.error && <ErrorNotice message={errorMessage(download.error)} retry={() => void download.refetch()} />}
          {download.data && <a className="download-link" href={download.data.url} target="_blank" rel="noreferrer"><Download size={18} /><span><strong>Download MP4 <span>{exportLabel(exportJob.data?.result?.version_id)}</span></strong><small>Link valid until {new Date(download.data.expires_at).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}</small></span></a>}
          {recentJobs.data?.some(job => job.type === 'export') && <div className="recent-exports"><span className="eyebrow">Export history</span>{recentJobs.data.filter(job => job.type === 'export').slice(0, 8).map(job => <Button key={job.id} className="history-choice" aria-pressed={job.id === recoveredExportId} variant={job.id === recoveredExportId ? 'secondary' : 'ghost'} size="sm" onClick={() => setExportId(job.id)}><span>{exportLabel(job.result?.version_id)}</span><small>{jobStateLabel(job.status)}</small></Button>)}</div>}
        </section>
      <aside className="panel review-panel" aria-label="Transcript and AI review"><div className="panel-heading"><div><span className="eyebrow">Review</span><h2>Keep the good parts.</h2></div><Sparkles size={19} className="mint" /></div>
        <Tabs value={tab} onValueChange={setTab}><TabsList className="w-full"><TabsTrigger value="transcript"><MessageSquareText size={14} />Transcript</TabsTrigger><TabsTrigger value="suggestions"><Sparkles size={14} />AI suggestions</TabsTrigger></TabsList>
          <TabsContent value="transcript"><p className="fine-print">Select a passage to play it in the original video.</p><div className="transcript-list">
            {!project.transcript?.segments.length && <p className="muted">No speech segments were detected in this source.</p>}
            {project.transcript?.segments.map(segment => {
              const removed = draft.cuts.some(c => c.start_ms < segment.end_ms && c.end_ms > segment.start_ms)
              const active = time >= segment.start_ms && time < segment.end_ms
              return <button className={`transcript-segment ${active ? 'active' : ''} ${removed ? 'removed' : ''}`} key={segment.id} onClick={() => setSeek({ time: segment.start_ms, serial: Date.now() })}>
                <span className="mono transcript-time">{formatTime(segment.start_ms)}</span><span>{segment.text}</span>{removed && <span className="segment-note">Overlaps a removal</span>}
              </button>
            })}
          </div></TabsContent>
          <TabsContent value="suggestions"><div className="suggest-intro"><p>Gemini recommends what to remove, and why. You make the final call.</p><Button className="w-full" variant="outline" disabled={Boolean(busy) || suggesting} onClick={() => void suggest()}><Sparkles size={16} />{suggesting ? 'Analyzing transcript...' : suggestions.length ? 'Request new suggestions' : 'Find suggested removals'}</Button></div>
            {recoveredSuggestId && <JobStatus job={suggestionJob.data} error={suggestionJob.error} retry={() => void suggestionJob.refetch()} />}
            {recentJobs.data && recentJobs.data.filter(job => job.type === 'suggest').length > 1 && <div className="recent-suggestions"><span className="eyebrow">Recent analyses</span>{recentJobs.data.filter(job => job.type === 'suggest').slice(0, 5).map((job, index) => <Button key={job.id} className="history-choice" aria-pressed={job.id === recoveredSuggestId} size="sm" variant={job.id === recoveredSuggestId ? 'secondary' : 'ghost'} onClick={() => setSuggestId(job.id)}><span>Analysis {index + 1}{index === 0 ? ' (latest)' : ''}</span><small>{jobStateLabel(job.status)}</small></Button>)}</div>}
            {suggestionJob.data?.status === 'succeeded' && !suggestionJob.data.result?.suggestions && <ErrorNotice message="The analysis finished without a result. Try another analysis or check the processing service." />}
            {invalidSuggestions.length > 0 && <ErrorNotice message="The AI result contains ranges outside the source or removing the entire video. Invalid recommendations cannot be accepted; request new suggestions." />}
            {suggestionJob.data?.status === 'succeeded' && suggestionJob.data.result?.suggestions && suggestions.length === 0 && <p className="muted compact-empty">No removals recommended. Your source can stay as it is.</p>}
            {suggestions.length > 0 && <div className="suggest-summary"><span>{countLabel(suggestions.length, 'recommendation')}{available.some(accepted) && <small>{available.filter(accepted).length} accepted into your edit</small>}</span><Button size="sm" disabled={invalidSuggestions.length > 0 || !available.length || available.every(accepted)} onClick={() => edit([...draft.cuts, ...available])}>Accept all</Button></div>}
            <div className="suggestion-list">{suggestions.map(s => <motion.article initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.18 }} className={`suggestion-card ${accepted(s) ? 'accepted' : ''} ${rejected.has(s.id) ? 'dismissed' : ''}`} key={s.id}>
              <div className="suggestion-title"><Badge variant="outline">{formatTime(s.start_ms)} - {formatTime(s.end_ms)}</Badge><span className="fine-print">{rejected.has(s.id) ? 'Dismissed' : `${formatTime(s.end_ms - s.start_ms)} ${accepted(s) ? 'removed' : 'suggested cut'}`}</span></div>
              <p>{s.reason}</p><div className="suggestion-actions"><Tip label="Jump to this moment in the original video"><Button size="sm" variant="ghost" onClick={() => setSeek({ time: s.start_ms, serial: Date.now() })}>Listen in source</Button></Tip>
                {rejected.has(s.id) ? <Button size="sm" variant="outline" onClick={() => setRejected(previous => { const next = new Set(previous); next.delete(s.id); return next })}>Restore suggestion</Button> : <>
                  <Button size="sm" variant="ghost" disabled={accepted(s)} onClick={() => setRejected(previous => new Set([...previous, s.id]))}>Dismiss</Button>
                  <Button size="sm" disabled={accepted(s) || invalidSuggestions.includes(s)} onClick={() => edit([...draft.cuts, s])}>{accepted(s) ? <><Check size={14} />Accepted</> : 'Remove'}</Button>
                </>}
              </div>
            </motion.article>)}</div>
          </TabsContent>
        </Tabs>
      </aside>
      </div>
    </div>
    <Dialog open={pendingVersion !== null} onOpenChange={open => { if (!open) setPendingVersion(null) }}><DialogContent><DialogHeader><DialogTitle>Discard unsaved changes?</DialogTitle><DialogDescription>Opening another version replaces your current changes. Saved versions are kept.</DialogDescription></DialogHeader><DialogFooter><Button variant="outline" onClick={() => setPendingVersion(null)}>Keep editing</Button><Button variant="destructive" onClick={() => { if (pendingVersion) openVersion(pendingVersion) }}>Discard and open</Button></DialogFooter></DialogContent></Dialog>
  </div>
}

function CutForm({ range, index, duration, onChange, onRemove }: {
  range?: Range; index?: number; duration: number; onChange: (range: Range) => void; onRemove?: () => void
}) {
  const [error, setError] = useState<string | null>(null)
  const id = range ? `cut-${index}` : 'new-cut'
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    const proposed = { start_ms: Math.round(Number(form.get('start')) * 1000), end_ms: Math.round(Number(form.get('end')) * 1000) }
    try { normalizeCuts([proposed], duration); setError(null); onChange(proposed) }
    catch (cause) { setError(errorMessage(cause)) }
  }
  return <form className="cut-form" onSubmit={submit}>
    <span className="cut-number">{range ? `${(index ?? 0) + 1}`.padStart(2, '0') : '+'}</span>
    <div className="field"><Label htmlFor={`${id}-start`}>Start (s)</Label><Input id={`${id}-start`} name="start" type="number" step="0.001" min="0" max={duration / 1000} defaultValue={range ? range.start_ms / 1000 : ''} placeholder="0.000" required /></div>
    <span className="muted">to</span><div className="field"><Label htmlFor={`${id}-end`}>End (s)</Label><Input id={`${id}-end`} name="end" type="number" step="0.001" min="0" max={duration / 1000} defaultValue={range ? range.end_ms / 1000 : ''} placeholder="10.000" required /></div>
    <Button size="sm" variant="outline" type="submit">{range ? 'Apply' : 'Add cut'}</Button>
    {onRemove && <Tip label="Restore this section"><Button size="icon-sm" variant="ghost" type="button" aria-label={`Restore removal ${Number(index) + 1}`} onClick={onRemove}><Trash2 size={15} /></Button></Tip>}
    {error && <div className="cut-error"><ErrorNotice message={error} /></div>}
  </form>
}
