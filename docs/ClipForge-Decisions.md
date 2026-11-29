# ClipForge - Technology and Deployment Decisions

[HLD](ClipForge-HLD.md) describes the product; [Backend LLD](Backend-LLD.md)
owns implementation guarantees and evidence. [README](../README.md) owns
setup/run/rollout commands. Cloud hosting is not provisioned.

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

FastAPI is the sole product API. No Next.js/SSR, NestJS, self-hosted Whisper
or Google Cloud Speech-to-Text layer is needed.

## Providers and privacy

Groq receives mono 16 kHz audio; Gemini receives stored transcript segments.
Provider output is independently validated against source IDs/timestamps.
Transcript text is untrusted data, not tool/edit authority; suggestions require
local acceptance and explicit Save. Invalid responses fail visibly.

The approved synthetic flow works with the selected model. Discovery alone
does not establish generation support; model changes require explicit
configuration, not silent fallbacks. Broader recording quality remains a gate.
Keys stay backend-only. Disclose audio/transcript processing and review provider
terms before private recordings; account quotas vary and bounded retries never
authorize paid upgrades.

## Persistence and reliability

Save creates an immutable original-referenced cut list, not another MP4.
A transaction checks expected latest and advances history atomically.
Historical-base saves create new versions; exports snapshot an exact saved
version/source, never follow future latest or render an export.

Postgres provides one globally active leased job, token-guarded publication
and bounded transient retries. Attempt-specific objects avoid stale overwrite.
Processing is **at least once**: interrupted/uncertain work can repeat provider
calls or leave orphan outputs. Redis/Celery is not required initially.
Idempotency protects logical results, not exactly-once execution.

## Deletion and retention

Owner-confirmed DELETE fences the project; queued/running media work blocks
it before fencing. Accepted projects leave active navigation, not cleanup
management/reload discovery. GET polls; DELETE explicitly retries failures.

The locally active reviewed **003** supersedes 002's delayed first cleanup and makes
the first storage purge eligible at the next free worker slot while retaining
metadata/receipt/fence. Finalization still waits for outstanding grants and
separated empty checks. Initial emptiness or metadata 404 is never erasure proof.

Reserve before signing, then recheck owner/uploading/no fence and finalize
validated actual expiry before returning a capability. Legacy possible grants
retain two hours plus five minutes from deletion request; that margin does not
prove every in-flight upload ended. Retained owner tombstones and best-effort
hourly reconciliation remove late arrivals after terminal observation.
Downloads/caches/provider retention/backups are not instantly revoked.

