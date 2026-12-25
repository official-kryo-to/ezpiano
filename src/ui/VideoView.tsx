/**
 * Video to MIDI, by the picture: finds the drawn piano in a falling-notes video, lets you check the
 * guide lines, and reads the notes from the falling bars and the lit keys (the Python video reader).
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { RawNote } from '../engine/types'
import { cleanError, desktop, fileFromPath, type OpenedVideo, type ReadNotes, type VideoKeyboard, type VideoSource } from '../lib/desktop'
import { fmtTime, useEscape } from './controls'
import { IconBack, IconCheck, IconX } from './icons'

/** A video on this PC, or a YouTube link to download first. */
export type VideoInput = VideoSource | { url: string }

interface Props {
  input: VideoInput
  /** the notes, ready to practise */
  onDone: (r: { notes: RawNote[]; duration: number; audio: File | null; method: string; source: VideoSource }) => void
  /** use the sound of the video with the audio model instead */
  onListen: (file: File) => void
  onBack: () => void
  /** start over with the same video after it could not be opened */
  onRetry: () => void
}

const NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B']
const WHITE = [0, 2, 4, 5, 7, 9, 11]
const BLACK_BASE: Record<number, number> = { 1: 1, 3: 2, 6: 4, 8: 5, 10: 6 }
const BLACK_OFFSET: Record<number, number> = { 1: -0.1, 3: 0.1, 6: -0.13, 8: 0, 10: 0.13 }

const noteName = (m: number) => `${NAMES[m % 12]}${Math.floor(m / 12) - 1}`
const isBlack = (m: number) => m % 12 in BLACK_BASE
const whiteIndex = (m: number) => Math.floor(m / 12) * 7 + WHITE.indexOf(m % 12)
const WHITE_KEYS = Array.from({ length: 88 }, (_, i) => i + 21).filter((m) => !isBlack(m))

/** x of the middle of a key, the same way the video reader works it out */
function keyCenter(kb: VideoKeyboard, m: number) {
  const width = (kb.right - kb.left) / (whiteIndex(kb.last) - whiteIndex(kb.first) + 1)
  const pc = m % 12
  const pos = isBlack(m) ? Math.floor(m / 12) * 7 + BLACK_BASE[pc] + (kb.offsets?.[pc] ?? BLACK_OFFSET[pc]) : whiteIndex(m) + 0.5
  return kb.left + (pos - whiteIndex(kb.first)) * width
}

type Edge = 'left' | 'right' | 'top' | 'split'
const EDGES: { edge: Edge; tag: string; label: string }[] = [
  { edge: 'top', tag: 'Top of the keys', label: 'Top of the keys' },
  { edge: 'split', tag: 'End of the black keys', label: 'Lower end of the black keys' },
  { edge: 'left', tag: 'Left', label: 'Left end of the piano' },
  { edge: 'right', tag: 'Right', label: 'Right end of the piano' },
]
/** how far the left and right lines stick out above the keys, for their tags */
const TAG = 30
type Phase = 'downloading' | 'opening' | 'reading' | 'ready'

