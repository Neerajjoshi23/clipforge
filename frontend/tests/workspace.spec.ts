import { test, expect } from '@playwright/test'
import type { Page } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import { existsSync, readFileSync } from 'node:fs'
import type { DeletionStatus, Job, Project, Version } from '../src/api/contracts'

const env = existsSync(new URL('../.env.local', import.meta.url)) ? readFileSync(new URL('../.env.local', import.meta.url), 'utf8') : ''
const fromEnv = (key: string) => process.env[key] ?? env.match(new RegExp(`^${key}=(.*)$`, 'm'))?.[1].trim().replace(/^["']|["']$/g, '')
const publicUrl = fromEnv('VITE_SUPABASE_URL')
const apiOrigin = fromEnv('VITE_API_URL')
if (!publicUrl || !apiOrigin) throw new Error('Browser tests require the public frontend configuration.')
const storageKey = `sb-${new URL(publicUrl).hostname.split('.')[0]}-auth-token`
const userId = '00000000-0000-4000-8000-000000000001'
const project: Project = {
  id: 'p1', name: 'A story worth telling', source_filename: 'recording.mp4', source_key: 'private/source.mp4',
  status: 'ready', duration_ms: 8000, latest_version_id: 'v1',
  transcript: { segments: [
    { id: 't1', start_ms: 0, end_ms: 2000, text: 'Keep this opening.' },
    { id: 't2', start_ms: 2000, end_ms: 4000, text: 'This is a long pause.' },
    { id: 't3', start_ms: 4000, end_ms: 8000, text: 'And keep the ending.' },
  ] },
}
const originalVersion: Version = { id: 'v1', project_id: 'p1', base_version_id: null, removals: [], created_at: '2026-01-01T12:00:00Z' }
const suggested: Job = {
  id: 'suggest1', project_id: 'p1', type: 'suggest', status: 'succeeded', stage: 'complete', error: null,
  result: { suggestions: [
    { id: 's1', start_ms: 2000, end_ms: 3500, reason: 'Remove a long pause.' },
    { id: 's2', start_ms: 3000, end_ms: 4000, reason: 'Finish the same pause.' },
  ] },
}
let video: Buffer
test.beforeAll(async ({ browser }) => {
  const page = await browser.newPage()
  // Generate original test media locally; no external video or product demo data.
  const encoded = await page.evaluate(async () => {
    const canvas = document.createElement('canvas')
    canvas.width = 320; canvas.height = 180
    const context = canvas.getContext('2d')
    if (!context) throw new Error('Canvas unavailable')
    context.fillStyle = '#254736'; context.fillRect(0, 0, 320, 180)
    context.fillStyle = '#a3e5c8'; context.font = '20px sans-serif'; context.fillText('ClipForge test source', 55, 90)
    const stream = canvas.captureStream(10)
    const recorder = new MediaRecorder(stream, { mimeType: 'video/webm' })
    const frames = setInterval(() => context.fillRect(0, 0, 1, 1), 100)
    const chunks: Blob[] = []
    recorder.ondataavailable = event => chunks.push(event.data)
    const finished = new Promise<Blob>(resolve => { recorder.onstop = () => resolve(new Blob(chunks, { type: 'video/webm' })) })
    recorder.start()
    await new Promise(resolve => setTimeout(resolve, 8000))
    recorder.stop(); clearInterval(frames); stream.getTracks().forEach(track => track.stop())
    const blob = await finished
    return await new Promise<string>(resolve => { const reader = new FileReader(); reader.onload = () => resolve(String(reader.result).split(',')[1]); reader.readAsDataURL(blob) })
  })
  video = Buffer.from(encoded, 'base64')
  await page.close()
})

async function setup(page: Page, additionalProjects: Project[] = [], initialDeletions: Record<string, DeletionStatus> = {}) {
  const state = {
    project: structuredClone(project), versions: [structuredClone(originalVersion)], jobs: [structuredClone(suggested)],
    saves: 0, saveKeys: [] as (string | undefined)[], exports: [] as string[], projectReads: 0, conflict: false,
    failSaveResponse: false, savedRetryResult: null as Version | null,
    otherProjects: additionalProjects, deletedProjects: new Set<string>(),
    deletions: initialDeletions,
  }
  const expiry = Math.floor(Date.now() / 1000) + 3600
  const token = `${Buffer.from(JSON.stringify({ alg: 'HS256' })).toString('base64url')}.${Buffer.from(JSON.stringify({ sub: userId, exp: expiry, role: 'authenticated' })).toString('base64url')}.test`
  await page.addInitScript(() => {
    // Deterministic metadata for blob previews: the fixture bytes are not a real MP4. Set window.__realProbe to use the browser decoder.
    const w = window as unknown as { __probeSeconds?: number; __realProbe?: boolean }
    const descriptor = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'src')!
    Object.defineProperty(HTMLMediaElement.prototype, 'src', {
      ...descriptor,
      set(value: string) {
        if (w.__realProbe || !String(value).startsWith('blob:')) { descriptor.set!.call(this, value); return }
        setTimeout(() => {
          Object.defineProperty(this, 'duration', { value: w.__probeSeconds ?? 8, configurable: true })
          this.dispatchEvent(new Event('loadedmetadata'))
        })
      },
    })
  })
  await page.addInitScript(({ storageKey, token, expiry, userId }) => {
    localStorage.setItem(storageKey, JSON.stringify({ access_token: token, refresh_token: 'test-refresh', expires_at: expiry, expires_in: 3600, token_type: 'bearer', user: { id: userId, email: 'editor@example.test', app_metadata: {}, user_metadata: {}, aud: 'authenticated', created_at: '2026-01-01T00:00:00Z' } }))
  }, { storageKey, token, expiry, userId })
  await page.route(`${publicUrl}/auth/v1/**`, route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ id: userId, email: 'editor@example.test' }) }))
  await page.route('**/test-source.webm*', route => {
    const range = route.request().headers().range?.match(/bytes=(\d+)-(\d*)/)
    const start = range ? Number(range[1]) : 0
    const end = range?.[2] ? Math.min(Number(range[2]), video.length - 1) : video.length - 1
    return route.fulfill({
      status: range ? 206 : 200, contentType: 'video/webm', body: video.subarray(start, end + 1),
      headers: { 'Accept-Ranges': 'bytes', 'Content-Length': String(end - start + 1), ...(range ? { 'Content-Range': `bytes ${start}-${end}/${video.length}` } : {}) },
    })
  })
  await page.route(`${apiOrigin}/**`, async route => {
    const url = new URL(route.request().url())
    const path = url.pathname
    const method = route.request().method()
    let result: unknown
    let status = 200
    if (path === '/health') result = { status: 'ok', message: 'Test API' }
    else if (path === '/projects' && method === 'GET') result = [state.project, ...state.otherProjects].filter(project => !state.deletedProjects.has(project.id))
    else if (/^\/projects\/[^/]+$/.test(path) && method === 'GET') {
      const id = path.split('/').at(-1)
      if (id === 'p1') state.projectReads++
      result = [state.project, ...state.otherProjects].find(project => project.id === id && !state.deletedProjects.has(project.id))
      if (!result) { status = 404; result = { detail: { code: 'not_found', message: 'Test project not found.' } } }
    }
    else if (/^\/projects\/[^/]+\/deletion$/.test(path) && method === 'GET') {
      result = state.deletions[path.split('/')[2]]
      if (!result) { status = 404; result = { detail: { code: 'not_found', message: 'No test deletion receipt.' } } }
    }
    else if (path === '/projects/p1/versions' && method === 'GET') result = state.versions
    else if (path === '/projects/p1/jobs') result = state.jobs
    else if (path === '/projects/p1/source-access') result = { url: 'http://127.0.0.1:5173/test-source.webm', expires_at: new Date(Date.now() + 3600000).toISOString() }
    else if (path === '/projects/p1/versions' && method === 'POST') {
      state.saves++
      state.saveKeys.push(route.request().headers()['idempotency-key'])
      if (state.savedRetryResult) result = state.savedRetryResult
      else if (state.conflict) { status = 409; result = { detail: { code: 'version_conflict', message: 'Another tab saved first.' } } }
      else {
        const payload: { base_version_id: string | null; removals: Version['removals'] } = route.request().postDataJSON()
        const saved: Version = { ...originalVersion, id: `v${state.saves + 1}`, base_version_id: payload.base_version_id, removals: payload.removals }
        state.versions.unshift(saved); state.project.latest_version_id = saved.id; result = saved
        if (state.failSaveResponse) {
          state.failSaveResponse = false; state.savedRetryResult = saved
          await route.abort('failed')
          return
        }
      }
    } else if (path === '/projects/p1/exports') {
      const payload: { version_id: string } = route.request().postDataJSON()
      state.exports.push(payload.version_id)
      const job: Job = { id: 'export1', project_id: 'p1', type: 'export', status: 'succeeded', stage: 'complete', error: null, result: { version_id: payload.version_id } }
      state.jobs.unshift(job); result = job; status = 202
    } else if (path === '/jobs/export1/download-access') result = { url: 'http://127.0.0.1:5173/test-source.webm', expires_at: new Date(Date.now() + 3600000).toISOString() }
    else if (path.startsWith('/jobs/')) result = state.jobs.find(job => job.id === path.split('/').at(-1))
    else { status = 404; result = { detail: { code: 'test_route_missing', message: `Missing mocked route ${method} ${path}` } } }
    await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(result) })
  })
  await page.goto('/projects/p1')
  await expect(page.getByRole('heading', { name: project.name, exact: true })).toBeVisible()
  return state
}

