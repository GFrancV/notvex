import { beforeEach, describe, expect, it, vi } from 'vitest'

const vault = vi.hoisted(() => ({ open: false, path: null as string | null }))

vi.mock('@main/vault/engine', () => ({
  isVaultOpen: vi.fn(() => vault.open),
  getVaultPath: vi.fn(() => vault.path)
}))
vi.mock('@main/vault/lock', () => ({ lockAndRecycle: vi.fn(async () => ({ recycled: true })) }))
vi.mock('@main/vault/container', () => ({ isValidNotvexFile: vi.fn(() => true) }))
vi.mock('@main/prefs/prefs', () => ({ samePath: (a: string, b: string) => a === b }))

const OTHER = 'C:/vaults/other.nvx'

let opener: typeof import('@main/file-opener')
let session: typeof import('@main/vault/session')
let pending: typeof import('@main/pending-vault')
let lock: typeof import('@main/vault/lock')

const win = {
  isMinimized: vi.fn(() => false),
  restore: vi.fn(),
  focus: vi.fn(),
  webContents: { send: vi.fn() }
}

beforeEach(async () => {
  vi.resetModules()
  vi.clearAllMocks()
  vault.open = false
  vault.path = null
  opener = await import('@main/file-opener')
  session = await import('@main/vault/session')
  pending = await import('@main/pending-vault')
  lock = await import('@main/vault/lock')
})

describe('a vault file opened while a vault is unlocking', () => {
  it('a file opened during an unlock is refused with a notice and not handed to the unlock screen', async () => {
    session.startUnlock()

    await opener.resolveOpenFilePath(win as never, OTHER)

    expect(win.webContents.send).toHaveBeenCalledExactlyOnceWith('vault:open-file-refused', OTHER)
    expect(pending.takePendingVault()).toBeNull()
  })

  it('a file opened during an unlock does not close the vault it just opened', async () => {
    session.startUnlock()
    vault.open = true
    vault.path = 'C:/vaults/work.nvx'

    await opener.resolveOpenFilePath(win as never, OTHER)

    expect(lock.lockAndRecycle).not.toHaveBeenCalled()
    expect(win.webContents.send).toHaveBeenCalledExactlyOnceWith('vault:open-file-refused', OTHER)
  })

  it('the file being unlocked, opened again, only focuses the window', async () => {
    session.startUnlock(OTHER)

    await opener.resolveOpenFilePath(win as never, OTHER)

    expect(win.focus).toHaveBeenCalled()
    expect(win.webContents.send).not.toHaveBeenCalled()
    expect(pending.takePendingVault()).toBeNull()
  })

  it('once the unlock ends, an opened file is handed to the unlock screen again', async () => {
    session.startUnlock('C:/vaults/work.nvx')
    session.endUnlock()

    await opener.resolveOpenFilePath(win as never, OTHER)

    expect(win.webContents.send).toHaveBeenCalledExactlyOnceWith('vault:open-file', OTHER)
  })
})
