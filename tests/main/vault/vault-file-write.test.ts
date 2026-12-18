import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { changePassword, closeVault, createVault, isVaultOpen, openVault } from '@main/vault/engine'

const PASSWORD = 'correct horse battery staple'
const NEW_PASSWORD = 'a different correct horse battery staple'
// The cheapest level, so each case spends little on Argon2id.
const CHEAP_LEVEL = 7

// Stands in for a disk that hands back other bytes than it was given: reading a vault's .tmp
// returns its bytes with one bit flipped.
const disk = vi.hoisted(() => ({ corruptTmpReads: false }))
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>()
  const readFileSync = ((...args: Parameters<typeof actual.readFileSync>) => {
    const bytes = actual.readFileSync(...args)
    if (!disk.corruptTmpReads || !String(args[0]).endsWith('.nvx.tmp')) return bytes
    const flipped = Buffer.from(bytes as Buffer)
    flipped[flipped.length - 1] ^= 1
    return flipped
  }) as typeof actual.readFileSync
  return { ...actual, readFileSync, default: { ...actual, readFileSync } }
})

describe('writing the vault file', () => {
  let vaultDir: string | undefined

  afterEach(async () => {
    disk.corruptTmpReads = false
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
})
