/**
 * Video to MIDI, by the picture: finds the drawn piano in a falling-notes video, lets you check the
 * guide lines, and reads the notes from the falling bars and the lit keys (the Python video reader).
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { RawNote } from '../engine/types'
import { cleanError, desktop, fileFromPath, type OpenedVideo, type ReadNotes, type VideoKeyboard, type VideoSource } from '../lib/desktop'
import { fmtTime } from './controls'
import { IconBack } from './icons'

/** A video on this PC, or a YouTube link to download first. */
export type VideoInput = VideoSource | { url: string }

interface Props {
  input: VideoInput
  /** the notes, ready to practise */
  onDone: (r: { notes: RawNote[]; duration: number; audio: File | null; method: string; source: VideoSource }) => void
  /** use the sound of the video with the audio model instead */
  onListen: (file: File) => void
  onBack: () => void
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
type Phase = 'downloading' | 'opening' | 'reading' | 'ready'

export function VideoView({ input, onDone, onListen, onBack }: Props) {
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
  const drag = useRef<Edge | null>(null)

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
          setHint("I could not find the piano by myself. Drag the yellow lines onto it, then press 'Read the notes'.")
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

  /* ---- the picture with the guide lines ---- */

  const draw = useCallback(() => {
    const c = canvas.current
    const img = image.current
    if (!c || !img || !video || !kb) return
    const w = c.clientWidth
    const k = w / video.width
    const h = video.height * k
    const dpr = window.devicePixelRatio || 1
    c.width = Math.round(w * dpr)
    c.height = Math.round(h * dpr)
    c.style.height = `${h}px`
    const g = c.getContext('2d')!
    g.setTransform(dpr, 0, 0, dpr, 0, 0)
    g.drawImage(img, 0, 0, w, h)
    g.lineWidth = 1
    for (let m = kb.first; m <= kb.last; m++) {
      const x = keyCenter(kb, m) * k
      g.strokeStyle = isBlack(m) ? '#ff4d5e' : '#2f7bff'
      g.beginPath()
      if (isBlack(m)) {
        g.moveTo(x, kb.top * k)
        g.lineTo(x, kb.split * k)
      } else {
        g.moveTo(x, kb.split * k)
        g.lineTo(x, kb.bottom * k)
      }
      g.stroke()
    }
    const x0 = Math.max(1, kb.left * k)
    const x1 = Math.min(w - 1, kb.right * k)
    g.strokeStyle = '#ffd23f'
    g.lineWidth = 2
    g.beginPath()
    g.moveTo(x0, kb.top * k)
    g.lineTo(x0, kb.bottom * k)
    g.moveTo(x1, kb.top * k)
    g.lineTo(x1, kb.bottom * k)
    g.moveTo(x0, kb.top * k)
    g.lineTo(x1, kb.top * k)
    g.moveTo(x0, kb.split * k)
    g.lineTo(x1, kb.split * k)
    g.stroke()
  }, [video, kb])

  useEffect(() => {
    draw()
    window.addEventListener('resize', draw)
    return () => window.removeEventListener('resize', draw)
  }, [draw])

  const changeKb = (next: VideoKeyboard) => {
    setKb(next)
    if (result) setStale(true)
  }

  const scale = () => (canvas.current && video ? canvas.current.clientWidth / video.width : 1)
  const pointer = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const r = e.currentTarget.getBoundingClientRect()
    return { x: e.clientX - r.left, y: e.clientY - r.top }
  }

