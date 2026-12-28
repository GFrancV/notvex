import { randomBytes } from 'crypto'
import type { WebContents } from 'electron'
import { app, dialog, shell } from 'electron'
import {
  closeSync,
  constants,
  copyFileSync,
  fstatSync,
  openSync,
  readFileSync,
  writeFileSync
} from 'fs'
import { basename, dirname, join } from 'node:path'

import { isKdfLevelId, type KdfMeasurement } from '@shared/kdf-levels'
import { CURRENT_VERSION_MIN } from '@shared/types'
import type { PendingVault } from '@shared/types'
import { dialogDefaultPath, rememberDialogDir } from '../dialog-dir'
import { logError } from '../log/log'
import { setPendingVault } from '../pending-vault'
import { fail, handle, type IpcResult, ok, readFully, requireVault } from '../ipc/core'
import type { SchemaMigrationGate } from './db/migrations'
import {
  clearRecoveryUnconfirmed,
  getCurrentVaultPath,
  isLocalVaultPath,
  isRecoveryUnconfirmed,
  markRecoveryUnconfirmed,
  promoteVaultToTop,
  recordVaultUsed
} from '../prefs/prefs'
import {
  createVaultBackup,
  ensureVaultBackupDir,
  getVaultBackupDir,
  hasAnyBackups
} from './backups'
import { readContainer, shouldWarnOpeningInDevBuild, vaultFileStatus } from './container'
import { KEY_FILE_MAX_BYTES, measureKdfLevel, readKeyFileContents } from './crypto'
import {
  changePassword,
  closeVault,
  configureKeyFile,
  createVault,
  getHasKeyFileFromOpenVault,
  getKdfLevelFromOpenVault,
  getVaultPath,
  migrateHeaderIfNeeded,
  openVault,
  openVaultWithRecovery,
  packContainer,
  removeKeyFile,
  replaceRecoveryKey,
  recoveryKeyNeedsReissue,
  rotateVaultCredentials,
  withVaultLock
} from './engine'
import {
  isLiveSender,
  liveWin,
  lockAndRecycle,
  notifyIfRotationLocked,
  requireWin,
  touchActivity
} from './lock'
import {
  cancelGate,
  cancelPendingConfirmations,
  clearKeyOnScreen,
  confirmGate,
  createOutcome,
  endCreate,
  endUnlock,
  markKeyOnScreen,
  reloadRefusal,
  startCreate,
  startUnlock,
  unlockOutcome,
  waitForGate,
  withRotation
} from './session'

// Called once a new vault is written, before its words are returned. A failed prefs write must
// not keep them from reaching the user: the next unlock just won't warn if they are lost.
function markIssuedRecoveryKey(vaultPath: string): void {
  markKeyOnScreen()
  try {
    markRecoveryUnconfirmed(vaultPath)
  } catch (e) {
    logError('recovery key: mark unconfirmed failed:', e)
  }
}

// Replacing a vault's words kills the old ones at the rename, so the new ones are recorded as
// unconfirmed before it: a crash before the user saw them still leaves the next unlock a warning.
// A failed prefs write therefore stops the change, while the old words still work.
async function issueRecoveryKey<T>(
  vaultPath: string,
  issue: (beforeReplace: () => void) => Promise<T>
): Promise<T> {
  const wasUnconfirmed = isRecoveryUnconfirmed(vaultPath)
  let marked = false
  try {
    const result = await issue(() => {
      try {
        markRecoveryUnconfirmed(vaultPath)
      } catch (e) {
        logError('recovery key: mark unconfirmed failed:', e)
        throw new Error(
          "Couldn't generate a new recovery key: Notvex can't write its settings file"
        )
      }
      marked = true
    })
    markKeyOnScreen()
    return result
  } catch (e) {
    if (marked && !wasUnconfirmed) {
      try {
        clearRecoveryUnconfirmed(vaultPath)
      } catch (clearErr) {
        logError('recovery key: clear unconfirmed failed:', clearErr)
      }
    }
    throw e
  }
}

// A lock keeps the renderer, so a save that misses the short drain bound still fails visibly; a
// reload takes the page and that error with it. Nobody is racing a reload the user asked for.
const RELOAD_DRAIN_TIMEOUT_MS = 2_000

// ─── Unlock throttle ─────────────────────────────────────────────────────────

interface ThrottleState {
  failedAttempts: number
  lockedUntil: number
}

