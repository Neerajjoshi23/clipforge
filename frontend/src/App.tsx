import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react'
import { useBlocker, useNavigate, useParams } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowUpRight, Film, FolderOpen, LogOut, Plus, RefreshCw, Scissors, ShieldCheck, Sparkles, Trash2 } from 'lucide-react'
import { api, ApiError, configurationError, errorMessage, supabase } from '@/lib/api'
import { AuthScreen, ErrorNotice } from '@/components/auth'
import { useAuth } from '@/lib/auth-context'
import { UploadDialog } from '@/components/upload'
import { RetryProcessing } from '@/components/retry-processing'
import { DeleteProjectDialog, DeletionWatcher, ProjectDeletionStatus } from '@/components/delete-project'
import type { DeletionTarget } from '@/components/delete-project'
import { useDeletion } from '@/lib/use-deletion'
import { removeDeletedProject } from '@/lib/project-cache'
import { cleanupLabel, projectStateLabel } from '@/lib/presentation'
import { JobStatus } from '@/components/jobs'
import { useJob } from '@/lib/use-job'
import { useProjectJobs } from '@/lib/use-project-jobs'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '@/components/ui/dialog'
import type { Job, Project } from '@/lib/contracts'
import './App.css'
import { toast } from 'sonner'

const Editor = lazy(() => import('@/components/editor').then(module => ({ default: module.Editor })))
export default function App() {
  const { session, loading, error: authError } = useAuth()
  const { projectId } = useParams()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const [uploadOpen, setUploadOpen] = useState(false)
  const [resumeProject, setResumeProject] = useState<Project | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<DeletionTarget | null>(null)
  const [deletedProjectId, setDeletedProjectId] = useState<string | null>(null)
  const [trackedDeletions, setTrackedDeletions] = useState<string[]>([])
  const [cleanupProjects, setCleanupProjects] = useState<Record<string, DeletionTarget>>({})
  const completedDeletions = useRef(new Set<string>())
  const requestedDeletion = useRef<string | null>(null)
  const selectedProjectId = useRef(projectId)
  useEffect(() => { selectedProjectId.current = projectId }, [projectId])
  const [dirty, setDirty] = useState(false)
  const [logoutConfirm, setLogoutConfirm] = useState(false)
  const [signoutBusy, setSignoutBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [processing, setProcessing] = useState<Record<string, string>>({})
  const blocker = useBlocker(({ currentLocation, nextLocation }) => dirty && !completedDeletions.current.has(projectId ?? '') && currentLocation.pathname !== nextLocation.pathname)
  const health = useQuery({ queryKey: ['health'], queryFn: ({ signal }) => api.health(signal), enabled: !configurationError, retry: 1, staleTime: 30000 })
  const projects = useQuery({
    queryKey: ['projects'], queryFn: ({ signal }) => api.projects(signal), enabled: Boolean(session), retry: 1,
    refetchInterval: query => query.state.data?.some(p => p.status === 'processing' || p.status === 'deleting') ? 3000 : false,
  })
  const project = useQuery({
    queryKey: ['project', projectId], queryFn: ({ signal }) => api.project(projectId!, signal), enabled: Boolean(session && projectId), retry: 1,
    refetchInterval: query => query.state.data?.status === 'processing' || query.state.data?.status === 'uploading' ? 2000 : false,
  })
  const removalActive = project.data?.status === 'deleting' || Boolean(projectId && (trackedDeletions.includes(projectId) || cleanupProjects[projectId]))
  const projectMissing = project.error instanceof ApiError && project.error.status === 404
  const removal = useDeletion(removalActive || projectMissing ? projectId ?? null : null)
  const removalConfirmed = project.data?.status === 'deleting' || removal.data?.status === 'pending' || removal.data?.status === 'failed' || Boolean(projectId && cleanupProjects[projectId])
  const recentJobs = useProjectJobs(projectId, Boolean(session) && !removalConfirmed)
  const processingJob = useJob(projectId && !removalConfirmed ? processing[projectId] ?? recentJobs.data?.find(job => job.type === 'transcribe')?.id ?? null : null)
  const activeProjects = projects.data?.filter(p => p.status !== 'deleting' && !cleanupProjects[p.id]) ?? []
  const markFenced = useCallback((id: string) => {
    if (completedDeletions.current.has(id)) return
    const known = queryClient.getQueryData<Project>(['project', id]) ?? queryClient.getQueryData<Project[]>(['projects'])?.find(p => p.id === id)
    setCleanupProjects(previous => {
      const name = known?.name ?? previous[id]?.name ?? 'Project cleanup'
      return previous[id]?.name === name ? previous : { ...previous, [id]: { id, name } }
    })
    setTrackedDeletions(previous => previous.includes(id) ? previous : [...previous, id])
    setResumeProject(previous => previous?.id === id ? null : previous)
    if (requestedDeletion.current === id) { setDeletedProjectId(id); requestedDeletion.current = null }
    if (selectedProjectId.current === id) setDirty(false)
  }, [queryClient])
  useEffect(() => {
    projects.data?.filter(p => p.status === 'deleting').forEach(p => markFenced(p.id))
    if (project.data?.status === 'deleting' && projectId) markFenced(projectId)
    if (projectId && (removal.data?.status === 'pending' || removal.data?.status === 'failed')) markFenced(projectId)
  }, [projects.data, project.data?.status, projectId, removal.data?.status, markFenced])
  const completeDeletion = useCallback((id: string, notify = true) => {
    if (completedDeletions.current.has(id)) {
      if (selectedProjectId.current === id) navigate('/', { replace: true })
      return
    }
    completedDeletions.current.add(id)
    if (requestedDeletion.current === id) requestedDeletion.current = null
    setTrackedDeletions(previous => previous.filter(value => value !== id))
    setCleanupProjects(previous => { const next = { ...previous }; delete next[id]; return next })
    setDeleteTarget(previous => previous?.id === id ? null : previous)
    setResumeProject(previous => previous?.id === id ? null : previous)
    setDeletedProjectId(id)
    setProcessing(previous => { const next = { ...previous }; delete next[id]; return next })
    if (selectedProjectId.current === id) { setDirty(false); navigate('/', { replace: true }) }
    void removeDeletedProject(queryClient, id).catch(cause => {
      const message = `Project removed, but workspace refresh failed: ${errorMessage(cause)} Refresh this page.`
      setError(message); toast.error(message)
    })
    toast.dismiss(`delete-error-${id}`)
    toast.dismiss(`project-removal-${id}`)
    if (notify) toast.success('Project deleted', { id: `project-deleted-${id}` })
  }, [navigate, queryClient])
  useEffect(() => {
    if (projectId && projectMissing && removal.data?.status === 'deleted') completeDeletion(projectId, trackedDeletions.includes(projectId))
  }, [projectId, projectMissing, removal.data?.status, trackedDeletions, completeDeletion])
  async function confirmDeletion(target: DeletionTarget) {
    requestedDeletion.current = target.id
    try {
      const result = await api.deleteProject(target.id)
      if (result.status === 'deleted') { completeDeletion(target.id); return }
      queryClient.setQueryData(['deletion', target.id], result)
      queryClient.setQueryData<Project>(['project', target.id], previous => previous ? { ...previous, status: 'deleting' } : undefined)
      queryClient.setQueryData<Project[]>(['projects'], previous => previous?.map(p => p.id === target.id ? { ...p, status: 'deleting' } : p))
      setCleanupProjects(previous => ({ ...previous, [target.id]: target }))
      markFenced(target.id)
      setDeleteTarget(null)
      toast.dismiss(`delete-error-${target.id}`)
      toast.info('Removed from workspace', { description: 'Cleanup requested. Track its progress in Cleanup.', id: `project-removal-${target.id}` })
    } catch (cause) {
      if (!(cause instanceof ApiError) || cause.code === 'deletion_cleanup_failed' || cause.code === 'invalid_response') {
        setTrackedDeletions(previous => previous.includes(target.id) ? previous : [...previous, target.id])
        void queryClient.invalidateQueries({ queryKey: ['project', target.id], exact: true })
        void queryClient.invalidateQueries({ queryKey: ['deletion', target.id], exact: true })
        void queryClient.invalidateQueries({ queryKey: ['projects'], exact: true })
      }
      throw cause
    }
  }
  useEffect(() => {
    function beforeUnload(event: BeforeUnloadEvent) { if (dirty) { event.preventDefault(); event.returnValue = '' } }
    window.addEventListener('beforeunload', beforeUnload)
    return () => window.removeEventListener('beforeunload', beforeUnload)
  }, [dirty])
  async function signOut() {
    if (!supabase) return
    setSignoutBusy(true); setError(null)
    try {
      const result = await supabase.auth.signOut()
      if (result.error) throw result.error
      await queryClient.cancelQueries()
      queryClient.clear()
      setDirty(false); setLogoutConfirm(false); setProcessing({}); setTrackedDeletions([]); setCleanupProjects({}); completedDeletions.current.clear(); requestedDeletion.current = null
      setDeleteTarget(null); setResumeProject(null); setDeletedProjectId(null); navigate('/')
    } catch (cause) { const message = errorMessage(cause); setError(message); toast.error(message) } finally { setSignoutBusy(false) }
  }
  function uploaded(p: Project, job: Job) {
    queryClient.setQueryData(['project', p.id], { ...p, status: 'processing' })
    queryClient.setQueryData(['job', job.id], job)
    setProcessing(previous => ({ ...previous, [p.id]: job.id }))
    void queryClient.invalidateQueries({ queryKey: ['projects'] })
    void queryClient.invalidateQueries({ queryKey: ['project-jobs', p.id] })
    navigate(`/projects/${encodeURIComponent(p.id)}`)
  }
  function retryQueued(p: Project, job: Job) {
    queryClient.setQueryData(['job', job.id], job)
    queryClient.setQueryData(['project', p.id], { ...p, status: job.status === 'failed' ? 'failed' : 'processing' })
    setProcessing(previous => ({ ...previous, [p.id]: job.id }))
    void queryClient.invalidateQueries({ queryKey: ['project', p.id] })
    void queryClient.invalidateQueries({ queryKey: ['project-jobs', p.id] })
    void queryClient.invalidateQueries({ queryKey: ['projects'] })
  }
  function newProject() { setResumeProject(null); setUploadOpen(true) }
  if (configurationError) return <div className="setup-page"><ErrorNotice message={configurationError} /></div>
  if (loading) return <div className="setup-page"><p className="muted" role="status">Restoring your private workspace...</p></div>
  if (!session) return <>{authError && <ErrorNotice message={authError} />}<AuthScreen /></>
  return <div className="app-shell">
    <aside className="sidebar" aria-label="Project navigation and account">
      <button className="brand" onClick={() => navigate('/')} aria-label="ClipForge workspace home"><span className="brand-mark"><Film size={20} /></span>ClipForge</button>
      <Button className="new-project-button" onClick={newProject}><Plus size={16} />New project</Button>
      <div className="sidebar-heading"><span className="eyebrow">Your projects</span><span className="muted">{activeProjects.length}</span></div>
      {projects.isPending && <p className="fine-print" role="status">Loading projects...</p>}
      {projects.error && <ErrorNotice message={errorMessage(projects.error)} retry={() => void projects.refetch()} />}
      <nav className="project-list" aria-label="Projects">
        {activeProjects.map(p => <ProjectRow key={p.id} project={p} selected={p.id === projectId} onOpen={() => navigate(`/projects/${encodeURIComponent(p.id)}`)} onDelete={() => setDeleteTarget(p)} />)}
      </nav>
      {!projects.isPending && projects.data && activeProjects.length === 0 && <p className="fine-print">{Object.keys(cleanupProjects).length ? 'No active projects. Cleanup is tracked below.' : 'Your recordings will appear here. Start with one MP4.'}</p>}
      {Object.keys(cleanupProjects).length > 0 && <section className="cleanup-area" aria-label="Background cleanup">
        <div className="cleanup-heading"><span className="eyebrow">Cleanup</span><span className="muted">{Object.keys(cleanupProjects).length}</span></div>
        <nav className="cleanup-list" aria-label="Project cleanup">{Object.values(cleanupProjects).map(p => <CleanupRow key={p.id} project={p} selected={p.id === projectId}
          onOpen={() => navigate(`/projects/${encodeURIComponent(p.id)}`)} onRetry={() => setDeleteTarget(p)} />)}</nav>
      </section>}
      <div className="sidebar-footer"><div className="privacy-card"><ShieldCheck size={18} className="mint" /><strong>Your source stays yours.</strong><p>Private projects. Your original stays untouched.</p></div>
        <div className="account-row"><span className="avatar">{session.user.email?.slice(0, 1).toUpperCase() ?? 'U'}</span><span className="account-email">{session.user.email ?? 'Signed in'}</span><Button variant="ghost" size="icon-sm" aria-label="Sign out" disabled={signoutBusy} onClick={() => dirty ? setLogoutConfirm(true) : void signOut()}><LogOut size={15} /></Button></div>
      </div>
    </aside>
    <main className="app-main">
      <div className="topbar"><span><span className="status-dot" /> ClipForge studio</span><span className="fine-print">One source. A better story.</span><Badge variant="outline">V1</Badge></div>
      {error && <ErrorNotice message={error} />}
      {authError && <ErrorNotice message={authError} />}
      {health.error && <ErrorNotice message={errorMessage(health.error)} retry={() => void health.refetch()} />}
      {health.data?.status === 'setup_required' && <ErrorNotice message={`Setup required: ${health.data.message}`} retry={() => { void health.refetch(); void projects.refetch(); void project.refetch() }} />}
      {!projectId ? <Home hasProjects={activeProjects.length > 0} onUpload={newProject} /> :
        removalConfirmed ? <ProjectDeletionStatus name={project.data?.name ?? cleanupProjects[projectId]?.name ?? 'Project cleanup'} message={removal.data?.message ?? 'Checking cleanup status...'} waitingUntil={removal.data?.purge_after ? new Date(removal.data.purge_after) : null}
          phase={removal.data?.phase}
          failure={removal.data?.status === 'failed' ? removal.data.error?.message ?? removal.data.message : null} networkError={removal.error ? errorMessage(removal.error) : null}
          onRetry={() => setDeleteTarget({ id: projectId, name: project.data?.name ?? cleanupProjects[projectId]?.name ?? 'Project cleanup' })} onRefresh={() => void removal.refetch()} /> :
        projectMissing && removal.isPending ? <div className="empty-state panel" role="status"><h2>Checking project status...</h2></div> :
        project.isPending ? <div className="empty-state panel" role="status"><FolderOpen size={35} /><h2>Opening your project...</h2></div> :
        project.error && !project.data ? <ErrorNotice message={errorMessage(project.error)} retry={() => void project.refetch()} /> :
        project.data ? <>
          {project.error && <ErrorNotice message={errorMessage(project.error)} retry={() => void project.refetch()} />}
          {project.data.status === 'ready' && <Suspense fallback={<p role="status" className="muted">Loading editor...</p>}><Editor key={project.data.id} project={project.data} onDirty={setDirty} /></Suspense>}
          {project.data.status !== 'ready' ?
            <div className="empty-state panel"><Film size={38} className="mint" /><div className="eyebrow">{project.data.status === 'uploading' ? 'Upload incomplete' : 'Preparing your video'}</div><h1>{project.data.name}</h1>
              <Badge variant={project.data.status === 'failed' ? 'destructive' : 'secondary'}>{projectStateLabel(project.data.status)}</Badge>
              <p>{project.data.status === 'failed' ? 'Processing could not finish. Review the error below, then retry using the same video.' : project.data.status === 'uploading' ? 'Choose your original MP4 to resume this project. No new project is needed.' : 'We are checking your video and transcribing speech. Editing will be available when it is ready.'}</p>
              {recentJobs.error && <ErrorNotice message={errorMessage(recentJobs.error)} retry={() => void recentJobs.refetch()} />}
              {processingJob.data && <JobStatus job={processingJob.data} error={processingJob.error} retry={() => void processingJob.refetch()} />}
              {project.data.status === 'failed' && <RetryProcessing key={project.data.id} project={project.data} onQueued={retryQueued} />}
              {project.data.status === 'uploading' && <Button onClick={() => { setResumeProject(project.data); setUploadOpen(true) }}>Resume upload</Button>}
              <Button variant="outline" onClick={() => void project.refetch()}>{project.data.status === 'uploading' ? 'Refresh project status' : 'Refresh processing status'}</Button>
            </div> : null}
        </> : null}
    </main>
    {trackedDeletions.map(id => <DeletionWatcher key={id} projectId={id} onDeleted={completeDeletion} onFenced={markFenced} />)}
    {deleteTarget && <DeleteProjectDialog key={deleteTarget.id} project={deleteTarget} hasUnsavedChanges={dirty && deleteTarget.id === projectId} onCancel={() => setDeleteTarget(null)} onConfirm={() => confirmDeletion(deleteTarget)} />}
    <UploadDialog open={uploadOpen} onOpenChange={setUploadOpen} onUploaded={uploaded} resumeProject={resumeProject} deletedProjectId={deletedProjectId} />
    <Dialog open={blocker.state === 'blocked' || logoutConfirm} onOpenChange={open => {
      if (!open) { if (blocker.state === 'blocked') blocker.reset(); setLogoutConfirm(false) }
    }}><DialogContent><DialogHeader><DialogTitle>Leave unsaved changes behind?</DialogTitle><DialogDescription>Your draft exists only in this tab. Save a version first to keep it. Leaving or signing out will discard unsaved changes.</DialogDescription></DialogHeader>
      <DialogFooter><Button variant="outline" onClick={() => { if (blocker.state === 'blocked') blocker.reset(); setLogoutConfirm(false) }}>Keep editing</Button>
        <Button variant="destructive" disabled={signoutBusy} onClick={() => {
          if (logoutConfirm) void signOut()
          else if (blocker.state === 'blocked') { setDirty(false); blocker.proceed() }
        }}>{signoutBusy ? 'Signing out...' : 'Discard and leave'}</Button></DialogFooter>
    </DialogContent></Dialog>
  </div>
}

function ProjectRow({ project, selected, onOpen, onDelete }: { project: Project; selected: boolean; onOpen: () => void; onDelete: () => void }) {
  return <div className="flex min-w-0 shrink-0 items-center gap-1">
    <button className={`project-item min-w-0 flex-1 ${selected ? 'selected' : ''}`} onClick={onOpen}>
      <span className="project-icon"><Film size={16} /></span><span><strong>{project.name}</strong><small>{projectStateLabel(project.status)}</small></span><span className={`status-dot ${project.status}`} />
    </button>
    <Button variant="ghost" size="icon-sm" aria-label={`Delete ${project.name}`} title="Delete project" onClick={onDelete}><Trash2 size={14} /></Button>
  </div>
}

function CleanupRow({ project, selected, onOpen, onRetry }: { project: DeletionTarget; selected: boolean; onOpen: () => void; onRetry: () => void }) {
  const removal = useDeletion(project.id)
  const label = removal.error ? 'Check cleanup status' : cleanupLabel(removal.data)
  return <div className="flex min-w-0 shrink-0 items-center gap-1">
    <button className={`cleanup-item min-w-0 flex-1 ${selected ? 'selected' : ''}`} onClick={onOpen}><strong>{project.name}</strong><small>{label}</small></button>
    <Button variant="ghost" size="icon-sm" aria-label={`Retry deletion of ${project.name}`} title="Retry cleanup" disabled={removal.data?.status !== 'failed'} onClick={onRetry}><RefreshCw size={14} /></Button>
  </div>
}

function Home({ hasProjects, onUpload }: { hasProjects: boolean; onUpload: () => void }) {
  return <div className="home">
    <div className="eyebrow">Your video workspace</div><h1>Great stories start<br />with <span>less.</span></h1>
    <p className="home-description">Upload a recording. Find the moments that don't belong.<br />Keep everything that does.</p>
    <section className="home-upload panel"><div className="upload-orbit"><UploadIcon /></div><h2>{hasProjects ? 'A new story is waiting.' : 'Bring your first recording.'}</h2><p>One MP4. Your original stays untouched.</p><Button size="lg" onClick={onUpload}><Plus size={17} />Upload a video <ArrowUpRight size={16} /></Button><span className="fine-print">PRIVATE UPLOAD / ORIGINAL ASPECT RATIO</span></section>
    <div className="home-features"><article><MessageIcon /><span className="eyebrow">01 / UNDERSTAND</span><h3>Every word, in context.</h3><p>A timestamped transcript that follows your video.</p></article><article><Sparkles className="mint" /><span className="eyebrow">02 / REFINE</span><h3>AI suggests. You decide.</h3><p>Review suggested cuts, adjust, and undo.</p></article><article><Scissors className="coral" /><span className="eyebrow">03 / MAKE IT YOURS</span><h3>Ready for the final cut.</h3><p>Save your edit and download the version you choose.</p></article></div>
  </div>
}
function UploadIcon() { return <Film size={38} strokeWidth={1.5} /> }
function MessageIcon() { return <FolderOpen className="mint" /> }
