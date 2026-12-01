// src/main/downloads.ts
// Downloads from the mail session. Files are saved straight to the Downloads
// folder (no save dialog). While they download, the user sees:
//   - progress on the taskbar button (Windows), Dock icon (macOS) or launcher (Linux)
//   - a small panel in the bottom-left corner of the window that started the
//     download, with the file name, progress, time left, and Cancel / Open /
//     Show in folder buttons
//   - a system notification when a file finishes while MailShell is not in focus
//
// The panel is MailShell's own data: page in a separate view laid over the
// mail page. It has no preload and no bridge. Its buttons are links to
// mailshell.invalid addresses, which are caught here and never load. File
// names reach the page as JSON and are shown with textContent only.

import {
  BrowserWindow,
  Notification,
  WebContentsView,
  app,
  session,
  shell,
  type DownloadItem,
  type WebContents,
} from 'electron'
import path from 'path'
import fs from 'fs'
import { THEME_VARS } from './theme-css'

const PARTITION = 'persist:mailshell'
const ACTION_PREFIX = 'https://mailshell.invalid/download/'
// Panel size: rows are a fixed height, so the view can be sized without asking the page
const PANEL_WIDTH = 380
const ROW_HEIGHT = 64
const MAX_ROWS = 4
const PANEL_MARGIN = 16
// Space around the card inside the view, for its shadow
const SHADOW = 10
// The panel hides itself this long after the last download finishes
const HIDE_AFTER_MS = 20000

type State = 'progressing' | 'completed' | 'cancelled' | 'interrupted'

interface Entry {
  id: number
  item: DownloadItem
  name: string
  savePath: string
  state: State
  received: number
  total: number
  bytesPerSecond: number
  paused: boolean
  win: BrowserWindow
}

interface Panel {
  view: WebContentsView
  ready: boolean
  hideTimer: NodeJS.Timeout | null
}

let registered = false
let nextId = 1
const entries = new Map<number, Entry>()
const panels = new Map<BrowserWindow, Panel>()

/** Listen for downloads on the mail session. Safe to call more than once. */
export function setupDownloads(fallbackWindow: () => BrowserWindow | null): void {
  if (registered) return
  registered = true
  session.fromPartition(PARTITION).on('will-download', (_event, item, contents) => {
    const win = windowFor(contents) ?? fallbackWindow()
    startDownload(item, win)
  })
}

function windowFor(contents: WebContents | undefined): BrowserWindow | null {
  if (!contents || contents.isDestroyed()) return null
  const win = BrowserWindow.fromWebContents(contents)
  return win && !win.isDestroyed() ? win : null
}

/** Downloads folder path for a file, adding "(2)" etc. rather than overwriting. */
function uniqueTarget(filename: string): string {
  const dir = app.getPath('downloads')
  const safe = path.basename(filename) || 'download'
  const ext = path.extname(safe)
  const base = path.basename(safe, ext)
  let target = path.join(dir, safe)
  for (let n = 2; fs.existsSync(target) || pathInUse(target); n++) {
    target = path.join(dir, `${base} (${n})${ext}`)
  }
  return target
}

// Two downloads of the same name started together must not share a path
function pathInUse(target: string): boolean {
  for (const entry of entries.values()) {
    if (entry.state === 'progressing' && entry.savePath === target) return true
  }
  return false
}

function startDownload(item: DownloadItem, win: BrowserWindow | null): void {
  const savePath = uniqueTarget(item.getFilename())
  item.setSavePath(savePath)
  if (!win) return

  const entry: Entry = {
    id: nextId++,
    item,
    name: path.basename(savePath),
    savePath,
    state: 'progressing',
    received: 0,
    total: item.getTotalBytes(),
    bytesPerSecond: 0,
    paused: false,
    win,
  }
  entries.set(entry.id, entry)
  console.info('Download started:', entry.name)

  item.on('updated', (_e, state) => {
    entry.received = item.getReceivedBytes()
    entry.total = item.getTotalBytes()
    entry.bytesPerSecond = item.getCurrentBytesPerSecond()
    entry.paused = item.isPaused()
    if (state === 'interrupted') entry.paused = true
    refresh(entry.win)
  })

  item.once('done', (_e, state) => {
    entry.received = item.getReceivedBytes()
    entry.state = state
    console.info('Download finished:', state, entry.name)
    if (state === 'completed' && process.platform === 'darwin') {
      app.dock?.downloadFinished(entry.savePath)
    }
    notifyDone(entry)
    refresh(entry.win)
  })

  win.once('closed', () => {
    // A window closed mid-download (a compose window, say): the file keeps
    // downloading, and the entry is forgotten so nothing touches the window
    entries.delete(entry.id)
  })

  refresh(win)
}

