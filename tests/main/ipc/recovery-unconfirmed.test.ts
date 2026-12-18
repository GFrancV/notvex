import { pathToFileURL } from 'node:url'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { rendererIndexPath } from '@main/security/url-guard'

// A new recovery key is shown once and the old one is already invalid, so main records it as
// unconfirmed before handing it out: a lock, quit or crash before the user confirms must leave a
// trace the next unlock can warn about.

type Handler = (event: unknown, ...args: unknown[]) => unknown

const handlers = new Map<string, Handler>()

const VAULT = '/vaults/a.nvx'
const MNEMONIC = { mnemonic: 'abandon '.repeat(23) + 'art' }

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
vi.mock('@main/vault/crypto', () => ({
  KEY_FILE_MAX_BYTES: 0,
  readKeyFileContents: (c: Uint8Array) => c
}))
vi.mock('@main/vault/engine', () => ({
  isVaultOpen: vi.fn(() => true),
  getVaultPath: vi.fn(() => VAULT),
  closeVault: vi.fn(async () => ({ packFailed: false })),
  syncContainer: vi.fn(),
  createVault: vi.fn(),
  changePassword: vi.fn(),
  configureKeyFile: vi.fn(),
  removeKeyFile: vi.fn(),
  rotateVaultCredentials: vi.fn(),
  replaceRecoveryKey: vi.fn(),
  recoveryKeyNeedsReissue: vi.fn(async () => false)
}))
vi.mock('@main/vault/db/queries', () => ({}))
vi.mock('@main/clipboard/clipboard-guard', () => ({ clearClipboardIfOurs: vi.fn() }))
vi.mock('@main/drain-renderer', () => ({ drainRenderer: vi.fn() }))

const senderFrame = { url: pathToFileURL(rendererIndexPath).href }

function invoke(channel: string, ...args: unknown[]): Promise<unknown> {
  const fn = handlers.get(channel)
  if (!fn) throw new Error(`no handler for ${channel}`)
  return Promise.resolve(fn({ sender: {}, senderFrame }, ...args))
}

let ipc: typeof import('@main/ipc-handlers') &
  typeof import('@main/vault/lock') &
  typeof import('@main/vault/session')
let prefs: typeof import('@main/prefs/prefs')
let vault: typeof import('@main/vault/engine')

const win = {
  isDestroyed: () => false,
  webContents: { send: vi.fn(), getOSProcessId: vi.fn(() => 0), reload: vi.fn() }
}

async function load(): Promise<void> {
  handlers.clear()
  vi.resetModules()
  vi.clearAllMocks()
  prefs = await import('@main/prefs/prefs')
  vault = await import('@main/vault/engine')
  ipc = {
    ...(await import('@main/ipc-handlers')),
    ...(await import('@main/vault/lock')),
    ...(await import('@main/vault/session'))
  }
  ipc.registerIpcHandlers(win as never, () => null)
}

beforeEach(load)

afterEach(() => {
  ipc.stopAutoLockTimer()
  vi.useRealTimers()
})

const KF = new Uint8Array([1])

const CREATE = {
  channel: 'vault:create',
  fn: 'createVault',
  args: ['/vaults/new.nvx', 'pw', 4],
  path: '/vaults/new.nvx'
} as const

// The handlers that replace an existing vault's words: the old ones die at the rename.
const ROTATORS = [
  { channel: 'vault:rotate-credentials', fn: 'rotateVaultCredentials', args: ['new'], path: VAULT },
  {
    channel: 'vault:regenerate-recovery-key',
    fn: 'replaceRecoveryKey',
    args: ['pw', KF],
    path: VAULT
  }
] as const

const ISSUERS = [CREATE, ...ROTATORS] as const

// Credential changes keep the recovery key, so nothing new is on screen to confirm.
const KEEPERS = [
  { channel: 'vault:change-password', fn: 'changePassword', args: ['old', 'new'] },
  { channel: 'vault:configure-key-file', fn: 'configureKeyFile', args: ['pw', KF] },
  { channel: 'vault:remove-key-file', fn: 'removeKeyFile', args: ['pw', KF] },
  { channel: 'vault:change-kdf-level', fn: 'changePassword', args: [5, 'pw', KF] }
] as const