Receipt retention is currently indefinite. Growth, reconciliation lag,
persisted failures, backups and an erasure/retention policy require operational
review. No completion SLA is promised. Migration must preserve existing pending
deadlines/errors/backoff and failed retries. Drain all old signers, in-flight
requests and workers during separately approved cutover; SQL row-idle checks
alone are insufficient. [Rollout](../README.md#future-two-phase-rollout-runbook).

## Deployment choices

| Mode | Choice / limitation |
|---|---|
| Proposed production | Static Vite on eligible Vercel/Netlify hosting; managed Supabase; paid Docker Linux VPS API/worker |
| Selected demo | Render Free web service with supervised API + durable worker; trusted files/controlled signup only |

No purchase/provisioning is authorized by these choices. Roughly two shared
vCPUs and 2-4 GB RAM are **benchmarking hypotheses**, not proven minimums.
Compare region/disk/backups/IP/taxes and actual plan costs; stopped VPSs may
still bill. Use HTTPS, exact CORS/auth redirects, firewall, updates, private
runtime secrets, restart/resource limits and queue-age monitoring.

`python -m clipforge.demo` preserves separate responsibilities in one container:
API listens on `0.0.0.0:$PORT`; worker has no listener. Child failure stops both,
and Postgres leases recover interruptions. Normal entrypoints/CMD/Compose stay
unchanged. Render Free sleeps after 15 minutes without inbound traffic,
stopping jobs and cleanup; cold starts/restarts and ephemeral temp storage
preclude always-on worker or erasure guarantees. No keep-alive automation.

Advertised 512 MB/0.1 CPU, free hours/traffic/build/bandwidth and independent
provider quotas apply. Short offline fixtures support only small-demo sizing:
they do not prove every five-minute/40-MiB input fits, decimal-MB equivalence
or Render throughput. Measured cgroup peaks include harness overhead;
summed RSS double-counts shared pages. Commands and evidence are linked above.

## Guardrails and capacity

| Resource | Initial limit |
|---|---|
| Source | One immutable MP4, five minutes, H.264/AAC up to 1080p |
| Source/export | 40 MiB each (41,943,040 bytes); bounded decoded workload |
| Groq audio | 25 MiB app cap; respect documented 25 MB provider submission limit |
| Output | One source-aspect-ratio, source-order hard-cut MP4; full decode/duration/size verification |
| Capacity | 100 projects/owner; four queued/running jobs/owner; 100 globally |
| Execution | One active job globally; at most three attempts |

Supabase Free's documented 50 MB object maximum is not bypassed by chunking.
Unsupported codecs/frame-rate/rotation cases fail visibly. No silent original
deletion, free-tier upgrade or uptime guarantee. Public signups require
capacity, storage/egress, quotas and retention monitoring.

## Security and live verification

Verify identity and ownership even with privileged keys that bypass RLS.
Allocate storage paths server-side; never accept arbitrary media URLs.
Do not log credentials, bearer/signed tokens or transcript contents.
Missing settings/schema fail as setup errors, never fake demo success.

Live schema/private-bucket readiness and one-account synthetic success do not
prove effective RLS/storage/RPC/schema privileges or cross-account denial.
Current user-supplied ACL metadata and all three owner-policy predicates match
the reviewed baseline: private 40-MiB MP4 bucket, service-only mutating RPCs,
no storage client policies. Broader authenticated cross-account testing remains.
REST catalog access is unavailable: after relevant changes run the read-only
`supabase\migrations\verify_security_posture.sql` in SQL Editor and separately
review policy predicates, without user rows or credentials.

## Media execution isolation gate

Demuxer/protocol/external-reference restrictions, scrubbed environment, argument
arrays, deadlines and workload limits are implemented. They **do not isolate**
a compromised decoder from same-UID worker files/processes/network.
The `file,pipe` whitelist is not filesystem or network-syscall isolation.
Separate API/worker containers do not close this boundary.

Proposed boundary, **not implemented or platform-approved**:

- A trusted external launcher runs one ephemeral fixed-image media container
  per inspect/extract/render operation; no caller-supplied commands/images/paths.
- No network; separate PID/mount namespaces; non-root/read-only root,
  dropped capabilities, no-new-privileges/seccomp and bounded CPU/RAM/PIDs/time/temp.
  No secrets, parent/host process trees, application configuration or Docker socket.
- Mount only staged read-only input and dedicated output. The trusted launcher
  collects bounded regular outputs with atomic no-follow checks, not
  decoder-controlled paths/symlinks, then destroys the operation workspace.
- Restrict/authenticate launcher transport. Review shared-kernel risk; hostile
  multi-tenancy may need stronger VM/sandbox isolation.

Do not weaken current confinement or give the worker daemon access to simulate
this boundary. Render does not imply nested-container launch support.
Preserve operation-specific deadlines, not a blanket 30-second replacement.
Untrusted public uploads remain blocked on real isolation.

## Remaining release gates

Broader live cross-account denial; live lease recovery/terminal cleanup;
accessibility and approved-recording
quality/privacy; maximum-input resource/egress/quota/retention policy; authorized
HTTPS deployment; and decoder isolation. Offline/source evidence must not be
promoted to deployed or production success.

## References

[Vite](https://vite.dev/guide/static-deploy) |
[Groq speech](https://console.groq.com/docs/speech-to-text) |
[Groq limits](https://console.groq.com/settings/limits) |
[Gemini pricing/terms](https://ai.google.dev/gemini-api/docs/pricing) |
[Supabase object limits](https://supabase.com/docs/guides/storage/uploads/file-limits) |
[Vercel Hobby](https://vercel.com/docs/plans/hobby) |
[Netlify](https://docs.netlify.com/build/frameworks/overview/) |
[Render Free](https://render.com/docs/free) |
[Render compute](https://render.com/docs/compute-plans) |
[Render Docker](https://render.com/docs/docker).
