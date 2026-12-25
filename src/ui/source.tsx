import type { EngineKind } from '../engine/types'
import { IconFilm, IconPiano, IconWave } from './icons'

/** Where a song came from, in the words used everywhere in the app. */
export const SOURCE_LABEL: Record<EngineKind, string> = {
  piano: 'Piano model',
  'basic-pitch': 'Basic Pitch',
  video: 'Read from the video',
}

export function SourceIcon({ engine, size = 18 }: { engine: EngineKind; size?: number }) {
  const Icon = engine === 'video' ? IconFilm : engine === 'piano' ? IconPiano : IconWave
  return <Icon size={size} />
}
