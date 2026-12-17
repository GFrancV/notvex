import { mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import { afterEach, describe, expect, it } from 'vitest'

import { closeVault, createVault, openVault, openVaultWithRecovery } from '@main/vault/engine'

const PASSWORD = 'correct horse battery staple'

describe('vault format', () => {
  let vaultDir: string | undefined

  afterEach(async () => {
    await closeVault()
    if (vaultDir) rmSync(vaultDir, { recursive: true, force: true })
    vaultDir = undefined
  })

  it('a new vault is written as v2, and opens with its password and with the 24 words alone', async () => {
    vaultDir = mkdtempSync(join(tmpdir(), 'notvex-test-'))
    const vaultPath = join(vaultDir, 'test.nvx')
    const { mnemonic } = await createVault(vaultPath, PASSWORD)
    await closeVault()

    const formatMajor = readFileSync(vaultPath).readUInt16LE(4)
    const withPassword = await openVault(vaultPath, PASSWORD)
    await closeVault()
    const withWords = await openVaultWithRecovery(vaultPath, mnemonic)

    expect(formatMajor).toBe(2)
    expect(withPassword).toEqual({ maj: 2, min: 0 })
    expect(withWords).toEqual({ maj: 2, min: 0 })
  }, 60_000)
})