const unlockThrottle: ThrottleState = { failedAttempts: 0, lockedUntil: 0 }
const LOCKED_DURING_UNLOCK =
  "Couldn't unlock the vault: it was locked while it opened. Unlock it again"

function throttleDelaySeconds(attempts: number): number {
  if (attempts <= 3) return 0
  if (attempts === 4) return 5
  if (attempts === 5) return 15
  if (attempts === 6) return 30
  return 60 * (attempts - 6)
}

function startThrottledUnlock(filePath: string): IpcResult<never> | null {
  const refused = startUnlock(filePath)
  if (refused) return fail(refused)
  if (Date.now() < unlockThrottle.lockedUntil) {
    endUnlock()
    const waitSecs = Math.ceil((unlockThrottle.lockedUntil - Date.now()) / 1000)
    return fail(`Too many failed attempts. Try again in ${waitSecs}s`)
  }
  return null
}

// ─── Migration coordinator ────────────────────────────────────────────────────

type MigrationPayload =
  | { reason: 'header'; fromVersion: number; toVersion: number }
  | { reason: 'schema'; fromVersion: number; toVersion: number }

// Prompts the renderer that requested the unlock and waits for its answer. If it's gone
// nobody can answer, so it counts as cancelled; never re-routed to another window.
async function confirmMigrationAndBackup(
  sender: WebContents,
  filePath: string,
  payload: MigrationPayload
): Promise<boolean> {
  if (!isLiveSender(sender)) return false
  const answer = waitForGate('migration', sender)
  const backupTimestamp = Date.now()
  sender.send('vault:migration-required', {
    vaultPath: filePath,
    backupTimestamp,
    ...payload
  })
  const { confirmed, createBackup } = await answer
  if (confirmed && createBackup) {
    createVaultBackup(filePath, payload.reason, payload.fromVersion, payload.toVersion)
  }
  return confirmed
}

// ─── Dev-build vault warning ──────────────────────────────────────────────────

// Same contract as confirmMigrationAndBackup(), for the dev-build warning.
async function confirmDevBuildWarning(sender: WebContents, filePath: string): Promise<boolean> {
  if (!isLiveSender(sender)) return false
  const answer = waitForGate('dev-build', sender)
  sender.send('vault:dev-build-warning-required', { vaultPath: filePath })
  return (await answer).confirmed
}

// The unlock's renderer is gone: its window closed mid-KDF (macOS), another window replaced
// it, or it reloaded/crashed. An open vault would boot the next page straight into the notes.
async function relockOrphanedVault(): Promise<IpcResult<never>> {
  await closeVault()
  // A create marks its key on screen before it knows nobody is left to show it to
  clearKeyOnScreen()
  return fail('No window is open')
}

// Runs after the vault change already happened: failing the handler here would leave the
// renderer believing the change didn't, while main holds the result (open vault, new mnemonic).
function recordVaultUsedNonFatal(tag: string, path: string): void {
  try {
    recordVaultUsed(path)
  } catch (e) {
    logError(`[${tag}] record vault used failed:`, e)
  }
}

// Maps the internal error sentinels thrown by readContainer/runMigrations to
// user-facing messages. 'MIGRATION_CANCELLED' is the same sentinel unlock.tsx
// already special-cases to silently return to the idle unlock form.
function mapOpenVaultError(e: unknown): IpcResult<never> {
  if (e instanceof Error) {
    if (e.message === 'VERSION_TOO_NEW') {
      return fail(
        'This vault was created using a newer version of Notvex. Please update the app to open it.'
      )
    }
    if (e.message === 'NOT_NOTVEX_FILE') {
      return fail('The selected file is not a Notvex vault.')
    }
    if (e.message === 'FILE_DAMAGED') {
      return fail("Couldn't open the vault: the file is damaged")
    }
    if (e.message === 'SCHEMA_VERSION_TOO_NEW') {
      return fail(
        'This vault was created or modified by a newer version of Notvex. Please update the app to open it.'
      )
    }
    if (e.message === 'SCHEMA_MIGRATION_CANCELLED') {
      return fail('MIGRATION_CANCELLED')
    }
  }
  return fail(e)
}

type OpenedVersion = Awaited<ReturnType<typeof openVault>>

// fileBytes: the pre-read file, so the engine skips a second read; undefined once a header
// migration rewrote it, so the engine reads it again.
type OpenEngine = (
  kfContents: Uint8Array | undefined,
  fileBytes: Buffer | undefined,
  onSchemaMigrationNeeded: SchemaMigrationGate
) => Promise<OpenedVersion>