// ---------------------------------------------------------------------------
// Taskbar progress

function updateTaskbar(win: BrowserWindow): void {
  if (win.isDestroyed()) return
  const active = [...entries.values()].filter((e) => e.win === win && e.state === 'progressing')
  try {
    if (active.length === 0) {
      win.setProgressBar(-1)
      return
    }
    const known = active.every((e) => e.total > 0)
    if (!known) {
      win.setProgressBar(2, { mode: 'indeterminate' })
      return
    }
    const received = active.reduce((sum, e) => sum + e.received, 0)
    const total = active.reduce((sum, e) => sum + e.total, 0)
    const paused = active.every((e) => e.paused)
    win.setProgressBar(Math.min(1, received / total), { mode: paused ? 'paused' : 'normal' })
  } catch (error) {
    console.error('Failed to update taskbar progress:', error)
  }
}

// ---------------------------------------------------------------------------
// Notification

function notifyDone(entry: Entry): void {
  const win = entry.win
  if (win.isDestroyed() || (win.isVisible() && win.isFocused())) return
  if (entry.state === 'cancelled' || !Notification.isSupported()) return
  const ok = entry.state === 'completed'
  const note = new Notification({
    title: ok ? 'Download complete' : 'Download failed',
    body: ok ? `${entry.name} was saved to your Downloads folder.` : `${entry.name} could not be downloaded.`,
  })
  note.on('click', () => {
    if (ok && fs.existsSync(entry.savePath)) {
      shell.showItemInFolder(entry.savePath)
    } else if (!win.isDestroyed()) {
      win.show()
      win.focus()
    }
  })
  note.show()
}

// ---------------------------------------------------------------------------
// Panel

function refresh(win: BrowserWindow): void {
  if (win.isDestroyed()) return
  updateTaskbar(win)

  const rows = [...entries.values()].filter((e) => e.win === win)
  if (rows.length === 0) {
    removePanel(win)
    return
  }
  const panel = panels.get(win) ?? createPanel(win)
  layout(win, panel, rows.length)
  render(panel, rows)

  // Hide a while after everything has finished; any new download keeps it open
  if (panel.hideTimer) clearTimeout(panel.hideTimer)
  panel.hideTimer = null
  if (rows.every((e) => e.state !== 'progressing')) {
    panel.hideTimer = setTimeout(() => dismissFinished(win), HIDE_AFTER_MS)
  }
}

function createPanel(win: BrowserWindow): Panel {
  const view = new WebContentsView({
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // Its own in-memory session: nothing from the mail sign-in is reachable
      partition: 'mailshell-downloads',
    },
  })
  view.setBackgroundColor('#00000000')
  const panel: Panel = { view, ready: false, hideTimer: null }
  panels.set(win, panel)

  const contents = view.webContents
  contents.setWindowOpenHandler(() => ({ action: 'deny' }))
  contents.on('will-navigate', (event, url) => {
    event.preventDefault()
    handleAction(win, url)
  })
  contents.once('did-finish-load', () => {
    panel.ready = true
    refresh(win)
  })

  win.contentView.addChildView(view)
  const relayout = (): void => {
    const count = [...entries.values()].filter((e) => e.win === win).length
    if (count > 0 && panels.get(win) === panel) layout(win, panel, count)
  }
  win.on('resize', relayout)
  win.once('closed', () => {
    panels.delete(win)
  })
  // Removed with the window; the listener goes with it
  contents.once('destroyed', () => win.removeListener('resize', relayout))

  void contents.loadURL(panelUrl()).catch(() => undefined)
  return panel
}

