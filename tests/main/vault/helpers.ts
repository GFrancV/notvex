import { createDecipheriv, randomBytes } from 'crypto'
import { readFileSync, unlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import type sqlite3 from '@journeyapps/sqlcipher'
import sqlcipher from '@journeyapps/sqlcipher'
import { expect, vi, type Mock } from 'vitest'

import { dbAll } from '@main/vault/db/queries'
import { openParams, readContainer } from '@main/vault/container'
import { decryptField, deriveKey, getArgon2Params, kdf, memzero } from '@main/vault/crypto'
import {
  changePassword,
  configureKeyFile,
  createVault,
  getDb,
  openVault,
  removeKeyFile,
  rotateVaultCredentials
} from '@main/vault/engine'

interface RawNoteRow {
  id: string
  title: Buffer
  title_iv: Buffer
}

// Reads note titles straight from the packed .nvx on disk, independent of the live session
// (which would see notes that never reached the file). Derives the keys from the password
// alone, so it reads only vaults without a key file.
function unlockPackedContainer(
  vaultPath: string,
  password: string
): { dbBytes: Buffer; dbKey: Uint8Array; noteKey: Uint8Array } {
  const fileBytes = readFileSync(vaultPath)
  const container = readContainer(fileBytes)
  const { params } = getArgon2Params({
    version: 1,
    salt: container.salt,
    kdfTier: container.kdfTier
  })
  const passwordDerived = deriveKey(password, container.salt, params)
  const vaultParams = openParams(container, kdf(passwordDerived, 'params'))
  if (!vaultParams) throw new Error('wrong password for the packed container')
  const masterKey = kdf(
    passwordDerived,
    'mk',
    container.fileId,
    Uint8Array.of(vaultParams.factorTypes)
  )
  return {
    dbBytes: container.dbBytes,
    dbKey: kdf(masterKey, 'sqlcipher'),
    noteKey: kdf(masterKey, 'note-aead')
  }
}

// SQLCipher 4's defaults: 4096-byte pages, each ending in an 80-byte reserve whose first 16 bytes
// are the page's AES-256-CBC IV; page 1 starts with the 16-byte salt.
const PAGE_BYTES = 4096
const PAGE_RESERVE_BYTES = 80

// Every page of the packed database decrypted, free ones and free space inside pages included:
// what an exported or queried copy would hide.
export function packedDbPlaintext(vaultPath: string, password: string): Buffer {
  const { dbBytes, dbKey } = unlockPackedContainer(vaultPath, password)
  const pages: Buffer[] = []
  for (let offset = 0; offset < dbBytes.length; offset += PAGE_BYTES) {
    const page = dbBytes.subarray(offset, offset + PAGE_BYTES)
    const ivStart = PAGE_BYTES - PAGE_RESERVE_BYTES
    const decipher = createDecipheriv('aes-256-cbc', dbKey, page.subarray(ivStart, ivStart + 16))
    decipher.setAutoPadding(false)
    pages.push(decipher.update(page.subarray(offset === 0 ? 16 : 0, ivStart)), decipher.final())
  }
  return Buffer.concat(pages)
}

export async function readNoteTitlesFromPackedContainer(
  vaultPath: string,
  password: string
): Promise<Map<string, string>> {
  const { dbBytes, dbKey, noteKey } = unlockPackedContainer(vaultPath, password)
  const dbPath = join(tmpdir(), `notvex_test_read_${randomBytes(8).toString('hex')}.db`)
  writeFileSync(dbPath, dbBytes)

  const hex = Buffer.from(dbKey).toString('hex')
  const db = await new Promise<sqlite3.Database>((resolve, reject) => {
    const database = new sqlcipher.Database(dbPath, (err) =>
      err ? reject(err) : resolve(database)
    )
  })

  try {
    await new Promise<void>((resolve, reject) => {
      db.run(`PRAGMA key = "x'${hex}'"`, (err: Error | null) => (err ? reject(err) : resolve()))
    })
    const rows = await dbAll<RawNoteRow>(db, 'SELECT id, title, title_iv FROM notes')
    const titles = new Map<string, string>()
    for (const row of rows) {
      titles.set(
        row.id,
        decryptField(new Uint8Array(row.title), new Uint8Array(row.title_iv), noteKey)
      )
    }
    return titles
  } finally {
    await new Promise<void>((resolve) => db.close(() => resolve()))
    try {
      unlinkSync(dbPath)
    } catch {
      /* ignore */
    }
  }
}

export const ORIGINAL_PASSWORD = 'correct horse battery staple'
export const NEW_PASSWORD = 'a different correct horse battery staple'

// One entry per credential rotation. prepare() creates the vault (plus any precondition) and
// returns the rotation and how to reopen with the pre- and post-rotation credentials.
export interface RotationCase {
  name: string
  // deriveKey() calls the rotation itself makes; the last one is newRawKey
  // (verifying the current credentials derives once first, except in rotateVaultCredentials).
  deriveKeyCalls: number
  prepare: (vaultPath: string) => Promise<{
    rotate: () => Promise<unknown>
    reopenWithOriginal: () => ReturnType<typeof openVault>
    reopenWithNew: () => ReturnType<typeof openVault>
    // The vault's recovery words, which no credential change replaces.
    words: string
  }>
}

export const ROTATION_CASES: RotationCase[] = [
  {
    name: 'changePassword',
    deriveKeyCalls: 2,
    prepare: async (vaultPath) => {
      const { mnemonic: words } = await createVault(vaultPath, ORIGINAL_PASSWORD)
      return {
        rotate: () => changePassword(ORIGINAL_PASSWORD, NEW_PASSWORD),
        reopenWithOriginal: () => openVault(vaultPath, ORIGINAL_PASSWORD),
        reopenWithNew: () => openVault(vaultPath, NEW_PASSWORD),
        words
      }
    }
  },
  {
    name: 'rotateVaultCredentials',
    deriveKeyCalls: 1,
    prepare: async (vaultPath) => {
      const { mnemonic: words } = await createVault(vaultPath, ORIGINAL_PASSWORD)
      return {
        rotate: () => rotateVaultCredentials(NEW_PASSWORD),
        reopenWithOriginal: () => openVault(vaultPath, ORIGINAL_PASSWORD),
        reopenWithNew: () => openVault(vaultPath, NEW_PASSWORD),
        words
      }
    }
  },
  {
    name: 'configureKeyFile',
    deriveKeyCalls: 2,
    prepare: async (vaultPath) => {
      const { mnemonic: words } = await createVault(vaultPath, ORIGINAL_PASSWORD)
      const keyFileContents = randomBytes(32)
      return {
        rotate: () => configureKeyFile(ORIGINAL_PASSWORD, keyFileContents),
        reopenWithOriginal: () => openVault(vaultPath, ORIGINAL_PASSWORD),
        reopenWithNew: () => openVault(vaultPath, ORIGINAL_PASSWORD, keyFileContents),
        words
      }
    }
  },
  {
    name: 'removeKeyFile',
    deriveKeyCalls: 2,
    prepare: async (vaultPath) => {
      const { mnemonic: words } = await createVault(vaultPath, ORIGINAL_PASSWORD)
      // removeKeyFile() requires a key file to already be configured.
      const keyFileContents = randomBytes(32)
      await configureKeyFile(ORIGINAL_PASSWORD, keyFileContents)
      return {
        rotate: () => removeKeyFile(ORIGINAL_PASSWORD, keyFileContents),
        reopenWithOriginal: () => openVault(vaultPath, ORIGINAL_PASSWORD, keyFileContents),
        reopenWithNew: () => openVault(vaultPath, ORIGINAL_PASSWORD),
        words
      }
    }
  }
]

// Fails the next `times` run() calls matching matchSql, on any connection: a rotation runs some
// of its statements on the copy it builds, not the session's. All others pass through. The caller
// restores the spy.
export function forceNextDbRunToFail(
  matchSql: (sql: string) => boolean,
  errorMessage: string,
  times = 1
): ReturnType<typeof vi.spyOn> {
  const proto = Object.getPrototypeOf(getDb()) as sqlite3.Database
  const originalRun = proto.run
  let remaining = times
  return vi.spyOn(proto, 'run').mockImplementation(function (
    this: sqlite3.Database,
    sql: string,
    ...rest: unknown[]
  ) {
    const callback = rest[rest.length - 1] as (err: Error | null) => void
    if (typeof sql === 'string' && remaining > 0 && matchSql(sql)) {
      remaining -= 1
      callback(new Error(errorMessage))
      return this
    }
    return originalRun.call(this, sql, ...(rest as Parameters<typeof originalRun>[]))
  })
}

// Asserts the `expectedDeriveCalls`-th deriveKey() result (newRawKey) is all zero and went
// through memzero() by reference. Coupling: newRawKey is picked by call ordinal, so a deriveKey()
// call added or reordered ahead of it makes this silently check the verification's buffer
// instead. Re-check the ordinals when those call sites change.
export function expectNewRawKeyZeroed(
  deriveKeySpy: Mock<typeof deriveKey>,
  memzeroSpy: Mock<typeof memzero>,
  expectedDeriveCalls: number
): void {
  expect(deriveKeySpy).toHaveBeenCalledTimes(expectedDeriveCalls)
  const newRawKeyRef = deriveKeySpy.mock.results[expectedDeriveCalls - 1].value as Uint8Array
  expect(newRawKeyRef.length).toBeGreaterThan(0)
  expect(Array.from(newRawKeyRef).every((byte) => byte === 0)).toBe(true)
  expect(memzeroSpy.mock.calls.some(([buf]) => buf === newRawKeyRef)).toBe(true)
}

// Finds every Buffer.from(newRawKey) copy by reference, pins how many there are (none: every
// key is derived from it, and SQLCipher's hex comes from a view of the database key) and asserts
// each is zeroed.
export function expectNewRawKeyCopiesZeroed(
  bufferFromSpy: ReturnType<typeof vi.spyOn>,
  newRawKeyRef: Uint8Array,
  expectedCopies: number
): void {
  const copies: Buffer[] = []
  bufferFromSpy.mock.calls.forEach((args: unknown[], i: number) => {
    if (args[0] === newRawKeyRef) copies.push(bufferFromSpy.mock.results[i].value as Buffer)
  })

  expect(copies).toHaveLength(expectedCopies)
  for (const copy of copies) {
    expect(copy.length).toBeGreaterThan(0)
    expect(Array.from(copy).every((byte) => byte === 0)).toBe(true)
  }
}

// The buffer itself went through memzero() and holds only zeros: proves this exact instance
// was wiped, not merely that some memzero() ran.
export function expectZeroedByReference(memzeroSpy: Mock<typeof memzero>, ref: Uint8Array): void {
  expect(ref.length).toBeGreaterThan(0)
  expect(memzeroSpy.mock.calls.some(([buf]) => buf === ref)).toBe(true)
  expect(Array.from(ref).every((byte) => byte === 0)).toBe(true)
}
