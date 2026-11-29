# ClipForge - High-Level Design

One immutable MP4, a local edit-decision draft, saved versions, and one joined
export. [Decisions](ClipForge-Decisions.md) owns technology/deployment rationale;
[API contract](API-CONTRACT.md) owns routes and DTOs.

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

Acceptance is not saving; saving is not exporting. Processing persists source
and suggestion artifacts, but edit decisions have **no autosave**.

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

Frontend separates pages/components/hooks/API/utilities/styles;
[Frontend LLD](Frontend-LLD.md) owns interaction/state boundaries.
Backend separates HTTP, configuration, domain, integrations and media services;
[Backend LLD](Backend-LLD.md#code-organization) owns transactions and worker rules.

## Processing flow

Upload directly to private storage with signed access, then enqueue transcription.
The worker claims a lease, validates the source, extracts audio, calls Groq and
publishes a checked transcript. Suggestions use a transcript snapshot and return
validated segment-referenced removals; they never edit a saved version.

Save atomically creates a version and advances the latest pointer after conflict
checks. Export snapshots that saved version, renders retained source intervals,
verifies output, and publishes an attempt-specific private object only while its
lease is current. The browser polls jobs and requests short-lived playback/download
access. Media and provider failures remain visible, never success fallbacks.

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

Preview skips removals using source/edited-time mapping. Browser seeks are
approximate; verified export is the final authority. Mapping equations and
render checks belong in [Backend LLD](Backend-LLD.md#timeline-and-export).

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

Confirm deletion and unsaved-draft loss explicitly. Queued/running media work
blocks it before fencing; accepted deletion leaves active navigation but keeps
cleanup/retry access. The worker purges current files when free, then waits for
upload-grant expiry and separated empty checks before removing assets/history.
Initial emptiness or metadata 404 is not terminal deletion proof.

Owner receipts support reload recovery and late-upload reconciliation.
Signed capabilities, in-flight uploads, downloads/caches and external backups
cannot be instantly revoked. See [Backend LLD](Backend-LLD.md#deletion-fence-and-cleanup)
for protocol and [Decisions](ClipForge-Decisions.md#deletion-and-retention) for policy.

## Guarantees and V1 boundaries

- Every product API and signed-access request verifies identity and ownership.
- Original objects and saved versions are immutable.
- Jobs expose queued/running/succeeded/failed states and recover after restarts.
- Expired attempts cannot publish results over a current lease.
- Invalid media/provider outputs fail visibly; no demo or success fallback.
- Review/edit/playback controls should be keyboard accessible.
- One source, one joined output, source aspect ratio, hard cuts only.
- Multiple output clips, portrait crop, captions, transitions, multitrack editing,
  collaboration, sharing, and publishing are deferred.
