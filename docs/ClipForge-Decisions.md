# ClipForge - Technology and Deployment Decisions

Why these technologies, deployment limits, and remaining release gates.
[HLD](ClipForge-HLD.md) owns architecture, [Backend LLD](Backend-LLD.md)
owns implementation guarantees, and [README](../README.md) owns setup.

## Stack choices

| Area | Choice | Rationale |
|---|---|---|
| Frontend | React + TypeScript/Vite/shadcn | Static browser editor; no duplicate API/SSR layer |
| Server/local state | TanStack Query / React reducer | Durable fetch/polling separated from unsaved draft/undo |
| Product API | FastAPI + Pydantic | Python media ecosystem and validated DTOs |
| Identity | Supabase Auth | Managed sessions, verified on product requests |
| Metadata/queue | Supabase Postgres | Transactional versions, leases and publication fences |
| Media storage | Private Supabase Storage | Owner-authorized signed source/export access |
| Transcript | Groq `whisper-large-v3-turbo` | Hosted word/segment timestamps, no model/GPU hosting |
| Suggestions | Explicit `gemini-3.1-flash-lite` | Validated source-segment references and reasons |
| Processing | Separate Python + FFprobe/FFmpeg worker | Bounded inspection, extraction and hard-cut rendering |

FastAPI is the sole product API; no duplicate SSR/API or hosted-model layer.

## Providers and privacy

Groq receives mono 16 kHz audio; Gemini receives stored transcript segments.
Validate results independently against source IDs/timestamps. Transcript text
is data, not tool authority; suggestions require acceptance and explicit Save.
Invalid responses fail visibly; model changes require explicit configuration.
Keep keys backend-only, disclose provider processing before private recordings,
and respect account quotas/terms. Retries do not authorize paid upgrades.

## Persistence and reliability

Versions are metadata cut lists, not duplicate MP4s. Transactional expected-latest
checks protect history; export snapshots one exact saved version/source.
Postgres provides leases, one globally active job, and guarded publication without
Redis/Celery. Processing is **at least once**: retries may repeat provider calls
or leave orphan outputs. Idempotency protects logical results, not execution count.

## Deletion and retention

Deleting a project fences writes and removes it from active navigation, while
keeping cleanup/retry access. Migration 003 purges current files at the next free
worker slot but retains metadata until grant expiry and separated empty checks.
Issued upload tokens cannot be individually revoked; late arrivals require
post-expiry sweeps and owner-tombstone reconciliation.

Receipts are retained indefinitely; backups, provider retention, downloads and
caches are outside instantaneous erasure. No completion SLA is promised.
Receipt growth, persisted failures and reconciliation lag need an operational
policy. Protocol and drain-first [migration cutover](Backend-LLD.md#migration-cutover)
are defined in Backend LLD; never replay applied migrations.

## Deployment choices

| Mode | Choice / limitation |
|---|---|
| Deployed demo | Vercel frontend; Render Free supervised API + worker; managed Supabase |
| Production direction | Separate always-on Linux API/worker hosting after capacity and isolation review; not provisioned |

Use trusted demo files, HTTPS, exact CORS/auth redirects, private runtime secrets,
resource/restart limits, and queue monitoring. No purchase or keep-alive automation
is authorized by this design.

`python -m clipforge.demo` supervises API/worker together. Render Free sleeps
after 15 minutes without inbound traffic, pausing jobs/cleanup; durable Postgres
state survives, local temp files do not. Free hosting is not an always-on worker.

Historical isolated API/worker/FFmpeg fixtures peaked near 190 MiB for 12-second
360p input and 423 MiB for 6-second 1080p input under a 512 MiB limit.
These are short offline fixtures, not Render/provider throughput or maximum-input
benchmarks. Allowed five-minute/40-MiB inputs may still exceed memory/deadlines;
platform limits and provider quotas apply independently.

## Guardrails and capacity

| Resource | Initial limit |
|---|---|
| Source | One immutable MP4, five minutes, H.264/AAC up to 1080p |
| Source/export | 40 MiB each (41,943,040 bytes); bounded decoded workload |
| Groq audio | 25 MiB app cap; respect documented 25 MB provider submission limit |
| Output | One source-aspect-ratio, source-order hard-cut MP4; full decode/duration/size verification |
| Capacity | 100 projects/owner; four queued/running jobs/owner; 100 globally |
| Execution | One active job globally; at most three attempts |

Unsupported media fails visibly. Public signups require capacity, storage/egress,
quota and retention monitoring; no silent original deletion, paid upgrade or
uptime guarantee.

## Security and live verification

Verify owner identity despite privileged backend keys; allocate storage paths
server-side and reject arbitrary media URLs. Never log secrets, bearer/signed
tokens or transcripts. Missing configuration/schema fails visibly.

Earlier ACL metadata and full predicates matched private storage/service-only
mutation rules, not broader cross-account testing. After relevant changes,
review read-only `verify_security_posture.sql` results and policy predicates;
one-account success and source tests are not effective live permission proof.

## Media execution isolation gate

Protocol restrictions, scrubbed environment, argument arrays and resource limits
are implemented, **not process isolation**. A compromised same-UID decoder can
access worker files/processes/network; separate API/worker containers do not fix it.

Proposed boundary, **not implemented or platform-approved**:

- A trusted launcher runs one ephemeral fixed-image container per media operation;
  no caller-supplied commands/images/paths.
- No network; separate PID/mount namespaces; non-root/read-only root,
  dropped capabilities, no-new-privileges/seccomp and bounded CPU/RAM/PIDs/time/temp.
  No secrets, parent/host process trees, application configuration or Docker socket.
- Mount only staged read-only input and dedicated output. The trusted launcher
  collects bounded regular outputs with atomic no-follow checks, not
  decoder-controlled paths/symlinks, then destroys the operation workspace.
- Authenticate launcher transport; hostile multi-tenancy may need VM isolation.

Do not give the worker Docker-daemon access or weaken confinement to imitate a
sandbox. Render does not imply nested-container support. Preserve operation
deadlines; untrusted public uploads remain a release gate.

## Remaining release gates

New-source Docker/Linux/live verification, cross-account denial, restart/lease
recovery, terminal cleanup, accessibility, provider quality/privacy, maximum-input
capacity, retention/orphan policy, and decoder isolation. Historical/source
evidence must not be promoted to current deployed or production success.

## References

[Groq speech](https://console.groq.com/docs/speech-to-text) |
[Gemini terms](https://ai.google.dev/gemini-api/docs/pricing) |
[Supabase object limits](https://supabase.com/docs/guides/storage/uploads/file-limits) |
[Vercel Hobby](https://vercel.com/docs/plans/hobby) |
[Render Free](https://render.com/docs/free).
