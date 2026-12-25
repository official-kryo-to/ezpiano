/**
 * ezpiano desktop: the window, the local app:// site, the video helper, YouTube downloads and updates.
 *
 * - The built site (dist/) is served on app://ezpiano/ with the COOP/COEP headers that make the page
 *   cross-origin isolated, so the piano model can use several CPU threads.
 * - "Video to MIDI" runs the bundled Python helper (video/pianovideo.py, built with PyInstaller) and
 *   talks to it in JSON lines.
 * - YouTube links are fetched with the official yt-dlp.exe, downloaded on first use and kept up to date.
 * - Updates come from GitHub Releases (electron-updater): downloaded in the background, installed on restart.
 */
const { app, BrowserWindow, desktopCapturer, dialog, ipcMain, protocol, session, shell } = require('electron')
const { spawn, execFile } = require('node:child_process')
const crypto = require('node:crypto')
const fs = require('node:fs')
const fsp = require('node:fs/promises')
const path = require('node:path')

const DEV_URL = process.env.EZPIANO_DEV_URL // e.g. http://localhost:5173 while developing
const ROOT = path.join(__dirname, '..')
const DIST = path.join(ROOT, 'dist')
const ORIGIN = 'app://ezpiano'
const ISOLATION = { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'credentialless' }
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css',
  '.json': 'application/json', '.wasm': 'application/wasm', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.woff2': 'font/woff2', '.bin': 'application/octet-stream', '.onnx': 'application/octet-stream', '.txt': 'text/plain',
}
const VIDEO_EXT = ['mp4', 'webm', 'mkv', 'mov', 'avi', 'm4v']

protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true, codeCache: true } },
])

if (!app.requestSingleInstanceLock()) app.quit()

/** @type {BrowserWindow | null} */
let win = null
const send = (channel, payload) => win && !win.isDestroyed() && win.webContents.send(channel, payload)
const dataDir = (...p) => path.join(app.getPath('userData'), ...p)
/** Files the window may read back (made or picked here), so the page can't read arbitrary files. */
const readable = new Set()

/* ---------------- the site ---------------- */

async function serve(request) {
  const url = new URL(request.url)
  let file = path.normalize(path.join(DIST, decodeURIComponent(url.pathname)))
  if (path.relative(DIST, file).startsWith('..')) return new Response('Not found', { status: 404 })
  let body
  try {
    body = await fsp.readFile(file)
  } catch {
    file = path.join(DIST, 'index.html') // single-page app
    body = await fsp.readFile(file)
  }
  const type = MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream'
  return new Response(body, { headers: { 'Content-Type': type, 'Cache-Control': 'no-cache', ...ISOLATION } })
}

function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 880,
    minWidth: 720,
    minHeight: 560,
    backgroundColor: '#0c0d10',
    autoHideMenuBar: true,
    // the page draws the title bar (.topbar); Windows adds its own minimise, maximise and close buttons
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#0c0d10', symbolColor: '#a9adb8', height: 47 },
    title: 'ezpiano',
    icon: path.join(__dirname, 'assets', 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, sandbox: true },
  })
  const home = DEV_URL ?? `${ORIGIN}/`
  const ours = (u) => u.startsWith(ORIGIN) || (DEV_URL && u.startsWith(DEV_URL))
  // links (YouTube search, licences) open in the normal browser
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  win.webContents.on('will-navigate', (e, url) => {
    if (!ours(url)) {
      e.preventDefault()
      if (/^https?:\/\//.test(url)) void shell.openExternal(url)
    }
  })
  win.on('closed', () => (win = null))
  void win.loadURL(home)
}

