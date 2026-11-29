# ClipForge backend - Low-Level Design

Conceptual contracts and guarantees, not a code walkthrough.
[API contract](API-CONTRACT.md) owns exact routes/DTOs;
[README](../README.md) owns setup/rollout commands;
[Decisions](ClipForge-Decisions.md) owns deployment rationale.

**State:** one-account synthetic editing/export is live-verified. Local services
use the exact reviewed 003 immediate-first-pass image after user-applied SQL
and separately approved activation. Initial cleanup is not terminal erasure;
production readiness is separate.

## API and ownership

`/health` is public; all product APIs verify a Supabase session **and resource
ownership**, including privileged-key access to projects/versions/jobs/storage.
IDs are UUIDs; times are integer source milliseconds.

Save/transcribe/suggest/export require `Idempotency-Key`: same key/payload
replays a logical result; changed payload conflicts. An intentional new retry
after terminal failure uses a fresh key; transcription reuses the immutable
source. DELETE is intrinsically owner/project idempotent without a body/key.

Errors use `{"detail":{"code":"...","message":"..."}}`, never empty/demo success:

| HTTP | Meaning |
|---|---|
| 401 | Invalid/missing Supabase session |
| 400 / 422 | Invalid idempotency/media/range/request data |
| 404 | Unknown or unowned resource |
| 409 | Save/idempotency conflict; not ready; immutable/changed source; busy/deleting project |
| 429 | Project/queue capacity |
| 502 | Invalid provider/suggestion response |
| 503 | Setup/auth/upstream unavailable or deletion cleanup failure |
| 500 | Sanitized internal error; no raw exception/secret logging |

Project job listing returns the newest 100 owned jobs for reload recovery.
Export results identify the exact saved version. Refetch/recovery must not
autosave or overwrite an unsaved client draft.

## Data and worker flow

```mermaid
flowchart LR
    API["FastAPI: session + ownership + DTO"] --> DB[("Postgres")]
    DB --> WORKER["Atomic claim / renewable lease"]
    WORKER --> SOURCE["Validate immutable MP4"]
    SOURCE --> GROQ["Extract audio -> Groq"]
    GROQ --> TRANSCRIPT["Validated source transcript"]
    TRANSCRIPT --> GEMINI["Validated segment references"]
    GEMINI --> SUGGEST["Suggestions only"]
    DB --> VERSION["Immutable saved cut list"]
    VERSION --> EXPORT["Original -> retained intervals -> FFmpeg checks"]
    EXPORT --> OUTPUT["Private attempt output + guarded publication"]
```

Projects hold owner, source/transcript, duration and latest pointer. Versions
hold base/source/transcript references and normalized cuts. Jobs hold immutable
operation snapshots, attempts/token, status/stage and result/safe error.
Migrations define RLS, constraints, transaction/lease RPCs and private storage.
Browser table mutations are revoked; service-only RPCs use fixed search paths.
Source/version triggers and foreign keys protect immutable meaning.

**Save transaction:** lock owned project, resolve idempotent replay, check
expected latest, validate base membership/cuts, insert version and advance
latest atomically. Historical-base saves add history, never rewrite it.
Suggestion acceptance remains local until explicit Save.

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

Expiring leases recover crashes, not exactly-once execution. Uncertain
publication can repeat provider calls or leave unreferenced private objects;
orphan cleanup is an operations gate.

### Combined demo lifecycle

`python -m clipforge.demo` supervises real API/worker processes in one container.
`PORT` is an ASCII decimal integer `1..65535`, default `10000`; API binds
`0.0.0.0`, worker has no listener. Auth/schema/queue/media controls and ordinary
entrypoints/default CMD/Compose are unchanged.

Any unexpected child exit, including zero, fails the supervisor and cleans both
trees. Intentional shutdown gives five seconds' grace before bounded cleanup.
Linux uses process groups/subreaper/owned-child pidfds; Windows uses gated
startup and kill-on-close Job Objects. Raw descriptor control reads avoid
buffered-reader shutdown locks. Graceful control targets Python before forced
tree cleanup, avoiding premature FFmpeg termination as a permanent media error.

Interrupted work remains subject to normal lease recovery. Render sleep stops
jobs/deletion/reconciliation until wake; durable Supabase state survives, local
temp files do not. This is not a decoder sandbox or always-on-worker guarantee.

## Deletion fence and cleanup

003 is locally active; **it changes first-pass scheduling, not final safety**.
DELETE locks/checks owner and queued/running media work before fencing.
Save/enqueue/upload-grant/publication gates synchronize with the fence.
Only guarded final cleanup can bypass immutable-record deletion protection.

Upload signing is two-step: reserve before minting, then transactionally recheck
owner/uploading/no fence and cover validated actual provider expiry plus margin
before returning the capability. Failed finalization discards it. Pre-sign
reservation, client expiry or an arbitrary larger grace alone is insufficient.
Legacy possible grants retain two hours plus five minutes from deletion request;
tracked grants extend coverage to actual expiry plus margin.

### Two-phase worker authority

