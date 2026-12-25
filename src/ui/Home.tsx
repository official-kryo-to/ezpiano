import { useEffect, useRef, useState } from 'react'
import type { ShowToast } from '../App'
import { ACCEPTED } from '../engine/decode'
import { VIDEO_FILE, desktop } from '../lib/desktop'
import { dialogOpen } from './controls'
import { IconMic, IconMonitor, IconUpload } from './icons'
import { Library } from './Library'
import { Recorder, canCaptureTab, canRecordMic, type RecordSource } from './Recorder'
import type { VideoInput } from './VideoView'

interface Props {
  onFile: (f: File) => void
  onOpen: (id: string) => void
  onDownload: (id: string) => void
  onToast: ShowToast
  /** desktop app only: read the notes from the picture of a video */
  onVideo?: (input: VideoInput) => void
}

const AUDIO = /\.(mp3|wav|m4a|flac|aac|ogg)$/i

/** A sound wave: ezpiano listens. */
function AudioArt() {
  const bars = Array.from({ length: 45 }, (_, i) => 6 + 62 * Math.abs(Math.sin(i * 0.52) * Math.cos(i * 0.19 + 0.5)) * (0.45 + 0.55 * Math.sin((Math.PI * i) / 44)))
  return (
    <svg className="path-art" viewBox="0 0 360 104" preserveAspectRatio="xMidYMid meet" aria-hidden>
      {bars.map((h, i) => (
        <rect key={i} x={2 + i * 8} y={52 - h / 2} width={4} height={h} rx={2} />
      ))}
    </svg>
  )
}

/** Falling notes on a drawn piano: ezpiano looks. [white key, top, height, left hand] */
const FALLING: [number, number, number, boolean][] = [
  [2, 30, 36, true], [4, 2, 26, true], [6, 42, 24, true], [9, 12, 22, false], [11, 38, 28, false], [12, 0, 18, false], [14, 20, 30, false], [16, 48, 18, false],
]
function VideoArt() {
  return (
    <svg className="path-art" viewBox="0 0 360 104" preserveAspectRatio="xMidYMid meet" aria-hidden>
      {FALLING.map(([k, y, h, left]) => (
        <rect key={k} className={left ? 'lh' : 'rh'} x={k * 20 + 3} y={y} width={14} height={h} rx={3} />
      ))}
      {Array.from({ length: 18 }, (_, i) => (
        <rect key={i} className={i === 6 ? 'key lh' : i === 16 ? 'key rh' : 'key'} x={i * 20 + 0.5} y={70} width={19} height={34} rx={2} />
      ))}
      {Array.from({ length: 17 }, (_, i) => i).filter((i) => ![2, 6].includes(i % 7)).map((i) => (
        <rect key={i} className="black" x={i * 20 + 14} y={70} width={12} height={20} rx={1.5} />
      ))}
    </svg>
  )
}