for (const viewport of [{ width: 1440, height: 1000, name: 'desktop' }, { width: 390, height: 844, name: 'mobile' }]) {
  test(`refined ${viewport.name} presentation keeps recommendations, draft and historical export identities clear`, async ({ page }) => {
    await page.setViewportSize(viewport)
    const state = await setup(page)
    state.project.name = 'my MIXED story'; state.project.source_filename = 'My Original.MP4'; state.project.latest_version_id = 'v3'
    state.versions = [
      { ...originalVersion, id: 'v3', removals: [{ start_ms: 0, end_ms: 1000 }], created_at: '2026-11-28T12:30:00Z' },
      { ...originalVersion, id: 'v2', created_at: '2026-11-27T12:30:00Z' }, originalVersion,
    ]
    const latestAnalysis: Job = { ...suggested, id: 'analysis-latest', result: { suggestions: [{ id: 'solo-cut', start_ms: 2000, end_ms: 3000, reason: 'Remove this pause to keep the story moving.' }] } }
    state.jobs = [
      { id: 'export-new', project_id: 'p1', type: 'export', status: 'running', stage: 'rendering', error: null, result: null },
      latestAnalysis,
      { id: 'export-old', project_id: 'p1', type: 'export', status: 'succeeded', stage: 'complete', error: null, result: { version_id: 'v1' } },
      { ...suggested, id: 'analysis-old' },
    ]
    let mutations = 0
    page.on('request', request => { if (request.url().startsWith(apiOrigin!) && request.method() !== 'GET') mutations++ })
    await page.route(`${apiOrigin}/jobs/export-old/download-access`, route => route.fulfill({
      contentType: 'application/json', body: JSON.stringify({ url: 'http://127.0.0.1:5173/test-source.webm', expires_at: new Date(Date.now() + 3600000).toISOString() }),
    }))
    await page.reload()
    await expect(page.getByRole('heading', { name: 'my MIXED story', exact: true })).toBeVisible()
    await expect(page.getByText('My Original.MP4', { exact: true })).toBeVisible()
    await expect(page.getByLabel('Version to edit').locator('[data-slot="select-value"]')).toHaveText('Version 3')
    await expect(page.getByLabel('Saved version to export').locator('[data-slot="select-value"]')).toHaveText('Version 3')
    await expect(page.getByText('Rendering your video', { exact: true })).toBeVisible()
    await page.getByRole('tab', { name: 'AI suggestions' }).click()
    await expect(page.getByText('1 recommendation', { exact: true })).toBeVisible()
    await expect(page.getByText('Analysis complete', { exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Analysis 1 (latest) Ready', exact: true })).toHaveAttribute('aria-pressed', 'true')
    await expect(page.locator('body')).not.toContainText('succeeded / complete')
    await expect(page.locator('body')).not.toContainText('running / rendering')
    await expect(page.locator('body')).not.toContainText('Version pending')
    await page.getByLabel('Version to edit').click()
    await expect(page.getByRole('option').filter({ hasText: 'Version 3' })).toContainText('Latest')
    await expect(page.locator('.version-option small').first()).not.toContainText('/')
    await page.keyboard.press('Escape')
    await page.evaluate(() => document.fonts.ready.then(() => undefined))
    await expect.poll(() => page.locator('video').evaluate(video => video.readyState === 4 && !video.seeking)).toBe(true)
    await page.evaluate(() => { window.scrollTo(0, 0) })
    await page.waitForTimeout(500)
    await page.screenshot({ path: `.\\test-results\\ui-refinement-${viewport.name}-progress.png`, fullPage: true })
    await page.getByRole('button', { name: 'Accept all', exact: true }).click()
    await expect(page.getByText('1 accepted into your edit', { exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Accept all', exact: true })).toBeDisabled()
    await expect(page.getByText('Unsaved changes', { exact: true })).toBeVisible()
    await page.getByRole('button', { name: 'Analysis 2 Ready', exact: true }).click()
    await expect(page.getByText('2 recommendations', { exact: true })).toBeVisible()
    await expect(page.locator('#cut-1-start')).toHaveValue('2')
    await page.getByRole('button', { name: 'Analysis 1 (latest) Ready', exact: true }).click()
    await page.getByRole('button', { name: 'Version 1 Ready', exact: true }).click()
    await expect(page.getByRole('link', { name: 'Download MP4 Version 1', exact: false })).toBeVisible()
    await expect(page.getByText('Export of Version 1', { exact: true })).toBeVisible()
    await expect(page.getByLabel('Saved version to export').locator('[data-slot="select-value"]')).toHaveText('Version 3')
    await expect(page.locator('#cut-1-start')).toHaveValue('2')
    expect(state.saves).toBe(0); expect(mutations).toBe(0)
    expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([])
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    expect(await page.locator('.suggestion-card p').first().evaluate(element => parseFloat(getComputedStyle(element).fontSize))).toBeGreaterThanOrEqual(14)
    await page.evaluate(() => { window.scrollTo(0, 0) })
    await page.screenshot({ path: `.\\test-results\\ui-refinement-${viewport.name}.png`, fullPage: true })
  })
}

test('legacy pending deletion moves to cleanup and presents the final window without claiming an early purge', async ({ page }) => {
  const pending: Project = { ...project, id: 'pending-project', name: 'A scheduled removal', status: 'deleting' }
  const state = await setup(page, [pending], { 'pending-project': { status: 'pending', message: 'Waiting for signed upload links to expire.', purge_after: '2026-12-01T12:30:00Z', error: null } })
  let deletes = 0
  page.on('request', request => { if (request.method() === 'DELETE') deletes++ })
  await expect(page.getByRole('navigation', { name: 'Projects', exact: true })).not.toContainText(pending.name)
  await expect(page.locator('.sidebar-heading .muted')).toHaveText('1')
  await expect(page.getByRole('navigation', { name: 'Project cleanup', exact: true })).toContainText('Cleanup pending')
  await page.getByRole('button', { name: 'A scheduled removal Cleanup pending', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Cleanup pending', exact: true })).toBeVisible()
  await expect(page.getByText('Final cleanup window', { exact: true })).toBeVisible()
  await expect(page.getByText('This is not a completion estimate.', { exact: false })).toBeVisible()
  await expect(page.locator('.deletion-deadline strong')).not.toContainText('/')
  await expect(page.getByRole('button', { name: 'Save', exact: true })).toHaveCount(0)
  await expect(page.getByText('Project deleted', { exact: true })).toHaveCount(0)
  expect(state.deletedProjects.size).toBe(0); expect(deletes).toBe(0)
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([])
  await page.screenshot({ path: '.\\test-results\\ui-refinement-deletion.png', fullPage: true })
})

test('project deletion requires confirmation; cancel restores focus without a request', async ({ page }) => {
  await setup(page)
  let deletes = 0
  await page.route(`${apiOrigin}/projects/p1`, async route => {
    if (route.request().method() !== 'DELETE') { await route.fallback(); return }
    deletes++
    await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ detail: { code: 'unexpected_test_request', message: 'Cancel must not delete.' } }) })
  })
  const deleteButton = page.getByRole('button', { name: `Delete ${project.name}`, exact: true })
  await deleteButton.click()
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByRole('heading', { name: `Delete "${project.name}"?` })).toBeVisible()
  await expect(dialog).toContainText('original video, saved edits and exports')
  await expect(dialog.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused()
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([])
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  await expect(deleteButton).toBeFocused()
  await expect(page).toHaveURL('/projects/p1')
  expect(deletes).toBe(0)
})

for (const failure of [
  { status: 503, code: 'setup_required', message: 'Deletion setup unavailable. Apply the follow-up migration.' },
  { status: 409, code: 'project_busy', message: 'Finish active processing before deleting.' },
  { status: 401, code: 'authentication_required', message: 'Sign in again before deleting.' },
  { status: 403, code: 'forbidden', message: 'This deletion is not authorized.' },
]) test(`project deletion ${failure.status} retains the project and unsaved draft`, async ({ page }) => {
  await setup(page)
  await page.getByRole('tab', { name: 'AI suggestions' }).click()
  await page.getByRole('button', { name: 'Accept all', exact: true }).click()
  let deletes = 0
  await page.route(`${apiOrigin}/projects/p1`, async route => {
    if (route.request().method() !== 'DELETE') { await route.fallback(); return }
    deletes++
    await route.fulfill({ status: failure.status, contentType: 'application/json', body: JSON.stringify({ detail: { code: failure.code, message: failure.message } }) })
  })
  await page.getByRole('button', { name: `Delete ${project.name}`, exact: true }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toContainText('Your unsaved changes will also be discarded.')
  await dialog.getByRole('button', { name: 'Delete project', exact: true }).click()
  await expect(dialog.getByRole('alert')).toContainText(failure.message)
  await expect(dialog.getByRole('button', { name: 'Delete project', exact: true })).toBeEnabled()
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(page).toHaveURL('/projects/p1')
  await expect(page.locator('#cut-0-start')).toHaveValue('2')
  await expect(page.getByText('Unsaved changes', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: `Delete ${project.name}`, exact: true })).toBeVisible()
  await expect(page.locator('.sidebar-heading .muted')).toHaveText('1')
  await expect(page.getByRole('navigation', { name: 'Project cleanup', exact: true })).toHaveCount(0)
  expect(deletes).toBe(1)
})

const removed: DeletionStatus = { status: 'deleted', message: 'Project storage and records removed.', purge_after: null, error: null }
const waiting: DeletionStatus = { status: 'pending', message: 'Waiting for existing upload links to expire.', purge_after: '2026-12-01T00:00:00Z', error: null }

for (const responseKind of ['uncertain', 'inconsistent'] as const) test(`${responseKind} unfenced deletion response preserves the active project and dirty draft`, async ({ page }) => {
  await setup(page)
  await page.getByRole('tab', { name: 'AI suggestions' }).click()
  await page.getByRole('button', { name: 'Accept all', exact: true }).click()
  let deletes = 0, receiptReads = 0
  await page.route(`${apiOrigin}/projects/p1/deletion`, async route => {
    receiptReads++
    expect(route.request().method()).toBe('GET')
    await route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ detail: { code: 'not_found', message: 'No deletion fence.' } }) })
  })
  await page.route(`${apiOrigin}/projects/p1`, async route => {
    if (route.request().method() !== 'DELETE') { await route.fallback(); return }
    deletes++
    if (responseKind === 'uncertain') { await route.abort('failed'); return }
    await route.fulfill({ status: 202, contentType: 'application/json', body: JSON.stringify({ ...removed, phase: 'complete' }) })
  })
  await page.getByRole('button', { name: `Delete ${project.name}`, exact: true }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('button', { name: 'Delete project', exact: true }).click()
  await expect(dialog.getByRole('alert')).toContainText(responseKind === 'uncertain' ? 'Cannot reach the ClipForge API' : 'inconsistent deletion status')
  await expect.poll(() => receiptReads).toBeGreaterThan(0)
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(page.locator('#cut-0-start')).toHaveValue('2')
  await expect(page.getByText('Unsaved changes', { exact: true })).toBeVisible()
  await expect(page.locator('.sidebar-heading .muted')).toHaveText('1')
  await expect(page.getByRole('navigation', { name: 'Project cleanup', exact: true })).toHaveCount(0)
  await expect(page.getByText('Removed from workspace', { exact: true })).toHaveCount(0)
  await expect(page.getByText('Project deleted', { exact: true })).toHaveCount(0)
  expect(deletes).toBe(1)
})

test('worker cleanup phases start before the final window and only a valid deleted receipt clears bookkeeping', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 })
  const state = await setup(page)
  let deletes = 0
  state.deletions.p1 = { ...waiting, phase: 'queued', message: 'Worker cleanup queued.' }
  await page.route(`${apiOrigin}/projects/p1`, async route => {
    if (route.request().method() !== 'DELETE') { await route.fallback(); return }
    deletes++; state.project.status = 'deleting'
    await route.fulfill({ status: 202, contentType: 'application/json', body: JSON.stringify(state.deletions.p1) })
  })
  await page.getByRole('button', { name: `Delete ${project.name}`, exact: true }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Delete project', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Cleanup queued', exact: true })).toBeVisible()
  await expect(page.getByText('The worker can start cleanup now', { exact: false })).toBeVisible()
  const refresh = page.getByRole('button', { name: 'Refresh removal status', exact: true })
  state.deletions.p1 = { ...waiting, phase: 'initial_cleanup', message: 'Initial cleanup running.' }
  await refresh.click()
  await expect(page.getByRole('heading', { name: 'Cleaning up files', exact: true })).toBeVisible()
  await expect(page.getByText('not the initial cleanup start or a completion estimate', { exact: false })).toBeVisible()
  await expect(page.getByRole('navigation', { name: 'Projects', exact: true })).not.toContainText(project.name)
  await expect(page.getByRole('navigation', { name: 'Project cleanup', exact: true })).toContainText(project.name)
  expect(state.deletedProjects.size).toBe(0)
  await page.screenshot({ path: '.\\test-results\\cleanup-now-desktop.png', fullPage: true })
  await page.setViewportSize({ width: 390, height: 844 })
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([])
  await expect(page.getByText('Removed from workspace', { exact: true })).toHaveCount(0)
  await page.screenshot({ path: '.\\test-results\\cleanup-now-mobile.png', fullPage: true })
  for (const [phase, label] of [['waiting_for_expiry', 'Waiting for safety sweep'], ['final_cleanup', 'Verifying final cleanup']] as const) {
    state.deletions.p1 = { ...waiting, phase, message: 'Cleanup remains pending.' }
    await refresh.click()
    await expect(page.getByRole('heading', { name: label, exact: true })).toBeVisible()
    await expect(page.getByText('Project deleted', { exact: true })).toHaveCount(0)
  }
  state.deletions.p1 = { ...waiting, phase: 'complete' }
  await refresh.click()
  await expect(page.getByRole('alert').filter({ hasText: 'Complete cleanup requires confirmed deletion' })).toBeVisible()
  await expect(page.getByRole('navigation', { name: 'Project cleanup', exact: true })).toContainText(project.name)
  await expect(page.getByText('Project deleted', { exact: true })).toHaveCount(0)
  state.deletions.p1 = { ...removed, phase: 'complete' }; state.deletedProjects.add('p1')
  await refresh.click()
  await expect(page).toHaveURL('/')
  await expect(page.getByRole('navigation', { name: 'Project cleanup', exact: true })).toHaveCount(0)
  await expect(page.getByText('Project deleted', { exact: true })).toHaveCount(1)
  expect(deletes).toBe(1)
})