function setUpSession() {
  const ses = session.defaultSession
  const ours = (wc) => {
    const u = wc?.getURL() ?? ''
    return u.startsWith(ORIGIN) || (DEV_URL && u.startsWith(DEV_URL))
  }
  // our own page gets USB MIDI, the microphone and "listen to this computer"; nothing else gets anything
  ses.setPermissionRequestHandler((wc, _perm, cb) => cb(ours(wc)))
  ses.setPermissionCheckHandler((wc) => ours(wc))
  // "Listen to this computer": record what the PC plays (system audio); the picture is dropped by the page
  ses.setDisplayMediaRequestHandler(
    (_req, cb) => {
      desktopCapturer
        .getSources({ types: ['screen'] })
        .then((sources) => cb(sources[0] ? { video: sources[0], audio: 'loopback' } : {}))
        .catch(() => cb({}))
    },
    { useSystemPicker: false },
  )
  // "Download .mid" asks where to save, starting in Downloads
  ses.on('will-download', (_e, item) => {
    item.setSaveDialogOptions({ defaultPath: path.join(app.getPath('downloads'), item.getFilename()) })
  })
}

/* ---------------- the video helper ---------------- */

function helperCommand(args) {
  const exe = app.isPackaged
    ? path.join(process.resourcesPath, 'pianovideo', 'pianovideo.exe')
    : path.join(ROOT, 'build', 'video', 'pianovideo', 'pianovideo.exe')
  if (fs.existsSync(exe)) return { cmd: exe, args }
  // developing without a built helper: run the Python source
  return { cmd: process.env.EZPIANO_PYTHON ?? 'py', args: [path.join(ROOT, 'video', 'pianovideo.py'), ...args] }
}

class Helper {
  constructor() {
    this.proc = null
    this.next = 1
    this.pending = new Map()
    this.ready = null
  }

  start() {
    if (this.proc) return this.ready
    const { cmd, args } = helperCommand(['serve'])
    const proc = spawn(cmd, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, PYTHONUNBUFFERED: '1' } })
    this.proc = proc
    let buf = ''
    let started
    this.ready = new Promise((resolve, reject) => {
      started = { resolve, reject }
    })
    proc.stdout.setEncoding('utf8')
    proc.stdout.on('data', (chunk) => {
      buf += chunk
      let i
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim()
        buf = buf.slice(i + 1)
        if (!line) continue
        let msg
        try {
          msg = JSON.parse(line)
        } catch {
          continue
        }
        if (msg.id === 0) {
          started.resolve()
          continue
        }
        const job = this.pending.get(msg.id)
        if (!job) continue
        if ('progress' in msg) job.onProgress?.(msg.progress)
        else {
          this.pending.delete(msg.id)
          if (msg.ok) job.resolve(msg.result)
          else job.reject(Object.assign(new Error(msg.error), { cancelled: !!msg.cancelled }))
        }
      }
    })
    proc.stderr.setEncoding('utf8')
    proc.stderr.on('data', (t) => process.stderr.write(`[video] ${t}`))
    const fail = (why) => {
      if (this.proc !== proc) return
      this.proc = null
      started.reject(new Error(why))
      for (const job of this.pending.values()) job.reject(new Error(why))
      this.pending.clear()
    }
    proc.on('error', (e) => fail(`The video reader could not start: ${e.message}`))
    proc.on('exit', (code) => fail(`The video reader stopped (code ${code}).`))
    return this.ready
  }

  async request(cmd, args, onProgress) {
    await this.start()
    const id = this.next++
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, onProgress })
      this.proc.stdin.write(JSON.stringify({ id, cmd, ...args }) + '\n')
    })
  }

  cancel() {
    this.proc?.stdin.write('{"cmd":"cancel"}\n')
  }

  stop() {
    this.proc?.kill()
    this.proc = null
  }
}

const helper = new Helper()

/* ---------------- YouTube (yt-dlp) ---------------- */

let ytProc = null

function run(file, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(file, args, { windowsHide: true, timeout: 120_000, ...opts }, (error, stdout, stderr) => resolve({ error, stdout, stderr }))
  })
}

