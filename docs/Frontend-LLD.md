# ClipForge frontend LLD

Browser state, editing interactions and verification boundaries.
[API contract](API-CONTRACT.md) owns requests/DTOs;
[frontend README](../frontend/README.md) owns setup.
Paths below are relative to `frontend\src`; `@/` resolves there.

## Architecture

```mermaid
flowchart LR
    AUTH["Auth / user-scoped cache"] --> SHELL["Project workspace"]
    SHELL --> UPLOAD["Immutable upload / resume"]
    SHELL --> SERVER["Projects / versions / jobs"]
    SHELL --> CLEANUP["Confirm deletion / cleanup status"]
    SERVER --> DRAFT["Local draft / undo"]
    DRAFT --> REVIEW["Transcript / suggestions / preview"]
    DRAFT --> SAVE["Explicit Save"]
    SAVE --> EXPORT["Saved version / export / download"]
```

| Module | Responsibility |
|---|---|
| `components\auth`, `components\providers.tsx`, `hooks\auth-context.ts` | Session lifecycle, per-user QueryClient, toasts and MotionConfig |
| `pages`, `components\layout`, `components\project` | Workspace, upload/resume, real-stage processing and cleanup |
| `components\editor\editor.tsx`, `utils\draft.ts` | Draft revision/baseline, history, explicit Save/export |
| `components\editor\player.tsx`, `utils\cuts.ts` | Source/edited mapping and visual cuts |
| `api`, job/deletion hooks, `utils\project-cache.ts` | Authenticated/validated requests, polling and scoped eviction |
| `styles`, `components\ui`, `utils\presentation.ts` | Tokens, accessible primitives/tooltips and status labels |

## Editing and upload invariants

Server state owns metadata, transcript, jobs and versions. The reducer owns
unsaved cuts; dismissals/playback/selections remain local. Refetch and recovered
jobs never overwrite drafts or historical selections.

Save captures revision, base, expected latest and a stable key, serializing only
`start_ms`/`end_ms`. Conflicts retain the draft and require explicit retry;
completion cannot erase newer edits. Uncertain same-payload retries reuse their key.
No-op suppression applies only to clean drafts matching the opened/latest saved
cuts; first uncut saves, genuine resets and dirty/uncertain retries remain allowed.
Revert is an undoable empty draft, not history deletion. Export uses the selected
saved version, independent of unsaved edits or later Save.

Dirty drafts warn before version/route changes, sign-out or reload. Reload restores
saved state/recent jobs, not unsaved cuts/dismissals.

Picker and drop share `utils\upload-validation.ts`: nonempty MP4, **40 MiB**,
and metadata duration <=**300,000 ms**. Submit is blocked until verified.
Unreadable/overlong files fail before create/storage requests. The local probe has
a 10-second timeout, ignores stale results, and releases URLs/listeners; capture
duration before cleanup `load()` resets it. Backend validation remains authoritative.

Resume reuses the project/original filename with `upsert: false`; only the specific
Storage 409 "resource already exists" skips transfer. Completion retries retain
the key and skip an uploaded source. Explicit Retry processing reuses stored media
with a fresh logical-job key; uncertain retries reuse the original key.

## Source timeline and preview

Cuts are integer source milliseconds, half-open, sorted/merged. Reject invalid
bounds and all-content removal; accept-all is atomic. Edited playback skips cuts,
joins map to the next retained interval, and transcript clicks restore source
preview. Byte-range delivery/URL refresh preserve playback; seeks are approximate,
verified export is authoritative.

"Select range to cut" separates selection from normal seeking. Drag-select or
adjust start/end handles; arrows move 100 ms, Shift moves 1 second. Moves preview,
release commits one undo step through normalization. Escape/cancel commits nothing,
drags under 100 ms are ignored, and handles clamp to source. Numeric precision
fields remain available.

## Cache and concurrency

QueryClient is per user and cleared/cancelled on identity changes/sign-out.
Default freshness is 10 seconds, GC five minutes, read retry once. Busy project,
job and receipt queries poll every 2 seconds; project lists every 3 seconds.
Source/download links refresh 30 seconds before expiry; source refresh continues
in hidden tabs, other interval polling pauses. One automatic media-error refresh
is followed by visible retry.

GETs preserve AbortSignal; cancelling reads does not cancel durable work.
Queries deduplicate reads, not commands; busy controls and explicit mutation
retries prevent double submission. Save/jobs invalidate related state. Final
deletion evicts only that project's caches/downloads, never unrelated drafts.

## Deletion and background cleanup

Confirm the project name and draft discard; lock pending controls. A validated
acceptance, owned pending/failed receipt or deleting metadata removes only that
project from **active navigation/count**, retaining **Cleanup** tracking.
Uncertain failures probe GET state: no fence means no hiding/draft loss.
The matching upload dialog resets only on validated fence/final deletion.

Optional phases follow [API contract](API-CONTRACT.md#project-deletion).
Waiting/metadata 404 is not erasure proof; missing phase uses legacy copy.
`complete` without `deleted` is invalid. GET polls; explicit DELETE retries failure.
Receipts recover after metadata removal. Only validated HTTP 200 `deleted`
permits terminal eviction/success, handled once per tab; historical owned URLs
recover quietly. Unowned/unknown receipts never hide another project.

## Presentation, accessibility and trust

Shared tokens provide near-black surfaces, purple primary/focus and red cuts/errors.
Base UI owns focus/dialog/tab/select/tooltip behavior; controls have labels and
inline alert/status feedback. Real stage labels drive processing, never fake progress.

Motion is enter-only: errors, suggestions, saved/unsaved label, step icons and
drop-target spring. `MotionConfig reducedMotion="user"` applies globally; the drop
scale is explicitly disabled under reduced motion. No video/handle/layout/exit
animation; auth/fence state changes stay immediate. Animation quality is not
established by still screenshots.

Toasts report initiated completion once, not recovered history. Reset Undo has a
unique action ID and expires on subsequent edits/history/Save. Public Vite settings
never contain backend keys. Render content as text; Zod/editor guards validate
responses/ranges/URL schemes. Backend ownership/providers/cleanup stay authoritative.

## Verification boundary

**27 unit / 44 mocked Chromium workflows**, build/lint pass with dummy env and
isolated Vite. Coverage includes draft/Save/export, gestures, upload/cleanup,
desktop Export geometry, axe contrast and reduced-motion drop scale.
Desktop/608px/390px were reviewed without overflow.
An isolated browser-canvas check also read an actual 11.833-second synthetic MP4
through the current metadata helper, with network access blocked.

No current live auth/provider/Save/export verification; earlier live checks predate
this UI. Playwright valid-duration workflows still stub metadata; its real probing
exercised unreadable files, and a unit regression covers cleanup resetting duration.
No broad touch/assistive-technology/a11y or human animation-feel claim.
