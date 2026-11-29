import { z } from 'zod'

const ms = z.number().int().nonnegative()
export const rangeSchema = z.object({ start_ms: ms, end_ms: ms })
  .refine(r => r.end_ms > r.start_ms, 'Range end must follow its start')
export type Range = z.infer<typeof rangeSchema>
export const suggestionSchema = rangeSchema.safeExtend({ id: z.string(), reason: z.string() })
export type Suggestion = z.infer<typeof suggestionSchema>
export const projectSchema = z.object({
  id: z.string(), name: z.string(), source_filename: z.string(), source_key: z.string(),
  status: z.enum(['uploading', 'processing', 'ready', 'failed', 'deleting']),
  duration_ms: ms.nullable(), latest_version_id: z.string().nullable(),
  transcript: z.object({
    segments: z.array(rangeSchema.safeExtend({ id: z.string(), text: z.string() })),
    words: z.array(rangeSchema.safeExtend({ text: z.string() })).optional(),
  }).nullable(),
})
export type Project = z.infer<typeof projectSchema>
export const versionSchema = z.object({
  id: z.string(), project_id: z.string(), base_version_id: z.string().nullable(),
  removals: z.array(rangeSchema), created_at: z.string().datetime({ offset: true }),
})
export type Version = z.infer<typeof versionSchema>
export const jobSchema = z.object({
  id: z.string(), project_id: z.string(), type: z.enum(['transcribe', 'suggest', 'export']),
  status: z.enum(['queued', 'running', 'succeeded', 'failed']), stage: z.string(),
  error: z.object({ code: z.string(), message: z.string() }).nullable(),
  result: z.object({
    suggestions: z.array(suggestionSchema).optional(), version_id: z.string().optional(),
  }).nullable(),
})
export type Job = z.infer<typeof jobSchema>
export const deletionSchema = z.object({
  status: z.enum(['pending', 'failed', 'deleted']), message: z.string(),
  purge_after: z.string().datetime({ offset: true }).nullable(),
  error: z.object({ code: z.string(), message: z.string() }).nullable(),
  phase: z.enum(['queued', 'initial_cleanup', 'waiting_for_expiry', 'final_cleanup', 'complete']).nullable().optional(),
}).refine(state => state.phase !== 'complete' || state.status === 'deleted', 'Complete cleanup requires confirmed deletion')
export type DeletionStatus = z.infer<typeof deletionSchema>
export const accessSchema = z.object({
  url: z.string().url().refine(url => ['http:', 'https:'].includes(new URL(url).protocol), 'Media URLs must use HTTP or HTTPS'),
  expires_at: z.string().datetime({ offset: true }),
}).refine(access => Date.parse(access.expires_at) > Date.now(), 'The API returned an expired access URL. Refresh private access.')
export const uploadSchema = z.object({ bucket: z.string(), path: z.string(), token: z.string() })
export const healthSchema = z.object({ status: z.enum(['ok', 'setup_required']), message: z.string() })
