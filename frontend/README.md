# ClipForge frontend

React + TypeScript, Vite, TanStack Query, Supabase Auth/Storage, and CLI-generated shadcn/ui (Base UI). No Next.js or autosave.

```powershell
Set-Location C:\Users\neerajj\Desktop\ClipForge\frontend
npm ci
npm run dev
npm run build
npm run lint
npm run test
npx playwright install chromium
npm run test:browser
```

If npm 10 crashes inside Arborist with `edgesOut`, use `npx --yes npm@11 ci`. The initial installation was repaired using npm 11 without disabling peer validation.

Provide only public configuration in `.env.local`: `VITE_SUPABASE_URL`, `VITE_SUPABASE_PUBLISHABLE_KEY`, `VITE_API_URL`. Never place backend provider/service-role secrets in Vite configuration. Restart Vite after configuration changes.

The API contract is `..\docs\API-CONTRACT.md`; frontend design is `..\docs\Frontend-LLD.md`. Run the API, worker and database setup before exercising project flows. Missing setup is displayed as an error, not demo data.

Browser tests require a running Vite server at `http://127.0.0.1:5173`. They intercept product/auth/storage requests, generate local test video, and never create a real account or write to Supabase. Test fixtures are not shipped in the application.

Edits stay in tab memory; explicit Save creates immutable versions. Reload discards unsaved edits after a browser warning. Export always references a selected saved version. Browser preview uses approximate seeks; the rendered MP4 is authoritative.

Incomplete uploads can resume with the original filename. Delete requires destructive confirmation; pending removal stays visible and read-only while GET status polling waits for verified cleanup. Cleanup failures offer an explicit retry. Only confirmed deletion removes the project from the workspace; live deletion requires the reviewed follow-up database migration and backend deployment.
