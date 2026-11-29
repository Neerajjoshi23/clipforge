import { z } from 'zod'
import { createClient } from '@supabase/supabase-js'
import { accessSchema, deletionSchema, healthSchema, jobSchema, projectSchema, uploadSchema, versionSchema } from './contracts'
import type { Range } from './contracts'

const configSchema = z.object({
  supabaseUrl: z.string().url(),
  supabaseKey: z.string().min(1),
  apiUrl: z.string().url(),
})
const config = configSchema.safeParse({
  supabaseUrl: import.meta.env.VITE_SUPABASE_URL,
  supabaseKey: import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY,
  apiUrl: import.meta.env.VITE_API_URL,
})
export const configurationError = config.success ? null :
  'Public frontend configuration is missing or invalid. Configure VITE_SUPABASE_URL, VITE_SUPABASE_PUBLISHABLE_KEY and VITE_API_URL, then restart Vite.'
export const supabase = config.success ? createClient(config.data.supabaseUrl, config.data.supabaseKey) : null
const errorSchema = z.object({ detail: z.object({ code: z.string(), message: z.string() }) })
export class ApiError extends Error {
  readonly status: number
  readonly code: string
  constructor(message: string, status: number, code: string) {
    super(message); this.status = status; this.code = code
  }
}
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'An unexpected operation failed. Please retry.'
}
async function request<T>(path: string, schema: z.ZodType<T>, body?: unknown, key?: string, signal?: AbortSignal, method: 'GET' | 'POST' | 'DELETE' = body === undefined ? 'GET' : 'POST'): Promise<T> {
  if (!config.success || !supabase) throw new Error(configurationError ?? 'Frontend configuration is unavailable.')
  const { data, error } = await supabase.auth.getSession()
  if (error) throw error
  if (!data.session && path !== '/health') throw new ApiError('Sign in to access your projects.', 401, 'authentication_required')
  let response: Response
  try {
    response = await fetch(`${config.data.apiUrl.replace(/\/$/, '')}${path}`, {
      signal,
      method,
      headers: {
        ...(data.session ? { Authorization: `Bearer ${data.session.access_token}` } : {}),
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(key ? { 'Idempotency-Key': key } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
  } catch (cause) {
    if (signal?.aborted) throw cause
    throw new Error(`Cannot reach the ClipForge API. Check that the backend is running and CORS allows this frontend. ${errorMessage(cause)}`)
  }
  let json: unknown
  try { json = await response.json() } catch (cause) {
    if (signal?.aborted) throw cause
    throw new ApiError(`The API returned a non-JSON response (${response.status}).`, response.status, 'invalid_response')
  }
  if (!response.ok) {
    const parsed = errorSchema.safeParse(json)
    throw new ApiError(parsed.success ? parsed.data.detail.message : `API request failed (${response.status}).`,
      response.status, parsed.success ? parsed.data.detail.code : 'invalid_error_response')
  }
  const result = schema.safeParse(json)
  if (!result.success) throw new ApiError(`The API returned invalid data for ${path}: ${result.error.issues.map(i => i.message).join('; ')}`, response.status, 'invalid_response')
  if (method === 'DELETE' || path.endsWith('/deletion')) {
    const deletion = deletionSchema.safeParse(json)
    const expectedStatus = deletion.success && method === 'DELETE' && deletion.data.status === 'pending' ? 202 : 200
    if (!deletion.success || response.status !== expectedStatus || (method === 'DELETE' && deletion.data.status === 'failed')) {
      throw new ApiError('The API returned an inconsistent deletion status. Refresh removal status before retrying.', response.status, 'invalid_response')
    }
  }
  return result.data
}
const projectPath = (id: string) => `/projects/${encodeURIComponent(id)}`
export const api = {
  health: (signal?: AbortSignal) => request('/health', healthSchema, undefined, undefined, signal),
  projects: (signal?: AbortSignal) => request('/projects', z.array(projectSchema), undefined, undefined, signal),
  project: (id: string, signal?: AbortSignal) => request(projectPath(id), projectSchema, undefined, undefined, signal),
  deleteProject: (id: string) => request(projectPath(id), deletionSchema, undefined, undefined, undefined, 'DELETE'),
  deletion: (id: string, signal?: AbortSignal) => request(`${projectPath(id)}/deletion`, deletionSchema, undefined, undefined, signal),
  projectJobs: (id: string, signal?: AbortSignal) => request(`${projectPath(id)}/jobs`, z.array(jobSchema), undefined, undefined, signal),
  create: (name: string, filename: string) => request('/projects', projectSchema, { name, filename }),
  uploadAccess: (id: string) => request(`${projectPath(id)}/upload-access`, uploadSchema, {}),
  uploadComplete: (id: string, key: string) => request(`${projectPath(id)}/upload-complete`, jobSchema, {}, key),
  source: (id: string, signal?: AbortSignal) => request(`${projectPath(id)}/source-access`, accessSchema, undefined, undefined, signal),
  versions: (id: string, signal?: AbortSignal) => request(`${projectPath(id)}/versions`, z.array(versionSchema), undefined, undefined, signal),
  save: (id: string, base: string | null, latest: string | null, removals: Range[], key: string) =>
    request(`${projectPath(id)}/versions`, versionSchema, {
      base_version_id: base, expected_latest_version_id: latest,
      removals: removals.map(({ start_ms, end_ms }) => ({ start_ms, end_ms })),
    }, key),
  suggest: (id: string, key: string) => request(`${projectPath(id)}/suggestions`, jobSchema, {}, key),
  export: (id: string, versionId: string, key: string) => request(`${projectPath(id)}/exports`, jobSchema, { version_id: versionId }, key),
  job: (id: string, signal?: AbortSignal) => request(`/jobs/${encodeURIComponent(id)}`, jobSchema, undefined, undefined, signal),
  download: (id: string, signal?: AbortSignal) => request(`/jobs/${encodeURIComponent(id)}/download-access`, accessSchema, undefined, undefined, signal),
}