function removePanel(win: BrowserWindow): void {
  const panel = panels.get(win)
  if (!panel) return
  panels.delete(win)
  if (panel.hideTimer) clearTimeout(panel.hideTimer)
  if (!win.isDestroyed()) win.contentView.removeChildView(panel.view)
  if (!panel.view.webContents.isDestroyed()) panel.view.webContents.close()
}

function layout(win: BrowserWindow, panel: Panel, rowCount: number): void {
  const [, height] = win.getContentSize()
  const visible = Math.min(rowCount, MAX_ROWS)
  const viewHeight = visible * ROW_HEIGHT + 8 + SHADOW * 2
  const viewWidth = PANEL_WIDTH + SHADOW * 2
  panel.view.setBounds({
    x: PANEL_MARGIN - SHADOW,
    y: Math.max(0, height - viewHeight - PANEL_MARGIN + SHADOW),
    width: viewWidth,
    height: viewHeight,
  })
}

function render(panel: Panel, rows: Entry[]): void {
  if (!panel.ready || panel.view.webContents.isDestroyed()) return
  const data = rows
    .slice()
    .reverse() // newest first
    .map((e) => ({
      id: e.id,
      name: e.name,
      state: e.state,
      received: e.received,
      total: e.total,
      bps: e.bytesPerSecond,
      paused: e.paused,
    }))
  panel.view.webContents.executeJavaScript(`window.render(${JSON.stringify(data)})`).catch(() => undefined)
}

function dismissFinished(win: BrowserWindow): void {
  for (const [id, e] of entries) {
    if (e.win === win && e.state !== 'progressing') entries.delete(id)
  }
  refresh(win)
}

function handleAction(win: BrowserWindow, url: string): void {
  if (!url.startsWith(ACTION_PREFIX)) return
  const [action, rawId] = url.slice(ACTION_PREFIX.length).split('/')
  if (action === 'dismiss-all') {
    for (const [id, e] of entries) {
      if (e.win === win && e.state !== 'progressing') entries.delete(id)
    }
    refresh(win)
    return
  }
  const entry = entries.get(Number(rawId))
  if (!entry || entry.win !== win) return
  switch (action) {
    case 'cancel':
      if (entry.state === 'progressing') entry.item.cancel()
      break
    case 'open':
      if (entry.state === 'completed') {
        void shell.openPath(entry.savePath).then((error) => {
          if (error) console.error('Failed to open download:', error)
        })
      }
      break
    case 'folder':
      if (entry.state === 'completed' && fs.existsSync(entry.savePath)) shell.showItemInFolder(entry.savePath)
      else shell.openPath(app.getPath('downloads')).catch(() => undefined)
      break
    case 'dismiss':
      if (entry.state !== 'progressing') {
        entries.delete(entry.id)
        refresh(win)
      }
      break
  }
}

