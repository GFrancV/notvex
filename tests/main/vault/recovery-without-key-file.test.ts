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
  getDb,
  getHasKeyFileFromOpenVault,
  getMasterKey,
  isVaultOpen,
  openVault,
  openVaultWithRecovery,
  recoveryKeyNeedsReissue,
  removeKeyFile,
  rotateVaultCredentials
} from '@main/vault/engine'
import { createNote, dbGet, dbRun } from '@main/vault/db/queries'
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

describe('key-file vaults with a recovery key from an older version', () => {
  let dir: string | undefined

  afterEach(async () => {
    await closeVault().catch(() => undefined)
    if (dir) rmSync(dir, { recursive: true, force: true })
    dir = undefined
  })

  // Older versions wrote 1 to vault_meta.version on every vault and bound the recovery key to the
  // key file; a vault in that state is what an upgrade finds on disk.
  async function createOldKeyFileVault(): Promise<{ vaultPath: string; keyFile: Buffer }> {
    dir = mkdtempSync(join(tmpdir(), 'notvex-recovery-old-'))
    const vaultPath = join(dir, 'v.nvx')
    const keyFile = randomBytes(32)
    await createVault(vaultPath, PASSWORD, false, LIGHT_TIER)
    await configureKeyFile(PASSWORD, keyFile)
    await dbRun(getDb(), 'UPDATE vault_meta SET version = 1 WHERE id = 1')
    await closeVault()
    return { vaultPath, keyFile }
  }

  it('a key-file vault last given a recovery key by an older version is reported as needing a new one, on every unlock', async () => {
    const { vaultPath, keyFile } = await createOldKeyFileVault()

    await openVault(vaultPath, PASSWORD, keyFile)
    const first = await recoveryKeyNeedsReissue()
    await closeVault()
    await openVault(vaultPath, PASSWORD, keyFile)
    const second = await recoveryKeyNeedsReissue()

    expect([first, second]).toEqual([true, true])
  }, 60_000)

  it.each([
    [
      'a password change or new recovery key',
      (keyFile: Buffer) => changePassword(PASSWORD, PASSWORD, keyFile)
    ],
    ['a key-file change', (keyFile: Buffer) => configureKeyFile(PASSWORD, keyFile)]
  ])(
    'issuing a new recovery key on a key-file vault through %s clears that report',
    async (_route, issue) => {
      const { vaultPath, keyFile } = await createOldKeyFileVault()
      await openVault(vaultPath, PASSWORD, keyFile)

      await issue(keyFile)
      await closeVault()
      await openVault(vaultPath, PASSWORD, keyFile)

      expect(await recoveryKeyNeedsReissue()).toBe(false)
    },
    60_000
  )

  // Older versions replace the credentials and the recovery key but never touch
  // vault_meta.version, so putting its earlier value back leaves what they leave on disk.
  async function asOlderVersion(rotate: () => Promise<unknown>): Promise<void> {
    const before = await dbGet<{ version: number }>(
      getDb(),
      'SELECT version FROM vault_meta WHERE id = 1'
    )
    await rotate()
    await dbRun(getDb(), 'UPDATE vault_meta SET version = ? WHERE id = 1', [before!.version])
  }

  it.each([
    [
      'a password change',
      async (keyFile: Buffer) => {
        await asOlderVersion(() => changePassword(PASSWORD, NEW_PASSWORD, keyFile))
        return NEW_PASSWORD
      }
    ],
    [
      'a key file added back after this version removed it',
      async (keyFile: Buffer) => {
        await removeKeyFile(PASSWORD, keyFile)
        await asOlderVersion(() => configureKeyFile(PASSWORD, keyFile))
        return PASSWORD
      }
    ]
  ])(
    'a key-file vault whose recovery key an older version replaced through %s is reported as needing a new one',
    async (_route, replaceInOlderVersion) => {
      dir = mkdtempSync(join(tmpdir(), 'notvex-recovery-old-'))
      const vaultPath = join(dir, 'v.nvx')
      const keyFile = randomBytes(32)
      await createVault(vaultPath, PASSWORD, false, LIGHT_TIER)
      await configureKeyFile(PASSWORD, keyFile)

      const password = await replaceInOlderVersion(keyFile)
      await closeVault()
      await openVault(vaultPath, password, keyFile)

      expect(await recoveryKeyNeedsReissue()).toBe(true)
    },
    60_000
  )

  it("opening a key-file vault and editing notes without changing credentials doesn't report its recovery key, and its words still open it", async () => {
    dir = mkdtempSync(join(tmpdir(), 'notvex-recovery-old-'))
    const vaultPath = join(dir, 'v.nvx')
    const keyFile = randomBytes(32)
    await createVault(vaultPath, PASSWORD, false, LIGHT_TIER)
    const { mnemonic } = await configureKeyFile(PASSWORD, keyFile)
    await closeVault()

    await openVault(vaultPath, PASSWORD, keyFile)
    await createNote(getDb(), { title: 'Edited', content: 'Body' }, getMasterKey())
    await closeVault()
    await openVault(vaultPath, PASSWORD, keyFile)

    expect(await recoveryKeyNeedsReissue()).toBe(false)
    await closeVault()
    expect(await openVaultWithRecovery(vaultPath, mnemonic)).not.toBeNull()
  }, 60_000)

  // Recovering in an older version with words that don't need the key file leaves a vault that
  // opens with the password alone but still says it has a key file.
  it("a key-file vault recovered in an older version without its key file opens with the password alone and isn't reported", async () => {
    dir = mkdtempSync(join(tmpdir(), 'notvex-recovery-old-'))
    const vaultPath = join(dir, 'v.nvx')
    await createVault(vaultPath, PASSWORD, false, LIGHT_TIER)
    const { mnemonic } = await configureKeyFile(PASSWORD, randomBytes(32))
    await closeVault()
    await openVaultWithRecovery(vaultPath, mnemonic)
    await rotateVaultCredentials(NEW_PASSWORD)
    await dbRun(getDb(), 'UPDATE vault_meta SET has_key_file = 1 WHERE id = 1')
    await closeVault()

    expect(await openVault(vaultPath, NEW_PASSWORD)).not.toBeNull()

    expect(await recoveryKeyNeedsReissue()).toBe(false)
    expect(getHasKeyFileFromOpenVault()).toBe(false)
    await changePassword(NEW_PASSWORD, PASSWORD)
    await closeVault()
    expect(await openVault(vaultPath, PASSWORD)).not.toBeNull()
  }, 60_000)

  it('a vault without a key file is never reported, whatever its marker', async () => {
    dir = mkdtempSync(join(tmpdir(), 'notvex-recovery-old-'))
    const vaultPath = join(dir, 'v.nvx')
    await createVault(vaultPath, PASSWORD, false, LIGHT_TIER)
    await dbRun(getDb(), 'UPDATE vault_meta SET version = 1 WHERE id = 1')
    await closeVault()

    await openVault(vaultPath, PASSWORD)

    expect(await recoveryKeyNeedsReissue()).toBe(false)
  }, 60_000)
})