/** The official yt-dlp.exe, fetched on first use and updated at most once a day (YouTube changes often). */
async function ytDlp(onStage) {
  const dir = dataDir('bin')
  const exe = path.join(dir, 'yt-dlp.exe')
  const stamp = path.join(dir, 'yt-dlp.checked')
  await fsp.mkdir(dir, { recursive: true })
  if (!fs.existsSync(exe)) {
    onStage('Getting the YouTube downloader (once)…')
    const res = await fetch('https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe')
    if (!res.ok) throw new Error(`Could not download yt-dlp (${res.status}). Check the internet connection.`)
    await fsp.writeFile(exe + '.part', Buffer.from(await res.arrayBuffer()))
    await fsp.rename(exe + '.part', exe)
    await fsp.writeFile(stamp, String(Date.now()))
  } else {
    const last = Number(await fsp.readFile(stamp, 'utf8').catch(() => '0'))
    if (Date.now() - last > 24 * 3600 * 1000) {
      onStage('Updating the YouTube downloader…')
      await run(exe, ['-U'])
      await fsp.writeFile(stamp, String(Date.now()))
    }
  }
  return exe
}

/**
 * Download the picture (up to 720p, for reading the notes) and the sound (for listening and for the
 * audio model) as two files, so no ffmpeg is needed to merge them.
 */
async function downloadYouTube(url, onProgress) {
  const exe = await ytDlp((stage) => onProgress({ stage, value: null }))
  const out = dataDir('videos')
  await fsp.mkdir(out, { recursive: true })
  const args = [
    '--no-playlist', '--newline', '--progress', '--no-mtime', '--restrict-filenames',
    '-f', 'bv*[height<=720][vcodec^=avc1]/bv*[height<=720][ext=mp4]/bv*[height<=720]/b[height<=720]/bv*/b,ba[ext=m4a]/ba',
    '-o', path.join(out, '%(id)s.%(format_id)s.%(ext)s'),
    '--progress-template', 'download:EZPROG %(progress.downloaded_bytes)s %(progress.total_bytes)s %(progress.total_bytes_estimate)s',
    '--print', 'after_move:EZFILE {"path":%(filepath)j,"vcodec":%(vcodec)j,"acodec":%(acodec)j,"title":%(title)j}',
    // YouTube needs a JavaScript runtime; this app's own Electron runs as Node for that
    '--js-runtimes', `node:${process.execPath}`,
    url,
  ]
  onProgress({ stage: 'Downloading from YouTube…', value: 0 })
  return new Promise((resolve, reject) => {
    const proc = spawn(exe, args, { windowsHide: true, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } })
    ytProc = proc
    const files = []
    let errors = ''
    let buf = ''
    proc.stdout.setEncoding('utf8')
    proc.stdout.on('data', (chunk) => {
      buf += chunk
      let i
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim()
        buf = buf.slice(i + 1)
        if (line.startsWith('EZPROG ')) {
          const [done, total, estimate] = line.slice(7).split(' ').map(Number)
          const t = total || estimate
          if (t && done) {
            // picture first (most of the bytes), then the sound
            const share = files.length === 0 ? 0.85 * (done / t) : 0.85 + 0.15 * (done / t)
            onProgress({ stage: 'Downloading from YouTube…', value: Math.min(1, share) })
          }
        } else if (line.startsWith('EZFILE ')) {
          try {
            files.push(JSON.parse(line.slice(7)))
          } catch {
            /* ignore */
          }
        }
      }
    })
    proc.stderr.setEncoding('utf8')
    proc.stderr.on('data', (t) => (errors += t))
    proc.on('error', (e) => reject(e))
    proc.on('exit', (code) => {
      ytProc = null
      if (code !== 0 && !files.length) {
        const reason = errors.split('\n').filter((l) => l.includes('ERROR')).pop()?.replace(/^ERROR:\s*/, '') ?? `yt-dlp stopped (code ${code}).`
        return reject(new Error(code === null ? 'Cancelled.' : `YouTube did not give the video: ${reason}`))
      }
      const video = files.find((f) => f.vcodec && f.vcodec !== 'none')
      if (!video) return reject(new Error('YouTube gave no picture for this video.'))
      const audio = files.find((f) => f.acodec && f.acodec !== 'none' && (!f.vcodec || f.vcodec === 'none')) ?? (video.acodec && video.acodec !== 'none' ? video : null)
      for (const f of files) readable.add(path.normalize(f.path))
      resolve({ path: video.path, name: path.basename(video.path), title: video.title || 'YouTube video', audioPath: audio?.path ?? null })
    })
  })
}

