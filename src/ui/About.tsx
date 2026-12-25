/** About ezpiano: version, updates, supported keyboards and every keyboard shortcut. */
import { useEffect, useRef, type ReactNode } from 'react'
import { desktop, type UpdateState } from '../lib/desktop'
import { IconX } from './icons'

const REPO = 'https://github.com/official-kryo-to/ezpiano'

const K = ({ children }: { children: ReactNode }) => <kbd>{children}</kbd>

function Shortcut({ keys, children }: { keys: ReactNode; children: ReactNode }) {
  return (
    <div className="shortcut">
      <dt>{keys}</dt>
      <dd>{children}</dd>
    </div>
  )
}

export function About({ version, update, onClose }: { version: string; update: UpdateState | null; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const d = ref.current!
    if (!d.open) d.showModal()
  }, [])

  return (
    <dialog
      ref={ref}
      className="about"
      aria-labelledby="about-h"
      onClose={onClose}
      onClick={(e) => e.target === e.currentTarget && ref.current?.close()}
    >
      <div className="about-body">
        <header className="about-head">
          <img src="/icon.svg" alt="" width={40} height={40} />
          <div>
            <h2 id="about-h">ezpiano</h2>
            <p className="muted num">
              {version ? `Version ${version}` : 'Browser version'}
              {update?.state === 'downloading' && `, downloading an update (${update.percent}%)`}
              {update?.state === 'ready' && `, version ${update.version} is ready to install`}
            </p>
          </div>
          <button className="icon-btn" aria-label="Close" onClick={() => ref.current?.close()}>
            <IconX />
          </button>
        </header>

        <h3>Practice shortcuts</h3>
        <dl className="shortcuts">
          <Shortcut keys={<K>Space</K>}>Play or pause</Shortcut>
          <Shortcut keys={<><K>←</K> <K>→</K></>}>Back or forward 5 seconds</Shortcut>
          <Shortcut keys={<><K>↑</K> <K>↓</K></>}>Faster or slower</Shortcut>
          <Shortcut keys={<K>Home</K>}>Start of the song or loop</Shortcut>
          <Shortcut keys={<><K>1</K> <K>2</K> <K>3</K></>}>Right, left, both hands</Shortcut>
          <Shortcut keys={<K>Q</K>}>Watch / Wait for me</Shortcut>
          <Shortcut keys={<K>B</K>}>Set or clear the A/B loop</Shortcut>
          <Shortcut keys={<K>M</K>}>Metronome</Shortcut>
          <Shortcut keys={<K>I</K>}>Show or hide the side panel</Shortcut>
          <Shortcut keys={<><K>A</K> to <K>'</K></>}>Play notes (row above: black keys)</Shortcut>
          <Shortcut keys={<><K>Z</K> <K>X</K></>}>Move those notes an octave</Shortcut>
        </dl>

        <h3>Everywhere</h3>
        <dl className="shortcuts">
          <Shortcut keys={<><K>Ctrl</K> <K>O</K></>}>Choose an audio file (Home)</Shortcut>
          {desktop && <Shortcut keys={<><K>Ctrl</K> <K>Shift</K> <K>O</K></>}>Choose a video (Home)</Shortcut>}
          <Shortcut keys={<K>Esc</K>}>Go back or close</Shortcut>
          <Shortcut keys={<K>F1</K>}>This window</Shortcut>
        </dl>

        <h3>Keyboards</h3>
        <p className="muted">
          Key lights work on the Yamaha EZ-220, EZ-200, EZ-300 and EZ-310 and the Casio LK series. Any USB MIDI keyboard works for Wait for me.
        </p>

        <footer className="about-foot">
          <span className="faint">{desktop ? 'Songs stay on this PC. Updates install themselves.' : 'Songs stay in this browser.'}</span>
          <a href={`${REPO}/releases`} target="_blank" rel="noreferrer">
            What's new
          </a>
          <a href={REPO} target="_blank" rel="noreferrer">
            Source code
          </a>
        </footer>
      </div>
    </dialog>
  )
}
