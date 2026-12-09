import type { BrowserWindow, WebContents } from 'electron'

import type { PendingVault } from '@shared/types'
import { clearClipboardIfOurs } from '../clipboard/clipboard-guard'
import { drainRenderer } from '../drain-renderer'
import { appendError } from '../log/error-log'
import { setPendingVault } from '../pending-vault'
import { getPref } from '../prefs/prefs'
import { closeVault, getVaultPath, isVaultOpen, syncContainer } from './engine'
import { clearKeyOnScreen, holdHardLock, isRecoveryConfirmPending } from './session'

// ─── Auto-lock + periodic sync state ─────────────────────────────────────────

const VAULT_SYNC_INTERVAL_MS = 30_000

let lastActivityAt = Date.now()
let autoLockTimer: ReturnType<typeof setInterval> | null = null
let syncTimer: ReturnType<typeof setInterval> | null = null

export function touchActivity(): void {
  lastActivityAt = Date.now()
}

// The close path for a vault the user can see: lets the renderer flush pending autosaves
// (drainRenderer()) before closeVault(), then reports a failed pack to the window if it can
// still show it; otherwise doCloseVault()'s log is the only record. win = null skips the
// drain when there's no renderer left to flush.
//
// Callers, and why each sits where it does:
// - via lockAndRecycle(): manual lock (vault:close), vault switch, opening a different .nvx
//   (file-opener.ts), Reload Window, and auto-lock, suspend / lock-screen, minimize (through
//   lockVaultAndNotify()).
// - a bare win.close(): window.ts's 'close' intercept, while webContents can still be
//   messaged (window-all-closed is too late for that).
// - Cmd+Q / app.quit(): index.ts's before-quit, which fires before any window's 'close'; the
//   window intercept then finds the vault already closed.
// - macOS window-all-closed (the app stays alive): index.ts, a safety net with win = null.
//   It can fire mid-quitAndInstall(); harmless, closeVault() is serialized and idempotent.
// - renderer reloaded or crashed: window.ts, with win = null.
// relockOrphanedVault() is the exception: the renderer that asked for the unlock is gone, so
// there's nothing to drain and it calls closeVault() directly.
export async function closeVaultDrained(
  win: BrowserWindow | null,
  drainTimeoutMs?: number
): Promise<{ packFailed: boolean }> {
  if (!isVaultOpen()) return { packFailed: false }
  if (win) await drainRenderer(win, drainTimeoutMs)
  try {
    const { packFailed } = await closeVault()
    if (packFailed && win && !win.isDestroyed()) win.webContents.send('vault:pack-failed')
    return { packFailed }
  } finally {
    // After the close, not before: closeVault() queues behind any running rekey, whose handler
    // marks its new key before the vault actually closes.
    clearKeyOnScreen()
    await clearClipboardIfOurs('lock')
  }
}

// ─── Renderer recycle ────────────────────────────────────────────────────────
// After a lock the old renderer's heap still holds decrypted titles, note text and the typed
// password, and a same-site reload() keeps the same process. So the lock kills it, and
// render-process-gone, seeing the mark (takeRecycleMark()), reloads into a new process without
// logging the kill or treating it as a crash. A reload() sent right after the kill is dropped.
// SIGKILL, not forcefullyCrashRenderer(): that one makes the renderer crash itself, which runs
// the OS crash-dump path. That can write the heap being discarded to disk, or hang the exit so
// render-process-gone never fires.

const recycling = new WeakSet<WebContents>()

export function takeRecycleMark(webContents: WebContents): boolean {
  return recycling.delete(webContents)
}

// next: the vault the new renderer opens on, since nothing of the old renderer's state survives.
function recycleRenderer(win: BrowserWindow | null, next: PendingVault | null): boolean {
  if (!win || win.isDestroyed()) return false
  if (next) setPendingVault(next)
  // A kill already in flight reloads into a new process; a second one would hit a dead pid
  if (recycling.has(win.webContents)) return true
  // pid 0 means no live renderer (and kill(0) would hit our own group); a plain reload then
  // already starts a new process
  const pid = win.webContents.getOSProcessId()
  if (pid) {
    recycling.add(win.webContents)
    try {
      process.kill(pid, 'SIGKILL')
      return true
    } catch (e) {
      recycling.delete(win.webContents)
      // Unless the process is already gone, the reload below keeps the old heap: leave a trace
      const code = (e as NodeJS.ErrnoException).code ?? 'Error'
      appendError('renderer-recycle', { name: code, stack: '' })
    }
  }
  win.webContents.reload()
  return true
}

