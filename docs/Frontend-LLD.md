# ClipForge frontend LLD

React + TypeScript/Vite, CLI-generated shadcn/Base UI, TanStack Query and Supabase Auth/Storage. One immutable MP4, local removal edits, explicit saved versions and saved-version exports; no Next.js, autosave or separate clip-generation flow.

DTOs, endpoints, errors and backend setup gates are defined in [API-CONTRACT.md](API-CONTRACT.md). Frontend setup is in [frontend README](..\frontend\README.md). Module paths below are relative to `frontend\src`; `@/` resolves to that directory.

## Architecture

```mermaid
flowchart LR
    AUTH["Auth / user-scoped cache"] --> SHELL["Project workspace"]
    SHELL --> UPLOAD["Immutable upload / resume"]
    SHELL --> SERVER["Projects / versions / jobs"]
    SHELL --> CLEANUP["Confirm deletion / cleanup status"]
    SERVER --> DRAFT["Local draft / undo"]
    DRAFT --> REVIEW["Transcript / suggestions / preview"]
    DRAFT --> SAVE["Explicit Save"]
    SAVE --> EXPORT["Saved version / export / download"]
```

| Module | Responsibility |
|---|---|
| `components\auth.tsx`, `components\providers.tsx` | Email auth/confirmation, session lifecycle, user-keyed QueryClient and toasts. Supabase refreshes tokens. |
| `App.tsx`, `components\upload.tsx`, `components\retry-processing.tsx` | Navigation, upload/resume, processing recovery and cleanup entry points. |
| `components\editor.tsx`, `lib\draft.ts` | Lazy editor, local cuts/baseline/revision, history, explicit save/export. |
| `components\player.tsx`, `lib\cuts.ts` | Source/edited preview, normalized removals and time mapping. |
| `lib\api.ts`, `lib\contracts.ts`, job hooks | Authenticated requests, Zod validation, polling and explicit errors. |
| `components\delete-project.tsx`, `lib\use-deletion.ts`, `lib\project-cache.ts` | Destructive confirmation, receipt recovery, cleanup retry and scoped terminal eviction. |
| `lib\presentation.ts`, `index.css`, `App.css` | Human status labels, version/date presentation and shared visual tokens. |

## Editing and upload invariants

Server state owns project metadata, transcript, jobs and saved versions. The reducer owns unsaved cuts; dismissals, playback and selections remain local. Accept, Apply, undo and redo never save. Refetch/recovered jobs preserve loaded drafts and historical selections.

Save captures the draft revision and sends base version, expected latest version, normalized removals and a stable idempotency key. Its boundary serializes only `start_ms`/`end_ms`, not suggestion IDs/reasons. A conflict preserves the draft, refreshes history and requires another explicit Save; completion cannot erase edits made during the request. Uncertain same-payload retries reuse their key, held only in tab memory.

With no net draft changes, Save is disabled for an opened saved version or Original matching the **latest** saved cuts. First uncut saves and genuine resets remain allowed, even with older uncut history; dirty-draft retry behavior is preserved. Revert to original is an undoable empty-cut draft, retaining baseline, lineage, saved versions and export selection. Export always references the selected saved version ID; historical downloads identify their rendered version independently.

Dirty drafts prompt before version/route changes, sign-out or reload. Reload restores saved state and recent jobs, not unsaved cuts/dismissals.

Upload preflight checks extension/MIME, nonempty content and **40 MiB (41,943,040 bytes)** on selection and submit, before create/storage requests (`lib\upload-validation.ts`). Persisted `uploading` means Upload incomplete. Resume requires the original filename and reuses the project; signed upload uses `upsert: false`. Only the specific Storage 409 "resource already exists" skips transfer and queues validation of the stored original. Completion retries skip an uploaded source and retain their logical-job key. Failed-source Retry processing starts a fresh logical job without recreating/re-uploading; uncertain response retries reuse that key. Processing/analysis/export start through explicit user commands; failures stay visible.

## Source timeline and preview

Cuts are integer source milliseconds, half-open, sorted and merged across overlap/adjacency. Their retained complement stays in source order. Invalid/out-of-bounds cuts and all-content removal are rejected; accept-all is atomic.

Output time sums preceding retained intervals plus the current offset. At a join, output-to-source chooses the next retained interval; removed source times map to that join. Edited playback seeks past cuts; transcript clicks switch to source preview. Browser seeking is approximate, and rendered MP4 is authoritative. Source delivery needs HTTP byte ranges; short-lived URL refresh preserves playback position.

## Cache and concurrency

Each user has a separate QueryClient; identity changes/sign-out cancel and clear it. Default freshness is 10 seconds, inactive GC five minutes, read retry once and stale refetch on focus.

