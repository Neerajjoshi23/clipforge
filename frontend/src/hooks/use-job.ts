import { useEffect } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { api } from '@/api/client'

export function useJob(id: string | null) {
  const client = useQueryClient()
  const query = useQuery({
    queryKey: ['job', id],
    queryFn: ({ signal }) => api.job(id!, signal),
    enabled: Boolean(id),
    refetchInterval: query => {
      if (query.state.status === 'error') return false
      const status = query.state.data?.status
      return status === 'succeeded' || status === 'failed' ? false : 2000
    },
    retry: 1,
  })
  const { id: jobId, status, project_id: projectId, type } = query.data ?? {}
  useEffect(() => {
    if (jobId && projectId && (status === 'succeeded' || status === 'failed')) {
      void client.invalidateQueries({ queryKey: ['project-jobs', projectId] })
      if (type === 'transcribe') {
        void client.invalidateQueries({ queryKey: ['project', projectId] })
        void client.invalidateQueries({ queryKey: ['projects'] })
      }
    }
  }, [jobId, status, projectId, type, client])
  return query
}