describe.each(KEEPERS)('$channel', ({ channel, fn, args }) => {
  it('replies with no words and leaves the recovery key confirmed', async () => {
    vi.mocked(vault[fn]).mockResolvedValue(undefined)

    const reply = await invoke(channel, ...args)

    expect(reply).toEqual({ success: true, data: null })
    expect(prefs.markRecoveryUnconfirmed).not.toHaveBeenCalled()
    expect(ipc.isRecoveryConfirmPending()).toBe(false)
  })
})

describe.each(ISSUERS)('$channel', ({ channel, fn, args }) => {
  it('does not mark the vault when the change fails', async () => {
    vi.mocked(vault[fn]).mockRejectedValue(new Error('nope'))
    await expect(invoke(channel, ...args)).resolves.toMatchObject({ success: false })
    expect(prefs.markRecoveryUnconfirmed).not.toHaveBeenCalled()
    expect(ipc.isRecoveryConfirmPending()).toBe(false)
  })
})

describe('vault:create', () => {
  it('marks the vault unconfirmed before returning the mnemonic', async () => {
    vi.mocked(vault.createVault).mockResolvedValue(MNEMONIC)
    await expect(invoke(CREATE.channel, ...CREATE.args)).resolves.toEqual({
      success: true,
      data: MNEMONIC
    })
    expect(prefs.markRecoveryUnconfirmed).toHaveBeenCalledExactlyOnceWith(CREATE.path)
    expect(ipc.isRecoveryConfirmPending()).toBe(true)
  })

  it('still returns the mnemonic when prefs.json cannot be written', async () => {
    vi.mocked(vault.createVault).mockResolvedValue(MNEMONIC)
    vi.mocked(prefs.markRecoveryUnconfirmed).mockImplementationOnce(() => {
      throw new Error('EACCES')
    })
    await expect(invoke(CREATE.channel, ...CREATE.args)).resolves.toEqual({
      success: true,
      data: MNEMONIC
    })
    // Only the next-unlock warning is lost: the soft locks still wait for this key.
    expect(ipc.isRecoveryConfirmPending()).toBe(true)
  })
})

describe.each(ROTATORS)('$channel', ({ channel, fn, args, path }) => {
  // Stands in for the engine: runs the handler's beforeReplace where the rename would follow,
  // then succeeds or fails after it.
  function rotation(after: 'succeeds' | 'fails'): void {
    vi.mocked(vault[fn]).mockImplementationOnce((async (...callArgs: unknown[]) => {
      ;(callArgs.at(-1) as () => void)()
      if (after === 'fails') throw new Error("Couldn't save the vault")
      return MNEMONIC
    }) as never)
  }

  it('marks the vault unconfirmed before the new key replaces the vault', async () => {
    let markedBeforeReplace = 0
    vi.mocked(vault[fn]).mockImplementationOnce((async (...callArgs: unknown[]) => {
      ;(callArgs.at(-1) as () => void)()
      markedBeforeReplace = vi.mocked(prefs.markRecoveryUnconfirmed).mock.calls.length
      return MNEMONIC
    }) as never)

    await expect(invoke(channel, ...args)).resolves.toEqual({ success: true, data: MNEMONIC })

    expect(markedBeforeReplace).toBe(1)
    expect(prefs.markRecoveryUnconfirmed).toHaveBeenCalledExactlyOnceWith(path)
  })

  it('a failed prefs write stops the change, and the old words keep working', async () => {
    rotation('succeeds')
    vi.mocked(prefs.markRecoveryUnconfirmed).mockImplementationOnce(() => {
      throw new Error('EACCES')
    })

    await expect(invoke(channel, ...args)).resolves.toEqual({
      success: false,
      error: "Couldn't generate a new recovery key: Notvex can't write its settings file"
    })
    expect(ipc.isRecoveryConfirmPending()).toBe(false)
  })

  it.each([
    { before: 'confirmed', wasUnconfirmed: false, cleared: true },
    { before: 'already unconfirmed', wasUnconfirmed: true, cleared: false }
  ])(
    'a change that fails after marking leaves the words as they were: $before',
    async ({ wasUnconfirmed, cleared }) => {
      vi.mocked(prefs.isRecoveryUnconfirmed).mockReturnValue(wasUnconfirmed)
      rotation('fails')

      await expect(invoke(channel, ...args)).resolves.toMatchObject({ success: false })

      expect(vi.mocked(prefs.clearRecoveryUnconfirmed).mock.calls).toEqual(cleared ? [[path]] : [])
      expect(ipc.isRecoveryConfirmPending()).toBe(false)
    }
  )
})

