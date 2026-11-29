import { useCallback, useEffect, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Film, RefreshCw, Scissors } from 'lucide-react'
import { api, errorMessage } from '@/lib/api'
import type { Range } from '@/lib/contracts'
import { formatTime, nextRetainedSource, outputToSource, rangeDuration, sourceToOutput } from '@/lib/cuts'
import { Button } from '@/components/ui/button'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { ErrorNotice } from './auth'

type Props = {
  projectId: string; duration: number; kept: Range[]; cuts: Range[]
  seek: { time: number; serial: number } | null
  onTime: (time: number) => void
}
export function Player({ projectId, duration, kept, cuts, seek, onTime }: Props) {
  const [mode, setMode] = useState('source')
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
        <Button size="icon-sm" variant="ghost" aria-label="Refresh private playback URL" onClick={() => void refresh()}><RefreshCw size={14} /></Button></div>
      <div className="source-track" role="img" aria-label="Source timeline, red regions will be removed. Edit the numbered ranges below to adjust boundaries.">
        {cuts.map(r => <span className="cut-region" key={r.start_ms} style={{ left: `${r.start_ms / duration * 100}%`, width: `${(r.end_ms - r.start_ms) / duration * 100}%` }} />)}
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