test('a noncurrent accepted removal preserves the active draft and survives list refetch and reload in cleanup', async ({ page }) => {
  const other: Project = { ...project, id: 'p2', name: 'Background removal', status: 'uploading' }
  const state = await setup(page, [other])
  await page.getByRole('tab', { name: 'AI suggestions' }).click()
  await page.getByRole('button', { name: 'Accept all', exact: true }).click()
  let deletes = 0
  await page.route(`${apiOrigin}/projects/p2`, async route => {
    if (route.request().method() !== 'DELETE') { await route.fallback(); return }
    deletes++; other.status = 'deleting'; state.deletions.p2 = { ...waiting, phase: 'initial_cleanup' }
    await route.fulfill({ status: 202, contentType: 'application/json', body: JSON.stringify(state.deletions.p2) })
  })
  await page.getByRole('button', { name: `Delete ${other.name}`, exact: true }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Delete project', exact: true }).click()
  await expect(page).toHaveURL('/projects/p1')
  await expect(page.locator('#cut-0-start')).toHaveValue('2')
  await expect(page.getByText('Unsaved changes', { exact: true })).toBeVisible()
  await expect(page.locator('.sidebar-heading .muted')).toHaveText('1')
  await expect(page.getByRole('navigation', { name: 'Projects', exact: true })).not.toContainText(other.name)
  await expect(page.getByRole('navigation', { name: 'Project cleanup', exact: true })).toContainText(other.name)
  await page.clock.install(); await page.clock.fastForward(11000)
  await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')))
  await expect(page.locator('#cut-0-start')).toHaveValue('2')
  await expect(page.getByRole('navigation', { name: 'Project cleanup', exact: true })).toContainText(other.name)
  await page.getByRole('button', { name: 'ClipForge workspace home' }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Discard and leave', exact: true }).click()
  await page.reload()
  await expect(page.getByRole('navigation', { name: 'Project cleanup', exact: true })).toContainText(other.name)
  await expect(page.locator('.sidebar-heading .muted')).toHaveText('1')
  expect(deletes).toBe(1); expect(state.saves).toBe(0)
})

test('owned pending receipts recover through metadata404 and allow explicit failed-cleanup retry without inventing a project', async ({ page }) => {
  const state = await setup(page)
  state.deletedProjects.add('p1')
  state.deletions.p1 = { ...waiting, phase: 'waiting_for_expiry' }
  let deletes = 0
  await page.route(`${apiOrigin}/projects/p1`, async route => {
    if (route.request().method() !== 'DELETE') { await route.fallback(); return }
    deletes++; state.deletions.p1 = { ...waiting, phase: 'queued' }
    await route.fulfill({ status: 202, contentType: 'application/json', body: JSON.stringify(state.deletions.p1) })
  })
  await page.reload()
  await expect(page.getByRole('heading', { name: 'Waiting for safety sweep', exact: true })).toBeVisible()
  await expect(page.getByRole('navigation', { name: 'Project cleanup', exact: true })).toContainText('Project cleanup')
  await expect(page.getByText('Project deleted', { exact: true })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Save', exact: true })).toHaveCount(0)
  expect(deletes).toBe(0)
  state.deletions.p1 = { ...waiting, phase: 'waiting_for_expiry', status: 'failed', error: { code: 'deletion_cleanup_failed', message: 'Retry the final safety sweep.' } }
  await page.getByRole('button', { name: 'Refresh removal status', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Retry cleanup', exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Retry cleanup', exact: true }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Delete project', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Cleanup queued', exact: true })).toBeVisible()
  await expect(page.getByRole('navigation', { name: 'Projects', exact: true })).toBeEmpty()
  expect(deletes).toBe(1)
})

test('confirmed current-project deletion locks pending controls and leaves without a second dirty prompt', async ({ page }) => {
  const state = await setup(page)
  await page.getByRole('tab', { name: 'AI suggestions' }).click()
  await page.getByRole('button', { name: 'Accept all', exact: true }).click()
  let deletes = 0, release = () => {}
  const responseReady = new Promise<void>(resolve => { release = resolve })
  await page.route(`${apiOrigin}/projects/p1`, async route => {
    if (route.request().method() !== 'DELETE') { await route.fallback(); return }
    deletes++
    expect(route.request().postData()).toBeNull()
    expect(route.request().headers()['idempotency-key']).toBeUndefined()
    await responseReady
    state.deletedProjects.add('p1')
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(removed) })
  })
  await page.getByRole('button', { name: `Delete ${project.name}`, exact: true }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('button', { name: 'Delete project', exact: true }).click()
  await expect(dialog.getByRole('button', { name: 'Requesting...', exact: true })).toBeDisabled()
  await expect(dialog.getByRole('button', { name: 'Cancel', exact: true })).toBeDisabled()
  await page.keyboard.press('Escape')
  await expect(dialog).toBeVisible()
  await expect(page.locator('#cut-0-start')).toHaveValue('2')
  expect(deletes).toBe(1)
  release()
  await expect(page).toHaveURL('/')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.getByText('Project deleted', { exact: true })).toHaveCount(1)
  await expect(page.getByRole('button', { name: `Delete ${project.name}`, exact: true })).toHaveCount(0)
})

