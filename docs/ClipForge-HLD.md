# ClipForge - High-Level Design

ClipForge is a private, AI-assisted video editor. Upload one MP4, review its
timestamped transcript, accept recommended removals, preview the remaining
content, explicitly save decisions, and export one edited MP4. The original
never changes. Technology rationale and deployment belong in
[Decisions](ClipForge-Decisions.md); DTOs and routes are in
[API contract](API-CONTRACT.md).

## Product workflow

| Step | Experience |
|---|---|
| Upload | Sign in, create a private project, upload one immutable MP4 |
| Transcript | Read timestamped speech and seek the original |
| Suggestions | Review Gemini-recommended removals and their reasons |
| Review | Accept individually/all, adjust boundaries, undo locally |
| Preview | Play retained intervals concatenated in source order |
| Save | Explicitly create an immutable edit-decision version |
| Versions | Reopen latest or historical versions |
| Export | Render a chosen saved version from the original into one MP4 |
| Delete | Confirm, remove from active navigation, retain cleanup/retry view until safe verified completion |

Acceptance is not saving; saving is not exporting. Upload and transcription
persist source assets, but user edits have **no autosave**. Suggestion results
are processing artifacts, not accepted edit decisions.

Deleting a project removes its assets/history rather than modifying an
immutable original or saved version.

## Components

```mermaid
flowchart LR
    UI["React + TypeScript / Vite / shadcn"] --> AUTH["Supabase Auth"]
    UI -->|"Session token"| API["FastAPI"]
    UI -->|"Signed upload / playback"| STORAGE["Private Storage"]
    API -->|"Verify identity"| AUTH
    API -->|"Check owner / save / enqueue"| DB[("Supabase Postgres")]
    API -->|"Short-lived access"| STORAGE
    WORKER["Durable Python worker"] -->|"Claim / renew / publish"| DB
    WORKER --> STORAGE
    WORKER --> MEDIA["FFprobe / FFmpeg"]
    WORKER -->|"Extracted audio"| GROQ["Groq transcription"]
    WORKER -->|"Untrusted transcript"| GEMINI["Gemini recommendations"]
    UI -->|"Poll job status"| API
```

FastAPI validates identity, ownership, requests, saved-version conflicts, and
media access. Postgres owns immutable versions and durable processing state.
The separate worker validates media, transcribes, suggests, and renders.
Gemini recommends removals only: it has no tools or authority to apply edits.

## Upload and transcription

```mermaid
sequenceDiagram
    participant U as Browser
    participant A as API
    participant S as Private Storage
    participant D as Postgres
    participant W as Worker
    participant G as Groq
    U->>A: Create owned project
    U->>A: Request signed upload access
    U->>S: Upload original MP4 without overwrite
    U->>A: Confirm upload with idempotency key
    A->>D: Enqueue transcribe job
    W->>D: Atomically claim lease
    W->>S: Download original
    W->>W: Inspect, decode, extract mono audio
    W->>G: Request segment and word timestamps
    W->>D: Publish validated transcript with active token
    U->>A: Poll job and read ready project
```

## Suggestions, explicit Save, export

```mermaid
sequenceDiagram
    participant U as Browser
    participant A as API
    participant D as Postgres
    participant W as Worker
    participant G as Gemini
    participant S as Private Storage
    U->>A: Request suggestions
    A->>D: Queue source transcript snapshot
    W->>G: Request structured segment-referenced removals
    W->>D: Publish validated suggestions
    U->>U: Accept, adjust, undo, preview locally
    U->>A: Save removals and expected latest version
    A->>D: Transaction: conflict check, version, latest pointer
    U->>A: Export saved version ID
    A->>D: Queue immutable source/version snapshot
    W->>S: Download original
    W->>W: Trim retained intervals, concatenate, re-encode
    W->>W: Verify playable duration and output size
    W->>S: Write attempt-specific private output
    W->>D: Publish only if lease token is current
    U->>A: Request short-lived download access
```

## Editor state and time mapping

Project, transcript, versions, and jobs are server state. Accepted removals,
boundary edits, undo history, and dirty flag are a local editor draft.
Refetching must not overwrite an unsaved draft. Failed Save retains it;
navigation warns before discarding it. Reload restores the saved version,
not unsaved edits.

All times are integer milliseconds on the **original source**. Removals are
half-open `[start_ms, end_ms)`, sorted, and merged when overlapping or touching.
Retained intervals are their complement within source duration, in source
order. Out-of-bounds ranges and removing all content are rejected.

For retained interval `[s, e)` with `p` preceding retained milliseconds:

```text
source t -> output p + (t - s)
output u -> source s + (u - p)
```

Removing `20-40s` and `50-120s` from a `240s` original retains `0-20s`,
`40-50s`, `120-240s`: one `150s` output. Preview seeks past removals and uses
the same mapping. Browser seeks are approximate; the verified export is
the final render authority.

## Persistent entities

| Entity | Responsibility |
|---|---|
| Project | Owner, immutable source, media duration, transcript, latest version |
| Transcript | Original-linked segment IDs/text/times and optional words |
| Version | Original/source transcript snapshot, base version, normalized removals |
| Job | Operation snapshot, status/stage, attempts, lease token, result/safe error |
| Export | Exact saved version and verified private output |
| Deletion receipt | Owner-scoped cleanup/failure state and retained late-upload reconciliation |

Saving from historical versions creates a new version, never rewrites history.
The expected-current-latest check prevents stale tabs overwriting newer work.
Same-key/same-payload retries return the same logical result. Exports never
render another export and never follow a changing latest-version pointer.

## Confirmed project deletion

Deletion requires explicit confirmation, including discarding an unsaved
draft. Active queued/running media work blocks deletion before any fence.
Accepted deletion removes the project from active navigation but retains a
read-only cleanup-management view. The new two-phase worker flow cleans current
owned files immediately when free, then waits for outstanding grants before
final verification and history removal. The reviewed two-phase migration/image
are now locally activated; initial cleanup does not imply final erasure.
The browser polls deletion status; failure retains a retryable card and fence.
Only verified cleanup/database finalization is reported as deleted.

Minimal owner-scoped receipts remain for retry/reload recovery and late-upload
reconciliation. Signed capabilities and already in-flight uploads cannot be
instantly revoked; cached/downloaded copies and external backups are outside
instantaneous application deletion. Detailed timing/retention policy belongs
in [Decisions](ClipForge-Decisions.md), not an immediate-erasure promise.

## Guarantees and V1 boundaries

- Every product API and signed-access request verifies identity and ownership.
- Original objects and saved versions are immutable.
- Jobs expose queued/running/succeeded/failed states and recover after restarts.
- Expired attempts cannot publish results over a current lease.
- Invalid media/provider outputs fail visibly; no demo or success fallback.
- Review/edit/playback controls should be keyboard accessible.
- One source, one joined output, source aspect ratio, hard cuts only.
- Separate clips, portrait crop, captions, transitions, multitrack editing,
  collaboration, sharing, and publishing are deferred.
