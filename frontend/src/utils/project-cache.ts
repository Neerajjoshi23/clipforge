import type { Query, QueryClient } from '@tanstack/react-query'
import { jobSchema } from '@/api/contracts'
import type { Job, Project } from '@/api/contracts'

export async function removeDeletedProject(client: QueryClient, projectId: string) {
  const jobIds = new Set((client.getQueryData<Job[]>(['project-jobs', projectId]) ?? []).map(job => job.id))
  for (const query of client.getQueryCache().findAll({ queryKey: ['job'] })) {
    const job = jobSchema.safeParse(query.state.data)
    if (job.success && job.data.project_id === projectId) jobIds.add(job.data.id)
  }
  const predicate = (query: Query) => {
    const [kind, id] = query.queryKey
    return (['project', 'project-jobs', 'versions', 'source', 'deletion'].some(prefix => kind === prefix) && id === projectId) ||
      ((kind === 'job' || kind === 'download') && typeof id === 'string' && jobIds.has(id)) ||
      (kind === 'download' && query.meta?.projectId === projectId)
  }
  await client.cancelQueries({ predicate })
  client.removeQueries({ predicate })
  client.setQueryData<Project[]>(['projects'], previous => previous?.filter(project => project.id !== projectId))
  await client.invalidateQueries({ queryKey: ['projects'], exact: true })
}