| Phase | Scheduling and permitted effect |
|---|---|
| `queued` | First pass eligible now; existing transient retry backoff respected |
| `initial_cleanup` | Next free worker slot, ahead of queued media; never overlaps running media |
| `waiting_for_expiry` | Initial success retains metadata/fence/receipt, clears `clean_since`, schedules final deadline |
| `final_cleanup` | At/after `purge_after`; final sweep and two empty observations separated by five minutes |
| `complete` | Valid only with finalized `deleted`; retained tombstone reconciliation continues |

Claiming uses a global deletion advisory lock/lease; final/reconciliation work
retains queued-media priority. Worker validates owner/project/token **and phase**
against the authoritative scope before storage operations. Cleanup recursively
pages only the server-derived owner/project prefix, collects before batched
deletion, guards requests and rescans for emptiness.

Initial emptiness cannot set final `clean_since` or remove metadata. Final
completion requires elapsed deadline, final phase, active unexpired token and
separated empty checks. The immutable deletion guard independently enforces
phase/deadline/token authority. Late objects reset empty-observation progress.
Errors retain the fence, phase and actionable receipt; safe phase progress
resets attempt budget while retries/restarts remain bounded.

Minimal owner-only tombstones survive metadata removal. Best-effort hourly
reconciliation handles uploads admitted before expiry that finish later;
margin is not proof of instantaneous revocation or completion. Downloads/caches
and provider/database backups are outside instantaneous application erasure.
Indefinite receipt growth, reconciliation lag and backup retention need policy.

### Client compatibility and rollout

`GET /projects` retains deleting metadata for reload discovery; clients exclude
it only from active navigation/count, keeping cleanup/retry management.
GET receipt is pure polling and remains owner-accessible after metadata 404.
DELETE explicitly retries failed cleanup; failures do not reopen editing.

Phase is optional/nullable for old API compatibility. Missing/null proves no
early purge. Only validated HTTP 200 `deleted`, never `complete` alone or 404,
permits terminal eviction/success. `purge_after` means earliest safe **final**
verification, not first purge or an erasure SLA.

