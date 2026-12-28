import { randomBytes } from 'crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import { afterEach, describe, expect, it } from 'vitest'

import {
  changePassword,
  closeVault,
  configureKeyFile,
  createVault,
  openVault,
  openVaultWithRecovery,
  getDb,
  getNoteKey,
  removeKeyFile,
  replaceRecoveryKey,
  rotateVaultCredentials
} from '@main/vault/engine'
import {
  addTagToNote,
  createNote,
  createTag,
  dbAll,
  dbRun,
  deleteTag,
  getNote,
  trashNote
} from '@main/vault/db/queries'
import { packedDbPlaintext, ROTATION_CASES } from './helpers'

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

  // A level change keeps the password, and removing the key file leaves a key file that is now
  // ignored, so only these two changes retire something the previous credentials needed.
  it.each<[string, () => Promise<unknown>]>([
    ['the previous password after a password change', () => changePassword(PASSWORD, NEW_PASSWORD)],
    ['the password alone after adding a key file', () => configureKeyFile(PASSWORD, KEY_FILE)]
  ])(
    '%s no longer opens the vault',
    async (_previous, change) => {
      const { vaultPath } = await newVault()

      await change()
      await closeVault()
      const withPrevious = await openVault(vaultPath, PASSWORD)

      expect(withPrevious).toBeNull()
    },
    90_000
  )

  it('replacing the recovery key: the previous words stop opening the vault and the new ones open it', async () => {
    const { vaultPath, mnemonic: previous } = await newVault()

    const { mnemonic: replaced } = await replaceRecoveryKey(PASSWORD)
    await closeVault()
    const withPrevious = await openVaultWithRecovery(vaultPath, previous)
    const withReplaced = await openVaultWithRecovery(vaultPath, replaced)

    expect(withPrevious).toBeNull()
    expect(withReplaced).not.toBeNull()
  }, 90_000)

  // The words alone gave full access, so whoever used them must leave with words of their own.
  it('after opening with the words, setting a new password issues new words and the previous ones stop opening the vault', async () => {
    const { vaultPath, mnemonic: previous } = await newVault()
    await closeVault()
    await openVaultWithRecovery(vaultPath, previous)

    const { mnemonic: issued } = await rotateVaultCredentials(NEW_PASSWORD)
    await closeVault()
    const withPrevious = await openVaultWithRecovery(vaultPath, previous)
    const withIssued = await openVaultWithRecovery(vaultPath, issued)

    expect(withPrevious).toBeNull()
    expect(withIssued).not.toBeNull()
  }, 90_000)

  // Vaults from before secure_delete was turned on still hold what was deleted back then.
  it('a password change leaves nothing deleted before deletions were wiped in the vault file', async () => {
    const { vaultPath } = await newVault()
    await dbRun(getDb(), 'PRAGMA secure_delete=OFF')
    // A tag still in use: proves the scan below reads the file, not bytes decrypted wrongly.
    await createTag(getDb(), { name: 'live-tag-control', color: 'blue' })
    const tag = await createTag(getDb(), { name: 'deleted-tag-residue', color: 'red' })
    await deleteTag(getDb(), tag.id)
    await closeVault()
    const before = packedDbPlaintext(vaultPath, PASSWORD)
    await openVault(vaultPath, PASSWORD)

    await changePassword(PASSWORD, NEW_PASSWORD)
    await closeVault()
    const after = packedDbPlaintext(vaultPath, NEW_PASSWORD)

    expect(before.includes('deleted-tag-residue')).toBe(true)
    expect(after.includes('live-tag-control')).toBe(true)
    expect(after.includes('deleted-tag-residue')).toBe(false)
  }, 90_000)

  // Everything a credential change must carry over, read through the open session.
  async function vaultState(): Promise<unknown> {
    const db = getDb()
    const notes = await dbAll<{ id: string }>(
      db,
      'SELECT id, is_pinned, is_trashed, created_at, updated_at, trashed_at FROM notes ORDER BY id'
    )
    return {
      notes: await Promise.all(
        notes.map(async (row) => {
          const note = await getNote(db, row.id, getNoteKey())
          return { ...row, title: note?.title, content: note?.content }
        })
      ),
      tags: await dbAll(db, 'SELECT id, name, color, created_at FROM tags ORDER BY id'),
      noteTags: await dbAll(db, 'SELECT note_id, tag_id FROM note_tags ORDER BY note_id, tag_id'),
      schema: await dbAll(db, 'SELECT type, name, sql FROM sqlite_master ORDER BY name'),
      migrations: await dbAll(db, 'SELECT version FROM schema_migrations ORDER BY version')
    }
  }

  // Closing repacks the vault from the session, so the file is read back as the change itself
  // left it: what a crash right after the change would leave on disk.
  it.each(ROTATION_CASES)(
    '$name(): the file the change writes holds every note, tag and flag as they were',
    async ({ prepare }) => {
      vaultDir = mkdtempSync(join(tmpdir(), 'notvex-test-'))
      const vaultPath = join(vaultDir, 'test.nvx')
      const { rotate, reopenWithNew } = await prepare(vaultPath)
      const pinned = await createNote(getDb(), { title: 'Pinned', content: 'kept' }, getNoteKey())
      const trashed = await createNote(getDb(), { title: 'Gone', content: 'binned' }, getNoteKey())
      await dbRun(getDb(), 'UPDATE notes SET is_pinned = 1 WHERE id = ?', [pinned.id])
      await trashNote(getDb(), trashed.id)
      const tag = await createTag(getDb(), { name: 'kept', color: 'blue' })
      await addTagToNote(getDb(), pinned.id, tag.id)
      const before = await vaultState()

      await rotate()
      const written = readFileSync(vaultPath)
      await closeVault()
      writeFileSync(vaultPath, written)
      await reopenWithNew()

      expect(await vaultState()).toEqual(before)
    },
    90_000
  )
})