test('confirmed noncurrent incomplete-project deletion preserves the active draft and route', async ({ page }) => {
  const other: Project = { ...project, id: 'p2', name: 'An unfinished recording', status: 'uploading', transcript: null, duration_ms: null, latest_version_id: null }
  const state = await setup(page, [other])
  await page.getByRole('tab', { name: 'AI suggestions' }).click()
  await page.getByRole('button', { name: 'Accept all', exact: true }).click()
  let deletes = 0
  await page.route(`${apiOrigin}/projects/p2`, async route => {
    if (route.request().method() !== 'DELETE') { await route.fallback(); return }
    deletes++; state.deletedProjects.add('p2')
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(removed) })
  })
  await page.getByRole('button', { name: `Delete ${other.name}`, exact: true }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Delete project', exact: true }).click()
  await expect(page.getByRole('button', { name: `Delete ${other.name}`, exact: true })).toHaveCount(0)
  await expect(page).toHaveURL('/projects/p1')
  await expect(page.locator('#cut-0-start')).toHaveValue('2')
  await expect(page.getByText('Unsaved changes', { exact: true })).toBeVisible()
  expect(deletes).toBe(1)
})

test('accepted deletion immediately leaves active navigation but stays in read-only cleanup until GET confirms final removal', async ({ page }) => {
  const state = await setup(page)
  await page.getByRole('tab', { name: 'AI suggestions' }).click()
  await page.getByRole('button', { name: 'Accept all', exact: true }).click()
  let deletes = 0, reads = 0
  state.deletions.p1 = waiting
  await page.route(`${apiOrigin}/projects/p1/deletion`, route => {
    reads++
    expect(route.request().method()).toBe('GET')
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify(state.deletions.p1) })
  })
  await page.route(`${apiOrigin}/projects/p1`, async route => {
    if (route.request().method() !== 'DELETE') { await route.fallback(); return }
    deletes++; state.project.status = 'deleting'
    await route.fulfill({ status: 202, contentType: 'application/json', body: JSON.stringify(waiting) })
  })
  await page.getByRole('button', { name: `Delete ${project.name}`, exact: true }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Delete project', exact: true }).click()
  await expect(page.getByText('Project removal', { exact: true })).toBeVisible()
  await expect(page.getByText('Removed from workspace', { exact: true })).toBeVisible()
  await expect(page.getByText('Final cleanup window', { exact: true })).toBeVisible()
  await expect(page.getByRole('navigation', { name: 'Projects', exact: true })).not.toContainText(project.name)
  await expect(page.locator('.sidebar-heading .muted')).toHaveText('0')
  await expect(page.getByRole('navigation', { name: 'Project cleanup', exact: true })).toContainText(project.name)
  await expect(page.getByText('Cleanup is not yet confirmed complete', { exact: false })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Save', exact: true })).toHaveCount(0)
  await expect(page.getByText('Project deleted', { exact: true })).toHaveCount(0)
  await expect(page).toHaveURL('/projects/p1')
  await expect.poll(() => reads).toBeGreaterThan(0)
  await page.getByRole('button', { name: 'Refresh removal status', exact: true }).click()
  await expect.poll(() => reads).toBeGreaterThan(1)
  expect(deletes).toBe(1)
  state.deletions.p1 = removed; state.deletedProjects.add('p1')
  await expect(page).toHaveURL('/')
  await expect(page.getByText('Project deleted', { exact: true })).toHaveCount(1)
  expect(deletes).toBe(1)
})

test('recovered failed cleanup stays retryable without automatic DELETE and preserves another project draft', async ({ page }) => {
  const other: Project = { ...project, id: 'p2', name: 'Cleanup needs attention', status: 'deleting' }
  const failed: DeletionStatus = { ...waiting, phase: 'initial_cleanup', status: 'failed', message: 'Cleanup failed.', error: { code: 'deletion_cleanup_failed', message: 'Storage cleanup unavailable. Retry cleanup.' } }
  const state = await setup(page, [other], { p2: failed })
  let deletes = 0
  await page.route(`${apiOrigin}/projects/p2`, async route => {
    if (route.request().method() !== 'DELETE') { await route.fallback(); return }
    deletes++
    if (deletes === 1) {
      await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ detail: failed.error }) })
      return
    }
    state.deletedProjects.add('p2'); state.deletions.p2 = removed
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(removed) })
  })
  await page.reload()
  await expect(page.getByRole('navigation', { name: 'Project cleanup', exact: true })).toContainText('Cleanup failed')
  await expect(page.getByRole('navigation', { name: 'Projects', exact: true })).not.toContainText(other.name)
  expect(deletes).toBe(0)
  await page.getByRole('tab', { name: 'AI suggestions' }).click()
  await page.getByRole('button', { name: 'Accept all', exact: true }).click()
  await page.getByRole('button', { name: `Retry deletion of ${other.name}`, exact: true }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('button', { name: 'Delete project', exact: true }).click()
  await expect(dialog.getByRole('alert')).toContainText('Storage cleanup unavailable')
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(page.locator('#cut-0-start')).toHaveValue('2')
  expect(deletes).toBe(1)
  await page.getByRole('button', { name: `Retry deletion of ${other.name}`, exact: true }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Delete project', exact: true }).click()
  await expect(page.getByRole('button', { name: `Retry deletion of ${other.name}`, exact: true })).toHaveCount(0)
  await expect(page).toHaveURL('/projects/p1')
  await expect(page.locator('#cut-0-start')).toHaveValue('2')
  await expect(page.getByText('Unsaved changes', { exact: true })).toBeVisible()
  expect(deletes).toBe(2)
})

test('cleanup failure with a confirmed current-project fence switches to read-only without pretending deletion succeeded', async ({ page }) => {
  const state = await setup(page)
  await page.getByRole('tab', { name: 'AI suggestions' }).click()
  await page.getByRole('button', { name: 'Accept all', exact: true }).click()
  let deletes = 0
  const failure = { code: 'deletion_cleanup_failed', message: 'Cleanup failed after the project was fenced. Retry cleanup.' }
  await page.route(`${apiOrigin}/projects/p1`, async route => {
    if (route.request().method() !== 'DELETE') { await route.fallback(); return }
    deletes++; state.project.status = 'deleting'
    state.deletions.p1 = { ...waiting, status: 'failed', message: 'Removal needs attention.', error: failure }
    await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ detail: failure }) })
  })
  await page.getByRole('button', { name: `Delete ${project.name}`, exact: true }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Delete project', exact: true }).click()
  await expect(page.getByRole('dialog').getByRole('alert')).toContainText(failure.message)
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(page.getByText('Project removal', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Save', exact: true })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Retry cleanup', exact: true })).toBeVisible()
  await expect(page.getByText('Project deleted', { exact: true })).toHaveCount(0)
  await expect(page.getByRole('navigation', { name: 'Projects', exact: true })).not.toContainText(project.name)
  await expect(page.getByRole('navigation', { name: 'Project cleanup', exact: true })).toContainText(project.name)
  await page.getByRole('button', { name: 'ClipForge workspace home' }).click()
  await expect(page).toHaveURL('/')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  expect(deletes).toBe(1); expect(state.saves).toBe(0)
})

test('an already removed owned-project URL recovers its receipt quietly; an unknown URL never hides another project', async ({ page }) => {
  const state = await setup(page)
  let deletes = 0
  page.on('request', request => { if (request.method() === 'DELETE') deletes++ })
  state.deletedProjects.add('p1'); state.deletions.p1 = removed
  await page.reload()
  await expect(page).toHaveURL('/')
  await expect(page.getByText('Project deleted', { exact: true })).toHaveCount(0)
  const other = { ...project, id: 'p2', name: 'Another source' }
  state.otherProjects.push(other)
  await page.reload()
  await expect(page.getByRole('button', { name: `Delete ${other.name}`, exact: true })).toBeVisible()
  await page.goto('/projects/unknown')
  await expect(page.getByRole('alert').filter({ hasText: 'Test project not found.' })).toBeVisible()
  await expect(page).toHaveURL('/projects/unknown')
  await expect(page.getByRole('button', { name: `Delete ${other.name}`, exact: true })).toBeVisible()
  expect(deletes).toBe(0)
})