export function VideoView({ input, onDone, onListen, onBack, onRetry }: Props) {
  const [source, setSource] = useState<VideoSource | null>('url' in input ? null : input)
  const [video, setVideo] = useState<OpenedVideo | null>(null)
  const [stageText, setStageText] = useState<string | null>(null)
  const [kb, setKb] = useState<VideoKeyboard | null>(null)
  const [phase, setPhase] = useState<Phase>('url' in input ? 'downloading' : 'opening')
  const [progress, setProgress] = useState<number | null>(null)
  const [result, setResult] = useState<ReadNotes | null>(null)
  const [stale, setStale] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [hint, setHint] = useState<string | null>(null)
  const [audio, setAudio] = useState<File | null | undefined>(undefined) // undefined while it is being copied
  const canvas = useRef<HTMLCanvasElement>(null)
  const image = useRef<HTMLImageElement | null>(null)
  const stage = useRef<HTMLDivElement>(null)
  const [box, setBox] = useState({ w: 0, h: 0 })
  const [dragging, setDragging] = useState<Edge | null>(null)

  const read = useCallback(async (k: VideoKeyboard) => {
    setPhase('reading')
    setProgress(0)
    setError(null)
    setHint(null)
    try {
      const r = await desktop!.detect(k)
      setResult(r)
      setStale(false)
    } catch (e) {
      const msg = cleanError(e)
      if (msg !== 'Cancelled.') setError(msg)
    } finally {
      setPhase('ready')
      setProgress(null)
    }
  }, [])

  useEffect(() => {
    let alive = true
    const off = desktop!.onProgress((p) => {
      if (!alive) return
      setProgress(p.value)
      if (p.stage === 'download') setStageText(p.text ?? null)
    })
    ;(async () => {
      try {
        let source: VideoSource
        if ('url' in input) {
          source = await desktop!.downloadYouTube(input.url)
          if (!alive) return
          setSource(source)
          setPhase('opening')
          setProgress(null)
        } else source = input
        const v = await desktop!.openVideo(source.path)
        if (!alive) return
        const img = new Image()
        img.src = v.preview
        await img.decode().catch(() => {})
        image.current = img
        setVideo(v)
        setKb(v.keyboard)
        // the sound, for listening along and for the audio model (YouTube downloads bring it as its own file)
        const sound = source.audioPath ? Promise.resolve(source.audioPath) : desktop!.extractAudio(source.path)
        sound
          .then((p) => (p ? fileFromPath(p) : null))
          .then((f) => alive && setAudio(f), () => alive && setAudio(null))
        if (v.found) await read(v.keyboard)
        else {
          setPhase('ready')
          setHint("I could not find the piano by myself. Drag the yellow lines onto it, then press \"Read the notes\".")
        }
      } catch (e) {
        if (!alive) return
        setPhase('ready')
        setError(cleanError(e))
      }
    })()
    return () => {
      alive = false
      off()
      void desktop!.cancel()
    }
  }, [input, read])

  /* ---- the picture, as large as the window allows, with the guide lines ---- */

  useLayoutEffect(() => {
    const el = stage.current!
    const ro = new ResizeObserver(([e]) => setBox({ w: e.contentRect.width, h: e.contentRect.height }))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  /** screen pixels per video pixel */
  const k = video ? Math.min(box.w / video.width, box.h / video.height) : 0

  useEffect(() => {
    const c = canvas.current
    const img = image.current
    if (!c || !img || !video || !kb || k <= 0) return
    const w = video.width * k
    const h = video.height * k
    const dpr = window.devicePixelRatio || 1
    c.width = Math.round(w * dpr)
    c.height = Math.round(h * dpr)
    const g = c.getContext('2d')!
    g.setTransform(dpr, 0, 0, dpr, 0, 0)
    g.drawImage(img, 0, 0, w, h)
    g.lineWidth = 1.5
    for (let m = kb.first; m <= kb.last; m++) {
      const x = keyCenter(kb, m) * k
      g.strokeStyle = isBlack(m) ? '#ff4d5e' : '#2f7bff'
      g.beginPath()
      g.moveTo(x, (isBlack(m) ? kb.top : kb.split) * k)
      g.lineTo(x, (isBlack(m) ? kb.split : kb.bottom) * k)
      g.stroke()
    }
  }, [video, kb, k])

  const changeKb = (next: VideoKeyboard) => {
    setKb(next)
    if (result) setStale(true)
  }

  /** Put one line at a place in the video (in video pixels), kept in a sensible order. */
  const moveEdge = (edge: Edge, to: number) => {
    if (!kb || !video) return
    const x = Math.min(Math.max(to, 0), video.width)
    const y = Math.round(Math.min(Math.max(to, 0), video.height - 1))
    const next = { ...kb }
    if (edge === 'left') next.left = Math.min(x, kb.right - 100)
    else if (edge === 'right') next.right = Math.max(x, kb.left + 100)
    else if (edge === 'top') next.top = Math.min(Math.max(y, 40), kb.split - 8)
    else {
      next.split = Math.min(Math.max(y, kb.top + 8), video.height - 6)
      next.bottom = Math.max(kb.bottom, next.split + 5)
    }
    if (next[edge] !== kb[edge]) changeKb(next)
  }

  const guide = ({ edge, tag, label }: (typeof EDGES)[number]) => {
    if (!kb || !video) return null
    const upright = edge === 'left' || edge === 'right'
    const w = video.width * k
    const at = kb[edge] * k
    const x0 = Math.max(1, kb.left * k)
    const x1 = Math.min(w - 1, kb.right * k)
    const top = Math.max(0, kb.top * k - TAG)
    return (
      <div
        key={edge}
        className={`guide ${edge} ${upright ? 'upright' : 'level'} ${dragging === edge ? 'dragging' : ''}`}
        style={upright ? { left: Math.min(Math.max(at, 1), w - 1), top, height: kb.bottom * k - top } : { top: at, left: x0, width: x1 - x0 }}
        role="slider"
        tabIndex={busy ? -1 : 0}
        aria-disabled={busy}
        aria-label={label}
        aria-orientation={upright ? 'horizontal' : 'vertical'}
        aria-valuemin={0}
        aria-valuemax={upright ? video.width : video.height}
        aria-valuenow={Math.round(kb[edge])}
        onPointerDown={(e) => {
          if (busy || e.button !== 0) return
          e.currentTarget.setPointerCapture(e.pointerId)
          setDragging(edge)
        }}
        onPointerMove={(e) => {
          if (dragging !== edge) return
          const r = canvas.current!.getBoundingClientRect()
          moveEdge(edge, (upright ? e.clientX - r.left : e.clientY - r.top) / k)
        }}
        onPointerUp={() => setDragging(null)}
        onPointerCancel={() => setDragging(null)}
        onLostPointerCapture={() => setDragging(null)}
        onKeyDown={(e) => {
          const dir = e.key === (upright ? 'ArrowRight' : 'ArrowDown') ? 1 : e.key === (upright ? 'ArrowLeft' : 'ArrowUp') ? -1 : 0
          if (!dir || busy) return
          e.preventDefault()
          moveEdge(edge, kb[edge] + dir * (e.shiftKey ? 10 : 1))
        }}
      >
        <span className="guide-tag">{tag}</span>
      </div>
    )
  }

  /** The picture stays the same, so notes already read can move along without reading again. */
  const octave = (n: number) => {
    if (!kb || kb.first + 12 * n < 0 || kb.last + 12 * n > 127) return
    setKb({ ...kb, first: kb.first + 12 * n, last: kb.last + 12 * n })
    if (result) setResult({ ...result, notes: result.notes.map(([m, s, e, v, h]) => [m + 12 * n, s, e, v, h]) })
  }

  const practise = () => {
    if (!result || !video || !source) return
    const notes: RawNote[] = result.notes.map(([pitch, start, end, velocity, hand]) => ({ pitch, start, end, velocity, hand: hand ? 'L' : 'R' }))
    onDone({ notes, duration: video.duration, audio: audio ?? null, method: result.method, source })
  }

  const busy = phase !== 'ready'
  const pct = progress == null ? null : Math.round(progress * 100)
  const hands = result ? new Set(result.notes.map((n) => n[4])).size : 0
  const agreement = result ? Math.round(result.agreement * 100) : 0
  const both = !!result?.method.includes('+')
  useEscape(onBack, !busy)

  type Step = { label: string; state: 'done' | 'active' | 'failed' | ''; detail?: string }
  const failed = !!error && !busy
  const steps: Step[] = [
    {
      label: 'Find the piano',
      state: phase === 'opening' ? 'active' : video ? (video.found || result ? 'done' : '') : failed && source ? 'failed' : '',
      detail: video && !video.found && !result ? 'needs your help' : undefined,
    },
    {
      label: 'Read the notes',
      state: phase === 'reading' ? 'active' : failed && video ? 'failed' : result && !stale ? 'done' : '',
      detail: phase === 'reading' && pct != null ? `${pct}%` : undefined,
    },
  ]
  if ('url' in input)
    steps.unshift({
      label: 'Download the video',
      state: phase === 'downloading' ? 'active' : source ? 'done' : 'failed',
      detail: phase === 'downloading' && pct != null ? `${pct}%` : undefined,
    })
  const status =
    phase === 'downloading' ? (stageText ?? 'Downloading from YouTube…') : phase === 'opening' ? 'Looking for the piano…' : phase === 'reading' ? 'Reading the notes from the picture…' : ''

  const listen = () => {
    if (!audio) return
    const name = `${(source?.title ?? 'Video').replace(/[\\/:*?"<>|]+/g, ' ')}${audio.name.slice(audio.name.lastIndexOf('.'))}`
    onListen(new File([audio], name, { type: audio.type }))
  }

  return (
    <main className="workspace video-view" aria-busy={busy}>
      <header className="work-head">
        <button className="icon-btn" onClick={onBack} aria-label={busy ? 'Cancel and go back' : 'Back to start'} title="Back">
          <IconBack />
        </button>
        <div className="work-title">
          <h1 title={source?.title}>{source?.title ?? ('url' in input ? input.url : '')}</h1>
          <div className="meta num">
            <span>Video to MIDI</span>
            {video && <span>{fmtTime(video.duration)}</span>}
          </div>
        </div>
      </header>

      <div className="video-stage" ref={stage}>
        {video ? (
          <div className={`video-frame ${busy ? 'busy' : ''}`} style={{ width: video.width * k, height: video.height * k }}>
            <canvas ref={canvas} role="img" aria-label="A picture from the video, with a red line on every black key and a blue line on every white key" />
            {kb && EDGES.map(guide)}
          </div>
        ) : (
          <div className="video-blank">
            {busy ? (
              <>
                <span className="spinner" aria-hidden />
                <strong>{status}</strong>
                <span className="muted">{phase === 'downloading' ? 'The video is saved on this PC.' : 'This takes a few seconds.'}</span>
              </>
            ) : (
              <>
                <strong>The video could not be opened</strong>
                <p className="video-error" role="alert">
                  {error}
                </p>
                <button className="btn btn-secondary" onClick={onRetry}>
                  Try again
                </button>
              </>
            )}
          </div>
        )}
      </div>

      <aside className="side" aria-label="Reading the video">
        <div className="side-scroll">
          <section className="panel">
            <ol className="stages">
              {steps.map((s) => (
                <li key={s.label} className={`stage ${s.state}`}>
                  <span className="mark">{s.state === 'done' ? <IconCheck size={12} /> : s.state === 'failed' ? <IconX size={12} /> : null}</span>
                  <span>{s.label}</span>
                  <span className="stage-detail num">{s.detail}</span>
                </li>
              ))}
            </ol>
            {busy && (
              <div className="reading">
                <div className={`bar ${pct == null ? 'indeterminate' : ''}`} role="progressbar" aria-label={status} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct ?? undefined}>
                  <div style={{ width: `${pct ?? 30}%` }} />
                </div>
                <p className="kb-note" role="status">
                  {status}
                </p>
              </div>
            )}
            {hint && !error && <p className="notice">{hint}</p>}
            {error && video && (
              <p className="notice err" role="alert">
                {error}
              </p>
            )}
          </section>

          {result && !busy && !stale && (
            <section className="panel" aria-labelledby="found-h">
              <h3 id="found-h" className="num">
                {result.notes.length} notes{hands > 1 ? ' in two hands' : ''}
              </h3>
              {both ? (
                <>
                  <div className="ctl-label">
                    <span>Agreement</span>
                    <span className="num">{agreement}%</span>
                  </div>
                  <div className="bar agree" role="img" aria-label={`Agreement ${agreement}%`}>
                    <div style={{ width: `${agreement}%` }} />
                  </div>
                  <p className="kb-note">
                    ezpiano reads the video twice: once from the falling bars, once from the keys lighting up. Agreement is the share of notes that both
                    readings found. The rest is worked out from the two together, so give it a listen first.
                  </p>
                </>
              ) : (
                <p className="kb-note">
                  Read from the {result.method} only.
                  {result.agreement > 0
                    ? ` The falling bars and the lit keys agreed on just ${agreement}%, so this video is harder to read. Listen to it before you learn it.`
                    : ' There was no second reading to check it against, so listen to it before you learn it.'}
                </p>
              )}
            </section>
          )}

          {kb && (
            <section className="panel" aria-labelledby="lines-h">
              <h3 id="lines-h">Guide lines</h3>
              <p className="kb-note">Drag the yellow lines until they fit the piano. Arrow keys move a selected line too.</p>
              <div className="legend">
                <span>
                  <i className="swatch black-key" />
                  on black keys
                </span>
                <span>
                  <i className="swatch white-key" />
                  on white keys
                </span>
              </div>
              <div className="key-range">
                <label>
                  First key
                  <select value={kb.first} disabled={busy} onChange={(e) => changeKb({ ...kb, first: Number(e.target.value) })}>
                    {WHITE_KEYS.filter((m) => m <= kb.last - 12 || m === kb.first).map((m) => (
                      <option key={m} value={m}>
                        {noteName(m)}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  Last key
                  <select value={kb.last} disabled={busy} onChange={(e) => changeKb({ ...kb, last: Number(e.target.value) })}>
                    {WHITE_KEYS.filter((m) => m >= kb.first + 12 || m === kb.last).map((m) => (
                      <option key={m} value={m}>
                        {noteName(m)}
                      </option>
                    ))}
                  </select>
                </label>
                <span className="kb-note num">{kb.last - kb.first + 1} keys</span>
              </div>
              <div className="ctl">
                <span className="ctl-label">Sounds too high or too low?</span>
                <div className="ctl-row">
                  <button className="btn btn-secondary btn-sm" disabled={busy || kb.first - 12 < 0} onClick={() => octave(-1)}>
                    Octave lower
                  </button>
                  <button className="btn btn-secondary btn-sm" disabled={busy || kb.last + 12 > 127} onClick={() => octave(1)}>
                    Octave higher
                  </button>
                </div>
              </div>
            </section>
          )}

          {video && (
            <section className="panel" aria-labelledby="sound-h">
              <h3 id="sound-h">Not a falling-notes video?</h3>
              <p className="kb-note">
                {audio === null ? 'This video has no sound, so only the picture can be read.' : 'The piano model can listen to its sound instead.'}
              </p>
              {audio !== null && (
                <button className="btn btn-secondary btn-sm" disabled={busy || !audio} onClick={listen}>
                  {audio === undefined ? 'Getting the sound…' : 'Use the sound'}
                </button>
              )}
            </section>
          )}
        </div>

        {kb && (
          <div className="side-actions">
            {stale && !busy && <p className="kb-note">The lines changed. Read the notes again to use them.</p>}
            <button className={`btn ${result && !stale ? 'btn-secondary' : 'btn-primary'}`} disabled={busy} onClick={() => read(kb)}>
              {result ? 'Read again' : 'Read the notes'}
            </button>
            {result && (
              <button className={`btn ${stale ? 'btn-secondary' : 'btn-primary'}`} disabled={busy || stale || !result.notes.length} onClick={practise}>
                Practise it
              </button>
            )}
          </div>
        )}
      </aside>
    </main>
  )
}
