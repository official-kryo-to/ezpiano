/** Recent songs: search, sort, reopen, download, remove (with undo). */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { desktop } from '../lib/desktop'
import { deleteRecent, getRecent, listRecent, saveRecent, type RecentMeta } from '../lib/storage'
import type { ShowToast } from '../App'
import { fmtTime } from './controls'
import { IconDownload, IconMusic, IconSearch, IconTrash } from './icons'
import { SOURCE_LABEL, SourceIcon } from './source'

type Sort = 'new' | 'title' | 'length'

const SORT: Record<Sort, (a: RecentMeta, b: RecentMeta) => number> = {
  new: (a, b) => b.createdAt - a.createdAt,
  title: (a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: 'base', numeric: true }),
  length: (a, b) => a.duration - b.duration,
}

function fmtDate(at: number) {
  const days = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(at).setHours(0, 0, 0, 0)) / 86_400_000)
  if (days === 0) return 'Today'
  if (days === 1) return 'Yesterday'
  return new Date(at).toLocaleDateString()
}

interface Props {
  onOpen: (id: string) => void
  onDownload: (id: string) => void
  onToast: ShowToast
}

export function Library({ onOpen, onDownload, onToast }: Props) {
  const [songs, setSongs] = useState<RecentMeta[] | null>(null) // null while loading
  const [query, setQuery] = useState('')
  const [sort, setSort] = useState<Sort>('new')

  const refresh = useCallback(() => listRecent().then(setSongs, () => setSongs([])), [])
  useEffect(() => void refresh(), [refresh])

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase()
    return (songs ?? []).filter((s) => !q || `${s.title} ${s.fileName} ${SOURCE_LABEL[s.engine]}`.toLowerCase().includes(q)).sort(SORT[sort])
  }, [songs, query, sort])

  const remove = async (id: string) => {
    const song = await getRecent(id)
    await deleteRecent(id)
    await refresh()
    if (!song) return
    onToast(`Removed "${song.title}"`, {
      label: 'Undo',
      run: () =>
        void saveRecent(song).then(refresh, () => onToast('Could not bring the song back (storage is full or blocked).')),
    })
  }

  return (
    <section className="library" aria-labelledby="recent-h">
      <div className="library-head">
        <h2 id="recent-h">Recent</h2>
        {!!songs?.length && <span className="faint num">{songs.length === 1 ? '1 song' : `${songs.length} songs`}</span>}
      </div>

      {songs && songs.length > 1 && (
        <div className="library-tools">
          <label className="search">
            <IconSearch size={16} />
            <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search songs" aria-label="Search songs" />
          </label>
          <select value={sort} onChange={(e) => setSort(e.target.value as Sort)} aria-label="Sort songs">
            <option value="new">Newest</option>
            <option value="title">Title</option>
            <option value="length">Shortest</option>
          </select>
        </div>
      )}

      {songs?.length === 0 && (
        <div className="empty">
          <IconMusic size={24} />
          <strong>No songs yet</strong>
          <p>Convert {desktop ? 'a recording or a video' : 'a recording'} and it is saved here, ready to practise again.</p>
        </div>
      )}
      {!!songs?.length && !shown.length && (
        <div className="empty">
          <strong>Nothing matches "{query.trim()}"</strong>
          <button className="btn btn-secondary" onClick={() => setQuery('')}>
            Clear search
          </button>
        </div>
      )}

      <ul className="songs">
        {shown.map((r) => (
          <li className="song" key={r.id}>
            <button className="song-main" onClick={() => onOpen(r.id)}>
              <span className={`song-icon ${r.engine}`}>
                <SourceIcon engine={r.engine} />
              </span>
              <span className="song-text">
                <span className="song-title" title={r.title}>
                  {r.title}
                </span>
                <span className="song-meta">{SOURCE_LABEL[r.engine]}</span>
                <span className="song-meta num">
                  {fmtTime(r.duration)} · {r.noteCount} notes · {fmtDate(r.createdAt)}
                </span>
              </span>
            </button>
            <span className="song-actions">
              <button className="icon-btn sm" aria-label={`Download ${r.title}`} title="Download .mid" onClick={() => onDownload(r.id)}>
                <IconDownload />
              </button>
              <button className="icon-btn sm" aria-label={`Remove ${r.title}`} title="Remove" onClick={() => void remove(r.id)}>
                <IconTrash />
              </button>
            </span>
          </li>
        ))}
      </ul>
      {!!songs?.length && <p className="library-note">The 12 newest songs are kept on this {/Mobi/.test(navigator.userAgent) ? 'device' : 'PC'}.</p>}
    </section>
  )
}
