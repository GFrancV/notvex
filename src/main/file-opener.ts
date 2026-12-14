import type { BrowserWindow } from 'electron'

import { setPendingVault } from './pending-vault'
import { samePath } from './prefs/prefs'
import { isValidNotvexFile } from './vault/container'
import { getVaultPath, isVaultOpen } from './vault/engine'
import { lockAndRecycle } from './vault/lock'
import { sessionState, unlockingPath } from './vault/session'

export function extractNvxArgv(argv: string[]): string | null {
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]
    if (!arg.startsWith('-') && arg.toLowerCase().endsWith('.nvx')) {
      return arg
    }
  }
  return null
}

export function setValidatedPending(filePath: string): void {
  if (isValidNotvexFile(filePath)) {
    setPendingVault({ path: filePath, mode: 'open' })
  }
}

// Cold-start: validate before storing so the renderer never receives a bad path
const _initialNvxArg = extractNvxArgv(process.argv)
if (_initialNvxArg) setValidatedPending(_initialNvxArg)

export async function resolveOpenFilePath(
  win: BrowserWindow | null,
  filePath: string
): Promise<void> {
  if (!isValidNotvexFile(filePath)) return

  // Same vault already unlocked, or being unlocked → just focus the window
  const currentPath = unlockingPath() ?? (isVaultOpen() ? getVaultPath() : null)
  if (currentPath !== null && samePath(currentPath, filePath)) {
    if (win) {
      if (win.isMinimized()) win.restore()
      win.focus()
    }
    return
  }

  // An unlock in progress decides which vault opens: this file cannot take over its screen, nor
  // close what it has just opened
  const unlocking = sessionState() === 'unlocking'

  // A different vault is open → close it first, draining any pending autosave. The fresh
  // renderer reads the file from the pending slot; the old one only hears of it when it
  // survived the close (a failed pack keeps it for its toast).
  if (isVaultOpen() && !unlocking) {
    const { recycled } = await lockAndRecycle(win, { next: { path: filePath, mode: 'open' } })
    if (recycled) return
  }

  // promoteVaultToTop intentionally omitted: recordVaultUsed is called after
  // successful unlock in the vault:open / vault:open-with-recovery handlers.

  if (win) {
    if (win.isMinimized()) win.restore()
    win.focus()
    win.webContents.send(unlocking ? 'vault:open-file-refused' : 'vault:open-file', filePath)
  } else {
    setPendingVault({ path: filePath, mode: 'open' })
  }
}
