import { randomBytes } from 'crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import type sqlite3 from '@journeyapps/sqlcipher'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createNote, createTag, dbRun, getNote } from '@main/vault/db/queries'
import { readContainer } from '@main/vault/container'
import { deriveKey, memzero } from '@main/vault/crypto'
import { allocSecure, freeSecure } from '@main/vault/memlock'
import {
  changePassword,
  closeVault,
  configureKeyFile,
  createVault,
  getDb,
  getNoteKey,
  isVaultOpen,
  openVault,
  openVaultWithRecovery,
  recoveryKeyNeedsReissue,
  rotateVaultCredentials
} from '@main/vault/engine'
import {
  ROTATION_CASES,
  readNoteTitlesFromPackedContainer,
  forceNextDbRunToFail,
  expectNewRawKeyZeroed
} from './helpers'

// Pass-through spies, as in key-zeroing.test.ts.
vi.mock('@main/vault/crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@main/vault/crypto')>()
  return {
    ...actual,
    memzero: vi.fn(actual.memzero),
    deriveKey: vi.fn(actual.deriveKey)
  }
})

// Pass-through spies so a test can make one allocSecure()/freeSecure() throw. In a rotation
// those are storeKey(newRawKey) and the free of the old masterKey.
vi.mock('@main/vault/memlock', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@main/vault/memlock')>()
  return { allocSecure: vi.fn(actual.allocSecure), freeSecure: vi.fn(actual.freeSecure) }
})

