import { useQuery } from '@tanstack/react-query'
import { api } from '@/api/client'

export function useProjectJobs(projectId: string | undefined, enabled = true) {
  return useQuery({
    queryKey: ['project-jobs', projectId],
    queryFn: ({ signal }) => api.projectJobs(projectId!, signal),
    enabled: Boolean(projectId && enabled),
    refetchInterval: query => query.state.status !== 'error' && query.state.data?.some(job => job.status === 'queued' || job.status === 'running') ? 2000 : false,
  })
}