async function unlockVault(
  channel: string,
  sender: WebContents,
  filePath: string,
  keyFileContents: Uint8Array | undefined,
  open: OpenEngine
): Promise<IpcResult<OpenedVersion>> {
  const throttleErr = startThrottledUnlock(filePath)
  if (throttleErr) return throttleErr
  try {
    // Pre-check container header before authenticating to surface format errors early
    let fileBytes: Buffer
    try {
      fileBytes = readFileSync(filePath)
    } catch {
      return fail("Vault file not found or couldn't be read.")
    }

    let migrationOccurred = false
    try {
      const header = readContainer(fileBytes)
      // Checked before any migration runs: a migration is part of what it guards against.
      if (shouldWarnOpeningInDevBuild(app.isPackaged, header)) {
        const confirmed = await confirmDevBuildWarning(sender, filePath)
        if (!confirmed) return fail('DEV_BUILD_WARNING_CANCELLED')
      }
      // Minor version: show migration dialog if needed (no-op for v1.0)
      if (header.versionMin < CURRENT_VERSION_MIN) {
        const confirmed = await confirmMigrationAndBackup(sender, filePath, {
          reason: 'header',
          fromVersion: header.versionMin,
          toVersion: CURRENT_VERSION_MIN
        })
        if (!confirmed) return fail('MIGRATION_CANCELLED')
        await migrateHeaderIfNeeded(filePath, header.versionMin)
        migrationOccurred = true
      }
    } catch (e) {
      return mapOpenVaultError(e)
    }

    ensureVaultBackupDir(filePath)

    const kfContents = keyFileContents ? readKeyFileContents(keyFileContents) : undefined
    const onSchemaMigrationNeeded: SchemaMigrationGate = ({ fromVersion, toVersion }) =>
      confirmMigrationAndBackup(sender, filePath, { reason: 'schema', fromVersion, toVersion })

    let vaultVersion: OpenedVersion
    try {
      vaultVersion = await open(
        kfContents,
        migrationOccurred ? undefined : fileBytes,
        onSchemaMigrationNeeded
      )
    } catch (e) {
      return mapOpenVaultError(e)
    }

    if (vaultVersion === null) {
      unlockThrottle.failedAttempts += 1
      const delaySecs = throttleDelaySeconds(unlockThrottle.failedAttempts)
      if (delaySecs > 0) unlockThrottle.lockedUntil = Date.now() + delaySecs * 1000
      return ok(vaultVersion)
    }

    // await, not return: the finally that ends the unlock must wait for
    // the close, or a retry from the reloaded page races it.
    const outcome = unlockOutcome(isLiveSender(sender))
    if (outcome === 'relock') return await relockOrphanedVault()

    unlockThrottle.failedAttempts = 0
    unlockThrottle.lockedUntil = 0
    recordVaultUsedNonFatal(channel, filePath)
    touchActivity()
    if (outcome === 'lock') {
      await lockAndRecycle(liveWin(), { noEdits: true })
      return fail(LOCKED_DURING_UNLOCK)
    }
    return ok(vaultVersion)
  } finally {
    endUnlock()
  }
}

// ─── Register the vault's handlers ───────────────────────────────────────────

