# ClipForge frontend

React/TypeScript + Vite, TanStack Query, Supabase and shadcn/Base UI.
See the [root README](../README.md) for prerequisites, backend and database setup.

From the repository root:

```powershell
npm --prefix frontend ci
npm --prefix frontend run dev
```

Only public `VITE_SUPABASE_URL`, `VITE_SUPABASE_PUBLISHABLE_KEY` and `VITE_API_URL`
belong in `frontend\.env.local`. Restart Vite after changes; never expose backend keys.

## Checks

Run in a separate terminal:

```powershell
npm --prefix frontend run build
npm --prefix frontend run lint
npm --prefix frontend test
```

Browser tests (`npm --prefix frontend run test:browser`) need a running Vite server.
Use dummy public configuration and the same isolated `PLAYWRIGHT_PORT` in both
terminals, not an unrelated running checkout. Fixtures intercept auth/API/storage;
they do not validate live providers or production data.

[Frontend LLD](../docs/Frontend-LLD.md) owns draft/Save, visual cuts, duration
preflight, cleanup, Motion/reduced-motion and verification boundaries.
[API contract](../docs/API-CONTRACT.md) owns requests and DTOs.
