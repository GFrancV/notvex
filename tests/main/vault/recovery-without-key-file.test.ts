import { randomBytes } from 'crypto'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import { afterEach, describe, expect, it } from 'vitest'

import {
  changePassword,
  closeVault,
  configureKeyFile,
  createVault,
  getHasKeyFileFromOpenVault,
  isVaultOpen,
  openVault,
  openVaultWithRecovery,
  rotateVaultCredentials
} from '@main/vault/engine'
import { generateMnemonic } from '@main/vault/recovery'

const PASSWORD = 'correct horse battery staple'
const NEW_PASSWORD = 'a different correct horse battery staple'
// The lightest tier keeps the derivations cheap; the level plays no part in recovery.
const LIGHT_TIER = 10

describe('recovery words on a vault with a key file', () => {
  let dir: string | undefined

  afterEach(async () => {
    await closeVault().catch(() => undefined)
    if (dir) rmSync(dir, { recursive: true, force: true })
    dir = undefined
  })

  function newVaultPath(): string {
    dir = mkdtempSync(join(tmpdir(), 'notvex-recovery-kf-'))
    return join(dir, 'v.nvx')
  }

  it('recovery words issued when a key file is set open the vault without the key file', async () => {
    const vaultPath = newVaultPath()
    await createVault(vaultPath, PASSWORD, false, LIGHT_TIER)
    const { mnemonic } = await configureKeyFile(PASSWORD, randomBytes(32))
    await closeVault()

    const opened = await openVaultWithRecovery(vaultPath, mnemonic)

    expect(opened).not.toBeNull()
  }, 60_000)

  it('recovery words issued by a password change on a key-file vault open it without the key file', async () => {
    const vaultPath = newVaultPath()
    await createVault(vaultPath, PASSWORD, false, LIGHT_TIER)
    const keyFile = randomBytes(32)
    await configureKeyFile(PASSWORD, keyFile)
    const { mnemonic } = await changePassword(PASSWORD, NEW_PASSWORD, keyFile)
    await closeVault()

    const opened = await openVaultWithRecovery(vaultPath, mnemonic)

    expect(opened).not.toBeNull()
  }, 60_000)

  it('after recovering without the key file, the new password alone unlocks the vault and its new words open it', async () => {
    const vaultPath = newVaultPath()
    await createVault(vaultPath, PASSWORD, false, LIGHT_TIER)
    const { mnemonic } = await configureKeyFile(PASSWORD, randomBytes(32))
    await closeVault()
    await openVaultWithRecovery(vaultPath, mnemonic)

    const { mnemonic: newMnemonic } = await rotateVaultCredentials(NEW_PASSWORD)
    await closeVault()

    expect(await openVault(vaultPath, NEW_PASSWORD)).not.toBeNull()
    expect(getHasKeyFileFromOpenVault()).toBe(false)
    await closeVault()
    expect(await openVaultWithRecovery(vaultPath, newMnemonic)).not.toBeNull()
  }, 60_000)

  it("other valid recovery words don't open a key-file vault", async () => {
    const vaultPath = newVaultPath()
    await createVault(vaultPath, PASSWORD, false, LIGHT_TIER)
    await configureKeyFile(PASSWORD, randomBytes(32))
    await closeVault()

    const opened = await openVaultWithRecovery(vaultPath, generateMnemonic())

    expect(opened).toBeNull()
    expect(isVaultOpen()).toBe(false)
  }, 60_000)
})
