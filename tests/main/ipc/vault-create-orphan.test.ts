import { pathToFileURL } from 'node:url'

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { rendererIndexPath } from '@main/security/url-guard'

// The page that asked for a new vault crashes or navigates away while it is being created. Nobody
// is left to show the recovery phrase to, so the vault must not stay open behind the next page.

type Handler = (event: unknown, ...args: unknown[]) => unknown

const handlers = new Map<string, Handler>()
const vault = vi.hoisted(() => ({ open: false, path: null as string | null }))

const NEW_PATH = '/vaults/new.nvx'
const MNEMONIC = { mnemonic: 'abandon '.repeat(23) + 'art' }
const RENDERER_PID = 4242

vi.mock('electron', () => ({
  app: { isPackaged: false },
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
  recordVaultUsed: vi.fn(),
  markRecoveryUnconfirmed: vi.fn(),
  clearRecoveryUnconfirmed: vi.fn(),
  isRecoveryUnconfirmed: vi.fn(() => false)
}))
vi.mock('@main/vault/backups', () => ({}))
vi.mock('@main/vault/container', () => ({}))
vi.mock('@main/vault/crypto', () => ({ KEY_FILE_MAX_BYTES: 0 }))
vi.mock('@main/vault/engine', () => ({
  isVaultOpen: vi.fn(() => vault.open),
  getVaultPath: vi.fn(() => vault.path),
  closeVault: vi.fn(async () => {
    vault.open = false
    vault.path = null
    return { packFailed: false }
  }),
  createVault: vi.fn(),
  syncContainer: vi.fn(async () => undefined)
}))
vi.mock('@main/vault/db/queries', () => ({}))
vi.mock('@main/log/error-log', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@main/log/error-log')>()),
  appendError: vi.fn()
}))
vi.mock('@main/clipboard/clipboard-guard', () => ({
  clearClipboardIfOurs: vi.fn(async () => undefined)
}))
vi.mock('@main/drain-renderer', () => ({ drainRenderer: vi.fn(async () => undefined) }))

const senderFrame = { url: pathToFileURL(rendererIndexPath).href }

const win = {
  isDestroyed: () => false,
  webContents: { send: vi.fn(), getOSProcessId: vi.fn(() => RENDERER_PID), reload: vi.fn() }
}

// A crash or reload keeps the window's webContents, so the sender stays the live one
function invoke(channel: string, ...args: unknown[]): Promise<unknown> {
  const fn = handlers.get(channel)
  if (!fn) throw new Error(`no handler for ${channel}`)
  return Promise.resolve(fn({ sender: win.webContents, senderFrame }, ...args))
}

describe('page replaced during vault creation', () => {
  let session: typeof import('@main/vault/session')
  let pending: typeof import('@main/pending-vault')
  let prefs: typeof import('@main/prefs/prefs')
  let vaultMod: typeof import('@main/vault/engine')
  let kill: ReturnType<typeof vi.spyOn>

  beforeEach(async () => {
    handlers.clear()
    vi.resetModules()
    vi.clearAllMocks()
    vault.open = false
    vault.path = null
    const { registerIpcHandlers } = await import('@main/ipc-handlers')
    session = await import('@main/vault/session')
    pending = await import('@main/pending-vault')
    prefs = await import('@main/prefs/prefs')
    vaultMod = await import('@main/vault/engine')
    kill = vi.spyOn(process, 'kill').mockImplementation(() => true)
    registerIpcHandlers(win as never, () => null)
  })

  // The crash lands while createVault() is still running, before the vault reports open
  function replacePageDuringCreate(outcome: 'created' | 'failed'): void {
    vi.mocked(vaultMod.createVault).mockImplementation(async () => {
      session.markRendererReplaced()
      if (outcome === 'failed') throw new Error('disk full')
      vault.open = true
      vault.path = NEW_PATH
      return MNEMONIC as never
    })
  }

  it('closes the new vault and fails when the page was replaced during creation', async () => {
    replacePageDuringCreate('created')

    const result = await invoke('vault:create', NEW_PATH, 'pw', 4)

    expect(result).toEqual({ success: false, error: 'No window is open' })
    expect(vaultMod.closeVault).toHaveBeenCalledTimes(1)
    expect(vault.open).toBe(false)
    expect(kill).not.toHaveBeenCalled()
  })

  it('queues the new vault to open on the next page', async () => {
    replacePageDuringCreate('created')

    await invoke('vault:create', NEW_PATH, 'pw', 4)

    expect(pending.takePendingVault()).toEqual({ path: NEW_PATH, mode: 'open' })
  })

  // The phrase was never shown, so the next unlock must warn that a key was issued but not confirmed
  it('marks the recovery key unconfirmed before closing the vault', async () => {
    replacePageDuringCreate('created')

    await invoke('vault:create', NEW_PATH, 'pw', 4)

    expect(prefs.markRecoveryUnconfirmed).toHaveBeenCalledExactlyOnceWith(NEW_PATH)
    expect(vi.mocked(prefs.markRecoveryUnconfirmed).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(vaultMod.closeVault).mock.invocationCallOrder[0]
    )
  })

  it('leaves nothing open or queued when creation fails after the page was replaced', async () => {
    replacePageDuringCreate('failed')

    await expect(invoke('vault:create', NEW_PATH, 'pw', 4)).resolves.toEqual({
      success: false,
      error: 'disk full'
    })

    expect(vault.open).toBe(false)
    expect(vaultMod.closeVault).not.toHaveBeenCalled()
    expect(pending.takePendingVault()).toBeNull()
    expect(prefs.markRecoveryUnconfirmed).not.toHaveBeenCalled()
  })

  it('does not carry the replaced-page mark into the next creation', async () => {
    replacePageDuringCreate('failed')
    await invoke('vault:create', NEW_PATH, 'pw', 4)
    vi.mocked(vaultMod.createVault).mockImplementation(async () => {
      vault.open = true
      vault.path = NEW_PATH
      return MNEMONIC as never
    })

    const result = await invoke('vault:create', NEW_PATH, 'pw', 4)

    expect(result).toEqual({ success: true, data: MNEMONIC })
    expect(vaultMod.closeVault).not.toHaveBeenCalled()
    expect(pending.takePendingVault()).toBeNull()
  })

  // The phrase never reached a page, so nothing on screen may hold the soft locks off later
  it('keeps the inactivity auto-lock working after the closed vault is unlocked', async () => {
    vi.useFakeTimers()
    try {
      vi.mocked(prefs.getPref).mockReturnValue(1 as never)
      const lock = await import('@main/vault/lock')
      lock.attachVaultWindow(win as never)
      replacePageDuringCreate('created')
      await invoke('vault:create', NEW_PATH, 'pw', 4)
      vault.open = true
      vault.path = NEW_PATH

      await vi.advanceTimersByTimeAsync(2 * 60_000)

      expect(vaultMod.closeVault).toHaveBeenCalledTimes(2)
      expect(vault.open).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })
})