test('deleting a pending-upload project resets only its retained upload dialog', async ({ page }) => {
  const unrelated: Project = { ...project, id: 'p3', name: 'Another unfinished project', status: 'uploading' }
  const created: Project = { ...project, id: 'p2', name: 'Retained upload', status: 'uploading' }
  const state = await setup(page, [unrelated])
  let creates = 0
  await page.route(`${apiOrigin}/projects`, async route => {
    if (route.request().method() !== 'POST') { await route.fallback(); return }
    creates++; state.otherProjects.push(created)
    await route.fulfill({ contentType: 'application/json', body: JSON.stringify(created) })
  })
  await page.route(`${apiOrigin}/projects/p2/upload-access`, route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ bucket: 'sources', path: 'p2/source.mp4', token: 'test-signed-upload' }) }))
  await page.route(`${publicUrl}/storage/v1/**`, route => route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ statusCode: '500', error: 'UploadError', message: 'Test upload rejected.' }) }))
  for (const target of [created, unrelated]) await page.route(`${apiOrigin}/projects/${target.id}`, async route => {
    if (route.request().method() !== 'DELETE') { await route.fallback(); return }
    if (target.id === created.id) {
      created.status = 'deleting'; state.deletions[created.id] = { ...waiting, phase: 'queued' }
      await route.fulfill({ status: 202, contentType: 'application/json', body: JSON.stringify(state.deletions[created.id]) })
      return
    }
    state.deletedProjects.add(target.id)
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(removed) })
  })
  await page.getByRole('button', { name: 'New project', exact: true }).click()
  await page.locator('#project-name').fill(created.name)
  await page.locator('#source-file').setInputFiles({ name: 'recording.mp4', mimeType: 'video/mp4', buffer: video })
  await page.getByRole('button', { name: 'Upload & transcribe', exact: true }).click()
  await expect(page.getByRole('dialog').getByRole('alert')).toContainText('Test upload rejected')
  await page.keyboard.press('Escape')
  await page.clock.install(); await page.clock.fastForward(11000)
  await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')))
  await expect(page.getByRole('button', { name: `Delete ${created.name}`, exact: true })).toBeVisible()
  await page.getByRole('button', { name: `Delete ${unrelated.name}`, exact: true }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Delete project', exact: true }).click()
  await expect(page.getByRole('button', { name: `Delete ${unrelated.name}`, exact: true })).toHaveCount(0)
  await page.getByRole('button', { name: 'New project', exact: true }).click()
  await expect(page.locator('#project-name')).toHaveValue(created.name)
  await expect(page.getByRole('dialog').getByRole('heading', { name: 'Resume your upload.' })).toBeVisible()
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: `Delete ${created.name}`, exact: true }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Delete project', exact: true }).click()
  await expect(page.getByRole('button', { name: `Delete ${created.name}`, exact: true })).toHaveCount(0)
  await page.getByRole('button', { name: 'New project', exact: true }).click()
  await expect(page.getByRole('dialog').getByRole('heading', { name: 'Start with your original.' })).toBeVisible()
  await expect(page.locator('#project-name')).toHaveValue('')
  await expect(page.locator('#project-name')).toBeEnabled()
  await expect(page.locator('#source-file')).toBeEnabled()
  expect(creates).toBe(1)
})

test('persisted uploading is incomplete, not active processing, with a project-specific resume action', async ({ page }) => {
  const state = await setup(page)
  state.project.status = 'uploading'; state.project.duration_ms = null; state.project.transcript = null; state.project.latest_version_id = null
  state.jobs = []
  await page.reload()
  await expect(page.locator('main .empty-state .eyebrow')).toHaveText('Upload incomplete')
  await expect(page.getByRole('navigation', { name: 'Projects' })).toContainText('Upload incomplete')
  await expect(page.getByText('Preparing your video', { exact: true })).toHaveCount(0)
  await page.getByRole('button', { name: 'Resume upload', exact: true }).click()
  await expect(page.getByRole('dialog')).toBeVisible()
  await expect(page.locator('#project-name')).toHaveValue(project.name)
  await expect(page.locator('#project-name')).toBeDisabled()
  await expect(page.locator('#source-file')).toBeEnabled()
})

test('upload preflight blocks 72 MiB and 40 MiB plus one byte before product or storage mutations', async ({ page }) => {
  await setup(page)
  let mutations = 0
  page.on('request', request => {
    if ((request.url().startsWith(apiOrigin!) && request.method() === 'POST') || request.url().startsWith(`${publicUrl}/storage/v1/`)) mutations++
  })
  await page.getByRole('button', { name: 'New project', exact: true }).click()
  const dialog = page.getByRole('dialog')
  for (const size of [72 * 1024 * 1024, 40 * 1024 * 1024 + 1]) {
    await page.locator('#source-file').evaluate((input, size) => {
      if (!(input instanceof HTMLInputElement)) throw new Error('File input unavailable')
      const transfer = new DataTransfer()
      transfer.items.add(new File([new Uint8Array(size)], 'recording.mp4', { type: 'video/mp4' }))
      input.files = transfer.files
      input.dispatchEvent(new Event('change', { bubbles: true }))
    }, size)
    await expect(dialog.getByRole('alert')).toContainText('The upload limit is 40 MB')
    await expect(page.locator('#source-file')).toHaveAttribute('aria-invalid', 'true')
    await expect(dialog.getByRole('button', { name: 'Upload & transcribe', exact: true })).toBeDisabled()
    await page.locator('#source-file').setInputFiles({ name: 'recording.mp4', mimeType: 'video/mp4', buffer: video })
    await expect(dialog.getByRole('alert')).toHaveCount(0)
    await expect(page.locator('#source-file')).toHaveAttribute('aria-invalid', 'false')
    await expect(dialog.getByRole('button', { name: 'Upload & transcribe', exact: true })).toBeEnabled()
  }
  expect(mutations).toBe(0)
})

test('motion enrichment scales the drop target only when reduced motion is not requested', async ({ page }) => {
  const dropScale = async () => {
    await page.getByRole('button', { name: 'New project', exact: true }).click()
    const zone = page.locator('.upload-dropzone')
    await zone.dispatchEvent('dragover', { dataTransfer: await page.evaluateHandle(() => new DataTransfer()) })
    await expect(zone).toHaveClass(/dragging/)
    await page.waitForTimeout(500)
    return zone.evaluate(element => getComputedStyle(element).transform)
  }
  await setup(page)
  expect(await dropScale()).toMatch(/^matrix\(1\.02/)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.reload()
  expect(await dropScale()).toBe('none')
})

test('reduced motion disables the ambient gradient and dialogs share editor typography', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await setup(page)
  expect(await page.evaluate(() => getComputedStyle(document.body, '::before').animationName)).toBe('none')
  await page.locator('.workspace-header h1').evaluate(element => document.fonts.ready.then(() => getComputedStyle(element).fontFamily))
  const editorFont = await page.locator('.workspace-header h1').evaluate(element => getComputedStyle(element).fontFamily)
  await page.getByRole('button', { name: 'New project', exact: true }).click()
  const dialog = page.getByRole('dialog')
  const fonts = await dialog.evaluate(element => ({
    dialog: getComputedStyle(element).fontFamily,
    title: getComputedStyle(element.querySelector('[data-slot="dialog-title"]')!).fontFamily,
    input: getComputedStyle(element.querySelector('input')!).fontFamily,
  }))
  expect(fonts.dialog).toBe(editorFont); expect(fonts.title).toBe(editorFont); expect(fonts.input).toBe(editorFont)
})

test('resume reuses the existing project and known storage conflict never overwrites or re-uploads the source', async ({ page }) => {
  const state = await setup(page)
  state.project.status = 'uploading'; state.project.duration_ms = null; state.project.transcript = null; state.project.latest_version_id = null
  state.jobs = []
  let creates = 0, accesses = 0, uploads = 0
  const completionKeys: (string | undefined)[] = []
  await page.route(`${apiOrigin}/projects`, async route => {
    if (route.request().method() !== 'POST') { await route.fallback(); return }
    creates++
    await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ detail: { code: 'unexpected_create', message: 'Resume must not create another project.' } }) })
  })
  await page.route(`${apiOrigin}/projects/p1/upload-access`, route => {
    accesses++
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ bucket: 'clipforge-media', path: state.project.source_key, token: 'test-signed-upload' }) })
  })
  await page.route(`${publicUrl}/storage/v1/**`, route => {
    uploads++
    expect(route.request().headers()['x-upsert']).toBe('false')
    return route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ statusCode: '409', error: 'Duplicate', message: 'The resource already exists' }) })
  })
  const job: Job = { id: 'resume1', project_id: 'p1', type: 'transcribe', status: 'failed', stage: 'inspect', error: { code: 'test_processing', message: 'Existing source reached the validator.' }, result: null }
  await page.route(`${apiOrigin}/projects/p1/upload-complete`, async route => {
    completionKeys.push(route.request().headers()['idempotency-key'])
    if (completionKeys.length === 1) { await route.abort('failed'); return }
    state.project.status = 'failed'; state.jobs = [job]
    await route.fulfill({ status: 202, contentType: 'application/json', body: JSON.stringify(job) })
  })
  await page.reload()
  await page.getByRole('button', { name: 'Resume upload', exact: true }).click()
  const dialog = page.getByRole('dialog')
  await page.locator('#source-file').setInputFiles({ name: 'different.mp4', mimeType: 'video/mp4', buffer: video })
  await expect(dialog.getByRole('alert')).toContainText('Choose recording.mp4')
  await expect(dialog.getByRole('button', { name: 'Resume upload', exact: true })).toBeDisabled()
  await page.locator('#source-file').setInputFiles({ name: 'recording.mp4', mimeType: 'video/mp4', buffer: video })
  await dialog.getByRole('button', { name: 'Resume upload', exact: true }).click()
  await expect(dialog.getByRole('alert')).toContainText('Retry resumes this upload')
  await expect(page.locator('#source-file')).toBeDisabled()
  await dialog.getByRole('button', { name: 'Resume upload', exact: true }).click()
  await expect(page.getByText('Existing source reached the validator.', { exact: false })).toBeVisible()
  expect(creates).toBe(0); expect(accesses).toBe(1); expect(uploads).toBe(1)
  expect(completionKeys).toHaveLength(2)
  expect(completionKeys[0]).toBeTruthy(); expect(completionKeys[1]).toBe(completionKeys[0])
  expect(state.project.source_key).toBe(project.source_key)
})