export function Home({ onFile, onOpen, onDownload, onToast, onVideo }: Props) {
  const [over, setOver] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [linkError, setLinkError] = useState<string | null>(null)
  const [recording, setRecording] = useState<RecordSource | null>(null)
  const [query, setQuery] = useState('')
  const [link, setLink] = useState('')
  const input = useRef<HTMLInputElement>(null)

  const take = (f: File | undefined) => {
    if (!f) return
    if (desktop && onVideo && (VIDEO_FILE.test(f.name) || f.type.startsWith('video/'))) {
      const path = desktop.pathForFile(f)
      if (path) return onVideo({ path, name: f.name, title: f.name.replace(/\.[^.]+$/, ''), audioPath: null })
    }
    if (!AUDIO.test(f.name) && !f.type.startsWith('audio/')) {
      setError(
        desktop
          ? `"${f.name}" is not an audio or video file. Use MP3, WAV, M4A, FLAC, MP4, WEBM or MKV.`
          : `"${f.name}" is not an audio file. Use MP3, WAV, M4A or FLAC.`,
      )
      return
    }
    setError(null)
    onFile(f)
  }

  const pickVideo = async () => {
    const v = await desktop?.pickVideo()
    if (v) onVideo?.(v)
  }

  const readLink = () => {
    const text = link.trim()
    if (!text) return
    const url = /^https?:\/\//i.test(text) ? text : `https://${text}`
    if (!URL.canParse(url) || !new URL(url).hostname.includes('.')) return setLinkError('That is not a link. Copy it from the address bar of the video.')
    onVideo?.({ url })
  }

  // files can be dropped anywhere in the window; shortcuts open the two pickers
  const actions = useRef({ take, pickVideo, recording })
  actions.current = { take, pickVideo, recording }
  useEffect(() => {
    let depth = 0
    const hasFiles = (e: DragEvent) => !!e.dataTransfer?.types.includes('Files')
    const enter = (e: DragEvent) => {
      if (!hasFiles(e)) return
      e.preventDefault()
      depth++
      if (!actions.current.recording) setOver(true)
    }
    const move = (e: DragEvent) => hasFiles(e) && e.preventDefault()
    const leave = (e: DragEvent) => {
      if (hasFiles(e) && --depth <= 0) {
        depth = 0
        setOver(false)
      }
    }
    const drop = (e: DragEvent) => {
      if (!hasFiles(e)) return
      e.preventDefault()
      depth = 0
      setOver(false)
      if (!actions.current.recording) actions.current.take(e.dataTransfer?.files?.[0])
    }
    const onKey = (e: KeyboardEvent) => {
      if (!e.ctrlKey || e.altKey || e.repeat || e.key.toLowerCase() !== 'o' || dialogOpen() || actions.current.recording) return
      e.preventDefault()
      if (!e.shiftKey) input.current?.click()
      else if (desktop) void actions.current.pickVideo()
    }
    window.addEventListener('dragenter', enter)
    window.addEventListener('dragover', move)
    window.addEventListener('dragleave', leave)
    window.addEventListener('drop', drop)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('dragenter', enter)
      window.removeEventListener('dragover', move)
      window.removeEventListener('dragleave', leave)
      window.removeEventListener('drop', drop)
      window.removeEventListener('keydown', onKey)
    }
  }, [])

  const video = !!desktop && !!onVideo
  const canRecord = canCaptureTab() || canRecordMic()

  return (
    <main className="home">
      <div className="home-main">
        <div className="home-inner">
          <header className="hero">
            <h1>Turn a recording into something you can play</h1>
            {!recording && <p>{video ? 'Pick a way in, or drop a file anywhere in this window.' : 'Choose a piano recording, or drop one anywhere on this page.'}</p>}
          </header>

          {recording ? (
            <Recorder source={recording} onDone={onFile} onCancel={() => setRecording(null)} />
          ) : (
            <>
              <div className="paths">
                <section className="path" aria-labelledby="audio-h">
                  <AudioArt />
                  <h2 id="audio-h">Audio to MIDI</h2>
                  <p className="muted">ezpiano listens to a piano recording and writes down the notes. Solo piano works best.</p>
                  <button className="btn btn-primary btn-lg" onClick={() => input.current?.click()}>
                    Choose audio
                  </button>
                  <p className="path-types">MP3, WAV, M4A, FLAC</p>
                  {canRecord && (
                    <div className="path-alt">
                      <span className="path-alt-label">Or record it</span>
                      <div className="path-row">
                        {canCaptureTab() && (
                          <button className="btn btn-secondary" onClick={() => setRecording('tab')} title={desktop ? 'Records what this PC plays' : 'Records the sound of another tab'}>
                            <IconMonitor /> {desktop ? 'This PC' : 'A browser tab'}
                          </button>
                        )}
                        {canRecordMic() && (
                          <button className="btn btn-secondary" onClick={() => setRecording('mic')}>
                            <IconMic /> Microphone
                          </button>
                        )}
                      </div>
                    </div>
                  )}
                  <input
                    ref={input}
                    type="file"
                    accept={video ? `${ACCEPTED},.mp4,.webm,.mkv,.mov,.avi,.m4v,video/*` : ACCEPTED}
                    hidden
                    onChange={(e) => {
                      take(e.target.files?.[0])
                      e.target.value = ''
                    }}
                  />
                </section>

                {video && (
                  <section className="path" aria-labelledby="video-h">
                    <VideoArt />
                    <h2 id="video-h">Video to MIDI</h2>
                    <p className="muted">ezpiano watches a falling-notes tutorial and reads the notes from the picture, both hands by colour.</p>
                    <button className="btn btn-primary btn-lg" onClick={() => void pickVideo()}>
                      Choose video
                    </button>
                    <p className="path-types">MP4, WEBM, MKV, MOV</p>
                    <form
                      className="path-alt"
                      onSubmit={(e) => {
                        e.preventDefault()
                        readLink()
                      }}
                    >
                      <label className="path-alt-label" htmlFor="yt">
                        Or paste a YouTube link
                      </label>
                      <div className="path-row">
                        <input
                          id="yt"
                          className="text-input"
                          value={link}
                          onChange={(e) => {
                            setLink(e.target.value)
                            setLinkError(null)
                          }}
                          placeholder="youtube.com/watch?v=…"
                          spellCheck={false}
                          aria-invalid={!!linkError}
                          aria-describedby={linkError ? 'yt-err' : undefined}
                        />
                        <button className="btn btn-secondary" type="submit" disabled={!link.trim()}>
                          Read it
                        </button>
                      </div>
                      {linkError && (
                        <p id="yt-err" className="field-error" role="alert">
                          {linkError}
                        </p>
                      )}
                    </form>
                  </section>
                )}
              </div>

              {error && (
                <p className="notice err" role="alert">
                  {error}
                </p>
              )}

              <form
                className="finder"
                onSubmit={(e) => {
                  e.preventDefault()
                  if (!query.trim()) return
                  window.open(`https://www.youtube.com/results?search_query=${encodeURIComponent(`${query.trim()} piano`)}`, '_blank', 'noopener')
                }}
              >
                <label htmlFor="find">
                  <strong>Looking for a song?</strong>
                  <span className="muted">
                    {desktop ? 'YouTube opens in your browser. Copy the link of a tutorial, or record this PC while it plays.' : 'YouTube opens in a new tab. Record that tab while it plays.'}
                  </span>
                </label>
                <div className="path-row">
                  <input id="find" className="text-input" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Song name" />
                  <button className="btn btn-secondary" type="submit" disabled={!query.trim()}>
                    Search
                  </button>
                </div>
              </form>
              <p className="home-note">Only record or download music you are allowed to use. Everything stays on this {desktop ? 'PC' : 'device'}.</p>
            </>
          )}
        </div>
      </div>

      <Library onOpen={onOpen} onDownload={onDownload} onToast={onToast} />

      {over && (
        <div className="drop-overlay" aria-hidden>
          <IconUpload size={32} />
          <strong>Drop it anywhere</strong>
          <span className="muted">{video ? 'Audio: ezpiano listens. Video: ezpiano reads the falling notes.' : 'MP3, WAV, M4A or FLAC'}</span>
        </div>
      )}
    </main>
  )
}