export function registerVaultHandlers(takePendingVault: () => PendingVault | null): void {
  handle('vault:get-pending-file', () => ok(takePendingVault()))

  handle('vault:has-vault', (_e, filePath?: string) => {
    const path = filePath ?? getCurrentVaultPath()
    if (!path) return ok('missing')
    if (!isLocalVaultPath(path)) return fail('Vaults on network shares are not supported')
    return ok(vaultFileStatus(path))
  })

  handle('kdf:measure', async (_e, kdfLevelId: unknown): Promise<IpcResult<KdfMeasurement>> => {
    if (!isKdfLevelId(kdfLevelId)) {
      return fail(new Error("Couldn't measure the level: unknown key derivation level"))
    }
    try {
      return ok({ status: 'measured', ms: await measureKdfLevel(kdfLevelId) })
    } catch {
      return ok({ status: 'unavailable' })
    }
  })

  handle('vault:create', async (_e, filePath: string, password: string, kdfLevelId: unknown) => {
    if (!isKdfLevelId(kdfLevelId)) {
      return fail(new Error("Couldn't create the vault: unknown key derivation level"))
    }
    const refused = startCreate()
    if (refused) return fail(refused)
    try {
      const result = await createVault(filePath, password, !app.isPackaged, kdfLevelId)
      markIssuedRecoveryKey(filePath)
      recordVaultUsedNonFatal('vault:create', filePath)
      const outcome = createOutcome()
      if (outcome === 'relock') {
        // The phrase never reached a page, so the next one opens on this vault to offer a new key
        setPendingVault({ path: filePath, mode: 'open' })
        // await, not return: the finally that ends the create must wait for the close
        return await relockOrphanedVault()
      }
      if (outcome === 'lock') {
        await lockAndRecycle(liveWin())
        return fail(
          "Couldn't show the recovery key: the vault was locked while it was created. Unlock it to get a new one"
        )
      }
      touchActivity()
      return ok(result)
    } finally {
      endCreate()
    }
  })

  handle('vault:open', (event, filePath: string, password: string, keyFileContents?: Uint8Array) =>
    unlockVault('vault:open', event.sender, filePath, keyFileContents, (kf, bytes, gate) =>
      openVault(filePath, password, kf, bytes, gate)
    )
  )

  // The four gate answers below are no-ops unless they come from the window the gate was sent to.
  handle('vault:migration-confirmed', (event, createBackup: boolean) => {
    confirmGate(event.sender, 'migration', createBackup)
    return ok(null)
  })

  handle('vault:migration-cancelled', (event) => {
    cancelGate(event.sender)
    return ok(null)
  })

  handle('vault:dev-build-warning-confirmed', (event) => {
    confirmGate(event.sender, 'dev-build', false)
    return ok(null)
  })

  handle('vault:dev-build-warning-cancelled', (event) => {
    cancelGate(event.sender)
    return ok(null)
  })

  handle('vault:unlock-throttle-status', () => {
    const now = Date.now()
    const waitMs = Math.max(0, unlockThrottle.lockedUntil - now)
    return ok({
      isThrottled: waitMs > 0,
      waitSeconds: Math.ceil(waitMs / 1000),
      failedAttempts: unlockThrottle.failedAttempts
    })
  })

  // The phrase path reads the file itself, so the pre-read bytes are not passed on
  handle('vault:open-with-recovery', (event, filePath: string, mnemonic: string) =>
    unlockVault(
      'vault:open-with-recovery',
      event.sender,
      filePath,
      undefined,
      (_kf, _bytes, gate) => openVaultWithRecovery(filePath, mnemonic, gate)
    )
  )

  handle(
    'vault:change-password',
    async (_e, currentPassword: string, newPassword: string, keyFileContents?: Uint8Array) => {
      return withRotation(async () => {
        try {
          requireVault()
          touchActivity()
          const kfContents = keyFileContents ? readKeyFileContents(keyFileContents) : undefined
          await changePassword(currentPassword, newPassword, kfContents)
          return ok(null)
        } catch (e) {
          await notifyIfRotationLocked()
          return fail(e)
        }
      })
    }
  )

  // A new recovery key for a user who lost the last one before saving it: re-keying under the
  // same password is what issues it, and invalidates the lost one.
  handle(
    'vault:regenerate-recovery-key',
    async (_e, password: string, keyFileContents?: Uint8Array) => {
      return withRotation(async () => {
        try {
          requireVault()
          touchActivity()
          const kfContents = keyFileContents ? readKeyFileContents(keyFileContents) : undefined
          const result = await issueRecoveryKey(getVaultPath()!, (beforeReplace) =>
            replaceRecoveryKey(password, kfContents, beforeReplace)
          )
          return ok(result)
        } catch (e) {
          await notifyIfRotationLocked()
          return fail(e)
        }
      })
    }
  )

  handle('vault:rotate-credentials', async (_e, newPassword: string) => {
    return withRotation(async () => {
      try {
        requireVault()
        touchActivity()
        const result = await issueRecoveryKey(getVaultPath()!, (beforeReplace) =>
          rotateVaultCredentials(newPassword, beforeReplace)
        )
        return ok(result)
      } catch (e) {
        await notifyIfRotationLocked()
        return fail(e)
      }
    })
  })

  handle('vault:confirm-recovery-saved', () => {
    clearKeyOnScreen()
    // Reading and confirming the key was activity: the auto-lock restarts from here.
    touchActivity()
    const vaultPath = getVaultPath()
    if (vaultPath) clearRecoveryUnconfirmed(vaultPath)
    return ok(null)
  })

  handle('vault:recovery-unconfirmed', () => {
    const vaultPath = getVaultPath()
    return ok(vaultPath ? isRecoveryUnconfirmed(vaultPath) : false)
  })

  handle('vault:recovery-needs-reissue', async () => ok(await recoveryKeyNeedsReissue()))

  // createPath: a vault the user is about to create, so the next renderer opens Setup for it
  handle('vault:close', async (_e, createPath?: unknown) => {
    const next: PendingVault | undefined =
      typeof createPath === 'string' ? { path: createPath, mode: 'create' } : undefined
    await lockAndRecycle(liveWin(), { next })
    return ok(null)
  })

  handle('vault:switch', async (_e, filePath: string) => {
    // Validate before closeVaultDrained() so a bad target never locks the current vault
    const status = vaultFileStatus(filePath)
    if (status !== 'usable') return ok(status)
    await lockAndRecycle(liveWin(), { next: { path: filePath, mode: 'open' } })
    try {
      promoteVaultToTop(filePath)
    } catch (e) {
      // The vault is already closed: failing here would strand the renderer unlocked over it
      logError('[switch] promote failed:', e)
    }
    return ok(status)
  })

  handle('vault:clear-decrypted', () => {
    // Main process has no accumulated plaintext — the belt-and-suspenders signal is enough.
    return ok(null)
  })

  handle('vault:get-has-key-file', () => {
    requireVault()
    return ok(getHasKeyFileFromOpenVault())
  })

  handle(
    'vault:change-kdf-level',
    async (_e, kdfLevelId: unknown, password: string, keyFileContents?: Uint8Array) => {
      if (!isKdfLevelId(kdfLevelId)) {
        return fail(new Error("Couldn't change the level: unknown key derivation level"))
      }
      return withRotation(async () => {
        try {
          requireVault()
          touchActivity()
          const kfContents = keyFileContents ? readKeyFileContents(keyFileContents) : undefined
          await changePassword(password, password, kfContents, kdfLevelId)
          return ok(null)
        } catch (e) {
          await notifyIfRotationLocked()
          const reason = e instanceof Error ? e.message : String(e)
          return fail(new Error(`Couldn't change the level: ${reason}`))
        }
      })
    }
  )

  handle('vault:get-kdf-level', () => {
    requireVault()
    return ok(getKdfLevelFromOpenVault())
  })

  handle('vault:save-copy-as', async () => {
    const vaultPath = getVaultPath()
    if (!vaultPath) return fail('No vault open')

    // packContainer(), not syncContainer(): a failed sync must surface as a
    // failed backup, not silently copy stale data. Its fs errors embed local
    // paths, so the renderer only gets a generic message.
    try {
      await packContainer()
    } catch (e) {
      logError('vault:save-copy-as: sync before copy failed:', e)
      return fail("Couldn't sync the vault before copying. Try again.")
    }

    const vaultDir = dirname(vaultPath)
    const vaultName = basename(vaultPath, '.nvx')

    const { canceled, filePath } = await dialog.showSaveDialog(requireWin(), {
      title: 'Save a copy of your vault',
      defaultPath: join(vaultDir, `${vaultName}_copy.nvx`),
      filters: [{ name: 'Notvex Vault', extensions: ['nvx'] }],
      buttonLabel: 'Save copy'
    })

    if (canceled || !filePath) return ok(null)
    rememberDialogDir(filePath)

    copyFileSync(vaultPath, filePath)
    return ok(filePath)
  })

  handle('vault:open-backups-folder', async () => {
    const filePath = getVaultPath()
    if (!filePath) return fail('No vault is currently open.')
    if (!hasAnyBackups(filePath)) return fail('No backups yet.')
    const result = await shell.openPath(getVaultBackupDir(filePath))
    return result ? fail(result) : ok(null)
  })

  handle('vault:generate-key-file', async () => {
    try {
      const result = await dialog.showSaveDialog(requireWin(), {
        title: 'Save key file',
        defaultPath: dialogDefaultPath('notvex.nvxkey'),
        filters: [{ name: 'Notvex Key File', extensions: ['nvxkey'] }]
      })
      if (result.canceled || !result.filePath) return ok(null)
      rememberDialogDir(result.filePath)
      const bytes = randomBytes(32)
      writeFileSync(result.filePath, bytes)
      const filename = basename(result.filePath)
      return ok({ path: result.filePath, contents: new Uint8Array(bytes), filename })
    } catch {
      // fs errors quote the path, and the renderer shows this error as is.
      return fail("Couldn't save the key file")
    }
  })

  handle('vault:select-key-file', async () => {
    try {
      const result = await dialog.showOpenDialog(requireWin(), {
        title: 'Select key file',
        defaultPath: dialogDefaultPath(),
        properties: ['openFile'],
        filters: [
          { name: 'Notvex Key File', extensions: ['nvxkey'] },
          { name: 'All Files', extensions: ['*'] }
        ]
      })
      if (result.canceled || !result.filePaths[0]) return ok(null)
      const filePath = result.filePaths[0]
      rememberDialogDir(filePath)
      const filename = basename(filePath)
      const fd = openSync(filePath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0))
      try {
        const stat = fstatSync(fd)
        if (!stat.isFile()) return fail("Couldn't read the selected key file")
        // Only the first KEY_FILE_MAX_BYTES feed the key, so a file of any size costs at most that.
        const buf = new Uint8Array(Math.min(stat.size, KEY_FILE_MAX_BYTES))
        const read = readFully(fd, buf)
        if (read === 0) return fail('The selected key file is empty')
        return ok({ contents: buf.subarray(0, read), filename, sizeBytes: stat.size })
      } finally {
        closeSync(fd)
      }
    } catch {
      // fs errors quote the path, and the renderer shows this error as is.
      return fail("Couldn't read the selected key file")
    }
  })

  handle('vault:configure-key-file', async (_e, password: string, keyFileContents: Uint8Array) => {
    return withRotation(async () => {
      try {
        requireVault()
        touchActivity()
        const kfContents = readKeyFileContents(keyFileContents)
        await configureKeyFile(password, kfContents)
        recordVaultUsedNonFatal('vault:configure-key-file', getVaultPath()!)
        return ok(null)
      } catch (e) {
        await notifyIfRotationLocked()
        return fail(e)
      }
    })
  })

  handle('vault:remove-key-file', async (_e, password: string, keyFileContents: Uint8Array) => {
    return withRotation(async () => {
      try {
        requireVault()
        touchActivity()
        const kfContents = readKeyFileContents(keyFileContents)
        await removeKeyFile(password, kfContents)
        recordVaultUsedNonFatal('vault:remove-key-file', getVaultPath()!)
        return ok(null)
      } catch (e) {
        await notifyIfRotationLocked()
        return fail(e)
      }
    })
  })

  handle('vault:status', async () => {
    // closeVault() packs the container before it clears the path, so queue
    // behind any in-flight close: a renderer reloaded mid-close must not
    // read "open" and boot into the notes over a closing vault.
    const path = await withVaultLock(async () => getVaultPath())
    return ok(
      path !== null ? { isOpen: true as const, vaultPath: path } : { isOpen: false as const }
    )
  })

  handle('vault:choose-file', async (_e, mode: 'new' | 'existing') => {
    if (mode === 'new') {
      const result = await dialog.showSaveDialog(requireWin(), {
        title: 'Create new vault',
        defaultPath: dialogDefaultPath('vault.nvx'),
        filters: [{ name: 'Notvex Vault', extensions: ['nvx'] }]
      })
      if (result.canceled) return ok(null)
      rememberDialogDir(result.filePath)
      return ok(result.filePath)
    } else {
      const result = await dialog.showOpenDialog(requireWin(), {
        title: 'Open existing vault',
        defaultPath: dialogDefaultPath(),
        properties: ['openFile'],
        filters: [{ name: 'Notvex Vault', extensions: ['nvx'] }]
      })
      if (result.canceled) return ok(null)
      rememberDialogDir(result.filePaths[0])
      return ok(result.filePaths[0])
    }
  })

  // The app's only renderer reload. Resolves true once reloading, false when it locked instead.
  handle('app:reload-window', async () => {
    const refused = reloadRefusal()
    if (refused) return fail(refused)
    const win = requireWin()
    cancelPendingConfirmations()
    const { recycled } = await lockAndRecycle(win, { drainTimeoutMs: RELOAD_DRAIN_TIMEOUT_MS })
    if (!recycled) {
      win.webContents.send('vault:auto-locked')
      return ok(false)
    }
    return ok(true)
  })
}
