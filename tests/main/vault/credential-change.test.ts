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
  openVaultWithRecovery,
  removeKeyFile
} from '@main/vault/engine'

const PASSWORD = 'correct horse battery staple'
const NEW_PASSWORD = 'a different correct horse battery staple'
const KEY_FILE = randomBytes(64)
// The cheapest level, so each case spends little on Argon2id; the level case moves up one.
const CHEAP_LEVEL = 7
const NEXT_LEVEL = 5

describe('credential changes on a v2 vault', () => {
  let vaultDir: string | undefined

  afterEach(async () => {
    await closeVault()
    if (vaultDir) rmSync(vaultDir, { recursive: true, force: true })
    vaultDir = undefined
  })

  async function newVault(): Promise<{ vaultPath: string; mnemonic: string }> {
    vaultDir = mkdtempSync(join(tmpdir(), 'notvex-test-'))
    const vaultPath = join(vaultDir, 'test.nvx')
    const { mnemonic } = await createVault(vaultPath, PASSWORD, false, CHEAP_LEVEL)
    return { vaultPath, mnemonic }
  }

  it.each<[string, () => Promise<unknown>]>([
    ['a password change', () => changePassword(PASSWORD, NEW_PASSWORD)],
    ['a level change', () => changePassword(PASSWORD, PASSWORD, undefined, NEXT_LEVEL)],
    ['adding a key file', () => configureKeyFile(PASSWORD, KEY_FILE)],
    [
      'removing the key file',
      async () => {
        await configureKeyFile(PASSWORD, KEY_FILE)
        return removeKeyFile(PASSWORD, KEY_FILE)
      }
    ]
  ])(
    '%s shows no new words, and the same words still open the vault',
    async (_change, change) => {
      const { vaultPath, mnemonic } = await newVault()

      const result = await change()
      await closeVault()
      const withWords = await openVaultWithRecovery(vaultPath, mnemonic)

      expect(result).toBeUndefined()
      expect(withWords).not.toBeNull()
    },
    90_000
  )
})
