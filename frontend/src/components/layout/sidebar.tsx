import { Film, LogOut, Plus, ShieldCheck } from 'lucide-react'
import type { Project } from '@/api/contracts'
import { errorMessage } from '@/api/client'
import { Button } from '@/components/ui/button'
import { Tip } from '@/components/ui/tooltip'
import { ErrorNotice } from '@/components/shared/error-notice'
import { CleanupRow, ProjectRow } from '@/components/layout/project-rows'
import type { DeletionTarget } from '@/components/project/delete-project'

export function Sidebar({ email, projectId, projects, loading, error, onRetryProjects, cleanup, signoutBusy,
  onHome, onNew, onOpen, onDelete, onRetryCleanup, onSignOut }: {
  email?: string; projectId?: string; projects: Project[]; loading: boolean; error: unknown; onRetryProjects: () => void
  cleanup: DeletionTarget[]; signoutBusy: boolean
  onHome: () => void; onNew: () => void; onOpen: (id: string) => void; onDelete: (project: Project) => void
  onRetryCleanup: (target: DeletionTarget) => void; onSignOut: () => void
}) {
  return <aside className="sidebar" aria-label="Project navigation and account">
    <button className="brand" onClick={onHome} aria-label="ClipForge workspace home"><span className="brand-mark"><Film size={20} /></span>ClipForge</button>
    <Button className="new-project-button" onClick={onNew}><Plus size={16} />New project</Button>
    <div className="sidebar-heading"><span className="eyebrow">Your projects</span><span className="count-pill muted">{projects.length}</span></div>
    {loading && <div className="skeleton-list" role="status" aria-label="Loading projects"><span className="skeleton" /><span className="skeleton" /><span className="skeleton" /></div>}
    {error ? <ErrorNotice message={errorMessage(error)} retry={onRetryProjects} /> : null}
    <nav className="project-list" aria-label="Projects">
      {projects.map(p => <ProjectRow key={p.id} project={p} selected={p.id === projectId} onOpen={() => onOpen(p.id)} onDelete={() => onDelete(p)} />)}
    </nav>
    {!loading && !error && projects.length === 0 && <p className="fine-print sidebar-empty">{cleanup.length ? 'No active projects. Cleanup is tracked below.' : 'Your recordings will appear here. Start with one MP4.'}</p>}
    {cleanup.length > 0 && <section className="cleanup-area" aria-label="Background cleanup">
      <div className="cleanup-heading"><span className="eyebrow">Cleanup</span><span className="count-pill">{cleanup.length}</span></div>
      <nav className="cleanup-list" aria-label="Project cleanup">{cleanup.map(p => <CleanupRow key={p.id} project={p} selected={p.id === projectId}
        onOpen={() => onOpen(p.id)} onRetry={() => onRetryCleanup(p)} />)}</nav>
    </section>}
    <div className="sidebar-footer"><div className="privacy-card"><ShieldCheck size={18} className="mint" /><strong>Your source stays yours.</strong><p>Private projects. Your original stays untouched.</p></div>
      <div className="account-row"><span className="avatar" aria-hidden="true">{email?.slice(0, 1).toUpperCase() ?? 'U'}</span><span className="account-email" title={email}>{email ?? 'Signed in'}</span><Tip label="Sign out"><Button variant="ghost" size="icon-sm" aria-label="Sign out" disabled={signoutBusy} onClick={onSignOut}><LogOut size={15} /></Button></Tip></div>
    </div>
  </aside>
}