test('recovered suggestions stay local; overlapping cuts merge; explicit save and chosen-version export', async ({ page }) => {
  const state = await setup(page)
  await page.getByRole('tab', { name: 'AI suggestions' }).click()
  await page.getByRole('button', { name: 'Accept all', exact: true }).click()
  await expect(page.getByText('Unsaved changes', { exact: true })).toBeVisible()
  await expect(page.locator('#cut-0-start')).toHaveValue('2')
  await expect(page.locator('#cut-0-end')).toHaveValue('4')
  expect(state.saves).toBe(0)
  await page.getByRole('button', { name: 'Undo last cut edit' }).click()
  await expect(page.locator('#cut-0-start')).toHaveCount(0)
  await page.getByRole('button', { name: 'Redo cut edit' }).click()
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page.getByText('Version saved', { exact: true })).toBeVisible()
  expect(state.saves).toBe(1)
  await expect(page.getByText('Unsaved changes', { exact: true })).toHaveCount(0)
  await page.getByRole('button', { name: 'Export MP4', exact: true }).click()
  await expect(page.getByRole('link', { name: 'Download MP4', exact: false })).toBeVisible()
  expect(state.exports).toEqual(['v2'])
  const accessibility = await new AxeBuilder({ page }).analyze()
  expect(accessibility.violations).toEqual([])
  await page.evaluate(() => window.scrollTo(0, 0))
  await page.screenshot({ path: '.\\test-results\\workspace-desktop.png', fullPage: true })
  await page.reload()
  await expect(page.getByRole('link', { name: 'Download MP4', exact: false })).toBeVisible()
  await expect(page.locator('#cut-0-start')).toHaveValue('2')
})

test('background refetch and save conflicts never replace dirty cuts; navigation is guarded', async ({ page }) => {
  const state = await setup(page)
  await page.getByRole('tab', { name: 'AI suggestions' }).click()
  await page.getByRole('button', { name: 'Accept all', exact: true }).click()
  state.project.latest_version_id = 'v-other'
  state.versions.unshift({ ...originalVersion, id: 'v-other', removals: [{ start_ms: 5000, end_ms: 6000 }] })
  await page.clock.install()
  await page.clock.fastForward(11000)
  await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')))
  await expect.poll(() => state.projectReads).toBeGreaterThan(1)
  await expect(page.locator('#cut-0-start')).toHaveValue('2')
  state.conflict = true
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page.getByRole('alert').filter({ hasText: 'Your draft is safe' })).toBeVisible()
  await expect(page.locator('#cut-0-start')).toHaveValue('2')
  await page.getByRole('button', { name: 'ClipForge workspace home' }).click()
  await expect(page.getByRole('dialog')).toBeVisible()
  await page.getByRole('button', { name: 'Keep editing' }).click()
  await expect(page.locator('#cut-0-start')).toHaveValue('2')
  await page.getByRole('button', { name: 'Sign out', exact: true }).click()
  await expect(page.getByRole('dialog')).toBeVisible()
  await page.getByRole('button', { name: 'Keep editing' }).click()
  expect(await page.evaluate(() => {
    const event = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(event)
    return event.defaultPrevented
  })).toBe(true)
})

test('mobile workspace and upload dialog support keyboard focus with no horizontal overflow', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await setup(page)
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  await page.getByRole('button', { name: 'New project', exact: true }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toBeVisible()
  await page.getByLabel('Project name').fill('Keyboard upload')
  const accessibility = await new AxeBuilder({ page }).analyze()
  expect(accessibility.violations).toEqual([])
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'New project', exact: true })).toBeFocused()
  await page.screenshot({ path: '.\\test-results\\workspace-mobile.png', fullPage: true })
})

test('sign-in forms expose labels and confirmation flows without product requests', async ({ page }) => {
  await page.route(`${apiOrigin}/health`, route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ status: 'setup_required', message: 'Apply the schema.' }) }))
  await page.route(`${publicUrl}/auth/v1/signup**`, route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ id: userId, email: 'editor@example.test', identities: [] }) }))
  await page.goto('/')
  await page.getByRole('tab', { name: 'Create account' }).click()
  await page.getByLabel('Email', { exact: true }).fill('editor@example.test')
  await page.getByLabel('Password', { exact: true }).fill('test-password-123')
  await page.getByRole('button', { name: 'Create account', exact: true }).click()
  await expect(page.getByText('Check your inbox to confirm your email', { exact: false })).toBeVisible()
  const accessibility = await new AxeBuilder({ page }).analyze()
  expect(accessibility.violations).toEqual([])
})

test('expired source access refresh preserves position and edited preview jumps past removals', async ({ page }) => {
  await setup(page)
  let sourceReads = 0
  await page.route(`${apiOrigin}/projects/p1/source-access`, route => {
    sourceReads++
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify({
      url: `http://127.0.0.1:5173/test-source.webm?access=${sourceReads}`,
      expires_at: new Date(Date.now() + (sourceReads === 1 ? 35000 : 3600000)).toISOString(),
    }) })
  })
  await page.getByRole('button', { name: 'Refresh private playback URL' }).click()
  const player = page.getByLabel('Original source video player')
  await expect(player).toHaveAttribute('src', /access=1/)
  await expect.poll(() => player.evaluate((element: HTMLVideoElement) => element.readyState)).toBeGreaterThan(0)
  await page.getByRole('button', { name: 'This is a long pause.', exact: false }).click()
  await expect.poll(() => player.evaluate((element: HTMLVideoElement) => element.currentTime)).toBeCloseTo(2, 2)
  await page.clock.install()
  await page.clock.fastForward(6000)
  await expect.poll(() => sourceReads).toBeGreaterThan(1)
  await expect.poll(() => player.evaluate((element: HTMLVideoElement) => element.currentTime)).toBeCloseTo(2, 2)
  await page.getByRole('tab', { name: 'AI suggestions' }).click()
  await page.getByRole('button', { name: 'Accept all', exact: true }).click()
  await page.getByRole('tab', { name: 'Edited preview', exact: true }).click()
  await expect.poll(() => page.getByLabel('Edited preview video player').evaluate((element: HTMLVideoElement) => element.currentTime)).toBeCloseTo(4, 2)
})

test('upload retry does not re-upload the source and reuses upload-complete idempotency key', async ({ page }) => {
  await setup(page)
  const p2: Project = { ...project, id: 'p2', name: 'Retry recording', status: 'failed', latest_version_id: null, transcript: null, duration_ms: null }
  let uploads = 0
  const completionKeys: (string | undefined)[] = []
  await page.route(`${apiOrigin}/projects`, route => route.request().method() === 'POST'
    ? route.fulfill({ contentType: 'application/json', body: JSON.stringify({ ...p2, status: 'uploading' }) })
    : route.fulfill({ contentType: 'application/json', body: JSON.stringify([project, p2]) }))
  await page.route(`${apiOrigin}/projects/p2`, route => route.fulfill({ contentType: 'application/json', body: JSON.stringify(p2) }))
  await page.route(`${apiOrigin}/projects/p2/jobs`, route => route.fulfill({ contentType: 'application/json', body: '[]' }))
  await page.route(`${apiOrigin}/projects/p2/upload-access`, route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ bucket: 'sources', path: 'p2/source.mp4', token: 'test-signed-upload' }) }))
  await page.route(`${publicUrl}/storage/v1/**`, route => {
    uploads++
    expect(route.request().headers()['x-upsert']).toBe('false')
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ Key: 'sources/p2/source.mp4' }) })
  })
  const job: Job = { id: 'upload1', project_id: 'p2', type: 'transcribe', status: 'failed', stage: 'inspect', error: { code: 'invalid_media', message: 'Test processing failure is visible.' }, result: null }
  await page.route(`${apiOrigin}/projects/p2/upload-complete`, route => {
    completionKeys.push(route.request().headers()['idempotency-key'])
    return completionKeys.length === 1
      ? route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ detail: { code: 'temporarily_unavailable', message: 'Retry the job submission.' } }) })
      : route.fulfill({ status: 202, contentType: 'application/json', body: JSON.stringify(job) })
  })
  await page.route(`${apiOrigin}/jobs/upload1`, route => route.fulfill({ contentType: 'application/json', body: JSON.stringify(job) }))
  await page.getByRole('button', { name: 'New project', exact: true }).click()
  await page.getByLabel('Project name').fill('Retry recording')
  await page.locator('#source-file').setInputFiles({ name: 'recording.mp4', mimeType: 'video/mp4', buffer: video })
  await page.getByRole('button', { name: 'Upload & transcribe' }).click()
  await expect(page.getByRole('alert').filter({ hasText: 'Retry the job submission' })).toBeVisible()
  await page.getByRole('dialog').getByRole('button', { name: 'Resume upload', exact: true }).click()
  await expect(page.getByText('Test processing failure is visible.', { exact: false })).toBeVisible()
  expect(uploads).toBe(1)
  expect(completionKeys).toHaveLength(2)
  expect(completionKeys[0]).toBeTruthy()
  expect(completionKeys[1]).toBe(completionKeys[0])
})

test('uncertain save retry reuses its key and receives one immutable logical version', async ({ page }) => {
  const state = await setup(page)
  await page.getByRole('tab', { name: 'AI suggestions' }).click()
  await page.getByRole('button', { name: 'Accept all', exact: true }).click()
  state.failSaveResponse = true
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page.getByRole('alert').filter({ hasText: 'Cannot reach the ClipForge API' })).toBeVisible()
  await expect(page.getByText('Unsaved changes', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page.getByText('Version saved', { exact: true })).toBeVisible()
  expect(state.saveKeys).toHaveLength(2)
  expect(state.saveKeys[0]).toBeTruthy()
  expect(state.saveKeys[1]).toBe(state.saveKeys[0])
  expect(state.versions).toHaveLength(2)
})

