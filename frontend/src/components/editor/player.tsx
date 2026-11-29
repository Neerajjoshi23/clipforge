import { useCallback, useEffect, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Film, RefreshCw, Scissors } from 'lucide-react'
import { api, errorMessage } from '@/api/client'
import type { Range } from '@/api/contracts'
import { formatTime, nextRetainedSource, outputToSource, rangeDuration, sourceToOutput } from '@/utils/cuts'
import { Button } from '@/components/ui/button'
import { Tip } from '@/components/ui/tooltip'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { ErrorNotice } from '@/components/shared/error-notice'

type Drag = { kind: 'new'; anchor: number; at: number } | { kind: 'start' | 'end'; index: number; anchor: number; at: number }
const MIN_SELECTION_MS = 100
type Props = {
  projectId: string; duration: number; kept: Range[]; cuts: Range[]
  seek: { time: number; serial: number } | null
  onTime: (time: number) => void
  onEditCuts: (cuts: Range[]) => void
}
export function Player({ projectId, duration, kept, cuts, seek, onTime, onEditCuts }: Props) {
  const [mode, setMode] = useState('source')
  const [cutMode, setCutMode] = useState(false)
  const [drag, setDrag] = useState<Drag | null>(null)
  const track = useRef<HTMLDivElement>(null)
  const msAt = (clientX: number) => {
    const rect = track.current?.getBoundingClientRect()
    if (!rect || rect.width <= 0) return 0
    return Math.round(Math.min(1, Math.max(0, (clientX - rect.left) / rect.width)) * duration)
  }
  const preview = (d: Drag): Range | null => {
    if (d.kind === 'new') return { start_ms: Math.min(d.anchor, d.at), end_ms: Math.max(d.anchor, d.at) }
    const r = cuts[d.index]
    if (!r) return null
    return d.kind === 'start' ? { start_ms: Math.max(0, Math.min(d.at, r.end_ms - 1)), end_ms: r.end_ms } : { start_ms: r.start_ms, end_ms: Math.min(duration, Math.max(d.at, r.start_ms + 1)) }
  }
  const cancelDrag = () => setDrag(null)
  const finishDrag = () => {
    if (!drag) return
    const range = preview(drag)
    setDrag(null)
    if (!range) return
    if (drag.kind === 'new') { if (range.end_ms - range.start_ms >= MIN_SELECTION_MS) onEditCuts([...cuts, range]) }
    else if (range.start_ms !== cuts[drag.index].start_ms || range.end_ms !== cuts[drag.index].end_ms) onEditCuts(cuts.map((c, i) => i === drag.index ? range : c))
  }
  useEffect(() => {
    if (!drag) return
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') { event.stopPropagation(); setDrag(null) } }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [drag])
  const [time, setTime] = useState(0)
  const [mediaError, setMediaError] = useState<string | null>(null)
  const video = useRef<HTMLVideoElement>(null)
  const resume = useRef({ time: 0, playing: false })
  const refreshedForError = useRef(false)
  const source = useQuery({
    queryKey: ['source', projectId], queryFn: ({ signal }) => api.source(projectId, signal), retry: 1,
    refetchInterval: query => query.state.status !== 'error' && query.state.data ? Math.max(1000, Date.parse(query.state.data.expires_at) - Date.now() - 30000) : false,
    refetchIntervalInBackground: true, refetchOnWindowFocus: true, staleTime: 15000,
  })
  const outputDuration = rangeDuration(kept)
  const activeUrl = source.data ? new URL(source.data.url).href : null
  const edited = mode === 'edited'
  const shownTime = edited ? sourceToOutput(time, kept) : time
  const shownDuration = edited ? outputDuration : duration
  const sync = useCallback(() => {
    const element = video.current
    if (!element || element.readyState === 0 || element.currentSrc !== activeUrl) return
    let position = element.currentTime * 1000
    if (edited) {
      const next = nextRetainedSource(position, kept)
      if (next === null) {
        element.pause()
        const end = kept.at(-1)?.end_ms ?? duration
        if (Math.abs(position - end) > 1) element.currentTime = end / 1000
        position = end
      } else if (Math.abs(next - position) > 1) {
        element.currentTime = next / 1000; position = next
      }
    }
    resume.current = { time: position, playing: !element.paused }
    setTime(position); onTime(position)
  }, [edited, kept, duration, onTime, activeUrl])
  useEffect(() => {
    let frame = 0
    const tick = () => { if (video.current && !video.current.paused) sync(); frame = requestAnimationFrame(tick) }
    frame = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(frame)
  }, [sync])
  useEffect(() => {
    if (!seek || !video.current) return
    setMode('source')
    video.current.currentTime = seek.time / 1000
    resume.current.time = seek.time
  }, [seek])
  useEffect(() => { if (edited) sync() }, [edited, sync])
  async function refresh() {
    if (video.current) resume.current = { time: video.current.currentTime * 1000, playing: !video.current.paused }
    setMediaError(null)
    await source.refetch()
  }
  return <section className="player-panel panel">
    <div className="panel-heading"><div><span className="eyebrow">Preview</span><h2>{edited ? 'Your edit' : 'Original video'}</h2></div>
      <Tabs value={mode} onValueChange={setMode}><TabsList><TabsTrigger value="source">Original</TabsTrigger><TabsTrigger value="edited">Edited preview</TabsTrigger></TabsList></Tabs>
    </div>
    <div className="video-stage">
      {source.data ? <video ref={video} src={source.data.url} controls preload="metadata" aria-label={edited ? 'Edited preview video player' : 'Original source video player'}
        onTimeUpdate={sync} onSeeking={sync}
        onPlay={() => {
          const element = video.current
          if (edited && element && element.currentTime * 1000 >= (kept.at(-1)?.end_ms ?? duration)) element.currentTime = (kept[0]?.start_ms ?? 0) / 1000
        }}
        onLoadedMetadata={() => {
          const element = video.current
          if (!element) return
          element.currentTime = resume.current.time / 1000
          if (resume.current.playing) element.play().catch(cause => setMediaError(`Playback could not resume: ${errorMessage(cause)}`))
          sync()
        }}
        onError={() => {
          if (!refreshedForError.current) { refreshedForError.current = true; void refresh() }
          else setMediaError('The source could not be played. Refresh access or check whether the MP4 is browser-compatible.')
        }} /> : <div className="video-placeholder"><Film size={42} /><p>{source.isPending ? 'Requesting private playback access...' : 'Playback unavailable'}</p></div>}
      <span className="source-label"><span className="status-dot" />{edited ? 'Edited preview' : 'Original video'}</span>
    </div>
    {source.error && <ErrorNotice message={errorMessage(source.error)} retry={() => void source.refetch()} />}
    {mediaError && <ErrorNotice message={mediaError} retry={() => { refreshedForError.current = false; void refresh() }} />}
    <div className="timeline">
      <div className="timeline-meta"><span><Scissors size={14} /> {cuts.length} removal{cuts.length === 1 ? '' : 's'}</span><span className="mono">{formatTime(shownTime)} <span className="muted">/ {formatTime(shownDuration)}</span></span>
        <Tip label="Refresh private playback link"><Button size="icon-sm" variant="ghost" aria-label="Refresh private playback URL" onClick={() => void refresh()}><RefreshCw size={14} /></Button></Tip></div>
      <div className="cut-toolbar">
        <Tip label={cutMode ? 'Stop selecting and go back to seeking' : 'Drag across the timeline to mark a range to remove'}>
          <Button size="sm" variant={cutMode ? 'default' : 'outline'} aria-pressed={cutMode} onClick={() => { cancelDrag(); setCutMode(on => !on) }}><Scissors size={14} /> {cutMode ? 'Done selecting' : 'Select range to cut'}</Button>
        </Tip>
        <span className="fine-print" aria-live="polite">{drag ? `${formatTime(preview(drag)!.start_ms)} - ${formatTime(preview(drag)!.end_ms)} (${((preview(drag)!.end_ms - preview(drag)!.start_ms) / 1000).toFixed(1)}s)` : cutMode ? 'Drag on the timeline, release to remove. Esc cancels.' : 'Drag the red handles to adjust a cut. Numeric fields below stay available.'}</span>
      </div>
      <div ref={track} className={`source-track${cutMode ? ' selecting' : ''}`} role="group" aria-label="Source timeline. Red regions will be removed."
        onPointerDown={event => {
          if (!cutMode || event.button !== 0) return
          const at = msAt(event.clientX)
          event.currentTarget.setPointerCapture(event.pointerId)
          setDrag({ kind: 'new', anchor: at, at })
        }}
        onPointerMove={event => { if (drag) setDrag({ ...drag, at: msAt(event.clientX) }) }}
        onPointerUp={() => finishDrag()}
        onPointerCancel={cancelDrag}>
        {cuts.map((r, index) => {
          const shown = drag && drag.kind !== 'new' && drag.index === index ? preview(drag)! : r
          return <span key={index}>
            <span className="cut-region" style={{ left: `${shown.start_ms / duration * 100}%`, width: `${(shown.end_ms - shown.start_ms) / duration * 100}%` }} />
            {(['start', 'end'] as const).map(edge => <span key={edge} className="cut-handle" role="slider" tabIndex={0} aria-orientation="horizontal"
              aria-label={`Cut ${index + 1} ${edge}`} aria-valuemin={0} aria-valuemax={duration} aria-valuenow={r[`${edge}_ms`]} aria-valuetext={formatTime(r[`${edge}_ms`])}
              style={{ left: `${shown[`${edge}_ms`] / duration * 100}%` }}
              onPointerDown={event => { if (event.button !== 0) return; event.stopPropagation(); event.currentTarget.setPointerCapture(event.pointerId); setDrag({ kind: edge, index, anchor: r[`${edge}_ms`], at: r[`${edge}_ms`] }) }}
              onKeyDown={event => {
                const step = event.shiftKey ? 1000 : 100
                const delta = event.key === 'ArrowLeft' || event.key === 'ArrowDown' ? -step : event.key === 'ArrowRight' || event.key === 'ArrowUp' ? step : 0
                if (!delta) return
                event.preventDefault()
                const moved = r[`${edge}_ms`] + delta
                const range = edge === 'start' ? { ...r, start_ms: Math.max(0, Math.min(moved, r.end_ms - 1)) } : { ...r, end_ms: Math.min(duration, Math.max(moved, r.start_ms + 1)) }
                if (range.start_ms !== r.start_ms || range.end_ms !== r.end_ms) onEditCuts(cuts.map((c, i) => i === index ? range : c))
              }} />)}
          </span>
        })}
        {drag?.kind === 'new' && <span className="cut-region cut-draft" style={{ left: `${preview(drag)!.start_ms / duration * 100}%`, width: `${(preview(drag)!.end_ms - preview(drag)!.start_ms) / duration * 100}%` }} />}
        <span className="playhead" style={{ left: `${Math.min(100, time / duration * 100)}%` }} />
      </div>
      <input className="seek-slider" type="range" min={0} max={shownDuration} step={1} value={Math.min(shownTime, shownDuration)} aria-label={edited ? 'Edited preview position' : 'Source position'}
        onChange={event => {
          const position = Number(event.target.value)
          if (video.current) { video.current.currentTime = (edited ? outputToSource(position, kept) : position) / 1000; sync() }
        }} />
      <div className="timeline-labels"><span>00:00</span><span>{edited ? 'Preview joins are approximate.' : 'Red sections are cut from your edit.'}</span><span>{formatTime(duration)}</span></div>
    </div>
  </section>
}