/* ---------------- updates ---------------- */

function setUpUpdates() {
  if (!app.isPackaged) return
  const { autoUpdater } = require('electron-updater')
  autoUpdater.autoDownload = true
  autoUpdater.autoInstallOnAppQuit = true
  autoUpdater.on('download-progress', (p) => send('update', { state: 'downloading', percent: Math.round(p.percent) }))
  autoUpdater.on('update-downloaded', (info) => send('update', { state: 'ready', version: info.version }))
  autoUpdater.on('error', (e) => console.error('update check failed:', e?.message ?? e))
  const check = () => autoUpdater.checkForUpdates().catch(() => {})
  setTimeout(check, 5_000)
  setInterval(check, 4 * 3600 * 1000)
  ipcMain.handle('update:install', () => autoUpdater.quitAndInstall(false, true))
}

/* ---------------- talking to the window ---------------- */

function setUpIpc() {
  ipcMain.handle('app:info', () => ({ version: app.getVersion() }))

  ipcMain.handle('video:pick', async () => {
    const r = await dialog.showOpenDialog(win, {
      title: 'Open a piano video',
      properties: ['openFile'],
      filters: [{ name: 'Videos', extensions: VIDEO_EXT }, { name: 'All files', extensions: ['*'] }],
    })
    if (r.canceled || !r.filePaths[0]) return null
    const p = r.filePaths[0]
    return { path: p, name: path.basename(p), title: path.parse(p).name, audioPath: null }
  })

  const progress = (e, stage) => (value) => e.sender.send('video:progress', { stage, value })
  ipcMain.handle('video:open', (e, file) => helper.request('open', { path: file }, progress(e, 'open')))
  ipcMain.handle('video:detect', (e, keyboard) => helper.request('detect', { keyboard }, progress(e, 'detect')))
  ipcMain.handle('video:audio', async (_e, file) => {
    const dir = dataDir('sound')
    await fsp.mkdir(dir, { recursive: true })
    const id = crypto.createHash('sha1').update(file).digest('hex').slice(0, 16)
    const out = await helper.request('audio', { path: file, out: path.join(dir, id) })
    if (out) readable.add(path.normalize(out))
    return out
  })
  ipcMain.handle('video:cancel', () => {
    helper.cancel()
    ytProc?.kill()
  })
  ipcMain.handle('youtube:download', (e, url) => downloadYouTube(url, (p) => e.sender.send('video:progress', { stage: 'download', text: p.stage, value: p.value })))
  ipcMain.handle('file:read', async (_e, file) => {
    if (!readable.has(path.normalize(file))) throw new Error('That file is not available.')
    return new Uint8Array(await fsp.readFile(file))
  })
}

/* ---------------- start ---------------- */

app.on('second-instance', () => {
  if (win) {
    if (win.isMinimized()) win.restore()
    win.focus()
  }
})

app.whenReady().then(() => {
  protocol.handle('app', serve)
  setUpSession()
  setUpIpc()
  createWindow()
  setUpUpdates()
  // start the video reader in the background so the first video opens quickly
  setTimeout(() => helper.start().catch(() => {}), 3000)
})

app.on('window-all-closed', () => {
  helper.stop()
  ytProc?.kill()
  app.quit()
})