| Key | Overrides / polling |
|---|---|
| `['health']` | 30-second freshness; explicit setup/error retry. |
| `['projects']` | Every 3 seconds while processing/deleting projects exist. |
| `['project', id]` | Every 2 seconds while uploading/processing. |
| `['versions', id]` | Refreshed after Save/conflict. |
| `['project-jobs', id]` | Every 2 seconds while queued/running jobs exist; shared observers deduplicate. |
| `['job', id]` | Every 2 seconds until terminal; errors stop intervals pending retry/refocus. |
| `['source', id]` | 15-second freshness; refresh 30 seconds before expiry, including hidden tabs; one automatic media-error refresh, then visible retry. |
| `['download', jobId]` | Enabled for succeeded exports with version identity; refresh 30 seconds before expiry. |
| `['deletion', id]` | GET-only every 2 seconds while pending; stops on terminal state/error. |

Except source access, interval polling pauses in hidden tabs; timer throttling may still delay refresh. GETs pass AbortSignal and preserve abort errors. Query keys deduplicate reads, not commands. Button-driven commands have no automatic mutation retries; busy controls prevent double submission. Cancelling browser reads does not cancel durable jobs.

Upload/job commands refresh their project/job lists; Save refreshes project/list/versions. Transcription completion refreshes metadata; export completion enables download access. Final deletion evicts only its project/detail/source/versions/jobs/receipt and associated downloads, then refreshes the list; unrelated caches/drafts remain intact.

## Deletion and background cleanup

Deletion requires named destructive confirmation, including unsaved-draft discard, with locked pending controls. Cancel, busy/setup/auth refusal and uncertain unfenced errors retain the active project and draft.

A validated accepted response, owned pending/failed receipt or `deleting` metadata removes the project from **active navigation/count**, retaining a read-only **Cleanup** entry. Only that project's draft is discarded. Uncertain/cleanup-failure responses probe metadata/receipt with GET; no fence means no hiding/discard. Pending updates bookkeeping, not terminal caches. The matching retained upload dialog resets on its explicit validated fence or final deletion.

Optional nullable phase distinguishes queued, initial cleanup, waiting for expiry, final cleanup and complete. The first pass can start immediately; `purge_after` is earliest safe **final verification**, not initial-start timing or a completion estimate. Waiting means the first pass finished, not permanent erasure. Missing/null phase keeps generic legacy copy; supplied values are validated, and complete with non-deleted status is rejected.

Polling never submits DELETE; failed cleanup offers explicit retry. Server-listed deleting metadata supports reload discovery. Owned receipts also recover status/retry after metadata404, without inventing a Project DTO; absence alone proves nothing. Only validated HTTP200 `deleted` authorizes permanent-success feedback, automatic navigation and terminal eviction. Completion is handled once per tab; historical owned deleted URLs recover quietly, while unowned/unknown receipts never hide another project. Expiry fencing/reconciliation do not revoke user-held, cached, provider or backup copies.

## Presentation, accessibility and trust

Keep the dark/mint Geist design, shared focus/status/surface tokens and reduced-motion static fallback. Captions are 12px, small labels 13px and transcript/suggestion body at least 14px. Sentence-case operation labels replace worker identifiers; unknown stages fall back to the operation. Counts distinguish recommendations from accepted draft changes. Compact version selectors put dates/Latest metadata in options; user names, filenames and content are not normalized.

Native video/range controls, labeled boundary fields and timestamp buttons support keyboard editing. Base UI manages dialog/tab/select semantics and focus restoration; errors/progress stay inline with alert/status roles. Sonner reports initiated-job completion once, without replaying recovered history. Reset Undo uses a unique per-action toast ID, dismissed on later edits/history/Save. Mobile controls avoid horizontal overflow.

Vite receives only public Supabase URL/key and API origin. Product requests obtain the current bearer token; setup/auth/validation failures are explicit. React renders transcript/reasons as text; Zod and editor guards reject malformed timestamps/cuts, inconsistent deletion receipts and unsafe media URL schemes. Backend ownership, AI validation and physical cleanup remain authoritative.

## Verification boundary

Latest frontend checks: **22 unit/API tests, 37 mocked Chromium workflows, build and warning-free lint passed**. Coverage includes cut/time mapping, draft/retry preservation, strict Save payloads, reset/no-op behavior, immutable upload/resume, source access, historical exports, phase-aware cleanup/refusal/recovery and scoped eviction. Desktop/mobile screenshots and representative Axe scans passed; mocks use local range-served media, not real deletion/provider processing.

Coordinator sample checks covered live auth, upload/transcription, Gemini acceptance, version save/export and original reset/Undo. These do not certify all media continuity, browsers, zoom/touch or assistive technologies. Immediate first-pass cleanup was verified here only with mocks; backend deployment, reviewed follow-up SQL and real storage cleanup require separate validation.
