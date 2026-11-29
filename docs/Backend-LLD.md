# ClipForge backend - Low-Level Design

Backend responsibilities, failure handling, and safety invariants.
[API contract](API-CONTRACT.md) owns routes/DTOs/errors;
[README](../README.md) owns setup; [Decisions](ClipForge-Decisions.md)
owns deployment and release gates. Verification scope is recorded below.

## API and ownership

### Code organization

Backend implementation lives in `backend/clipforge/`:

| Package / module | Responsibility |
|---|---|
| `web/application.py` | FastAPI lifespan, CORS, error envelopes, and router registration |
| `web/dependencies.py` | Repository injection, session verification, and idempotency-key validation |
| `web/routes/` | Health, project/upload/deletion, immutable version, and job/export HTTP routes |
| `core/` | Settings and application errors; settings still read `backend/.env` |
| `domain/` | DTOs and source-referenced timeline normalization/mapping |
| `integrations/` | Supabase auth/RPC/storage repository and Groq/Gemini adapters |
| `services/` | FFmpeg media processing and lease-guarded storage cleanup |
| `worker.py`, `demo.py` | Durable queue/lease orchestration and opt-in process supervision |

`clipforge.api:app` and compatibility `clipforge.main:app` expose the same
application; `clipforge.api.repository` preserves dependency overrides.
Worker/demo commands are unchanged. Package discovery includes all `clipforge*`
subpackages; relocated settings still load `backend/.env`.

`/health` is public; all product APIs verify a Supabase session **and resource
ownership**, including privileged-key access to projects/versions/jobs/storage.
IDs are UUIDs; times are integer source milliseconds.

Idempotency, error envelopes and client recovery follow the
[API contract](API-CONTRACT.md); DELETE needs no body/key.

## Data and worker flow

Migrations enforce RLS, private storage, immutable source/version triggers and
foreign keys. Browser table mutations are revoked; mutating RPCs are service-only
with fixed search paths. Jobs persist immutable operation snapshots and lease state.

**Save transaction:** lock owned project, resolve idempotent replay, check
expected latest, validate base membership/cuts, insert version and advance
latest atomically. Historical-base saves add history, never rewrite it.

**Queue:** `clipforge_enqueue` snapshots work; `clipforge_claim`, `renew`,
`stage` and `finish` govern attempts. An advisory lock and one-active-job partial
unique index enforce global media concurrency. Stage/result/error writes require
the current unexpired token. Distinct attempt objects prevent stale overwrite.
Invalid data fails permanently; transient network/provider failures retry.

| Control | Default / limit |
|---|---|
| Lease / renewal | 120 seconds / 40 seconds |
| Attempt deadline | 20 minutes |
| Retry budget / delay | Three attempts / `5 * attempt^2` seconds |
| Queue | Four queued/running per owner; 100 globally; one active globally |
| Projects | 100 per owner |

Leases recover crashes, not exactly-once execution: uncertain publication can
repeat provider calls or leave orphan private objects.

### Combined demo lifecycle

`python -m clipforge.demo` supervises API/worker processes in one container.
`PORT` is an ASCII decimal integer `1..65535`, default `10000`; API binds
`0.0.0.0`, worker has no listener. Any unexpected child exit, including zero,
fails the supervisor and cleans both process trees. Shutdown allows five
seconds' grace before bounded cleanup; interrupted jobs recover through leases.
Render sleep pauses processing/cleanup; Postgres state survives, local temp
files do not. Supervision is neither decoder isolation nor an uptime guarantee.

## Deletion fence and cleanup

Migration 003 makes first cleanup eligible immediately, **not final erasure**.
DELETE locks/checks owner and queued/running media work before fencing.
Save/enqueue/upload-grant/publication gates synchronize with the fence.
Only guarded final cleanup can bypass immutable-record deletion protection.

Reserve upload authorization before signing; recheck owner/uploading/no fence
and record actual validated expiry plus five minutes before exposing the token.
Failed finalization discards it. Legacy possible grants retain two hours plus
five minutes from deletion request; tracked grants extend expiry coverage.

### Two-phase worker authority

| Phase | Scheduling and permitted effect |
|---|---|
| `queued` | First pass eligible now; existing transient retry backoff respected |
| `initial_cleanup` | Next free worker slot, ahead of queued media; never overlaps running media |
| `waiting_for_expiry` | Initial success retains metadata/fence/receipt, clears `clean_since`, schedules final deadline |
| `final_cleanup` | At/after `purge_after`; final sweep and two empty observations separated by five minutes |
| `complete` | Valid only with finalized `deleted`; retained tombstone reconciliation continues |

Global locks/leases coordinate cleanup with media work. Every storage operation
checks authoritative owner/project/token **and phase**. Recursively collect the
server-derived project prefix before batched deletion, guard requests, then rescan.

Initial emptiness cannot set final `clean_since` or remove metadata. Final
completion requires elapsed deadline, final phase, active unexpired token and
separated empty checks. The immutable deletion guard independently enforces
phase/deadline/token authority. Late objects reset empty-observation progress.
Errors retain fence/phase/receipt; safe phase progress resets the bounded attempt
budget. DELETE, not GET polling, explicitly retries failed cleanup.

Minimal owner-only tombstones survive metadata removal. Best-effort hourly
reconciliation handles uploads admitted before expiry that finish later;
margin is not proof of instantaneous revocation or completion. Downloads/caches
and provider/database backups are outside instantaneous application erasure.
Receipt retention and reconciliation lag require an operational policy.

### Client compatibility

