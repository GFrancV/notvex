import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { pathToFileURL } from 'node:url'
import { tmpdir } from 'os'
import { join } from 'path'

import { app, type BrowserWindow } from 'electron'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { rendererIndexPath } from '@main/security/url-guard'
import { closeVault, createVault, isVaultOpen } from '@main/vault/engine'

// The real engine behind vault:open: only Electron and the user's own folders are stubbed.

type Handler = (event: unknown, ...args: unknown[]) => unknown

const handlers = new Map<string, Handler>()

vi.mock('electron', () => ({
  app: { isPackaged: true },
  dialog: {},
  shell: {},
  ipcMain: {
    handle: (channel: string, fn: Handler): void => {
      handlers.set(channel, fn)
    }
  }
}))

vi.mock('electron-updater', () => ({ autoUpdater: {} }))

vi.mock('@main/prefs/prefs', () => ({
  getPref: vi.fn(() => 0),
  markRecoveryUnconfirmed: vi.fn(),
  recordVaultUsed: vi.fn()
}))

vi.mock('@main/vault/backups', () => ({ ensureVaultBackupDir: vi.fn() }))

const PASSWORD = 'correct horse battery staple'
const TRAILER_BYTES = 32
// Offsets in the cleartext head: magic 4, version 4, salt 16, KDF tier 1, build kind 1, file id 16.
const VERSION_MAJ_OFFSET = 4
const VERSION_MIN_OFFSET = 6
const SALT_OFFSET = 8
const KDF_TIER_OFFSET = 24
const BUILD_KIND_OFFSET = 25
const FILE_ID_OFFSET = 26

const webContents = { isDestroyed: () => false, send: vi.fn() }
const win = { isDestroyed: () => false, webContents } as unknown as BrowserWindow
const senderFrame = { url: pathToFileURL(rendererIndexPath).href }

function invoke(channel: string, ...args: unknown[]): Promise<unknown> {
  const fn = handlers.get(channel)
  if (!fn) throw new Error(`no handler for ${channel}`)
  return Promise.resolve(fn({ sender: webContents, senderFrame }, ...args))
}

describe('vault:open on a v2 vault', () => {
  let vaultDir: string
  let stopAutoLockTimer: () => void

  beforeAll(async () => {
    const { registerIpcHandlers } = await import('@main/ipc-handlers')
    stopAutoLockTimer = (await import('@main/vault/lock')).stopAutoLockTimer
    registerIpcHandlers(win, () => null)
    vaultDir = mkdtempSync(join(tmpdir(), 'notvex-test-'))
  })

  afterAll(async () => {
    stopAutoLockTimer()
    await closeVault()
    rmSync(vaultDir, { recursive: true, force: true })
  })

  it('says the file is damaged when the password is right but a note byte changed, and writes nothing', async () => {
    const vaultPath = join(vaultDir, 'damaged.nvx')
    await createVault(vaultPath, PASSWORD)
    await closeVault()
    const damaged = readFileSync(vaultPath)
    damaged[damaged.length - TRAILER_BYTES - 1] ^= 0x01
    writeFileSync(vaultPath, damaged)

    const result = await invoke('vault:open', vaultPath, PASSWORD)

    expect(result).toEqual({
      success: false,
      error: "Couldn't open the vault: the file is damaged"
    })
    expect(readFileSync(vaultPath).equals(damaged)).toBe(true)
  }, 60_000)

  // Three cases stay within the unlock throttle's free attempts.
  it.each([
    ['salt', SALT_OFFSET],
    ['build kind', BUILD_KIND_OFFSET],
    ['file id', FILE_ID_OFFSET]
  ])(
    'reads an altered %s byte as a wrong password, and writes nothing',
    async (field, offset) => {
      const vaultPath = join(vaultDir, `altered-${field.replace(' ', '-')}.nvx`)
      await createVault(vaultPath, PASSWORD)
      await closeVault()
      const altered = readFileSync(vaultPath)
      altered[offset] ^= 0x01
      writeFileSync(vaultPath, altered)

      const result = await invoke('vault:open', vaultPath, PASSWORD)

      expect(result).toEqual({ success: true, data: null })
      expect(readFileSync(vaultPath).equals(altered)).toBe(true)
    },
    60_000
  )

  it.each([
    ['format major version', VERSION_MAJ_OFFSET, 3],
    ['format minor version', VERSION_MIN_OFFSET, 1],
    ['KDF tier', KDF_TIER_OFFSET, 0xff],
    ['build kind', BUILD_KIND_OFFSET, 2]
  ])(
    'asks to update Notvex when the %s is one it does not know, and writes nothing',
    async (field, offset, value) => {
      const vaultPath = join(vaultDir, `unknown-${field.replaceAll(' ', '-')}.nvx`)
      await createVault(vaultPath, PASSWORD)
      await closeVault()
      const newer = readFileSync(vaultPath)
      newer[offset] = value
      writeFileSync(vaultPath, newer)

      const result = await invoke('vault:open', vaultPath, PASSWORD)

      expect(result).toEqual({
        success: false,
        error:
          'This vault was created using a newer version of Notvex. Please update the app to open it.'
      })
      expect(readFileSync(vaultPath).equals(newer)).toBe(true)
    },
    60_000
  )

  it('warns a development build before it asks for the password of a release vault', async () => {
    const vaultPath = join(vaultDir, 'release.nvx')
    await createVault(vaultPath, PASSWORD)
    await closeVault()
    const before = readFileSync(vaultPath)
    const mutableApp = app as { isPackaged: boolean }
    mutableApp.isPackaged = false
    webContents.send.mockClear()

    try {
      const opening = invoke('vault:open', vaultPath, PASSWORD)
      await vi.waitFor(() =>
        expect(webContents.send).toHaveBeenCalledWith('vault:dev-build-warning-required', {
          vaultPath
        })
      )
      const openWhileWarned = isVaultOpen()
      await invoke('vault:dev-build-warning-cancelled')

      expect(openWhileWarned).toBe(false)
      await expect(opening).resolves.toEqual({
        success: false,
        error: 'DEV_BUILD_WARNING_CANCELLED'
      })
      expect(readFileSync(vaultPath).equals(before)).toBe(true)
    } finally {
      mutableApp.isPackaged = true
    }
  }, 60_000)
})