  const onDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!kb || phase !== 'ready') return
    const { x, y } = pointer(e)
    const k = scale()
    const near: Record<Edge, number> = {
      left: Math.abs(x - kb.left * k),
      right: Math.abs(x - kb.right * k),
      top: Math.abs(y - kb.top * k),
      split: Math.abs(y - kb.split * k),
    }
    const edge = (Object.keys(near) as Edge[]).reduce((a, b) => (near[b] < near[a] ? b : a))
    if (near[edge] < 12) {
      drag.current = edge
      e.currentTarget.setPointerCapture(e.pointerId)
    }
  }

  const onMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const edge = drag.current
    if (!edge || !kb || !video) return
    const { x: px, y: py } = pointer(e)
    const k = scale()
    const x = Math.min(Math.max(px / k, 0), video.width)
    const y = Math.round(Math.min(Math.max(py / k, 0), video.height - 1))
    const next = { ...kb }
    if (edge === 'left') next.left = Math.min(x, kb.right - 100)
    else if (edge === 'right') next.right = Math.max(x, kb.left + 100)
    else if (edge === 'top') next.top = Math.min(Math.max(y, 40), kb.split - 8)
    else {
      next.split = Math.min(Math.max(y, kb.top + 8), video.height - 6)
      next.bottom = Math.max(kb.bottom, next.split + 5)
    }
    changeKb(next)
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

  return (
    <main className="page">
      <section className="card glass" aria-busy={busy}>
        <div className="card-head">
          <div>
            <h2>Video to MIDI</h2>
            <p className="muted" style={{ marginTop: 4, wordBreak: 'break-word' }}>
              {source?.title ?? ('url' in input ? input.url : '')}
              {video && <span className="faint"> · {fmtTime(video.duration)}</span>}
            </p>
          </div>
          <button className="btn btn-secondary" onClick={onBack}>
            <IconBack /> {busy ? 'Cancel' : 'Back'}
          </button>
        </div>

        {video ? (
          <canvas
            ref={canvas}
            className="video-preview"
            onPointerDown={onDown}
            onPointerMove={onMove}
            onPointerUp={() => (drag.current = null)}
            aria-label="A picture from the video with guide lines on the piano"
          />
        ) : (
          <div className="video-preview empty-preview">
            <span className="muted">{phase === 'downloading' ? 'Getting the video…' : error ? 'No picture' : 'Looking for the piano…'}</span>
          </div>
        )}

        {kb && (
          <>
            <p className="muted" style={{ marginTop: 'var(--s2)' }}>
              Piano from <b>{noteName(kb.first)}</b> to <b>{noteName(kb.last)}</b>, {kb.last - kb.first + 1} keys. Red lines belong on black keys,
              blue lines on white keys.
            </p>
            <div className="video-controls">
              <label>
                First white key{' '}
                <select
                  value={kb.first}
                  disabled={busy}
                  onChange={(e) => {
                    const first = Number(e.target.value)
                    if (kb.last - first >= 12) changeKb({ ...kb, first })
                  }}
                >
                  {WHITE_KEYS.map((m) => (
                    <option key={m} value={m}>
                      {noteName(m)}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Last white key{' '}
                <select
                  value={kb.last}
                  disabled={busy}
                  onChange={(e) => {
                    const last = Number(e.target.value)
                    if (last - kb.first >= 12) changeKb({ ...kb, last })
                  }}
                >
                  {WHITE_KEYS.map((m) => (
                    <option key={m} value={m}>
                      {noteName(m)}
                    </option>
                  ))}
                </select>
              </label>
              <button className="btn btn-secondary" disabled={busy} onClick={() => octave(-1)}>
                Octave lower
              </button>
              <button className="btn btn-secondary" disabled={busy} onClick={() => octave(1)}>
                Octave higher
              </button>
            </div>
            <p className="field-help">
              Lines in the wrong place? Drag the yellow lines to the left, right and top of the piano and to the bottom of the black keys, then read
              the notes again. Wrong octave? The notes move along right away.
            </p>
          </>
        )}

        {busy && (
          <div style={{ marginTop: 'var(--s3)' }}>
            <div className="progress-top num">
              <span>
                {phase === 'downloading' ? (stageText ?? 'Downloading from YouTube…') : phase === 'opening' ? 'Looking for the piano…' : 'Reading the notes from the picture…'}
              </span>
              <span>{pct != null && `${pct}%`}</span>
            </div>
            <div className={`bar ${pct == null ? 'indeterminate' : ''}`} role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct ?? undefined}>
              <div style={{ width: `${pct ?? 30}%` }} />
            </div>
          </div>
        )}

        {hint && !error && <p className="notice">{hint}</p>}
        {error && (
          <p className="notice err" role="alert" style={{ whiteSpace: 'pre-line' }}>
            {error}
          </p>
        )}
        {result && !busy && (
          <p className={`notice ${stale ? '' : 'ok'}`}>
            {stale ? (
              "The lines changed. Press 'Read the notes again' to use them."
            ) : (
              <>
                <b>{result.notes.length} notes</b>
                {hands > 1 ? ' in two hands (by colour)' : ''}, read from the {result.method}.
                {result.method.startsWith('falling notes +') && ` Both ways of reading agree on ${Math.round(result.agreement * 100)}%.`}
                {!result.method.startsWith('falling notes +') && result.agreement > 0 && ' This video is harder to read, so listen to it before you learn it.'}
              </>
            )}
          </p>
        )}

        <div className="actions">
          <button
            className="btn btn-ghost"
            disabled={busy || !audio}
            title={audio === null ? 'This video has no sound' : 'Turn the sound of the video into notes with the piano model'}
            onClick={() => audio && onListen(new File([audio], `${(source?.title ?? 'Video').replace(/[\\/:*?"<>|]+/g, ' ')}${audio.name.slice(audio.name.lastIndexOf('.'))}`, { type: audio.type }))}
          >
            {audio === undefined ? 'Getting the sound…' : audio ? 'Use the sound instead' : 'No sound in this video'}
          </button>
          {kb && (
            <button className={`btn ${result && !stale ? 'btn-secondary' : 'btn-primary'}`} disabled={busy} onClick={() => read(kb)}>
              {result ? 'Read the notes again' : 'Read the notes'}
            </button>
          )}
          {result && (
            <button className="btn btn-primary" disabled={busy || stale} onClick={practise}>
              Practise it
            </button>
          )}
        </div>
      </section>
    </main>
  )
}
