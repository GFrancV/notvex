import { app, BrowserWindow, powerMonitor } from 'electron'
import { join } from 'path'

import type { PendingVault } from '@shared/types'

import { appendError } from './log/error-log'
import { registerIpcHandlers } from './ipc-handlers'
import { getPref } from './prefs/prefs'
import { initAutoUpdater } from './updater/updater'
import { devRendererUrl, rendererIndexPath } from './security/url-guard'
import { isVaultOpen } from './vault/engine'
import { closeVaultDrained, lockVaultAndNotify, takeRecycleMark } from './vault/lock'
import {
  cancelPendingConfirmations,
  isRecoveryConfirmPending,
  markRendererReplaced,
  whenCreateEnds
} from './vault/session'

const CRASH_RELOAD_GUARD_MS = 30_000
// About twice the slowest first paint measured on a PC whose GPU Chromium blocks
const FIRST_SHOW_FALLBACK_MS = 10_000

const isMac = process.platform === 'darwin'
const isWindows = process.platform === 'win32'
const isLinux = process.platform === 'linux'

export function createWindow(takePendingVault: () => PendingVault | null): BrowserWindow {
  const win = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 1020,
    minHeight: 740,
    show: false,
    backgroundColor: '#0a0a0a',
    titleBarStyle: 'hidden',
    ...((isWindows || isLinux) && {
      titleBarOverlay: {
        color: '#191919', // --sidebar token equivalent
        symbolColor: '#a3a3a3', // --muted-foreground token equivalent
        // 1 px short of the title bar, so the bar's bottom border stays visible under the controls
        height: 35
      }
    }),
    ...(isMac && {
      trafficLightPosition: {
        x: 14,
        y: 12
      }
    }),
    webPreferences: {
      preload: join(import.meta.dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      sandbox: true,
      spellcheck: false,
      devTools: !app.isPackaged
    }
  })

  // The app menu only exists for its accelerators; the custom title bar has no room for a bar.
  win.setMenuBarVisibility(false)

  // Shown before its first frame, the window comes up white and without its controls where
  // Chromium blocks the GPU. A page that never paints must still not leave the app running
  // with no window to close. Showing it a second time would refocus or restore it.
  const showOnce = (): void => {
    clearTimeout(firstShowFallback)
    win.off('ready-to-show', showOnce)
    win.webContents.off('did-finish-load', showOnce)
    win.show()
  }
  const firstShowFallback = setTimeout(showOnce, FIRST_SHOW_FALLBACK_MS)
  win.once('ready-to-show', showOnce)
  // On Wayland, ready-to-show often never fires for a hidden window
  if (isLinux && app.commandLine.getSwitchValue('ozone-platform') === 'wayland') {
    win.webContents.once('did-finish-load', showOnce)
  }

  if (!app.isPackaged) {
    win.setTitle('Notvex - Dev')
    win.on('page-title-updated', (event) => event.preventDefault())
  }

  const devUrl = devRendererUrl()
  if (devUrl) {
    void win.loadURL(devUrl)
    win.webContents.openDevTools()
  } else {
    void win.loadFile(rendererIndexPath)
  }

  registerIpcHandlers(win, takePendingVault)
  initAutoUpdater(win)

  win.setContentProtection(!getPref('allowScreenCapture'))

  const lockOnSuspend = (): void => {
    void lockVaultAndNotify(win)
  }
  powerMonitor.on('suspend', lockOnSuspend)
  powerMonitor.on('lock-screen', lockOnSuspend)
  powerMonitor.on('user-did-resign-active', lockOnSuspend)

  win.on('minimize', () => {
    // Minimizing is a soft lock: it waits while a rotation runs or a new recovery key is still on screen.
    if (getPref('lockOnMinimize') && isVaultOpen() && !isRecoveryConfirmPending()) {
      void lockVaultAndNotify(win)
    }
  })

  // Drains a plain win.close() while webContents can still be messaged (window-all-closed is
  // too late). On app quit before-quit already closed the vault (see closeVaultDrained()).
  let closing = false
  win.on('close', (event) => {
    if (!closing && !isVaultOpen()) return
    event.preventDefault()
    if (closing) return
    closing = true
    void closeVaultDrained(win)
      .catch(() => undefined)
      .finally(() => {
        // Reset before re-closing: a failed drain must not leave this
        // window permanently unable to close.
        closing = false
        win.close()
      })
  })

  // A reloaded or crashed renderer can never answer a prompt sent to the old
  // one, so settle it like a closed window would or unlock stays wedged. The
  // new renderer starts with no vault UI, so drop the key too — null skips the
  // drain, since there is no renderer left with pending edits.
  const dropRenderer = (): Promise<unknown> => {
    markRendererReplaced()
    cancelPendingConfirmations()
    return closeVaultDrained(null).catch(() => undefined)
  }
  const onRendererGone = (): void => {
    void dropRenderer()
  }

  // A crash leaves Chromium's error page, so reload to Unlock, but only after the vault has
  // closed: a new renderer asking vault:status mid-close would come up unlocked. A create in
  // progress counts too: it closes its vault itself once it ends, and the reload waits. One reload
  // per window of time, so a renderer that crashes on load can't loop and flood the log.
  let lastCrashReloadAt = -Infinity
  win.webContents.on('render-process-gone', (_event, details) => {
    // A lock's own kill: the vault is already closed, so reload straight into a new process
    if (takeRecycleMark(win.webContents)) {
      void dropRenderer().then(() => {
        if (!win.isDestroyed()) win.webContents.reload()
      })
      return
    }
    appendError('render-process-gone', { reason: details.reason, exitCode: details.exitCode })
    const closed = dropRenderer().then(whenCreateEnds)
    if (details.reason === 'clean-exit') return
    if (Date.now() - lastCrashReloadAt < CRASH_RELOAD_GUARD_MS) return
    lastCrashReloadAt = Date.now()
    void closed.then(() => {
      if (!win.isDestroyed()) win.webContents.reload()
    })
  })
  // did-navigate, not did-start-navigation: the latter fires before
  // will-navigate can block the navigation, so the old page may survive it.
  // did-navigate only fires once a main-frame, cross-document load commits.
  win.webContents.on('did-navigate', onRendererGone)
  // The app has no zoom, but Chromium reapplies a level saved in the profile on every load
  win.webContents.on('did-navigate', () => {
    win.webContents.setZoomLevel(0)
  })

  win.on('closed', () => {
    clearTimeout(firstShowFallback)
    // A destroyed window can never answer a pending migration / dev-build
    // prompt, so settle it here or the next unlock stays wedged.
    cancelPendingConfirmations()
    // powerMonitor outlives this window (macOS `activate` builds another),
    // so its listeners must not keep pointing at a dead one.
    powerMonitor.off('suspend', lockOnSuspend)
    powerMonitor.off('lock-screen', lockOnSuspend)
    powerMonitor.off('user-did-resign-active', lockOnSuspend)
  })

  return win
}
