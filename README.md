# ClipForge

Private, AI-assisted video editing: review a transcript, choose what to remove,
preview your edits, save a version, and export an MP4. The original stays untouched.

**[Live demo](https://clipforge-beige-omega.vercel.app)** | **MP4: at most 5 minutes / 40 MiB**

## Features

- Timestamped transcription with Groq and cut recommendations from Gemini.
- Manual/AI cuts, original/edited preview, undo/redo, and reset.
- Explicit Save, immutable version history, and conflict protection; no autosave.
- Background transcription, suggestions, and export.
- Private projects and immediate file cleanup with post-expiry verification.

**Stack:** React, TypeScript, Vite, Tailwind/shadcn; FastAPI, FFmpeg; Supabase
Auth/Postgres/Storage; Groq and Gemini.

## Local setup

Requires Python 3.12, [uv](https://docs.astral.sh/uv/), Node.js 20.19 or 22.12+,
and a dedicated Supabase project. Docker supplies FFmpeg; Windows also has a
packaged FFmpeg fallback.

For a **new** Supabase project, apply migrations **001 -> 002 -> 003**.
**Do not replay migrations already applied to an existing project.**

Create missing `backend\.env` and `frontend\.env.local` files from their
[backend](backend/.env.example) and [frontend](frontend/.env.example) examples.
Keep private keys backend-only. Set `FRONTEND_ORIGIN` and Supabase Auth redirect
URLs to match the frontend; locally use `http://localhost:5173`.

From the repository root:

```powershell
uv sync --directory backend
npm --prefix frontend ci
```

Run these in **three separate terminals**, from the root:

```powershell
uv run --project backend uvicorn clipforge.api:app --host 127.0.0.1 --port 8000
uv run --project backend python -m clipforge.worker
npm --prefix frontend run dev
```

Set local `VITE_API_URL=http://127.0.0.1:8000`. Stop the local worker when checking
cloud deployment, otherwise it may claim jobs from the shared database.

## Deployment

| Service | Configuration |
|---|---|
| Frontend | Vercel: root `frontend`, build `npm run build`, output `dist` |
| API + worker | Render Docker: root Dockerfile, command `python -m clipforge.demo`, health `/health` |
| Data and auth | Existing Supabase project with private `clipforge-media` bucket |

Set backend secrets in Render, public `VITE_*` settings in Vercel, and exact
HTTPS frontend origins/redirects in Render and Supabase. Redeploy the frontend
after changing its environment variables.

**Demo limits:** Render Free sleeps after 15 minutes without inbound traffic;
the API, worker, and cleanup pause until it wakes. Cold starts and slow exports
are expected; maximum-size inputs are not guaranteed to fit. Use trusted files
while decoder isolation and broader cross-account verification remain pending.

## Code and verification

- Frontend: `pages`, `components`, `hooks`, `api`, `utils`, and `styles`.
- Backend: `web`, `core`, `domain`, `integrations`, and `services`; stable API/worker/demo entrypoints.
- Build, test results, and mocked-versus-live verification boundaries are recorded in the LLDs.

[HLD](docs/ClipForge-HLD.md) |
[Frontend LLD](docs/Frontend-LLD.md) |
[Backend LLD](docs/Backend-LLD.md) |
[API contract](docs/API-CONTRACT.md) |
[Decisions](docs/ClipForge-Decisions.md)