describe('a failed credential rotation', () => {
  let vaultDir: string | undefined

  afterEach(async () => {
    // Drop any unconsumed mockImplementationOnce() so it can't leak into closeVault() or the next
    // test; Vitest 4's mockReset() restores the vi.fn() pass-through.
    vi.mocked(allocSecure).mockReset()
    vi.mocked(freeSecure).mockReset()
    try {
      await closeVault()
    } catch {
      /* ignore */
    }
    if (vaultDir) rmSync(vaultDir, { recursive: true, force: true })
    vaultDir = undefined
  })

  // The notes are deliberately NOT synced before rotating: closing packs the session, so the
  // file it writes must still be on the original key.
  it('rotateVaultCredentials(): a failed rotation keeps the vault open, and after closing it the original password opens every note', async () => {
    vaultDir = mkdtempSync(join(tmpdir(), 'notvex-test-'))
    const vaultPath = join(vaultDir, 'test.nvx')
    const originalPassword = 'correct horse battery staple'

    await createVault(vaultPath, originalPassword)

    const NOTE_COUNT = 5
    const expectedTitles = new Map<string, string>()
    for (let i = 0; i < NOTE_COUNT; i++) {
      const title = `Note ${i}`
      const note = await createNote(getDb(), { title, content: `Body ${i}` }, getNoteKey())
      expectedTitles.set(note.id, title)
    }

    const runSpy = forceNextDbRunToFail(
      (sql) => sql === 'BEGIN TRANSACTION',
      'simulated transaction failure'
    )
    try {
      await expect(
        rotateVaultCredentials('a different correct horse battery staple')
      ).rejects.toThrow('simulated transaction failure')
    } finally {
      runSpy.mockRestore()
    }

    expect(isVaultOpen()).toBe(true)
    await closeVault()
    expect(existsSync(vaultPath + '.bak')).toBe(false)
    const reopened = await openVault(vaultPath, originalPassword)
    expect(reopened).not.toBeNull()

    const persisted = await readNoteTitlesFromPackedContainer(vaultPath, originalPassword)
    expect(persisted.size).toBe(NOTE_COUNT)
    for (const [id, title] of expectedTitles) {
      expect(persisted.get(id)).toBe(title)
    }
    // 2 real Argon2id derivations (createVault + rotateVaultCredentials)
  }, 90_000)

  it('changePassword(): a second rotation in the same open session accepts the password the first rotation just set', async () => {
    // Guards commitRotatedContainer()'s metadata re-read (see its comment).
    vaultDir = mkdtempSync(join(tmpdir(), 'notvex-test-'))
    const vaultPath = join(vaultDir, 'test.nvx')
    const firstPassword = 'correct horse battery staple'
    const secondPassword = 'a different correct horse battery staple'

    await createVault(vaultPath, firstPassword)
    await changePassword(firstPassword, secondPassword)

    await expect(
      changePassword(secondPassword, 'yet another correct horse battery staple')
    ).resolves.toBeUndefined()
  }, 90_000)

  it('changePassword() to another level: a failed rotation leaves the previous level, password and recovery key working', async () => {
    vaultDir = mkdtempSync(join(tmpdir(), 'notvex-test-'))
    const vaultPath = join(vaultDir, 'test.nvx')
    const password = 'correct horse battery staple'
    // 7 is the 64 MiB tier id, 5 the 128 MiB one.
    const { mnemonic } = await createVault(vaultPath, password, false, 7)

    const runSpy = forceNextDbRunToFail(
      (sql) => sql === 'BEGIN TRANSACTION',
      'simulated transaction failure'
    )
    try {
      await expect(changePassword(password, password, undefined, 5)).rejects.toThrow(
        'simulated transaction failure'
      )
    } finally {
      runSpy.mockRestore()
    }

    expect(isVaultOpen()).toBe(true)
    await closeVault()
    expect(readContainer(readFileSync(vaultPath)).kdfTier).toBe(7)
    await expect(openVault(vaultPath, password)).resolves.not.toBeNull()
    await closeVault()
    await expect(openVaultWithRecovery(vaultPath, mnemonic)).resolves.not.toBeNull()
  }, 90_000)

  it('a failed reissue of a recovery key from an older version leaves the report in place', async () => {
    vaultDir = mkdtempSync(join(tmpdir(), 'notvex-test-'))
    const vaultPath = join(vaultDir, 'test.nvx')
    const password = 'correct horse battery staple'
    const keyFile = randomBytes(32)
    // 10 is the lightest tier; the level plays no part in the rollback.
    await createVault(vaultPath, password, false, 10)
    await configureKeyFile(password, keyFile)
    // What an older version leaves on disk (see recovery-without-key-file.test.ts).
    await dbRun(getDb(), 'UPDATE vault_meta SET version = 1 WHERE id = 1')

    // The new marker is only ever written to the rotated copy, so neither the session nor the
    // file it packs on close may carry it.
    const runSpy = forceNextDbRunToFail(
      (sql) => sql === 'PRAGMA wal_checkpoint(FULL)',
      'simulated checkpoint failure'
    )
    try {
      await expect(changePassword(password, password, keyFile)).rejects.toThrow(
        'simulated checkpoint failure'
      )
    } finally {
      runSpy.mockRestore()
    }

    expect(isVaultOpen()).toBe(true)
    expect(await recoveryKeyNeedsReissue()).toBe(true)
    await closeVault()
    await openVault(vaultPath, password, keyFile)
    expect(await recoveryKeyNeedsReissue()).toBe(true)
  }, 90_000)

  it('a failed post-recovery reset on a key-file vault leaves the previous password, key file and recovery words working', async () => {
    vaultDir = mkdtempSync(join(tmpdir(), 'notvex-test-'))
    const vaultPath = join(vaultDir, 'test.nvx')
    const password = 'correct horse battery staple'
    const keyFile = randomBytes(32)
    // 10 is the lightest tier; the level plays no part in the rollback.
    const { mnemonic } = await createVault(vaultPath, password, false, 10)
    await configureKeyFile(password, keyFile)
    await closeVault()
    await openVaultWithRecovery(vaultPath, mnemonic)

    const runSpy = forceNextDbRunToFail(
      (sql) => sql === 'BEGIN TRANSACTION',
      'simulated transaction failure'
    )
    try {
      await expect(
        rotateVaultCredentials('a different correct horse battery staple')
      ).rejects.toThrow('simulated transaction failure')
    } finally {
      runSpy.mockRestore()
    }

    expect(isVaultOpen()).toBe(true)
    await closeVault()
    await expect(openVault(vaultPath, password, keyFile)).resolves.not.toBeNull()
    await closeVault()
    await expect(openVaultWithRecovery(vaultPath, mnemonic)).resolves.not.toBeNull()
  }, 90_000)

  it.each(ROTATION_CASES)(
    '$name(): keeps the vault open on the previous key when copying the database under the new key fails',
    async ({ prepare }) => {
      vaultDir = mkdtempSync(join(tmpdir(), 'notvex-test-'))
      const vaultPath = join(vaultDir, 'test.nvx')
      const { rotate, reopenWithOriginal } = await prepare(vaultPath)

      const runSpy = forceNextDbRunToFail(
        (sql) => sql.startsWith('SELECT sqlcipher_export'),
        'simulated export failure'
      )
      try {
        await expect(rotate()).rejects.toThrow('simulated export failure')
      } finally {
        runSpy.mockRestore()
      }

      expect(isVaultOpen()).toBe(true)
      await closeVault()
      expect(await reopenWithOriginal()).not.toBeNull()
    },
    90_000
  )

  // storeKey(newRawKey) runs before the new container is written, so an
  // allocation failure there leaves an intact file on disk.
  it.each(ROTATION_CASES)(
    '$name(): keeps the vault open when allocating the new secure key fails before the new container is written',
    async ({ prepare, deriveKeyCalls }) => {
      vaultDir = mkdtempSync(join(tmpdir(), 'notvex-test-'))
      const vaultPath = join(vaultDir, 'test.nvx')
      const { rotate, reopenWithOriginal } = await prepare(vaultPath)

      const deriveKeySpy = vi.mocked(deriveKey)
      const memzeroSpy = vi.mocked(memzero)
      deriveKeySpy.mockClear()
      memzeroSpy.mockClear()
      vi.mocked(allocSecure).mockImplementationOnce(() => {
        throw new Error('simulated allocSecure failure')
      })
      await expect(rotate()).rejects.toThrow('simulated allocSecure failure')

      // storeKey() threw before its own memzero(rawKey): only the outer
      // finally is left to wipe newRawKey.
      expectNewRawKeyZeroed(deriveKeySpy, memzeroSpy, deriveKeyCalls)
      expect(isVaultOpen()).toBe(true)
      await closeVault()
      expect(await reopenWithOriginal()).not.toBeNull()
    },
    90_000
  )

  // Once the new container is committed, the rotation has
  // succeeded — a failure freeing the OLD key must not trigger a rollback,
  // which would discard a session whose new-keyed container is on disk.
  it.each(ROTATION_CASES)(
    '$name(): still succeeds and never rolls back when freeing the old key fails after the commit (issue #23)',
    async ({ prepare }) => {
      vaultDir = mkdtempSync(join(tmpdir(), 'notvex-test-'))
      const vaultPath = join(vaultDir, 'test.nvx')
      const { rotate, reopenWithNew } = await prepare(vaultPath)

      // The live masterKey buffer itself, not a copy — the rotation's
      // fallback must still wipe it even though freeSecure() threw.
      const oldKey = getNoteKey()
      const freeSpy = vi.mocked(freeSecure)
      const realFree = freeSpy.getMockImplementation()!
      freeSpy.mockClear() // removeKeyFile's prepare() already freed keys
      // The session holds several keys; the failure targets the one this test watches.
      freeSpy.mockImplementation((buf) => {
        if (buf === oldKey) throw new Error('simulated freeSecure failure')
        return realFree(buf)
      })
      await rotate()

      // The injected failure really hit the old key's free, after the swap.
      expect(freeSpy.mock.calls.some(([buf]) => buf === oldKey)).toBe(true)
      expect(getNoteKey()).not.toBe(oldKey)
      expect(Array.from(oldKey).every((byte) => byte === 0)).toBe(true)
      expect(isVaultOpen()).toBe(true)
      await closeVault()
      expect(await reopenWithNew()).not.toBeNull()
    },
    90_000
  )

  // Makes commitRotatedContainer()'s atomicWrite() fail for real: the
  // directory squatting on its .tmp path is created inside the
  // storeKey(newRawKey) allocation, i.e. after the rotation's own pre-mutation
  // pack (which would otherwise hit it first) and right before the write.
  function failNextContainerWrite(vaultPath: string): void {
    const realAllocSecure = vi.mocked(allocSecure).getMockImplementation()!
    vi.mocked(allocSecure).mockImplementationOnce((size) => {
      mkdirSync(vaultPath + '.tmp')
      return realAllocSecure(size)
    })
  }

  // commitRotatedContainer() allocates the new secure key before
  // writing anything, so when the write itself fails that key must be freed
  // (and thus wiped).
  it.each(ROTATION_CASES)(
    '$name(): frees the new secure key and keeps the vault open when writing the new container fails',
    async ({ prepare }) => {
      vaultDir = mkdtempSync(join(tmpdir(), 'notvex-test-'))
      const vaultPath = join(vaultDir, 'test.nvx')
      const { rotate, reopenWithOriginal } = await prepare(vaultPath)

      const allocSpy = vi.mocked(allocSecure)
      const freeSpy = vi.mocked(freeSecure)
      allocSpy.mockClear()
      freeSpy.mockClear()
      failNextContainerWrite(vaultPath)
      await expect(rotate()).rejects.toMatchObject({
        code: expect.stringMatching(/^(EISDIR|EPERM)$/)
      })

      // The last allocation before the write is storeKey(newRawKey).
      const newSecureKey = allocSpy.mock.results.at(-1)!.value as Buffer
      expect(freeSpy.mock.calls.some(([buf]) => buf === newSecureKey)).toBe(true)
      expect(Array.from(newSecureKey).every((byte) => byte === 0)).toBe(true)

      expect(isVaultOpen()).toBe(true)
      rmSync(vaultPath + '.tmp', { recursive: true })
      await closeVault()
      expect(await reopenWithOriginal()).not.toBeNull()
    },
    90_000
  )

  // The note is deliberately NOT synced first, and closing packs the session: both the open
  // session and the file it packs must still be on the previous key.
  it.each(ROTATION_CASES)(
    '$name(): a failed write keeps the vault open on the previous credentials, the same words and every note',
    async ({ prepare }) => {
      vaultDir = mkdtempSync(join(tmpdir(), 'notvex-test-'))
      const vaultPath = join(vaultDir, 'test.nvx')
      const { rotate, reopenWithOriginal, words } = await prepare(vaultPath)
      const note = await createNote(
        getDb(),
        { title: 'Unsynced', content: 'unsynced body' },
        getNoteKey()
      )

      failNextContainerWrite(vaultPath)
      await expect(rotate()).rejects.toThrow()

      expect(isVaultOpen()).toBe(true)
      expect((await getNote(getDb(), note.id, getNoteKey()))?.content).toBe('unsynced body')
      rmSync(vaultPath + '.tmp', { recursive: true })
      await closeVault()
      expect(await reopenWithOriginal()).not.toBeNull()
      const reopened = await getNote(getDb(), note.id, getNoteKey())
      expect(reopened?.content).toBe('unsynced body')
      await closeVault()
      expect(await openVaultWithRecovery(vaultPath, words)).not.toBeNull()
    },
    90_000
  )

  // Rigs the copy a rotation builds right before its checkpoint: after its notes are
  // re-encrypted, before anything can be written from it.
  function corruptRotatedCopy(sql: string): ReturnType<typeof vi.spyOn> {
    const proto = Object.getPrototypeOf(getDb()) as sqlite3.Database
    const originalRun = proto.run
    let done = false
    return vi.spyOn(proto, 'run').mockImplementation(function (
      this: sqlite3.Database,
      statement: string,
      ...rest: unknown[]
    ) {
      if (!done && statement === 'PRAGMA wal_checkpoint(FULL)') {
        done = true
        this.serialize(() => {
          originalRun.call(this, sql)
          originalRun.call(this, statement, ...(rest as Parameters<typeof originalRun>))
        })
        return this
      }
      return originalRun.call(this, statement, ...(rest as Parameters<typeof originalRun>))
    })
  }

  it.each([
    {
      flaw: 'a note missing',
      sql: 'DELETE FROM notes WHERE rowid = (SELECT min(rowid) FROM notes)'
    },
    {
      flaw: 'a note that no longer decrypts',
      sql: 'UPDATE notes SET content = randomblob(64) WHERE rowid = (SELECT min(rowid) FROM notes)'
    },
    {
      flaw: "one note holding another's text",
      sql: 'UPDATE notes SET (content, content_iv) = (SELECT content, content_iv FROM notes AS other WHERE other.id <> notes.id)'
    },
    { flaw: 'a tag missing', sql: 'DELETE FROM tags' }
  ])(
    'a rotation whose copy has $flaw never replaces the vault, which stays open',
    async ({ sql }) => {
      vaultDir = mkdtempSync(join(tmpdir(), 'notvex-test-'))
      const vaultPath = join(vaultDir, 'test.nvx')
      const password = 'correct horse battery staple'
      // 10 is the lightest tier; the level plays no part in the check.
      await createVault(vaultPath, password, false, 10)
      const first = await createNote(getDb(), { title: 'First', content: 'one' }, getNoteKey())
      await createNote(getDb(), { title: 'Second', content: 'two' }, getNoteKey())
      await createTag(getDb(), { name: 'kept', color: 'blue' })
      await closeVault()
      await openVault(vaultPath, password)
      const onDisk = readFileSync(vaultPath)

      const spy = corruptRotatedCopy(sql)
      try {
        await expect(
          changePassword(password, 'a different correct horse battery staple')
        ).rejects.toThrow("Couldn't re-encrypt the vault")
      } finally {
        spy.mockRestore()
      }

      expect(readFileSync(vaultPath).equals(onDisk)).toBe(true)
      expect(isVaultOpen()).toBe(true)
      expect((await getNote(getDb(), first.id, getNoteKey()))?.content).toBe('one')
    },
    90_000
  )

  it('a rotation whose checkpoint leaves pages out of the copy never replaces the vault', async () => {
    vaultDir = mkdtempSync(join(tmpdir(), 'notvex-test-'))
    const vaultPath = join(vaultDir, 'test.nvx')
    const password = 'correct horse battery staple'
    await createVault(vaultPath, password, false, 10)
    await closeVault()
    await openVault(vaultPath, password)
    const onDisk = readFileSync(vaultPath)
    const proto = Object.getPrototypeOf(getDb()) as sqlite3.Database
    const originalGet = proto.get
    const spy = vi.spyOn(proto, 'get').mockImplementation(function (
      this: sqlite3.Database,
      statement: string,
      ...rest: unknown[]
    ) {
      if (statement === 'PRAGMA wal_checkpoint(PASSIVE)') {
        const callback = rest[rest.length - 1] as (err: Error | null, row: unknown) => void
        callback(null, { busy: 0, log: 5, checkpointed: 3 })
        return this
      }
      return originalGet.call(this, statement, ...(rest as Parameters<typeof originalGet>))
    })

    try {
      await expect(
        changePassword(password, 'a different correct horse battery staple')
      ).rejects.toThrow("Couldn't re-encrypt the vault")
    } finally {
      spy.mockRestore()
    }

    expect(readFileSync(vaultPath).equals(onDisk)).toBe(true)
    expect(isVaultOpen()).toBe(true)
  }, 90_000)
})