/** The panel page. Script runs only to draw rows from the JSON passed to render(). */
function panelUrl(): string {
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<title>Downloads</title>
<style>
${THEME_VARS}
  html, body { margin: 0; background: transparent; overflow: hidden; }
  body { font: 13px/1.3 system-ui, sans-serif; color: var(--fg-strong); padding: ${SHADOW}px; }
  .card { background: var(--surface); border: 1px solid var(--border-soft); border-radius: 10px; box-shadow: 0 2px 8px rgba(0,0,0,.25); padding: 4px 0; max-height: ${MAX_ROWS * ROW_HEIGHT}px; overflow-y: auto; }
  .row { box-sizing: border-box; height: ${ROW_HEIGHT}px; padding: 8px 8px 8px 14px; display: flex; align-items: center; gap: 8px; }
  .row + .row { border-top: 1px solid var(--border-soft); }
  .info { flex: 1; min-width: 0; }
  .name { font-weight: 500; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .status { color: var(--muted-alt); font-size: 12px; margin-top: 3px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .status.bad { color: var(--err-fg); }
  .bar { height: 4px; border-radius: 2px; background: var(--border-soft); margin-top: 6px; overflow: hidden; }
  .bar > div { height: 100%; background: var(--link); width: 0; transition: width .2s; }
  .bar.unknown > div { width: 30%; animation: slide 1.2s linear infinite; }
  @keyframes slide { from { margin-left: -30%; } to { margin-left: 100%; } }
  @media (prefers-reduced-motion: reduce) { .bar > div { transition: none; } .bar.unknown > div { animation: none; width: 100%; opacity: .5; } }
  .actions { display: flex; gap: 2px; flex: none; }
  a.btn { color: var(--link); text-decoration: none; font-weight: 500; font-size: 12px; padding: 6px 8px; border-radius: 6px; }
  a.btn:hover { background: var(--hover); }
  a.btn:focus-visible { outline: 2px solid var(--link); outline-offset: 1px; }
  a.x { color: var(--muted-alt); font-size: 16px; line-height: 1; padding: 4px 8px; }
  .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
</style>
</head>
<body>
<div class="card" id="list" role="region" aria-label="Downloads"></div>
<div class="sr" role="status" aria-live="polite" id="live"></div>
<script>
(function () {
  var P = ${JSON.stringify(ACTION_PREFIX)};
  var list = document.getElementById('list');
  var live = document.getElementById('live');
  var announced = {};
  function size(n) {
    if (!(n > 0)) return '0 B';
    var u = ['B', 'KB', 'MB', 'GB'], i = 0;
    while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
    return (i === 0 ? n : n.toFixed(n < 10 ? 1 : 0)) + ' ' + u[i];
  }
  function left(s) {
    s = Math.ceil(s);
    if (s < 60) return s + ' s left';
    var m = Math.round(s / 60);
    if (m < 60) return m + ' min left';
    return Math.floor(m / 60) + ' h ' + (m % 60) + ' min left';
  }
  function btn(text, action, id, label, cls) {
    var a = document.createElement('a');
    a.className = 'btn' + (cls ? ' ' + cls : '');
    a.href = P + action + '/' + id;
    a.textContent = text;
    if (label) a.setAttribute('aria-label', label);
    return a;
  }
  window.render = function (rows) {
    list.textContent = '';
    rows.forEach(function (r) {
      var row = document.createElement('div'); row.className = 'row';
      var info = document.createElement('div'); info.className = 'info';
      var name = document.createElement('div'); name.className = 'name'; name.textContent = r.name; name.title = r.name;
      var status = document.createElement('div'); status.className = 'status';
      info.appendChild(name); info.appendChild(status);
      var actions = document.createElement('div'); actions.className = 'actions';
      if (r.state === 'progressing') {
        var parts = [];
        parts.push(r.total > 0 ? size(r.received) + ' of ' + size(r.total) : size(r.received));
        if (r.paused) parts.push('Waiting for connection');
        else if (r.total > 0 && r.bps > 0) parts.push(left((r.total - r.received) / r.bps));
        status.textContent = parts.join(' \\u00b7 ');
        var bar = document.createElement('div'); bar.className = 'bar' + (r.total > 0 ? '' : ' unknown');
        var fill = document.createElement('div');
        if (r.total > 0) fill.style.width = Math.min(100, r.received / r.total * 100) + '%';
        bar.appendChild(fill); info.appendChild(bar);
        bar.setAttribute('role', 'progressbar');
        bar.setAttribute('aria-label', 'Downloading ' + r.name);
        if (r.total > 0) bar.setAttribute('aria-valuenow', String(Math.round(r.received / r.total * 100)));
        actions.appendChild(btn('Cancel', 'cancel', r.id, 'Cancel download of ' + r.name));
      } else {
        if (r.state === 'completed') {
          status.textContent = 'Done \\u00b7 ' + size(r.received) + ' \\u00b7 saved to Downloads';
          actions.appendChild(btn('Open', 'open', r.id, 'Open ' + r.name));
          actions.appendChild(btn('Show in folder', 'folder', r.id, 'Show ' + r.name + ' in folder'));
        } else {
          status.textContent = r.state === 'cancelled' ? 'Cancelled' : 'Failed';
          if (r.state !== 'cancelled') status.className += ' bad';
        }
        actions.appendChild(btn('\\u00d7', 'dismiss', r.id, 'Dismiss ' + r.name, 'x'));
        if (!announced[r.id]) {
          announced[r.id] = true;
          live.textContent = r.name + ': ' + status.textContent;
        }
      }
      row.appendChild(info); row.appendChild(actions);
      list.appendChild(row);
    });
  };
})();
</script>
</body>
</html>`
  return 'data:text/html;charset=utf-8,' + encodeURIComponent(html)
}
