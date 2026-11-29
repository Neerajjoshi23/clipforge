import { Film, RefreshCw, Trash2 } from 'lucide-react'
import type { Project } from '@/api/contracts'
import { Button } from '@/components/ui/button'
import { Tip } from '@/components/ui/tooltip'
import type { DeletionTarget } from '@/components/project/delete-project'
import { useDeletion } from '@/hooks/use-deletion'
import { cleanupLabel, projectStateLabel } from '@/utils/presentation'

export function ProjectRow({ project, selected, onOpen, onDelete }: { project: Project; selected: boolean; onOpen: () => void; onDelete: () => void }) {
  return <div className="project-row">
    <button className={`project-item min-w-0 flex-1 ${selected ? 'selected' : ''}`} aria-current={selected ? 'page' : undefined} onClick={onOpen}>
      <span className="project-icon"><Film size={16} /></span><span><strong title={project.name}>{project.name}</strong><small>{projectStateLabel(project.status)}</small></span><span className={`status-dot ${project.status}`} aria-hidden="true" />
    </button>
    <Tip label="Delete project"><Button variant="ghost" size="icon-sm" aria-label={`Delete ${project.name}`} onClick={onDelete}><Trash2 size={14} /></Button></Tip>
  </div>
}

export function CleanupRow({ project, selected, onOpen, onRetry }: { project: DeletionTarget; selected: boolean; onOpen: () => void; onRetry: () => void }) {
  const removal = useDeletion(project.id)
  const label = removal.error ? 'Check cleanup status' : cleanupLabel(removal.data)
  return <div className="project-row">
    <button className={`cleanup-item min-w-0 flex-1 ${selected ? 'selected' : ''}`} aria-current={selected ? 'page' : undefined} onClick={onOpen}><strong title={project.name}>{project.name}</strong><small>{label}</small></button>
    <Tip label="Retry cleanup"><Button variant="ghost" size="icon-sm" aria-label={`Retry deletion of ${project.name}`} disabled={removal.data?.status !== 'failed'} onClick={onRetry}><RefreshCw size={14} /></Button></Tip>
  </div>
}