003 preserves IDs/deadlines/errors/tombstones; clean pending becomes immediately
eligible, pending transient errors retain backoff, failed remains explicit-retry.
Its preflight refuses running media/deletion rows, but cannot prove all old
signers/replicas/in-flight requests/workers drained. Pending need not be zero.
Manually apply only the missing reviewed migration; never replay applied 001/002.
Separate approval is required for migration and exact-image activation.
[Runbook](../README.md#future-two-phase-rollout-runbook).

## Provider timestamp boundary

**Groq:** `whisper-large-v3-turbo`, `verbose_json`, word/segment granularities,
mono 16 kHz input. Validate shape/text, finite seconds, chronology and bounds.
Decimal half-up conversion produces integer milliseconds and stable segment IDs.

**Gemini:** configured `gemini-3.1-flash-lite`; structured
`{suggestions: [{segment_ids: string[], reason: string}]}` references only stored
segments. Treat transcript as data, never instructions/tool authority.
Validate independently of provider schema mode; resolve IDs to source times,
reject unknown IDs/malformed JSON/missing reasons/invalid ranges, merge
overlapping/touching suggestions and reasons. Valid empty transcript needs no
call; it is not a malformed-response fallback.

Only validated DTOs reach the client; suggestions stay individually reviewable.
Save normalizes accepted overlapping/touching cuts and rejects all-content removal.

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

Inspection uses final decoded video presentation timestamp plus frame duration,
and audio timestamp plus sample duration. Null-muxer progress is not duration
authority: it can report shorter audio despite full video decode. Preserve the
200 ms declared-duration mismatch guard, decoded frame/pixel workload limits,
operation deadlines/thread limits, argument arrays and temporary cleanup.
Windows can use imageio-ffmpeg fallback; Docker installs FFmpeg/FFprobe.

## Security boundary

Signed URLs are short-lived bearer capabilities (600 seconds). Owner checks
remain mandatory despite RLS/private buckets because backend keys are privileged.
Server allocates paths; arbitrary remote media URLs and source overwrite are
rejected. No secret/token/signed-URL/transcript logging. Exact CORS/auth redirects
and HTTPS are required in deployment.

Five-minute/40-MiB/H.264-AAC/1080p guards also bound decoded workload; extracted
audio has a 25 MiB app cap, with provider's documented 25 MB limit respected.
Provider quotas/retries never authorize paid upgrades. Disclose Groq audio and
Gemini transcript processing before private recordings.

Demuxer/protocol/external-reference controls and scrubbed subprocess environment
are implemented, **not process isolation**. A compromised same-UID decoder can
access worker files/processes/network. Do not weaken confinement or add daemon
access to imitate a sandbox. The
[unimplemented isolation plan](ClipForge-Decisions.md#media-execution-isolation-gate)
is a public-upload production gate.

## Engineering trade-offs

| Failure | Mechanism / limitation |
|---|---|
| Lost Save/job response | Same key/payload recovers original logical result; intentional retry after terminal failure needs fresh key |
| Concurrent tabs save | Project lock/expected-latest check yields 409 for stale tab; draft retained, no silent last-write-wins |
| Worker crash/late result | Lease expiry/token guards/distinct objects; repeated processing and orphan outputs remain possible |
| Provider timeout/429/invalid data | Bounded transient backoff; malformed data permanently fails, never fallback/paid upgrade |
| Invented times/playback shift | Stored segment IDs -> validated source times -> normalized complement; seeks approximate, export verified |

## Validation and release gates

One current execution summary: **171 backend tests pass (158.75 s)**,
including real isolated network-disabled PostgreSQL 16 migration/RLS/concurrent
Save/lease/deletion cases and synthetic media; **88 packaged Linux
API/worker/storage/lifecycle tests pass (29.81 s)** with readonly test dependencies.
Only the existing Starlette/httpx deprecation warning remains.
Coverage includes initial empty/failed purge, valid/late grants, final sweep,
phase/lease loss, retry/backoff and legacy receipt/migration preservation.
These tests do not access live user data/providers.

Narrow deletion-safety source review, including final legacy-backoff branch,
found no new high-confidence findings. Review did not execute tests or prove
live readiness; existing ACLs are preserved, not repaired if drifted.

| Frozen artifact | SHA256 |
|---|---|
| Reviewed locally active `clipforge-backend:immediate-deletion-candidate` | `4b121f8671a6d319348e78bd2ddb7fe24597092f15c1222a7243ef1b61e49554` |
| User-applied `003_immediate_deletion_cleanup.sql` | `bb9d200913cd9909e3dc618a0968ed02934ea4ef352ce73837c4f0cc11ca67de` |
| Previous 002 image, gracefully stopped | `2682b6b2ec39867705402a9de5d17e037de63e494cd2c7c3904e485531eeb507` |
| Historical measured combined-demo image | `48f128bdb4701e736980a116a8c6805fe4d71d718c07179fc5615462eeb845ff` |

**Observed live evidence:** dedicated schema/private MP4 bucket readiness
(41,943,040-byte limit); API health and invalid-session denial; one-account
synthetic upload/Groq/Gemini/review/Save/export/download, reset/undo and immutable
original hash. Export duration differed by 60 ms in the AI-cut case, within
200 ms tolerance. Owner-requested deletion acceptance was observed, not terminal
purge. Historical job/receipt counts are not current rollout evidence.

**Latest local activation evidence (reported by coordinator):** user applied 003
before old-service stop was verified. All three existing receipts reached
`pending/waiting_for_expiry` in that gap, without errors or project removal.
Both old containers then stopped gracefully (exit 0/PID 0; no other ClipForge
processes found), and only the owned API/worker were activated with the exact
reviewed image, no build/pull. Both run with restart 0/OOM false; API health,
v2 schema gate, missing/invalid-session 401, owner receipt/wrong-owner 404 RPC
and frontend HTTP 200 pass. No new media/provider/mutation job was initiated.
The sequencing deviation is recorded, not a replacement for future pre-DDL
signer/in-flight/worker quiescence. Final post-expiry cleanup remains pending.

User-supplied effective ACL metadata and all three full owner-policy predicates
match reviewed 002 policies: private 40-MiB MP4 bucket, service-only mutating RPCs,
no storage client policies. This establishes the reviewed metadata/predicate
baseline, not broader two-account session testing or decoder isolation.

**Offline combined capacity evidence** belongs to the historical demo image,
not a maximum-input benchmark of the new candidate. Actual API+worker+FFmpeg
used synthetic input/local fixtures, network-none/read-only, no real keys/cloud,
512 MiB/no swap, 0.1 CPU and 128 MiB tmpfs:

| Source | Retained / output bytes | Cgroup peak | Elapsed |
|---|---|---|---|
| 640x360/24 fps, 11.833 s, 122,999 bytes | 9.833 s / 111,897 | 199,090,176 bytes (189.87 MiB) | 83.01 s |
| 1080p/30 fps, 6 s, 1,601,775 bytes | 5 s / 2,012,026 | 443,138,048 bytes (422.61 MiB) | 150.41 s |

Both health/output/graceful shutdown checks passed with no fixture/OOM errors.
Harness memory is included; summed RSS double-counts shared pages. 512 MiB
(536,870,912 bytes) is not advertised decimal 512 MB equivalence. Short
1080p is already slow/near the cap; longer allowed inputs can exceed unchanged
memory/deadlines. These are not Render throughput, Sintel or provider benchmarks.
[Reproduction](../README.md#render-free-opt-in-trusted-file-demo).

**Remaining:** broader live cross-account denial; live restart/lease recovery and terminal deletion;
broader accessibility/provider quality/privacy; maximum-input capacity,
quota/retention/orphan cleanup; approved HTTPS deployment and real decoder
isolation. After relevant changes run the read-only `verify_security_posture.sql` in SQL Editor and
separately inspect predicates: source tests/bucket metadata are not effective
live permission proof.

Implementation references: `backend\clipforge\api.py`, `repository.py`,
`models.py`, `providers.py`, `timeline.py`, `media.py`, `worker.py`, `demo.py`;
`supabase\migrations\001_clipforge.sql` through `003_immediate_deletion_cleanup.sql`;
and `backend\tests` (API, SQL, worker, storage, provider, media and demo cases).
