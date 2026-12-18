import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { changePassword, closeVault, createVault, isVaultOpen, openVault } from '@main/vault/engine'

const PASSWORD = 'correct horse battery staple'
const NEW_PASSWORD = 'a different correct horse battery staple'
// The cheapest level, so each case spends little on Argon2id.
const CHEAP_LEVEL = 7

// Stands in for a disk that hands back other bytes than it was given (reading a vault's .tmp
// returns its bytes with one bit flipped), and records every fsync and rename by path.
const disk = vi.hoisted(() => ({ corruptTmpReads: false, events: [] as string[] }))
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>()
  const pathOfFd = new Map<number, string>()
  const readFileSync = ((...args: Parameters<typeof actual.readFileSync>) => {
    const bytes = actual.readFileSync(...args)
    if (!disk.corruptTmpReads || !String(args[0]).endsWith('.nvx.tmp')) return bytes
    const flipped = Buffer.from(bytes as Buffer)
    flipped[flipped.length - 1] ^= 1
    return flipped
  }) as typeof actual.readFileSync
  const openSync = ((...args: Parameters<typeof actual.openSync>) => {
    const fd = actual.openSync(...args)
    pathOfFd.set(fd, String(args[0]))
    return fd
  }) as typeof actual.openSync
  const fsyncSync = (fd: number): void => {
    disk.events.push(`fsync ${pathOfFd.get(fd)}`)
    actual.fsyncSync(fd)
  }
  const renameSync = (from: string, to: string): void => {
    disk.events.push(`rename ${from}`)
    actual.renameSync(from, to)
  }
  const mocked = { readFileSync, openSync, fsyncSync, renameSync }
  return { ...actual, ...mocked, default: { ...actual, ...mocked } }
})

describe('writing the vault file', () => {
  let vaultDir: string | undefined

  afterEach(async () => {
    disk.corruptTmpReads = false
    disk.events = []
    await closeVault()
    if (vaultDir) rmSync(vaultDir, { recursive: true, force: true })
    vaultDir = undefined
  })

  it('a credential change whose file reads back different never replaces the vault, which stays open', async () => {
    vaultDir = mkdtempSync(join(tmpdir(), 'notvex-test-'))
    const vaultPath = join(vaultDir, 'test.nvx')
    await createVault(vaultPath, PASSWORD, false, CHEAP_LEVEL)
    await closeVault()
    await openVault(vaultPath, PASSWORD)
    const onDisk = readFileSync(vaultPath)

    disk.corruptTmpReads = true
    await expect(changePassword(PASSWORD, NEW_PASSWORD)).rejects.toThrow("Couldn't save the vault")
    disk.corruptTmpReads = false

    expect(readFileSync(vaultPath).equals(onDisk)).toBe(true)
    expect(existsSync(vaultPath + '.tmp')).toBe(false)
    expect(isVaultOpen()).toBe(true)
    await closeVault()
    await expect(openVault(vaultPath, PASSWORD)).resolves.not.toBeNull()
  }, 90_000)

  // The rename is what replaces the vault, so the file must be on disk before it, and the
  // folder entry it changes after it. Windows can't fsync a folder; NTFS journals the rename.
  // A password change saves twice: it packs pending writes, then writes the rotated vault.
  it.each([
    { name: 'creating the vault', save: undefined, saves: 1 },
    { name: 'closing it', save: async (): Promise<void> => void (await closeVault()), saves: 1 },
    {
      name: 'changing the password',
      save: (): Promise<void> => changePassword(PASSWORD, NEW_PASSWORD),
      saves: 2
    }
  ])(
    '$name syncs the file to disk before replacing the vault, and its folder after',
    async ({ save, saves }) => {
      vaultDir = mkdtempSync(join(tmpdir(), 'notvex-test-'))
      const vaultPath = join(vaultDir, 'test.nvx')
      const tmp = vaultPath + '.tmp'
      await createVault(vaultPath, PASSWORD, false, CHEAP_LEVEL)
      if (save) {
        disk.events = []
        await save()
      }

      const ofThisVault = disk.events.filter((e) => e.endsWith(tmp) || e.endsWith(vaultDir!))
      const eachSave =
        process.platform === 'win32'
          ? [`fsync ${tmp}`, `rename ${tmp}`]
          : [`fsync ${tmp}`, `rename ${tmp}`, `fsync ${vaultDir}`]
      expect(ofThisVault).toEqual(Array.from({ length: saves }, () => eachSave).flat())
    },
    90_000
  )
})
