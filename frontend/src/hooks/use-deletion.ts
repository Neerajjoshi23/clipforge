import { useQuery } from '@tanstack/react-query'
import { api } from '@/api/client'

export function useDeletion(projectId: string | null) {
  return useQuery({
    queryKey: ['deletion', projectId], enabled: Boolean(projectId),
    queryFn: ({ signal }) => api.deletion(projectId!, signal),
    refetchInterval: query => !query.state.error && query.state.data?.status === 'pending' ? 2000 : false,
  })
}
