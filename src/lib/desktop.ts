/** The desktop app's bridge (electron/preload.cjs). Undefined when the page runs in a plain browser (npm run dev). */

export interface VideoSource {
  path: string
  name: string
  title: string
  /** sound already downloaded next to the picture (YouTube), else extracted from the video */
  audioPath: string | null
}

/** The drawn piano in the video, in pixels of the full-size picture. first / last are white keys (MIDI). */
export interface VideoKeyboard {
  left: number
  right: number
  top: number
  split: number
  bottom: number
  first: number
  last: number
  /** where each black key sits, measured in this video (pitch class -> share of a white key) */
  offsets?: Record<string, number>
}

export interface OpenedVideo {
  found: boolean
  keyboard: VideoKeyboard
  width: number
  height: number
  duration: number
  /** JPEG data URL of a frame from the middle of the video */
  preview: string
}

export interface ReadNotes {
  /** [midi, start, end, velocity, hand] with hand 0 = right, 1 = left */
  notes: [number, number, number, number, number][]
  method: string
  agreement: number
}

export interface VideoProgress {
  stage: 'open' | 'detect' | 'download'
  /** 0..1, or null while the length is unknown */
  value: number | null
  /** shown while downloading */
  text?: string
}

export type UpdateState = { state: 'downloading'; percent: number } | { state: 'ready'; version: string }

export interface Desktop {
  info(): Promise<{ version: string }>
  pickVideo(): Promise<VideoSource | null>
  pathForFile(file: File): string
  openVideo(path: string): Promise<OpenedVideo>
  detect(keyboard: VideoKeyboard): Promise<ReadNotes>
  extractAudio(path: string): Promise<string | null>
  cancel(): Promise<void>
  downloadYouTube(url: string): Promise<VideoSource>
  readFile(path: string): Promise<Uint8Array>
  onProgress(fn: (p: VideoProgress & { stage: string }) => void): () => void
  onUpdate(fn: (u: UpdateState) => void): () => void
  installUpdate(): Promise<void>
}

export const desktop: Desktop | undefined = (window as unknown as { ezpianoDesktop?: Desktop }).ezpianoDesktop

export const VIDEO_FILE = /\.(mp4|webm|mkv|mov|avi|m4v)$/i

/** Electron's error text for a rejected invoke is "Error invoking remote method 'x': Error: <message>". */
export function cleanError(e: unknown): string {
  const text = e instanceof Error ? e.message : String(e)
  const message = text.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
  if (/Invalid data found|moov atom not found/i.test(message)) return 'This file is damaged, or it is not a video. Try MP4, WEBM or MKV.'
  return message
}

/** A file made by the desktop app (extracted or downloaded sound) as a File the page can use. */
export async function fileFromPath(path: string): Promise<File> {
  const bytes = await desktop!.readFile(path)
  const name = path.split(/[\\/]/).pop() ?? 'sound'
  const type = /\.webm$/i.test(name) ? 'audio/webm' : /\.mp3$/i.test(name) ? 'audio/mpeg' : 'audio/mp4'
  return new File([bytes as BlobPart], name, { type })
}
