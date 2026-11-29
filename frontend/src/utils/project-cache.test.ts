import { QueryClient } from '@tanstack/react-query'
import { expect, it } from 'vitest'
import { removeDeletedProject } from './project-cache'
import type { Job, Project } from '@/api/contracts'

it('removes only the deleted project, its jobs/media access and collection entry', async () => {
  const client = new QueryClient()
  const project = (id: string): Project => ({
    id, name: id, source_filename: 'source.mp4', source_key: `${id}/source.mp4`, status: 'uploading',
    duration_ms: null, latest_version_id: null, transcript: null,
  })
  const job = (id: string, project_id: string): Job => ({ id, project_id, type: 'export', status: 'succeeded', stage: 'complete', error: null, result: { version_id: 'v1' } })
  const first = project('p1'), second = project('p2')
  client.setQueryData(['projects'], [first, second])
  for (const id of ['p1', 'p2']) {
    client.setQueryData(['project', id], project(id))
    client.setQueryData(['versions', id], [])
    client.setQueryData(['source', id], { url: `https://example.test/${id}` })
    client.setQueryData(['deletion', id], { requested: true })
    client.setQueryData(['project-jobs', id], [job(`j-${id}`, id)])
    client.setQueryData(['job', `j-${id}`], job(`j-${id}`, id))
    client.setQueryData(['download', `j-${id}`], { url: `https://example.test/export/${id}` })
  }
  client.setQueryDefaults(['download', 'expired-job-cache'], { meta: { projectId: 'p1' } })
  client.setQueryData(['download', 'expired-job-cache'], { url: 'https://example.test/old-export' })
  const otherProjectData = client.getQueryData(['project', 'p2'])
  await removeDeletedProject(client, 'p1')
  expect(client.getQueryData(['projects'])).toEqual([second])
  for (const prefix of ['project', 'versions', 'source', 'project-jobs', 'deletion']) {
    expect(client.getQueryData([prefix, 'p1'])).toBeUndefined()
    expect(client.getQueryData([prefix, 'p2'])).toBeDefined()
    expect(client.getQueryState([prefix, 'p2'])?.isInvalidated).toBe(false)
  }
  for (const prefix of ['job', 'download']) {
    expect(client.getQueryData([prefix, 'j-p1'])).toBeUndefined()
    expect(client.getQueryData([prefix, 'j-p2'])).toBeDefined()
  }
  expect(client.getQueryData(['project', 'p2'])).toBe(otherProjectData)
  expect(client.getQueryData(['download', 'expired-job-cache'])).toBeUndefined()
  client.clear()
})
