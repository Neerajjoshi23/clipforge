import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react'
import { useBlocker, useNavigate, useParams } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { FolderOpen } from 'lucide-react'
import { api, ApiError, configurationError, errorMessage, supabase } from '@/api/client'
import { AuthScreen } from '@/components/auth/auth'
import { ErrorNotice } from '@/components/shared/error-notice'
import { useAuth } from '@/hooks/auth-context'
import { UploadDialog } from '@/components/project/upload'
import { ProcessingPanel } from '@/components/project/processing-panel'
import { Sidebar } from '@/components/layout/sidebar'
import { HomePage } from '@/pages/home-page'
import { DeleteProjectDialog, DeletionWatcher, ProjectDeletionStatus } from '@/components/project/delete-project'
import type { DeletionTarget } from '@/components/project/delete-project'
import { useDeletion } from '@/hooks/use-deletion'
import { removeDeletedProject } from '@/utils/project-cache'
import { useJob } from '@/hooks/use-job'
import { useProjectJobs } from '@/hooks/use-project-jobs'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '@/components/ui/dialog'
import type { Job, Project } from '@/api/contracts'
import '@/styles/app.css'
import { toast } from 'sonner'

const Editor = lazy(() => import('@/components/editor/editor').then(module => ({ default: module.Editor })))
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
    <Sidebar email={session.user.email ?? undefined} projectId={projectId} projects={activeProjects} loading={projects.isPending} error={projects.error}
      onRetryProjects={() => void projects.refetch()} cleanup={Object.values(cleanupProjects)} signoutBusy={signoutBusy}
      onHome={() => navigate('/')} onNew={newProject} onOpen={id => navigate(`/projects/${encodeURIComponent(id)}`)} onDelete={p => setDeleteTarget(p)}
      onRetryCleanup={target => setDeleteTarget(target)} onSignOut={() => dirty ? setLogoutConfirm(true) : void signOut()} />
    <main className="app-main">
      <div className="topbar"><span><span className="status-dot" /> ClipForge studio</span><span className="fine-print">One source. A better story.</span><Badge variant="outline">V1</Badge></div>
      {error && <ErrorNotice message={error} />}
      {authError && <ErrorNotice message={authError} />}
      {health.error && <ErrorNotice message={errorMessage(health.error)} retry={() => void health.refetch()} />}
      {health.data?.status === 'setup_required' && <ErrorNotice message={`Setup required: ${health.data.message}`} retry={() => { void health.refetch(); void projects.refetch(); void project.refetch() }} />}
      {!projectId ? <HomePage hasProjects={activeProjects.length > 0} onUpload={newProject} /> :
        removalConfirmed ? <ProjectDeletionStatus name={project.data?.name ?? cleanupProjects[projectId]?.name ?? 'Project cleanup'} message={removal.data?.message ?? 'Checking cleanup status...'} waitingUntil={removal.data?.purge_after ? new Date(removal.data.purge_after) : null}
          phase={removal.data?.phase}
          failure={removal.data?.status === 'failed' ? removal.data.error?.message ?? removal.data.message : null} networkError={removal.error ? errorMessage(removal.error) : null}
          onRetry={() => setDeleteTarget({ id: projectId, name: project.data?.name ?? cleanupProjects[projectId]?.name ?? 'Project cleanup' })} onRefresh={() => void removal.refetch()} /> :
        projectMissing && removal.isPending ? <div className="empty-state panel" role="status"><h2>Checking project status...</h2></div> :
        project.isPending ? <div className="empty-state panel" role="status"><FolderOpen size={35} /><h2>Opening your project...</h2></div> :
        project.error && !project.data ? <ErrorNotice message={errorMessage(project.error)} retry={() => void project.refetch()} /> :
        project.data ? <>
          {project.error && <ErrorNotice message={errorMessage(project.error)} retry={() => void project.refetch()} />}
          {project.data.status === 'ready' && <Suspense fallback={<p role="status" className="muted"><span className="skeleton skeleton-block" />Loading editor...</p>}><Editor key={project.data.id} project={project.data} onDirty={setDirty} /></Suspense>}
          {project.data.status !== 'ready' ? <ProcessingPanel project={project.data} job={processingJob.data} jobError={processingJob.error} onRefreshJob={() => void processingJob.refetch()}
            jobsError={recentJobs.error} onRefreshJobs={() => void recentJobs.refetch()} onRefreshProject={() => void project.refetch()}
            onResume={() => { setResumeProject(project.data); setUploadOpen(true) }} onRetryQueued={retryQueued} /> : null}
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