// closeVaultDrained() for a lock the user stays in the app for. A failed pack keeps the
// renderer, since its pack-failed toast is the only notice of the lost changes; noEdits says
// there were none (the vault was just unlocked), so the typed credentials go with the renderer
// anyway. next defaults to the vault being locked.
export async function lockAndRecycle(
  win: BrowserWindow | null,
  opts: { drainTimeoutMs?: number; next?: PendingVault; noEdits?: boolean } = {}
): Promise<{ recycled: boolean }> {
  const lockedPath = getVaultPath()
  const next = opts.next ?? (lockedPath ? { path: lockedPath, mode: 'open' } : null)
  const { packFailed } = await closeVaultDrained(win, opts.drainTimeoutMs)
  if (packFailed && !opts.noEdits) return { recycled: false }
  return { recycled: recycleRenderer(win, next) }
}

export async function lockVaultAndNotify(win: BrowserWindow | null): Promise<void> {
  if (!isVaultOpen()) {
    // Nothing to close yet, but vault:create applies this lock once the vault exists
    holdHardLock()
    return
  }
  const { recycled } = await lockAndRecycle(win)
  if (!recycled && win && !win.isDestroyed()) win.webContents.send('vault:auto-locked')
}

// A failed credential rotation closes the vault itself, outside closeVaultDrained(), so the
// clipboard clear every lock does happens here.
export async function notifyIfRotationLocked(): Promise<void> {
  if (isVaultOpen()) return
  clearKeyOnScreen()
  await clearClipboardIfOurs('lock')
  recycleRenderer(liveWin(), null)
}

// ─── Current window ──────────────────────────────────────────────────────────
// Handlers are registered once (registerIpcHandlers() explains why) and read the window through
// liveWin() instead of capturing the first one.

let currentWin: BrowserWindow | null = null

// Every new window takes over as the one the vault reports to and the auto-lock watches.
export function attachVaultWindow(win: BrowserWindow): void {
  currentWin = win
  startAutoLockTimer()
}

export function liveWin(): BrowserWindow | null {
  return currentWin && !currentWin.isDestroyed() ? currentWin : null
}

// Whether the renderer that made a call is still the window the user sees. On
// macOS `activate` can replace it mid-unlock with a window that never asked for
// the unlock, so long-running handlers check this instead of liveWin().
export function isLiveSender(sender: WebContents): boolean {
  return !sender.isDestroyed() && sender === liveWin()?.webContents
}

// For renderer-invoked handlers, which only run while their window is alive.
export function requireWin(): BrowserWindow {
  const win = liveWin()
  if (!win) throw new Error('No window is open')
  return win
}

function startAutoLockTimer(): void {
  if (autoLockTimer) clearInterval(autoLockTimer)
  autoLockTimer = setInterval((): void => {
    void (async (): Promise<void> => {
      const minutes = getPref('autoLockMinutes')
      if (minutes === 0) return
      if (!isVaultOpen() || isRecoveryConfirmPending()) return
      const elapsed = (Date.now() - lastActivityAt) / 60000
      if (elapsed >= minutes) {
        await lockVaultAndNotify(liveWin())
      }
    })()
  }, 60_000)

  if (syncTimer) clearInterval(syncTimer)
  syncTimer = setInterval((): void => {
    void syncContainer()
  }, VAULT_SYNC_INTERVAL_MS)
}

export function stopAutoLockTimer(): void {
  if (autoLockTimer) {
    clearInterval(autoLockTimer)
    autoLockTimer = null
  }
  if (syncTimer) {
    clearInterval(syncTimer)
    syncTimer = null
  }
}
