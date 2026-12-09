import type { BrowserWindow } from 'electron'
import { app } from 'electron'

import type { PendingVault } from '@shared/types'
import { registerClipboardHandlers } from './clipboard/ipc'
import { fail, handle, ok } from './ipc/core'
import { registerLogHandlers } from './log/ipc'
import { registerNotesHandlers } from './notes/ipc'
import { registerPrefsHandlers } from './prefs/ipc'
import { registerSecurityHandlers } from './security/ipc'
import { registerTagsHandlers } from './tags/ipc'
import { registerUpdaterHandlers } from './updater/ipc'
import { registerVaultHandlers } from './vault/ipc'
import { attachVaultWindow, requireWin, touchActivity } from './vault/lock'

let handlersRegistered = false

// On macOS the app outlives its last window and `activate` builds a new one, so createWindow()
// calls this more than once. ipcMain.handle throws on a second registration, so the handlers are
// registered once; only the vault's window is replaced on every call.
export function registerIpcHandlers(
  win: BrowserWindow,
  takePendingVault: () => PendingVault | null
): void {
  attachVaultWindow(win)
  if (handlersRegistered) return
  handlersRegistered = true

  registerVaultHandlers(takePendingVault)
  registerNotesHandlers({ requireWin, touchActivity })
  registerTagsHandlers({ touchActivity })
  registerPrefsHandlers()
  registerClipboardHandlers()
  registerSecurityHandlers()
  registerLogHandlers()
  registerUpdaterHandlers()

  handle('app:is-dev', () => {
    try {
      return ok(!app.isPackaged)
    } catch (e) {
      return fail(e)
    }
  })
}