describe('vault:regenerate-recovery-key', () => {
  it('replaces the recovery key, checking the password and key file', async () => {
    vi.mocked(vault.replaceRecoveryKey).mockResolvedValue(MNEMONIC)

    await invoke('vault:regenerate-recovery-key', 'pw', KF)

    expect(vault.replaceRecoveryKey).toHaveBeenCalledExactlyOnceWith('pw', KF, expect.any(Function))
    expect(ipc.isRecoveryConfirmPending()).toBe(true)
  })

  it('reports a wrong password and leaves the flag alone', async () => {
    vi.mocked(vault.replaceRecoveryKey).mockRejectedValue(
      new Error('Incorrect password or key file')
    )

    await expect(invoke('vault:regenerate-recovery-key', 'wrong')).resolves.toEqual({
      success: false,
      error: 'Incorrect password or key file'
    })
    expect(prefs.markRecoveryUnconfirmed).not.toHaveBeenCalled()
    expect(prefs.clearRecoveryUnconfirmed).not.toHaveBeenCalled()
  })
})

describe('vault:confirm-recovery-saved', () => {
  it('clears the flag for the open vault', async () => {
    await expect(invoke('vault:confirm-recovery-saved')).resolves.toEqual({
      success: true,
      data: null
    })
    expect(prefs.clearRecoveryUnconfirmed).toHaveBeenCalledExactlyOnceWith(VAULT)
  })

  it('leaves the flag when no vault is open', async () => {
    vi.mocked(vault.getVaultPath).mockReturnValueOnce(null)
    await expect(invoke('vault:confirm-recovery-saved')).resolves.toEqual({
      success: true,
      data: null
    })
    expect(prefs.clearRecoveryUnconfirmed).not.toHaveBeenCalled()
  })
})

describe('vault:recovery-unconfirmed', () => {
  it.each([true, false])('reports %s for the open vault', async (flag) => {
    vi.mocked(prefs.isRecoveryUnconfirmed).mockReturnValue(flag)
    await expect(invoke('vault:recovery-unconfirmed')).resolves.toEqual({
      success: true,
      data: flag
    })
    expect(prefs.isRecoveryUnconfirmed).toHaveBeenCalledWith(VAULT)
  })

  it('reports false when no vault is open', async () => {
    vi.mocked(vault.getVaultPath).mockReturnValueOnce(null)
    await expect(invoke('vault:recovery-unconfirmed')).resolves.toEqual({
      success: true,
      data: false
    })
  })
})

