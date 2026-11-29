# ClipForge integration contract

Canonical HTTP/DTO contract. Architecture belongs in [HLD](ClipForge-HLD.md);
setup and environment examples belong in [README](../README.md).

## Rules

- Bearer Supabase session token on all product requests.
- Responses are JSON; failures use `{ "detail": { "code": "...", "message": "..." } }`.
- Time is integer milliseconds on the original source timeline. Cuts are half-open, sorted/merged; output is the retained complement in source order.
- No autosave. Accepting suggestions affects only a local draft. Save creates an immutable metadata version; Export renders one saved version from the original.
- Frontend configuration includes only public Supabase URL/key and API origin. Private credentials never reach Vite.
- Worker input limits: nonempty MP4, <=40 MiB, <=300,000 ms, H.264/AAC; codec/decode/workload checks remain authoritative after upload.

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

Save and job commands require `Idempotency-Key`: same key/payload recovers the
logical result; changed payload conflicts. An intentional retry after terminal
failure uses a fresh key. Saving from history creates a new version after the
expected-current-latest check; it never rewrites history.

Recover jobs through the project job list without overwriting local drafts.
Export results identify the exact saved `version_id`. HTTP 202 means queued,
not media accepted: worker validation/provider failures appear as failed jobs.

## Errors

| HTTP | Meaning |
|---|---|
| 401 | Missing/invalid session |
| 400 / 422 | Invalid key, range or request |
| 404 | Unknown or unowned resource |
| 409 | Save/idempotency conflict, not ready, immutable source, busy/deleting project |
| 429 | Project/queue capacity |
| 502 | Invalid upstream/provider response |
| 503 | Setup/auth/upstream unavailable or deletion cleanup failure |
| 500 | Sanitized internal error, never raw exceptions/secrets |

## Project deletion

- Confirm destructive action and unsaved-draft loss explicitly. DELETE is owner/project idempotent, without a body/key; GET only polls.
- Queued/running media returns `409 project_busy` before fencing; unowned/unknown project or receipt returns 404.
- Acceptance fences writes (`409 project_deleting`). Remove from active navigation/count, retaining cleanup/retry access. Project listing includes deleting metadata until final removal for reload discovery.
- First purge is eligible immediately when the worker is free. `waiting_for_expiry` retains metadata/receipt; `purge_after` is the earliest safe final verification, not first-purge time or an erasure SLA.
- Missing/null `phase` is valid legacy status, not early-purge proof. `complete` alone never authorizes success.
- Cleanup errors use `503 deletion_cleanup_failed`; retain the fence/card and refetch authoritative state. GET exposes failure; explicit DELETE retries it.
- Only validated HTTP 200 `status: deleted` authorizes terminal cache eviction and success. Receipt GET remains owner-accessible after metadata 404, which alone proves nothing.
- Issued tokens/in-flight uploads need post-expiry reconciliation; downloads, caches and external backups are not instantly erased.

Storage-prefix guards, grant deadlines, finalization and migration sequencing
belong in [Backend LLD](Backend-LLD.md#deletion-fence-and-cleanup).
Never replay applied migrations or modify another project's data. Missing
schema/credentials are visible setup errors, not fake success.