test('failed-source processing retries preserve the source and distinguish a fresh job from response retries', async ({ page }) => {
  const state = await setup(page)
  const sourceKey = state.project.source_key
  state.project.status = 'failed'
  state.project.duration_ms = null
  state.project.transcript = null
  const oldJob: Job = { id: 'original-transcribe', project_id: 'p1', type: 'transcribe', status: 'failed', stage: 'inspect', error: { code: 'unsupported_media', message: 'Original processing failed.' }, result: null }
  state.jobs.unshift(oldJob)
  const submittedKeys: (string | undefined)[] = []
  const logicalJobs = new Map<string, Job>()
  const postPaths: string[] = []
  page.on('request', request => { if (request.method() === 'POST') postPaths.push(new URL(request.url()).pathname) })
  await page.route(`${apiOrigin}/projects/p1/upload-complete`, async route => {
    const key = route.request().headers()['idempotency-key']
    submittedKeys.push(key)
    if (!key) throw new Error('Processing retry requires an idempotency key')
    let job = logicalJobs.get(key)
    if (!job) {
      job = { ...oldJob, id: `retry-${logicalJobs.size + 1}`, status: 'queued', stage: 'transcribe', error: null }
      logicalJobs.set(key, job); state.jobs.unshift(job)
    }
    state.project.status = 'processing'
    if (submittedKeys.length === 1) { await route.abort('failed'); return }
    await route.fulfill({ status: 202, contentType: 'application/json', body: JSON.stringify(job) })
  })
  await page.reload()
  await expect(page.getByRole('button', { name: 'Retry processing', exact: true })).toBeVisible()
  expect(submittedKeys).toHaveLength(0)
  await page.getByRole('button', { name: 'Retry processing', exact: true }).click()
  await expect(page.getByRole('alert').filter({ hasText: 'Cannot reach the ClipForge API' })).toBeVisible()
  await page.getByRole('button', { name: 'Retry processing', exact: true }).click()
  await expect(page.getByText('Video processing queued', { exact: true })).toBeVisible()
  expect(submittedKeys[1]).toBe(submittedKeys[0])
  expect(logicalJobs.size).toBe(1)
  expect(logicalJobs.values().next().value?.id).not.toBe(oldJob.id)
  const failedRetry = state.jobs.find(job => job.id === 'retry-1')
  if (!failedRetry) throw new Error('Expected retried job')
  failedRetry.status = 'failed'; failedRetry.error = { code: 'worker_failed', message: 'Retry worker failure is visible.' }
  state.project.status = 'failed'
  await expect(page.getByText('Retry worker failure is visible.', { exact: false })).toBeVisible()
  await page.getByRole('button', { name: 'Retry processing', exact: true }).click()
  await expect.poll(() => submittedKeys.length).toBe(3)
  expect(submittedKeys[2]).not.toBe(submittedKeys[0])
  expect(logicalJobs.size).toBe(2)
  expect(state.project.source_key).toBe(sourceKey)
  expect(postPaths).toEqual(Array(3).fill('/projects/p1/upload-complete'))
})

test('an unchanged original does not create another saved version after edits are removed', async ({ page }) => {
  const state = await setup(page)
  const save = page.getByRole('button', { name: 'Save', exact: true })
  await expect(save).toBeDisabled()
  await page.getByLabel('Version to edit').click()
  await page.getByRole('option', { name: 'Original video', exact: true }).click()
  await expect(save).toBeDisabled()
  await page.locator('#new-cut-start').fill('1')
  await page.locator('#new-cut-end').fill('2')
  await page.getByRole('button', { name: 'Add cut', exact: true }).click()
  await expect(save).toBeEnabled()
  await page.getByRole('button', { name: 'Restore removal 1', exact: true }).click()
  await expect(save).toBeDisabled()
  await page.locator('#new-cut-start').fill('1')
  await page.locator('#new-cut-end').fill('2')
  await page.getByRole('button', { name: 'Add cut', exact: true }).click()
  await page.getByRole('button', { name: 'Revert to original', exact: true }).click()
  await expect(save).toBeDisabled()
  expect(state.saves).toBe(0)
  expect(state.versions).toHaveLength(1)
})

test('the first uncut version can be saved without permitting another identical original save', async ({ page }) => {
  const state = await setup(page)
  state.project.latest_version_id = null
  state.versions = []
  await page.reload()
  const save = page.getByRole('button', { name: 'Save', exact: true })
  await expect(save).toBeEnabled()
  await save.click()
  await expect(page.getByText('Version saved', { exact: true })).toBeVisible()
  await expect(save).toBeDisabled()
  await page.getByLabel('Version to edit').click()
  await page.getByRole('option', { name: 'Original video', exact: true }).click()
  await expect(save).toBeDisabled()
  expect(state.saves).toBe(1)
  expect(state.versions).toHaveLength(1)
  expect(state.versions[0].removals).toEqual([])
})

test('restoring original can save a changed latest version even when an older uncut version exists', async ({ page }) => {
  const state = await setup(page)
  state.project.latest_version_id = 'edited-latest'
  state.versions.unshift({
    ...originalVersion, id: 'edited-latest', removals: [{ start_ms: 1000, end_ms: 2000 }],
  })
  await page.reload()
  await expect(page.locator('#cut-0-start')).toHaveValue('1')
  await page.getByRole('button', { name: 'Revert to original', exact: true }).click()
  const save = page.getByRole('button', { name: 'Save', exact: true })
  await expect(save).toBeEnabled()
  await save.click()
  await expect(page.getByText('Version saved', { exact: true })).toBeVisible()
  await expect(save).toBeDisabled()
  expect(state.saves).toBe(1)
  expect(state.versions).toHaveLength(3)
  expect(state.versions[0].removals).toEqual([])
  expect(state.versions[1].removals).toEqual([{ start_ms: 1000, end_ms: 2000 }])
})

test('original reset is undoable, keeps saved versions and only persists when Save is clicked', async ({ page }) => {
  const state = await setup(page)
  state.versions[0].removals = [{ start_ms: 1000, end_ms: 2000 }]
  const sourceKey = state.project.source_key
  await page.reload()
  await expect(page.locator('#cut-0-start')).toHaveValue('1')
  await page.getByRole('button', { name: 'Revert to original', exact: true }).click()
  const resetToast = page.locator('[data-sonner-toast]').filter({ hasText: 'Original restored' })
  await expect(resetToast).toHaveCount(1)
  await expect(page.locator('#cut-0-start')).toHaveCount(0)
  await expect(page.getByLabel('Version to edit')).toContainText('Original video')
  await expect(page.getByLabel('Saved version to export')).toContainText('Version 1')
  await expect(page.getByText('Unsaved changes', { exact: true })).toBeVisible()
  expect(state.saves).toBe(0)
  await resetToast.getByRole('button', { name: 'Undo', exact: true }).click()
  await expect(page.locator('#cut-0-start')).toHaveValue('1')
  await expect(page.getByLabel('Version to edit')).toContainText('Version 1')
  await page.getByLabel('Version to edit').click()
  await page.getByRole('option', { name: 'Original video', exact: true }).click()
  await expect(page.locator('#cut-0-start')).toHaveCount(0)
  await expect(resetToast).toHaveCount(1)
  await resetToast.getByRole('button', { name: 'Undo', exact: true }).click()
  await expect(page.locator('#cut-0-start')).toHaveValue('1')
  await page.getByRole('button', { name: 'Redo cut edit', exact: true }).click()
  await expect(page.locator('#cut-0-start')).toHaveCount(0)
  await expect(resetToast).toHaveCount(0)
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page.getByText('Version saved', { exact: true })).toBeVisible()
  await expect(page.getByLabel('Version to edit')).toContainText('Version 2')
  expect(state.versions).toHaveLength(2)
  expect(state.versions[0].removals).toEqual([])
  expect(state.versions[1].removals).toEqual([{ start_ms: 1000, end_ms: 2000 }])
  expect(state.project.source_key).toBe(sourceKey)
})

test('job toasts notify initiated operations once, never recovered history or background refetches', async ({ page }) => {
  const state = await setup(page)
  await page.getByRole('tab', { name: 'AI suggestions' }).click()
  await expect(page.getByText('Remove a long pause.', { exact: true })).toBeVisible()
  await expect(page.locator('[data-sonner-toast]')).toHaveCount(0)
  const job: Job = { ...suggested, id: 'suggest2', status: 'queued', stage: 'analyze', result: null }
  let jobReads = 0
  await page.route(`${apiOrigin}/projects/p1/suggestions`, route => {
    state.jobs.unshift(job)
    return route.fulfill({ status: 202, contentType: 'application/json', body: JSON.stringify(job) })
  })
  await page.route(`${apiOrigin}/jobs/suggest2`, route => {
    jobReads++
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify(job) })
  })
  await page.getByRole('button', { name: 'Request new suggestions', exact: true }).click()
  await expect(page.getByText('Finding suggestions...', { exact: true })).toBeVisible()
  job.status = 'succeeded'; job.stage = 'complete'; job.result = structuredClone(suggested.result)
  const readyToast = page.locator('[data-sonner-toast]').filter({ hasText: 'Suggestions ready' })
  await expect(readyToast).toHaveCount(1)
  await readyToast.getByRole('button', { name: 'Close toast', exact: true }).click()
  await expect(readyToast).toHaveCount(0)
  const previousReads = jobReads
  await page.clock.install()
  await page.clock.fastForward(11000)
  await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')))
  await expect.poll(() => jobReads).toBeGreaterThan(previousReads)
  await expect(readyToast).toHaveCount(0)
  await page.getByRole('button', { name: 'Export MP4', exact: true }).click()
  const exportToast = page.locator('[data-sonner-toast]').filter({ hasText: 'Export ready to download' })
  await expect(exportToast).toHaveCount(1)
  await expect(page.getByRole('link', { name: 'Download MP4', exact: false })).toBeVisible()
  await exportToast.getByRole('button', { name: 'Close toast', exact: true }).click()
  await page.clock.fastForward(11000)
  await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')))
  await expect(exportToast).toHaveCount(0)
  await page.reload()
  await expect(page.getByRole('link', { name: 'Download MP4', exact: false })).toBeVisible()
  await expect(page.locator('[data-sonner-toast]')).toHaveCount(0)
  expect(state.exports).toHaveLength(1)
})

