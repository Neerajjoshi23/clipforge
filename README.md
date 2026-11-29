# ClipForge

Private editing of one immutable MP4: transcript, AI-recommended removals,
local review/undo, **explicit Save**, version history, and one hard-cut export
from the original. No autosave, separate clips, captions, crop, transitions,
sharing, or publishing in V1.

**Stack:** React + TypeScript/Vite/shadcn, FastAPI, Supabase
Auth/Postgres/private Storage, a durable Python worker, Groq, Gemini and FFmpeg.

## Readiness

The approved synthetic upload -> Groq -> Gemini -> review -> Save ->
export/download flow is live-verified on one account, including original
preservation and reset/undo. This is not production or cross-account proof.

The user applied **003** and separately approved local activation of the exact
reviewed `4b121f86...` API/worker image. Schema/health/auth and owner-scoped receipt
checks pass; supplied effective ACL metadata and full owner-policy predicates
match the reviewed baseline. The three existing receipts are
`pending/waiting_for_expiry`: initial cleanup completed, not final erasure.
Decoder isolation and broader cross-account verification remain gates.
Do not reuse historical queue/receipt counts for a future cutover.

Current source: **171 backend tests and 88 packaged Linux
API/worker/storage/lifecycle tests pass**. Frozen image/migration fingerprints,
benchmark evidence and verification gaps are in
[Backend LLD](docs/Backend-LLD.md#validation-and-release-gates).

## Local setup (Windows PowerShell)

Prerequisites: Python 3.12, [uv](https://docs.astral.sh/uv/), Node.js/npm,
and a dedicated ClipForge Supabase project. Run from the project root:

```powershell
uv sync --directory backend
```

On another machine, copy `backend\.env.example` to `backend\.env` and fill
the values below. Settings load this file regardless of invocation directory.
Never copy backend secrets into frontend files, images or logs.

| Backend setting | Purpose / default |
|---|---|
| `SUPABASE_URL` | Dedicated project's HTTPS URL |
| `SUPABASE_PUBLISHABLE_KEY` | Public auth configuration |
| `SUPABASE_SECRET_KEY` | Backend-only privileged REST/storage key; modern `sb_secret_...` supported |
| `GROQ_KEY`, `GEMINI_API_KEY` | Backend-only provider credentials |
| `GEMINI_MODEL` | Explicit model; `gemini-3.1-flash-lite` |
| `STORAGE_BUCKET` | `clipforge-media`; must match migration |
| `FRONTEND_ORIGIN` | Exact allowed origin; `http://localhost:5173` locally |
| `WORKER_POLL_SECONDS` | `2` |
| `JOB_LEASE_SECONDS` | `120` |
| `PORT` | Combined demo process environment only; default `10000`, ASCII decimal `1..65535` |

### Database and auth

For a **fresh dedicated project**, manually review/apply migrations **001 -> 002
-> 003** in SQL Editor. Existing ClipForge has already-applied 001/002/003:
**do not alter or replay them**. Future cutovers require the maintenance
procedure below. Never target SoundBlend or another application's data.
Startup/setup scripts do not apply SQL; missing configuration/schema yields
`setup_required`, not simulated success. New source requires the service-only
`clipforge_deletion_v2_schema` RPC from 003.

Review `supabase\migrations\verify_security_posture.sql` in SQL Editor and
separately inspect policy predicates. REST does not expose the required
catalog metadata. Private-bucket/schema readiness and source tests do not
prove effective live table/RPC/schema/storage permissions. The current supplied
metadata/full predicates were reviewed; repeat this metadata-only audit after
relevant changes, without credentials or user rows.

In Supabase Authentication URL Configuration, set the site URL and exact
redirects used by the frontend (`http://localhost:5173` and
`http://127.0.0.1:5173` locally). Configure login/email confirmation as needed.
Use exact HTTPS redirects/CORS origins in deployment, never wildcard CORS.

Only public configuration belongs in `frontend\.env.local`:

```dotenv
VITE_SUPABASE_URL=https://your-project.supabase.co
VITE_SUPABASE_PUBLISHABLE_KEY=your-public-publishable-key
VITE_API_URL=http://127.0.0.1:8000
```

With private settings already filled, generate public frontend values without
displaying credentials:

```powershell
& .\backend\.venv\Scripts\python.exe .\scripts\configure_local.py
```

### Run and check

The existing Compose project is `clipforge-local`; its API is loopback-only
at `http://127.0.0.1:8000`. Inspect it before starting another listener:

```powershell
docker compose -p clipforge-local ps
```

To stop that stack intentionally, not unrelated services:

```powershell
docker compose -p clipforge-local down
```

For a non-Docker alternative, resolve the migration gate and occupied port
before running these in separate terminals:

```powershell
.\scripts\run_backend.ps1 api
```

```powershell
.\scripts\run_backend.ps1 worker
```

```powershell
Set-Location .\frontend
npm install
npm run dev
```

Direct backend equivalents, from `backend`:

```powershell
.\.venv\Scripts\python.exe -m uvicorn clipforge.api:app --host 127.0.0.1 --port 8000
.\.venv\Scripts\python.exe -m clipforge.worker
```

From the root:

```powershell
Invoke-RestMethod http://127.0.0.1:8000/health
.\scripts\run_backend.ps1 test
.\backend\.venv\Scripts\python.exe -m pytest .\backend\tests -q --basetemp .\backend\.runtime\pytest-final
```

The worker is durable and separate from HTTP requests. Product APIs require
a Supabase bearer session and ownership; Save/job commands require
`Idempotency-Key`. Same-key retries replay the result; an intentional retry
after terminal transcription failure uses a **new key** on `upload-complete`,
not a re-upload. Errors use `{"detail":{"code":"...","message":"..."}}`.
Exact routes/DTOs: [API contract](docs/API-CONTRACT.md).

## Project deletion follow-up

Confirmed DELETE fences the project and returns `202 pending`; queued/running
media work instead returns `409 project_busy` before fencing. Hide fenced
projects from active navigation/count, but retain cleanup/retry management.
`GET /projects` keeps deleting metadata until final removal; owner receipt
GET survives metadata 404. Poll GET, not DELETE. DELETE is owner/project
idempotent without a body/key and explicitly retries failed cleanup.

**003:** the next free worker performs an immediate first storage purge,
ahead of queued media but never alongside running media. It retains metadata,
the fence and receipt. `purge_after` is earliest **safe final verification**,
not first cleanup or a completion SLA: legacy possible grants retain a
two-hour-plus-five-minute quarantine from deletion request; tracked grants
cover validated actual expiry plus margin. Final sweeping and separated
empty observations must pass before `deleted`.

Optional nullable phases are `queued`, `initial_cleanup`,
`waiting_for_expiry`, `final_cleanup`, `complete`. Missing/null is old-API
compatible and proves no early purge. Only validated `200 deleted`, never
phase alone or metadata 404, permits terminal cache eviction/erasure success.
Failures retain the fence and actionable receipt. Retained tombstones and
reconciliation handle late uploads; cached/downloaded copies and external
backups are not instantaneously erased.

### Future two-phase rollout runbook

The reviewed image is `clipforge-backend:immediate-deletion-candidate`;
fingerprints and completed narrow source review are in
[Backend LLD](docs/Backend-LLD.md#validation-and-release-gates).
Local activation is complete with separate approval. 003 was applied before
old-service shutdown was verified; initial cleanup ran in that gap. Old services
were subsequently stopped gracefully and the exact new image activated.
This sequencing deviation does not relax the future drain-first procedure.

1. Inventory jobs and pending/failed receipts with fresh count-only checks.
   **Pending receipts need not be zero**; never cancel/delete them to manufacture
   an idle count.
2. In an approved maintenance window, drain/terminate **all** old API signers,
   replicas and in-flight requests, and quiesce workers after active attempts
   finish. SQL's running-row preflight does not prove process quiescence.
3. Manually apply only missing reviewed migrations; **skip already-applied 003**
   on this project. Its DDL deletes no assets/metadata: receipt IDs,
   deadlines/errors and tombstones survive; clean pending becomes eligible now,
   transient retry backoff is preserved, failed receipts remain explicit-retry.
4. Only with separate approval, activate the exact reviewed API/worker image.
   Recheck health, auth, owner-scoped receipt access and worker progress without
   issuing a validation DELETE/upload/provider job. Recheck effective ACLs
   after relevant changes; real decoder isolation remains a separate gate.

For the owned stack, approved process shutdown commands are
`docker compose -p clipforge-local stop --timeout 60 api` and
`docker compose -p clipforge-local stop --timeout 60 worker`; these do not
prove other replicas drained. Build before maintenance where possible.
Do not recreate running services merely to follow this guide.

## Media limits and samples

One source per project; five minutes, H.264/AAC up to 1080p, bounded decoded
workload. Source/export cap: **40 MiB (41,943,040 bytes)** each. Extracted mono
16 kHz audio has a 25 MiB application cap; respect Groq's documented 25 MB
submission limit and account quotas. Exports retain source aspect/order and
must pass full decode, duration and actual-byte verification. No paid upgrade
or original overwrite is implicit.

Capacity starts at 100 projects/owner, four queued/running jobs/owner,
100 globally, one active job globally and three attempts. Windows falls back
to imageio-ffmpeg; Linux Docker supplies FFmpeg/FFprobe. Detailed safeguards:
[Backend LLD](docs/Backend-LLD.md#timeline-and-export).

Manual samples (excluded from Docker context):

| File | Content / permission |
|---|---|
| `samples\clipforge-example.mp4` | Approved synthetic speech, not private recordings |
| `samples\sintel-trailer-1080p.mp4` | Unmodified audible trailer, 14,621,544 bytes, 52.21 s, 1080p H.264/AAC; local checks only |

Sintel attribution: copyright Blender Foundation / www.sintel.org,
[CC BY 3.0](https://durian.blender.org/sharing/);
[original download](https://download.blender.org/durian/trailer/sintel_trailer-1080p.mp4).
Having a sample does not authorize upload/provider work.

## Deployment, not provisioned

Proposed production: static Vite hosting on eligible Vercel/Netlify plans,
managed Supabase, and an explicitly approved paid Docker Linux VPS for
API/worker. No Git push, purchase or cloud provisioning is implicit.

Future Compose commands, **only after approved review/migration/cutover**:

```powershell
docker compose -p clipforge-local build
docker compose -p clipforge-local up -d
docker compose -p clipforge-local logs --tail 50 api worker
```

`backend\.env` is injected at runtime and excluded from images. Configure HTTPS
reverse proxy/firewall separately; API host binding is loopback. Non-root,
read-only root, dropped capabilities and resource limits are a baseline, not
decoder isolation. Monitor worker health/queue age, quotas, storage/egress,
retention and backups; container liveness is insufficient.

### Render Free: opt-in trusted-file demo

Future manual configuration: **Web Service / Docker / Free**, root build
context `.`, Root Directory unset, Dockerfile Path `Dockerfile`,
Docker Command `python -m clipforge.demo`, Health Check Path `/health`.
Render needs an authorized connected repository or registry image; this folder
is not a Git repository. No Free background-worker service, Redis or
keep-alive scheduler is added. Separate entrypoints/default CMD/Compose remain
unchanged.

Root-context build (does not activate services):

```powershell
docker build -f .\Dockerfile -t clipforge-backend:render-demo .
```

Supply the backend settings above through runtime environment settings, not
build arguments or frontend files. Use Render's `PORT`: API binds `0.0.0.0`;
the durable worker has no listener. Set public `VITE_API_URL`, exact HTTPS
CORS and Supabase redirects. Startup never applies or bypasses SQL/auth gates.
Locally, `.\scripts\run_backend.ps1 demo` selects the same supervisor and binds
all interfaces; do not run it alongside the occupied local API unnecessarily.

Either child's unexpected exit, including code zero, fails the supervisor and
cleans both process trees. Interrupted jobs recover through expiring Postgres
leases/bounded retries; provider calls can repeat and uncertain publication
can leave orphan attempt objects.

[Render Free](https://render.com/docs/free) sleeps after 15 minutes without
inbound traffic; **the worker and cleanup stop too**. Wake-up/about-a-minute
cold starts are not an SLA. Temp files disappear; durable assets/jobs/receipts
remain in Supabase. [Advertised resources](https://render.com/docs/compute-plans)
are 512 MB / 0.1 CPU; free hours/traffic/build/bandwidth and provider quotas apply.
The local 1536 MiB worker limit proves no Free fit.

Two short offline synthetic exports under **512 MiB**/no swap and 0.1 CPU
peaked at 189.87/422.61 MiB. These are not advertised decimal-512-MB equivalence,
maximum-input fit or Render throughput guarantees; long inputs can exceed
unchanged memory/deadlines. Fixtures/harness overhead is included; summed RSS
double-counts shared pages. Full measured-image details are in the LLD.

Reproduce the small fixture-only benchmark from the root without real keys:

```powershell
$source = Join-Path (Get-Location).Path 'samples\clipforge-example.mp4'
docker run --rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges --memory 512m --memory-swap 512m --cpus 0.1 --tmpfs '/tmp:rw,nosuid,size=128m,uid=10001,gid=10001,mode=1770' --mount "type=bind,source=$source,target=/bench/input.mp4,readonly" --entrypoint python clipforge-backend:render-demo /app/backend/tests/demo_memory_benchmark.py /bench/input.mp4
```

This is controlled-signup/trusted-file demonstration only. Render restrictions
must not be assumed identical to local Compose confinement.

## Remaining release gates

Broader live cross-account denial checks; live lease recovery
and terminal deletion; broader accessibility/provider quality/privacy review;
maximum-input sizing, quotas/retention/orphan cleanup; authorized HTTPS
deployment; and credential-free, network-isolated decoding before untrusted
public uploads. Existing protocol/environment hardening does **not** isolate
same-UID files/processes/network. See the
[isolation proposal](docs/ClipForge-Decisions.md#media-execution-isolation-gate).

Design: [HLD](docs/ClipForge-HLD.md) |
[Decisions](docs/ClipForge-Decisions.md) |
[Backend LLD](docs/Backend-LLD.md) |
[API contract](docs/API-CONTRACT.md).