describe('soft locks while a new key is on screen', () => {
  const MINUTE = 60_000

  // The auto-lock timer reads the clock when the module loads, so it loads again under fake timers.
  beforeEach(async () => {
    ipc.stopAutoLockTimer()
    vi.useFakeTimers()
    await load()
    vi.mocked(prefs.getPref).mockReturnValue(1)
    vi.mocked(vault.replaceRecoveryKey).mockResolvedValue(MNEMONIC)
  })

  // Module mocks survive resetModules, so the defaults the other tests rely on come back here.
  afterEach(() => {
    vi.mocked(prefs.getPref).mockReturnValue(0)
    vi.mocked(vault.isVaultOpen).mockReturnValue(true)
  })

  it('auto-lock waits until the key is confirmed', async () => {
    await invoke('vault:regenerate-recovery-key', 'pw', KF)
    expect(ipc.isRecoveryConfirmPending()).toBe(true)

    await vi.advanceTimersByTimeAsync(5 * MINUTE)
    expect(vault.closeVault).not.toHaveBeenCalled()

    await invoke('vault:confirm-recovery-saved')
    expect(ipc.isRecoveryConfirmPending()).toBe(false)
    await vi.advanceTimersByTimeAsync(MINUTE)
    expect(vault.closeVault).toHaveBeenCalledOnce()
  })

  // Every rotation holds the soft locks while it runs; only one that issued words keeps them.
  const ROTATIONS = [
    ...ISSUERS.filter(({ channel }) => channel !== 'vault:create').map((row) => ({
      ...row,
      result: MNEMONIC,
      issuesWords: true
    })),
    ...KEEPERS.map((row) => ({ ...row, result: undefined, issuesWords: false }))
  ]

  it.each(ROTATIONS)(
    '$channel: soft locks wait while the rotation runs',
    async ({ channel, fn, args, result, issuesWords }) => {
      let finishRekey!: () => void
      const rekey = new Promise<void>((resolve) => (finishRekey = resolve))
      vi.mocked(vault[fn]).mockImplementationOnce(async () => {
        await rekey
        return result as never
      })

      const rotation = invoke(channel, ...args)
      await vi.advanceTimersByTimeAsync(0)
      expect(ipc.isRecoveryConfirmPending()).toBe(true)

      finishRekey()
      await rotation
      expect(ipc.isRecoveryConfirmPending()).toBe(issuesWords)
    }
  )

  it('auto-lock waits while a rotation runs', async () => {
    let finishRekey!: () => void
    const rekey = new Promise<void>((resolve) => (finishRekey = resolve))
    vi.mocked(vault.changePassword).mockImplementationOnce(async () => {
      await rekey
      return MNEMONIC as never
    })

    const rotation = invoke('vault:change-password', 'old', 'new')
    await vi.advanceTimersByTimeAsync(5 * MINUTE)
    expect(vault.closeVault).not.toHaveBeenCalled()

    finishRekey()
    await rotation
  })

  it('any close drops the pending key, so the next session auto-locks', async () => {
    await invoke('vault:regenerate-recovery-key', 'pw', KF)

    await ipc.closeVaultDrained(null)

    expect(ipc.isRecoveryConfirmPending()).toBe(false)
  })

  it('a lock queued behind a rekey still leaves the next session able to auto-lock', async () => {
    let finishRekey!: () => void
    const rekey = new Promise<void>((resolve) => (finishRekey = resolve))
    vi.mocked(vault.replaceRecoveryKey).mockImplementationOnce(async (...callArgs) => {
      callArgs[2]?.()
      await rekey
      return MNEMONIC
    })
    // closeVault() queues behind the rekey on the vault lock, and takes a while to pack and close.
    vi.mocked(vault.closeVault).mockImplementationOnce(async () => {
      await rekey
      await new Promise((resolve) => setTimeout(resolve, 0))
      vi.mocked(vault.isVaultOpen).mockReturnValue(false)
      return { packFailed: false }
    })

    const change = invoke('vault:regenerate-recovery-key', 'pw', KF)
    const lock = ipc.lockVaultAndNotify(null)
    finishRekey()
    await vi.advanceTimersByTimeAsync(0)
    await Promise.all([change, lock])

    // The key was issued, so the next unlock still warns; only the in-memory deferral must go.
    expect(prefs.markRecoveryUnconfirmed).toHaveBeenCalledExactlyOnceWith(VAULT)
    expect(ipc.isRecoveryConfirmPending()).toBe(false)
  })

  it('confirming releases the soft locks even when prefs.json cannot be written', async () => {
    await invoke('vault:regenerate-recovery-key', 'pw', KF)
    vi.mocked(prefs.clearRecoveryUnconfirmed).mockImplementationOnce(() => {
      throw new Error('EACCES')
    })

    await expect(invoke('vault:confirm-recovery-saved')).resolves.toMatchObject({ success: false })

    expect(ipc.isRecoveryConfirmPending()).toBe(false)
  })

  it('a failed rotation that closed the vault drops the pending key', async () => {
    await invoke('vault:regenerate-recovery-key', 'pw', KF)
    vi.mocked(vault.replaceRecoveryKey).mockRejectedValueOnce(new Error('rekey failed'))
    vi.mocked(vault.isVaultOpen).mockReturnValue(false)

    await invoke('vault:regenerate-recovery-key', 'pw', KF)

    expect(ipc.isRecoveryConfirmPending()).toBe(false)
  })
})

describe('vault:recovery-needs-reissue', () => {
  it.each([true, false])('reports %s for the open vault', async (needsReissue) => {
    vi.mocked(vault.recoveryKeyNeedsReissue).mockResolvedValueOnce(needsReissue)

    await expect(invoke('vault:recovery-needs-reissue')).resolves.toEqual({
      success: true,
      data: needsReissue
    })
  })
})