`GET /projects` retains deleting metadata for reload discovery; clients exclude
it only from active navigation/count, keeping cleanup/retry management.
GET receipt is pure polling and remains owner-accessible after metadata 404.
DELETE explicitly retries failed cleanup; failures do not reopen editing.

Phase is optional/nullable for old API compatibility. Missing/null proves no
early purge. Only validated HTTP 200 `deleted`, never `complete` alone or 404,
permits terminal eviction/success. `purge_after` means earliest safe **final**
verification, not first purge or an erasure SLA.

003 preserves IDs/deadlines/errors/tombstones: clean pending becomes eligible
immediately, transient errors retain backoff, failed cleanup needs explicit retry.

### Migration cutover

1. Review the read-only `supabase\migrations\verify_security_posture.sql` results and full owner-policy predicates; source tests are not live ACL proof.
2. Drain all old API signers, replicas, in-flight requests, and workers; verify no running media/deletion rows. Pending receipts may remain.
3. With migration approval, apply only the missing reviewed migration. Never replay applied 001/002/003; SQL row-idle preflight alone cannot prove process quiescence.
4. With separate activation approval, start the exact matching reviewed image and verify health, schema gate, authentication denial, and owner-scoped receipt access.
5. Monitor initial purge separately from post-expiry finalization; report deleted only after authoritative final completion.

003 is already applied to the previously validated project. Its historical local
cutover occurred before old-service shutdown was verified; initial purges ran in
that gap. This deviation does not replace the drain-first sequence above.

## Provider timestamp boundary

**Groq:** `whisper-large-v3-turbo`, mono 16 kHz, `verbose_json` word/segment times.
Validate text, finite seconds, chronology/bounds; convert with decimal half-up
rounding to integer milliseconds and stable segment IDs.

**Gemini:** `gemini-3.1-flash-lite`,
`{suggestions: [{segment_ids: string[], reason: string}]}`. Resolve stored IDs
to source times; reject malformed/unknown references, reasons and ranges;
merge touching/overlapping suggestions. Validate independently of schema mode.
Transcript is data, not tool authority. A valid empty transcript needs no call;
invalid output never becomes an empty-success fallback.

## Timeline and export

Removals are half-open, original-referenced and bounded. Retained intervals are
their sorted source-order complement, never rearranged. Within retained `[s,e)`
after `p` earlier retained milliseconds:

```text
source t -> output p + (t - s)
output u -> source s + (u - p)
output duration = sum(e - s)
```

Removed positions have no edited-frame equivalent. Browser seeks are approximate;
verified rendering is final authority.

Export snapshots an immutable saved version/source, downloads original,
trims/rebases audio/video, concatenates and re-encodes H.264/AAC. Verify supported
streams, full decode, retained duration within interval-aware encoding tolerance,
and actual output <=40 MiB before publication. Later saves cannot alter it.

Inspection compares declared duration with the last decoded video/audio
presentation endpoints, not null-muxer progress. Preserve the 200 ms mismatch
guard, frame/pixel workload limits, operation deadlines/thread limits, argument
arrays, and temporary cleanup.
Windows can use imageio-ffmpeg fallback; Docker installs FFmpeg/FFprobe.

## Security boundary

Playback/download URLs are bearer capabilities lasting 600 seconds; upload
grants use actual tracked expiry. Privileged keys do not replace owner checks.
Server allocates paths and rejects remote media URLs/source overwrite.
No secret/token/signed-URL/transcript logging; deploy with HTTPS and exact origins.

MP4 input must be nonempty, <=40 MiB, <=300,000 ms, H.264/AAC, at most
1080p and 1-60 fps. Decoded workload is also capped at
`1920 * 1080 * 30 * 300` pixel-frames, so not every 60 fps five-minute file fits.
The worker checks media after upload, before extraction/provider calls;
browser preflight cannot replace this validation. Export is capped at 40 MiB.
Extracted audio has a 25 MiB app cap; provider's documented 25 MB limit applies.
Provider quotas/retries never authorize paid upgrades. Disclose Groq audio and
Gemini transcript processing before private recordings.

Demuxer/protocol/external-reference controls and scrubbed subprocess environment
are implemented, **not process isolation**. A compromised same-UID decoder can
access worker files/processes/network. Do not weaken confinement or add daemon
access to imitate a sandbox. The
[unimplemented isolation plan](ClipForge-Decisions.md#media-execution-isolation-gate)
is a public-upload production gate.

## Validation and release gates

| Evidence | Scope |
|---|---|
| Current refactor, 2026-11-29 | 171 tests: isolated network-disabled PostgreSQL 16 migration/RLS/concurrency/lease/deletion cases and synthetic media |
| Current package compatibility | Built-wheel 18-module imports, app/dependency identity, settings loading, worker/demo CLI, exact OpenAPI and normalized function/class AST equality |
| Historical, not rerun | 88 packaged Linux tests and one-account live synthetic editing/export on pre-refactor artifacts; not verification of reorganized-source deployment |

No live user/provider work ran for the refactor. One existing Starlette/httpx
deprecation warning remains. A narrow pre-refactor deletion-safety source review
found no new high-confidence findings, not production clearance.

Previously supplied ACL metadata and owner predicates matched the reviewed
private-bucket/service-only-RPC baseline; broader authenticated cross-account
testing and terminal post-expiry cleanup remain unverified. Source tests do not
repair drifted permissions.

Release gates: new-source Docker/Linux/live verification, live lease recovery,
terminal cleanup, maximum-input capacity, retention/orphan policy, and real
decoder isolation. See [Decisions](ClipForge-Decisions.md) for deployment limits.
