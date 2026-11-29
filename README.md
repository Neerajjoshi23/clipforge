# ClipForge

**Private, AI-assisted non-destructive video editor.** Upload an MP4, review its timestamped transcript, accept or adjust Gemini-recommended filler/pause removals, preview the edited timeline locally, explicitly save immutable edit versions, and export a single hard-cut MP4—without ever modifying the original source video.

🔗 **Live Demo:** [https://vercel.app](https://clipforge-beige-omega.vercel.app)

> **Live Demo Notes (Free-Tier Hosting):**
> * **Upload Limit:** MP4 uploads are currently capped at **40 MB** to stay within free-tier storage and memory limits.
> * **Cold Starts:** The backend runs on Render's free tier; the first request after ~15 minutes of inactivity may take **30–50 seconds** to wake up.

---

## Key Features

* **Immutable Source Preservation:** Original MP4s are uploaded directly to private storage via short-lived signed URLs and are never overwritten.
* **AI Transcription & Cut Recommendations:** Extracts mono audio via FFmpeg, generates word- and segment-level timestamps with **Groq**, and uses **Gemini** to suggest structured removal intervals with explanations.
* **Non-Destructive Timeline & Local Preview:** Edits are modeled as half-open integer millisecond intervals (`[start_ms, end_ms)`). Preview concatenated edits in real time with local undo/redo—no surprise autosaves.
* **Explicit Versioning & Optimistic Concurrency:** Saving creates an immutable edit-decision version protected by `expected_latest_version` checks to prevent stale-tab overwrites.
* **Durable Background Worker:** Decouples heavy FFprobe/FFmpeg rendering and AI calls from HTTP requests using atomic lease-based job polling, active lease-token fencing, and `Idempotency-Key` deduplication.
* **Safe Two-Phase Deletion:** Fences active projects (`409` if media jobs are running), purges owned storage objects, and reconciles signed-URL expiry windows before finalizing deletion.

---

## System Architecture

```mermaid
flowchart LR
    UI["React + TypeScript / Vite / shadcn"] --> AUTH["Supabase Auth"]
    UI -->|"Session token"| API["FastAPI"]
    UI -->|"Signed upload / playback"| STORAGE["Private Storage"]
    API -->|"Verify identity"| AUTH
    API -->|"Check owner / save / enqueue"| DB[("Supabase Postgres")]
    API -->|"Short-lived access"| STORAGE
    WORKER["Durable Python Worker"] -->|"Claim / renew / publish"| DB
    WORKER --> STORAGE
    WORKER --> MEDIA["FFprobe / FFmpeg"]
    WORKER -->|"Extracted audio"| GROQ["Groq Transcription"]
    WORKER -->|"Untrusted transcript"| GEMINI["Gemini Recommendations"]
    UI -->|"Poll job status"| API
```

### Tech Stack
* **Frontend:** React, TypeScript, Vite, Tailwind CSS, shadcn/ui (Deployed on **Vercel**)
* **Backend & Worker:** Python 3.12, FastAPI, FFmpeg / FFprobe (Containerized via Docker on **Render**)
* **Database, Auth & Storage:** Supabase (PostgreSQL with RLS, Auth, Private Storage Buckets)
* **AI Models:** Groq (Speech-to-Text with timestamps), Gemini (Structured cut suggestions)

---

## End-to-End Workflow

```mermaid
sequenceDiagram
    participant U as Browser
    participant A as FastAPI
    participant S as Private Storage
    participant D as Postgres
    participant W as Python Worker
    participant AI as Groq / Gemini

    U->>A: Create project & request signed upload URL
    U->>S: Upload immutable MP4 (<= 40 MB)
    U->>A: Confirm upload (Idempotency-Key)
    A->>D: Enqueue transcription job
    W->>D: Claim job lease
    W->>S: Download original & extract mono audio (FFmpeg)
    W->>AI: Transcribe audio & generate cut suggestions
    W->>D: Publish results (verified by active lease token)
    U->>U: Review, accept/adjust cuts, preview locally
    U->>A: Explicit Save (optimistic version check)
    U->>A: Request export -> Worker renders final MP4 via FFmpeg
```

---

## Local Setup

### Prerequisites
* **Python 3.12** & [uv](https://astral.sh)
* **Node.js 18+** & `npm`
* **FFmpeg** installed on your system PATH
* A **Supabase** project (with Auth, Postgres, and a private `clipforge-media` storage bucket)

### 1. Database Migrations
Run the SQL migrations in `supabase/migrations/` (`001` -> `002` -> `003`) in your Supabase SQL Editor, then configure your frontend redirect URLs in **Supabase → Authentication → URL Configuration**.

### 2. Backend & Worker Setup
```bash
uv sync --directory backend
cp backend/.env.example backend/.env
```
Fill in `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_SECRET_KEY`, `GROQ_KEY`, `GEMINI_API_KEY`, and `FRONTEND_ORIGIN=http://localhost:5173` inside `backend/.env`.

Start the API server and durable worker in separate terminals:
```bash
# Terminal 1: FastAPI server
uv run --directory backend uvicorn clipforge.api:app --host 127.0.0.1 --port 8000

# Terminal 2: Background media/AI worker
uv run --directory backend python -m clipforge.worker
```

### 3. Frontend Setup
```bash
cd frontend
npm install
```
Create `frontend/.env.local`:
```env
VITE_SUPABASE_URL=https://supabase.co
VITE_SUPABASE_PUBLISHABLE_KEY=your-public-publishable-key
VITE_API_URL=http://127.0.0.1:8000
```
Run the dev server:
```bash
npm run dev
```

---

## Testing & Documentation
* **Automated Test Suite:** `171` backend unit/integration tests + `88` containerized Linux lifecycle/storage tests.
  ```bash
  uv run --directory backend pytest backend/tests -q
  ```
* **Architecture & Contracts:** See [`docs/`](docs/) for the High-Level Design, Backend LLD, API Contract, and operational runbooks.
