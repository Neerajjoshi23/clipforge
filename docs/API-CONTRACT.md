# ClipForge integration contract

React + TypeScript/Vite/shadcn frontend, FastAPI API, Supabase Auth/Postgres/private Storage, Python worker, Groq transcription, Gemini removal recommendations, FFmpeg exports.

## Rules

- Bearer Supabase session token on all product requests.
- Responses are JSON; failures use `{ "detail": { "code": "...", "message": "..." } }`.
- Time is integer milliseconds on the original source timeline. Cuts are half-open, sorted/merged; output is the retained complement in source order.
- No autosave. Accepting suggestions affects only a local draft. Save creates an immutable metadata version; Export renders one saved version from the original.
- Frontend configuration includes only public Supabase URL/key and API origin. Private credentials never reach Vite.
- Base API origin: `http://127.0.0.1:8000`; frontend: `http://localhost:5173` or `http://127.0.0.1:5173`.

## DTOs

```ts
type Range = { start_ms: number; end_ms: number }
type Segment = Range & { id: string; text: string }
type Transcript = {
  segments: Segment[]
  words?: (Range & { text: string })[]
}
type Project = {
  id: string
  name: string
  source_filename: string
  source_key: string
  status: 'uploading' | 'processing' | 'ready' | 'failed' | 'deleting'
  duration_ms: number | null
  latest_version_id: string | null
  transcript: Transcript | null
}
type Version = {
  id: string
  project_id: string
  base_version_id: string | null
  removals: Range[]
  created_at: string
}
type Suggestion = Range & { id: string; reason: string }
type Job = {
  id: string
  project_id: string
  type: 'transcribe' | 'suggest' | 'export'
  status: 'queued' | 'running' | 'succeeded' | 'failed'
  stage: string
  error: { code: string; message: string } | null
  result: { suggestions?: Suggestion[]; version_id?: string } | null
}
type DeletionStatus = {
  status: 'pending' | 'failed' | 'deleted'
  message: string
  purge_after: string | null
  error: { code: string; message: string } | null
  phase?: 'queued' | 'initial_cleanup' | 'waiting_for_expiry' | 'final_cleanup' | 'complete' | null
}
```

## Endpoints

| Method/path | Request | Response |
|---|---|---|
| `GET /health` | None | `{status: 'ok' \| 'setup_required', message: string}` |
| `GET /projects` | None | `Project[]` |
| `POST /projects` | `{name, filename}` | `Project` |
| `GET /projects/{id}` | None | `Project` |
| `DELETE /projects/{id}` | None | `DeletionStatus`: HTTP 202 pending, HTTP 200 deleted |
| `GET /projects/{id}/deletion` | None | `DeletionStatus`, owner-scoped read-only polling |
| `POST /projects/{id}/upload-access` | None | `{bucket, path, token}` for Supabase `uploadToSignedUrl` |
| `POST /projects/{id}/upload-complete` | None | `Job`, HTTP 202 |
| `GET /projects/{id}/source-access` | None | `{url, expires_at}` |
| `POST /projects/{id}/suggestions` | None | `Job`, HTTP 202 |
| `GET /projects/{id}/versions` | None | `Version[]` newest first |
| `POST /projects/{id}/versions` | `{base_version_id, expected_latest_version_id, removals}` | `Version` |
| `POST /projects/{id}/exports` | `{version_id}` | `Job`, HTTP 202 |
| `GET /projects/{id}/jobs` | None | `Job[]` newest first, up to 100 recent jobs, owner-scoped |
| `GET /jobs/{id}` | None | `Job` |
| `GET /jobs/{id}/download-access` | None | `{url, expires_at}` for succeeded export |

Use an `Idempotency-Key` header for Save and job commands. Repeated same-key/same-payload submissions return the same logical result; different payloads with the same key are rejected. Save conflicts return 409.

Source upload remains immutable; accepting/rejecting/editing suggestions creates no version until Save. Versions reference the source's stored transcript. Historical versions are readable; saving edits based on one creates another version with an expected-current-latest check.

Recover active jobs and recent suggestion/export results after reload through the project job list. Keep unsaved accept/reject decisions local; recovered suggestions must not overwrite dirty drafts. An export result includes its saved `version_id` so the frontend can associate downloads with the exact saved version.

## Project deletion

- Require explicit destructive confirmation in the UI, including discarding any unsaved draft. No existing project is deleted automatically.
- Deletion is intrinsically idempotent for the authenticated owner and project; no request body or `Idempotency-Key` is required.
- An active queued/running job returns `409 project_busy` before fencing. Unowned or unknown project/receipt IDs return 404.
- Accepted deletion fences further project writes (`409 project_deleting`). Remove the project from active navigation/count immediately, but retain a separate cleanup-status card, polling and retry access. `GET /projects` continues exposing `deleting` metadata until final removal for reload discovery. This is not terminal cache eviction or an erasure-success toast.
- Reserve upload authorization before minting a token, then transactionally recheck ownership, upload state and the deletion fence before returning it. Extend the reservation to its actual validated expiry plus five-minute margin; if deletion is already fenced or confirmation fails, do not expose the token.
- First-pass storage cleanup is queued/eligible immediately (`queued`, then `initial_cleanup`) once the worker is free. Its verified empty result transitions to `waiting_for_expiry`, retaining project metadata and the owner receipt. Outstanding/legacy grants still delay SAFE FINAL verification until `purge_after` (ISO timestamp), not the first pass. The worker then runs `final_cleanup` and the existing separated empty-storage checks before finalization. Legacy quarantine remains request-time two hours plus five minutes; actual upload deadlines remain covered.
- `phase` is optional/nullable for older API compatibility. Missing/null means generic pending/failed status, never inferred early purge. `complete` is valid only alongside `status: deleted`; phase alone is never completion authority. Poll only GET; DELETE remains an explicit retry. Owner GET receipt remains valid after project metadata returns 404; metadata 404 alone is not proof of deletion.
- Cleanup failures return `503 deletion_cleanup_failed` using the standard error envelope, retaining the fence, receipt and phase. GET reports failure with an actionable error; keep the separate cleanup card visible and offer retry. A failed request must not imply editing is possible: refetch deletion/project state.
- Only validated HTTP 200 `deleted` permits TERMINAL project-cache eviction and a successful-deletion toast. Navigating away from the fenced editor to active projects is allowed before final completion; cleanup tracking must remain. Completion still requires post-expiry empty-storage verification and finalized database removal. Delete only the server-derived owner/project prefix, including source/exports and final version/job metadata.
- Already issued signed links, in-flight uploads, user-held copies and provider/database backups are not instantaneously revocable. Expiry fencing and post-expiry reconciliation mitigate late uploads; do not promise removal of cached or third-party copies.
- `003_immediate_deletion_cleanup.sql` is manually applied and its reviewed image locally activated. Do not alter/replay already-applied 001/002/003. Clean older pending receipts become first-pass eligible when the migration applies, not only at service activation; transient errors retain backoff and failed receipts retain explicit-retry semantics. Future cutovers must quiesce old signers/in-flight requests and workers before application/activation. The local sequencing deviation and pending final-cleanup state are recorded in Backend LLD; development tests perform no live changes.

## Setup boundaries

Credentials are configured locally in `backend\.env`. Public frontend settings are generated by `scripts\configure_local.py` into `frontend\.env.local`.

The initial schema is applied in the dedicated ClipForge Supabase project. Follow-up schema application requires an explicit user action unless separately authorized. Never rerun the initial migration blindly or modify SoundBlend or another project's data.

Missing schema/credentials are visible setup errors, never fake success or demo-data fallbacks.
