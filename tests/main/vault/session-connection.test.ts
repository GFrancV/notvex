import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { dbGet } from '@main/vault/db/queries'
import { changePassword, closeVault, createVault, getDb, openVault } from '@main/vault/engine'

// The bundled build already defaults secure_delete on, so foreign_keys (off by default) is what
// shows whether the connection a session writes through got the vault's setup at all.

const PASSWORD = 'correct horse battery staple'
let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'notvex-session-connection-'))
})

afterEach(async () => {
  await closeVault()
  rmSync(dir, { recursive: true, force: true })
})

describe('the connection a vault session writes through', () => {
  it('has the vault setup right after the vault is created', async () => {
    await createVault(join(dir, 'test.nvx'), 'correct horse battery staple', false, 10)

    const fk = await dbGet<{ foreign_keys: number }>(getDb(), 'PRAGMA foreign_keys')
    const sd = await dbGet<{ secure_delete: number }>(getDb(), 'PRAGMA secure_delete')
    expect({ foreignKeys: fk?.foreign_keys, secureDelete: sd?.secure_delete }).toEqual({
      foreignKeys: 1,
      secureDelete: 1
    })
  }, 60_000)

  // SQLCipher encrypts the database, its journal and WAL, but not the temporary files SQLite
  // spills sorts, indexes and big queries into: those must never reach the disk.
  it.each([
    { name: 'the vault is created', then: async (): Promise<void> => {} },
    {
      name: 'the vault is opened again',
      then: async (path: string): Promise<void> => {
        await closeVault()
        await openVault(path, PASSWORD)
      }
    },
    {
      name: 'a password change',
      then: (): Promise<void> =>
        changePassword(PASSWORD, 'a different correct horse battery staple')
    }
  ])(
    'keeps temporary data in memory after $name',
    async ({ then }) => {
      const path = join(dir, 'test.nvx')
      await createVault(path, PASSWORD, false, 10)

      await then(path)

      const row = await dbGet<{ temp_store: number }>(getDb(), 'PRAGMA temp_store')
      // 2 is MEMORY.
      expect(row?.temp_store).toBe(2)
    },
    60_000
  )
})