test('dropping a file applies the same validation as choosing one', async ({ page }) => {
  await setup(page)
  await page.getByRole('button', { name: 'New project', exact: true }).click()
  const dialog = page.getByRole('dialog')
  const drop = (size: number) => dialog.locator('.upload-dropzone').evaluate((zone, size) => {
    const transfer = new DataTransfer()
    transfer.items.add(new File([new Uint8Array(size)], 'dropped.mp4', { type: 'video/mp4' }))
    zone.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: transfer }))
    zone.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer }))
  }, size)
  await drop(40 * 1024 * 1024 + 1)
  await expect(dialog.getByRole('alert')).toContainText('The upload limit is 40 MB')
  await expect(dialog.locator('.upload-dropzone')).toHaveClass(/invalid/)
  await drop(1024)
  await expect(dialog.getByRole('alert')).toHaveCount(0)
  await expect(dialog.locator('.upload-dropzone')).toHaveClass(/has-file/)
  await expect(dialog.getByRole('button', { name: 'Upload & transcribe', exact: true })).toBeEnabled()
})

test('desktop first viewport keeps version selection and Export MP4 reachable without scrolling', async ({ page }) => {
  await setup(page)
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto('/projects/p1')
  const exportButton = page.getByRole('button', { name: 'Export MP4' })
  await expect(exportButton).toBeVisible()
  for (const target of [exportButton, page.getByRole('combobox', { name: 'Saved version to export' }), page.getByRole('button', { name: 'Save', exact: true })]) {
    const box = await target.boundingBox()
    expect(box).not.toBeNull()
    expect(box!.y + box!.height).toBeLessThanOrEqual(900)
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
})

test('color contrast passes on populated editor, hint tooltip, upload dialog and processing states', async ({ page }) => {
  const state = await setup(page)
  test.setTimeout(90_000)
  const contrast = async () => expect((await new AxeBuilder({ page }).withRules(['color-contrast']).analyze()).violations).toEqual([])
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto('/projects/p1')
  await page.getByRole('tab', { name: 'Transcript' }).waitFor()
  await page.getByRole('tab', { name: 'AI suggestions' }).click()
  await page.getByRole('button', { name: 'Sign out' }).hover()
  await page.getByText('Sign out', { exact: true }).waitFor()
  await contrast()
  await page.getByRole('tab', { name: 'Transcript' }).click()
  await contrast()
  await page.getByRole('button', { name: 'Select range to cut' }).click()
  const track = (await page.getByRole('group', { name: /Source timeline/ }).boundingBox())!
  await page.mouse.move(track.x + track.width * 0.2, track.y + 10); await page.mouse.down(); await page.mouse.move(track.x + track.width * 0.5, track.y + 10)
  await contrast()
  await page.mouse.up()
  await expect(page.getByRole('slider', { name: 'Cut 1 start' })).toBeVisible()
  await contrast()
  await page.getByRole('button', { name: 'New project', exact: true }).click()
  await page.locator('#source-file').evaluate(input => {
    if (!(input instanceof HTMLInputElement)) return
    const transfer = new DataTransfer()
    transfer.items.add(new File([new Uint8Array(41 * 1024 * 1024)], 'huge.mp4', { type: 'video/mp4' }))
    input.files = transfer.files
    input.dispatchEvent(new Event('change', { bubbles: true }))
  })
  await expect(page.getByRole('dialog').getByRole('alert')).toBeVisible()
  await contrast()
  await page.keyboard.press('Escape')
  state.project.status = 'processing'; state.project.duration_ms = null; state.project.transcript = null; state.project.latest_version_id = null
  state.jobs = [{ id: 'tr1', project_id: 'p1', type: 'transcribe', status: 'running', stage: 'transcribe', error: null, result: null }]
  await page.reload()
  await expect(page.getByRole('list', { name: 'Processing steps' })).toBeVisible()
  await contrast()
})

test('dragging on the timeline creates one undoable cut; Escape and tiny drags commit nothing', async ({ page }) => {
  await setup(page)
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto('/projects/p1')
  await page.getByRole('button', { name: 'Select range to cut' }).click()
  const box = (await page.getByRole('group', { name: /Source timeline/ }).boundingBox())!
  const x = (fraction: number) => box.x + box.width * fraction
  const y = box.y + box.height / 2
  await page.mouse.move(x(0.25), y); await page.mouse.down(); await page.mouse.move(x(0.4), y); await page.mouse.move(x(0.5), y)
  await page.keyboard.press('Escape'); await page.mouse.up()
  await expect(page.getByText('Nothing removed yet.')).toBeVisible()
  await page.mouse.move(x(0.6), y); await page.mouse.down(); await page.mouse.move(x(0.601), y); await page.mouse.up()
  await expect(page.getByText('Nothing removed yet.')).toBeVisible()
  await page.mouse.move(x(0.25), y); await page.mouse.down(); await page.mouse.move(x(0.4), y); await page.mouse.move(x(0.5), y); await page.mouse.up()
  await expect(page.locator('#cut-0-start')).toHaveValue('2')
  await expect(page.locator('#cut-0-end')).toHaveValue('4')
  await page.getByRole('button', { name: 'Undo last cut edit' }).click()
  await expect(page.getByText('Nothing removed yet.')).toBeVisible()
})

test('timeline handles adjust a cut by drag and keyboard, clamp, merge and protect the whole source', async ({ page }) => {
  await setup(page)
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto('/projects/p1')
  await page.getByRole('button', { name: 'Select range to cut' }).click()
  const box = (await page.getByRole('group', { name: /Source timeline/ }).boundingBox())!
  const x = (fraction: number) => box.x + box.width * fraction
  const y = box.y + box.height / 2
  await page.mouse.move(x(0.25), y); await page.mouse.down(); await page.mouse.move(x(0.5), y); await page.mouse.up()
  await page.getByRole('button', { name: 'Done selecting' }).click()
  const end = page.getByRole('slider', { name: 'Cut 1 end' })
  await end.press('ArrowRight')
  await expect(page.locator('#cut-0-end')).toHaveValue('4.1')
  const endBox = (await end.boundingBox())!
  await page.mouse.move(endBox.x + endBox.width / 2, y); await page.mouse.down(); await page.mouse.move(x(0.75), y); await page.mouse.up()
  await expect(page.locator('#cut-0-end')).toHaveValue('6')
  await page.getByRole('slider', { name: 'Cut 1 start' }).press('Home')
  await page.getByRole('button', { name: 'Undo last cut edit' }).click()
  await expect(page.locator('#cut-0-end')).toHaveValue('4.1')
  await page.getByRole('slider', { name: 'Cut 1 start' }).focus()
  for (let i = 0; i < 25; i++) await page.keyboard.press('ArrowLeft')
  await expect(page.locator('#cut-0-start')).toHaveValue('0')
  await end.focus()
  for (let i = 0; i < 3; i++) await page.keyboard.press('Shift+ArrowRight')
  await page.keyboard.press('Shift+ArrowRight')
  await page.keyboard.press('Shift+ArrowRight')
  await expect(page.getByRole('alert').filter({ hasText: 'Keep at least some of the video' })).toBeVisible()
})

test('upload checks video length before any request: 5:00 allowed, longer or unreadable blocked, replacement re-checks', async ({ page }) => {
  await setup(page)
  const writes: string[] = []
  page.on('request', request => { if (request.method() !== 'GET' && request.method() !== 'OPTIONS') writes.push(`${request.method()} ${request.url()}`) })
  await page.goto('/')
  await page.getByRole('button', { name: 'New project', exact: true }).click()
  const dialog = page.getByRole('dialog')
  const submit = dialog.getByRole('button', { name: 'Upload & transcribe', exact: true })
  await page.locator('#project-name').fill('Length check')
  const choose = (name: string, bytes = 1024) => page.locator('#source-file').setInputFiles({ name, mimeType: 'video/mp4', buffer: Buffer.alloc(bytes, 1) })
  await page.evaluate(() => { (window as unknown as { __probeSeconds: number }).__probeSeconds = 300 })
  await choose('exact.mp4')
  await expect(submit).toBeEnabled()
  await page.evaluate(() => { (window as unknown as { __probeSeconds: number }).__probeSeconds = 300.6 })
  await choose('long.mp4')
  await expect(dialog.getByRole('alert')).toContainText('limit is 5 minutes')
  await expect(submit).toBeDisabled()
  await page.evaluate(() => { (window as unknown as { __probeSeconds: number }).__probeSeconds = 60 })
  await choose('short.mp4')
  await expect(dialog.getByRole('alert')).toHaveCount(0)
  await expect(submit).toBeEnabled()
  await page.evaluate(() => { (window as unknown as { __realProbe: boolean }).__realProbe = true })
  await choose('broken.mp4')
  await expect(dialog.getByRole('alert')).toContainText(/could not be read|took too long/)
  await expect(submit).toBeDisabled()
  expect(writes).toEqual([])
})
