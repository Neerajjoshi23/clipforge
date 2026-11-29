import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const session = vi.hoisted(() => vi.fn())
vi.mock('@supabase/supabase-js', () => ({ createClient: () => ({ auth: { getSession: session } }) }))
describe('validated API boundary', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.stubEnv('VITE_SUPABASE_URL', 'https://example.supabase.co')
    vi.stubEnv('VITE_SUPABASE_PUBLISHABLE_KEY', 'public-test-key')
    vi.stubEnv('VITE_API_URL', 'http://127.0.0.1:8000')
    session.mockResolvedValue({ data: { session: { access_token: 'test-session' } }, error: null })
  })
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs() })
  it('passes cancellation signals and rejects malformed AI-derived timestamps', async () => {
    const controller = new AbortController()
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      id: 'j1', project_id: 'p1', type: 'suggest', status: 'succeeded', stage: 'done', error: null,
      result: { suggestions: [{ id: 's1', start_ms: 1.2, end_ms: 10, reason: 'Pause' }] },
    }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const { api } = await import('./client')
    await expect(api.job('j1', controller.signal)).rejects.toThrow('invalid data')
    expect(fetchMock.mock.calls[0][1].signal).toBe(controller.signal)
    expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe('Bearer test-session')
  })
  it('preserves abort errors rather than presenting a fake server failure', async () => {
    const controller = new AbortController()
    controller.abort()
    const abort = new DOMException('Aborted', 'AbortError')
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(abort))
    const { api } = await import('./client')
    await expect(api.projects(controller.signal)).rejects.toBe(abort)
  })
  it('uses saved-version IDs, explicit save bodies and supplied idempotency keys', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      id: 'v2', project_id: 'p1', base_version_id: 'v1', removals: [], created_at: '2026-01-01T00:00:00Z',
    }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const { api } = await import('./client')
    await api.save('p1', 'v1', 'v1', [], 'stable-key')
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ base_version_id: 'v1', expected_latest_version_id: 'v1', removals: [] })
    expect(fetchMock.mock.calls[0][1].headers['Idempotency-Key']).toBe('stable-key')
  })
  it('saves accepted AI cuts without suggestion metadata or changing the draft', async () => {
    const removals = [{ start_ms: 0, end_ms: 500 }, { start_ms: 1000, end_ms: 2000 }]
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      id: 'v1', project_id: 'p1', base_version_id: null, removals, created_at: '2026-01-01T00:00:00Z',
    }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const { api } = await import('./client')
    const { createDraft, draftReducer } = await import('@/utils/draft')
    const suggestion = { id: 's1', reason: 'Repeated explanation', start_ms: 1000, end_ms: 2000 }
    const draft = draftReducer(createDraft('p1', 5000, null), {
      type: 'edit', cuts: [{ start_ms: 0, end_ms: 500 }, suggestion],
    })
    await api.save('p1', null, null, draft.cuts, 'stable-ai-save')
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      base_version_id: null, expected_latest_version_id: null, removals,
    })
    expect(fetchMock.mock.calls[0][1].headers['Idempotency-Key']).toBe('stable-ai-save')
    expect(draft.cuts[1]).toEqual(suggestion)
  })
  it('surfaces setup errors and requires authentication for project requests', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ detail: { code: 'setup_required', message: 'Apply the ClipForge schema.' } }), { status: 503 }))
    vi.stubGlobal('fetch', fetchMock)
    const { api } = await import('./client')
    await expect(api.projects()).rejects.toThrow('Apply the ClipForge schema.')
    session.mockResolvedValue({ data: { session: null }, error: null })
    await expect(api.projects()).rejects.toThrow('Sign in')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
  it('distinguishes pending from confirmed deletion without a body or idempotency key', async () => {
    const result = { status: 'pending', message: 'Waiting for upload links to expire.', purge_after: '2026-12-01T00:00:00Z', error: null }
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(result), { status: 202 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ...result, status: 'deleted' }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ...result, status: 'deleted' }), { status: 202 }))
    vi.stubGlobal('fetch', fetchMock)
    const { api } = await import('./client')
    expect((await api.deleteProject('p1')).status).toBe('pending')
    expect((await api.deleteProject('p1')).status).toBe('deleted')
    await expect(api.deleteProject('p1')).rejects.toThrow('inconsistent deletion status')
    const options = fetchMock.mock.calls[0][1]
    expect(options.method).toBe('DELETE')
    expect(options.body).toBeUndefined()
    expect(options.headers['Idempotency-Key']).toBeUndefined()
    expect(options.headers['Content-Type']).toBeUndefined()
  })
  it('polls deletion with GET cancellation and rejects malformed purge times', async () => {
    const controller = new AbortController()
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      status: 'pending', message: 'Waiting.', purge_after: 'not-an-ISO-time', error: null,
    }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const { api } = await import('./client')
    await expect(api.deletion('p1', controller.signal)).rejects.toThrow('invalid data')
    expect(fetchMock.mock.calls[0][0]).toMatch(/\/projects\/p1\/deletion$/)
    expect(fetchMock.mock.calls[0][1].method).toBe('GET')
    expect(fetchMock.mock.calls[0][1].signal).toBe(controller.signal)
  })
  it('accepts legacy and phased receipts but never treats a complete phase as confirmed deletion', async () => {
    const pending = { status: 'pending', message: 'Cleanup requested.', purge_after: '2026-12-01T00:00:00Z', error: null }
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(pending), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ...pending, phase: null }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ...pending, phase: 'initial_cleanup' }), { status: 202 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ...pending, phase: 'complete' }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ...pending, phase: 'unrecognized' }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ...pending, status: 'deleted', phase: 'complete' }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const { api } = await import('./client')
    expect((await api.deletion('p1')).phase).toBeUndefined()
    expect((await api.deletion('p1')).phase).toBeNull()
    expect(await api.deleteProject('p1')).toMatchObject({ status: 'pending', phase: 'initial_cleanup' })
    await expect(api.deletion('p1')).rejects.toThrow('Complete cleanup requires confirmed deletion')
    await expect(api.deletion('p1')).rejects.toThrow('invalid data')
    expect(await api.deletion('p1')).toMatchObject({ status: 'deleted', phase: 'complete' })
  })
})
