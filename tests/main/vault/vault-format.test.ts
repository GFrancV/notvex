import { randomBytes } from 'crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import { afterEach, describe, expect, it } from 'vitest'

import { readContainer, writeContainer } from '@main/vault/container'
import { kdf } from '@main/vault/crypto'
import { closeVault, createVault, openVault, openVaultWithRecovery } from '@main/vault/engine'
import { openRecovery, recoveryKeyPair, sealRecovery } from '@main/vault/recovery'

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

  // Someone who holds the master key can rebuild a valid trailer, so only the file id sealed
  // with the master key ties the recovery field to this header.
  it('the words refuse a vault whose recovery field was sealed for a different file', async () => {
    vaultDir = mkdtempSync(join(tmpdir(), 'notvex-test-'))
    const vaultPath = join(vaultDir, 'test.nvx')
    const { mnemonic } = await createVault(vaultPath, PASSWORD)
    await closeVault()
    const container = readContainer(readFileSync(vaultPath))
    const opened = openRecovery(container.recoveryField, recoveryKeyPair(mnemonic))!
    const forged = writeContainer({
      head: { ...container, fileId: randomBytes(16) },
      paramsBlock: container.paramsBlock,
      recoveryField: container.recoveryField,
      macKey: kdf(opened.masterKey, 'file-mac'),
      dbBytes: container.dbBytes
    })
    writeFileSync(vaultPath, forged)

    const attempt = openVaultWithRecovery(vaultPath, mnemonic)

    await expect(attempt).rejects.toThrow('FILE_DAMAGED')
    expect(readFileSync(vaultPath).equals(forged)).toBe(true)
  }, 60_000)

  it("the words refuse a recovery field sealed to a key the vault doesn't store", async () => {
    vaultDir = mkdtempSync(join(tmpdir(), 'notvex-test-'))
    const vaultPath = join(vaultDir, 'test.nvx')
    const { mnemonic } = await createVault(vaultPath, PASSWORD)
    await closeVault()
    const otherWords = Array(23).fill('abandon').concat('art').join(' ')
    const container = readContainer(readFileSync(vaultPath))
    const opened = openRecovery(container.recoveryField, recoveryKeyPair(mnemonic))!
    const forged = writeContainer({
      head: container,
      paramsBlock: container.paramsBlock,
      recoveryField: sealRecovery(
        opened.masterKey,
        opened.fileId,
        recoveryKeyPair(otherWords).publicKey
      ),
      macKey: kdf(opened.masterKey, 'file-mac'),
      dbBytes: container.dbBytes
    })
    writeFileSync(vaultPath, forged)

    const attempt = openVaultWithRecovery(vaultPath, otherWords)

    await expect(attempt).rejects.toThrow('FILE_DAMAGED')
    expect(readFileSync(vaultPath).equals(forged)).toBe(true)
  }, 60_000)
})
