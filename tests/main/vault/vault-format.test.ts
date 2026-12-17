import { randomBytes } from 'crypto'
import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import sqlcipher from '@journeyapps/sqlcipher'
import { afterEach, describe, expect, it } from 'vitest'

import { readContainer, verifyTrailer, writeContainer } from '@main/vault/container'
import { decryptField, kdf } from '@main/vault/crypto'
import { createNote, dbAll } from '@main/vault/db/queries'
import {
  closeVault,
  createVault,
  getDb,
  getNoteKey,
  openVault,
  openVaultWithRecovery
} from '@main/vault/engine'
import { openRecovery, recoveryKeyPair, sealRecovery } from '@main/vault/recovery'

const PASSWORD = 'correct horse battery staple'

interface NoteRow {
  title: Buffer
  title_iv: Buffer
}

// The notes table as SQLCipher reads it with this key, or null when the key doesn't open it.
async function readNotesWith(dbBytes: Buffer, key: Uint8Array): Promise<NoteRow[] | null> {
  const dbPath = join(tmpdir(), `notvex_test_layers_${randomBytes(8).toString('hex')}.db`)
  writeFileSync(dbPath, dbBytes)
  const db = await new Promise<InstanceType<typeof sqlcipher.Database>>((resolve, reject) => {
    const database = new sqlcipher.Database(dbPath, (err) =>
      err ? reject(err) : resolve(database)
    )
  })
  try {
    await new Promise<void>((resolve, reject) => {
      const hex = Buffer.from(key).toString('hex')
      db.run(`PRAGMA key = "x'${hex}'"`, (err: Error | null) => (err ? reject(err) : resolve()))
    })
    return await dbAll<NoteRow>(db, 'SELECT title, title_iv FROM notes')
  } catch {
    return null
  } finally {
    await new Promise<void>((resolve) => db.close(() => resolve()))
    unlinkSync(dbPath)
  }
}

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

  // Each layer is opened by its own key alone, so a key leaked from one layer opens no other.
  it('the database, the notes and the file MAC each use a different key', async () => {
    vaultDir = mkdtempSync(join(tmpdir(), 'notvex-test-'))
    const vaultPath = join(vaultDir, 'test.nvx')
    const { mnemonic } = await createVault(vaultPath, PASSWORD)
    await createNote(getDb(), { title: 'Layered', content: 'body' }, getNoteKey())
    await closeVault()
    const fileBytes = readFileSync(vaultPath)
    const container = readContainer(fileBytes)
    const { masterKey } = openRecovery(container.recoveryField, recoveryKeyPair(mnemonic))!
    const keys = {
      master: masterKey,
      database: kdf(masterKey, 'sqlcipher'),
      notes: kdf(masterKey, 'note-aead'),
      fileMac: kdf(masterKey, 'file-mac')
    }
    const [row] = (await readNotesWith(container.dbBytes, keys.database)) ?? []

    const opens = { fileMac: [] as string[], database: [] as string[], notes: [] as string[] }
    for (const [name, key] of Object.entries(keys)) {
      if (verifyTrailer(fileBytes, key)) opens.fileMac.push(name)
      if (await readNotesWith(container.dbBytes, key)) opens.database.push(name)
      try {
        if (decryptField(row.title, row.title_iv, key) === 'Layered') opens.notes.push(name)
      } catch {
        // a wrong key fails authentication
      }
    }

    expect(opens).toEqual({ fileMac: ['fileMac'], database: ['database'], notes: ['notes'] })
  }, 60_000)
})
