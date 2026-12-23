import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import type sqlite3 from '@journeyapps/sqlcipher'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createNote, createTag, getNote } from '@main/vault/db/queries'
import {
  changePassword,
  closeVault,
  createVault,
  getDb,
  getNoteKey,
  isVaultOpen,
  openVault,
  replaceRecoveryKey,
  rotateVaultCredentials
} from '@main/vault/engine'
import { forceNextDbRunToFail } from './helpers'

const PASSWORD = 'correct horse battery staple'
const NEW_PASSWORD = 'a different correct horse battery staple'
// The cheapest level, so each case spends little on Argon2id.
const CHEAP_LEVEL = 7
// A password change saves twice: it packs pending writes (read 0), then writes the rotated vault.
const ROTATED_WRITE = 1

// Stands in for a disk that hands back other bytes than it was given (the corruptTmpRead-th read
// of a vault's .tmp, counting from 0, returns its bytes with one bit flipped), and records every
// fsync and rename by path. With failRename set, the next rename throws as Windows does when
// another program holds the vault open.
const disk = vi.hoisted(() => ({
  failRename: false,
  tmpReads: 0,
  corruptTmpRead: undefined as number | undefined,
  events: [] as string[],
  beforeUnlink: undefined as ((path: string) => void) | undefined
}))
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>()
  const pathOfFd = new Map<number, string>()
  const readFileSync = ((...args: Parameters<typeof actual.readFileSync>) => {
    const bytes = actual.readFileSync(...args)
    if (!String(args[0]).endsWith('.nvx.tmp') || disk.tmpReads++ !== disk.corruptTmpRead) {
      return bytes
    }
    const flipped = Buffer.from(bytes as Buffer)
    flipped[flipped.length - 1] ^= 1
    return flipped
  }) as typeof actual.readFileSync
  const openSync = ((...args: Parameters<typeof actual.openSync>) => {
    const fd = actual.openSync(...args)
    pathOfFd.set(fd, String(args[0]))
    return fd
  }) as typeof actual.openSync
  const fsyncSync = (fd: number): void => {
    disk.events.push(`fsync ${pathOfFd.get(fd)}`)
    actual.fsyncSync(fd)
  }
  const renameSync = (from: string, to: string): void => {
    if (disk.failRename) {
      disk.failRename = false
      throw Object.assign(new Error(`EPERM: operation not permitted, rename '${from}'`), {
        code: 'EPERM'
      })
    }
    disk.events.push(`rename ${from}`)
    actual.renameSync(from, to)
  }
  const unlinkSync = (path: string): void => {
    disk.beforeUnlink?.(path)
    actual.unlinkSync(path)
  }
  const mocked = { readFileSync, openSync, fsyncSync, renameSync, unlinkSync }
  return { ...actual, ...mocked, default: { ...actual, ...mocked } }
})

// Every temporary database the app creates, so a test can check none is left behind. A test can
// also have the corruptWrite-th container built, counting from 0, come out with the byte at
// flipAt flipped (a negative offset counts from the end).
const tempDbs = vi.hoisted(() => ({
  created: [] as string[],
  writes: 0,
  corruptWrite: undefined as number | undefined,
  flipAt: 0
}))
vi.mock('@main/vault/container', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@main/vault/container')>()
  return {
    ...actual,
    makeTempDbPath: (): string => {
      const path = actual.makeTempDbPath()
      tempDbs.created.push(path)
      return path
    },
    writeContainer: (input: Parameters<typeof actual.writeContainer>[0]): Buffer => {
      const bytes = actual.writeContainer(input)
      if (tempDbs.writes++ === tempDbs.corruptWrite) {
        const at = tempDbs.flipAt < 0 ? bytes.length + tempDbs.flipAt : tempDbs.flipAt
        bytes[at] ^= 0x01
      }
      return bytes
    }
  }
})

describe('writing the vault file', () => {
  let vaultDir: string | undefined

  afterEach(async () => {
    disk.tmpReads = 0
    disk.corruptTmpRead = undefined
    disk.events = []
    disk.beforeUnlink = undefined
    disk.failRename = false
    tempDbs.corruptWrite = undefined
    await closeVault()
    if (vaultDir) rmSync(vaultDir, { recursive: true, force: true })
    vaultDir = undefined
  })

  it('a credential change whose file reads back different never replaces the vault, which stays open', async () => {
    vaultDir = mkdtempSync(join(tmpdir(), 'notvex-test-'))
    const vaultPath = join(vaultDir, 'test.nvx')
    await createVault(vaultPath, PASSWORD, false, CHEAP_LEVEL)
    await closeVault()
    await openVault(vaultPath, PASSWORD)
    const onDisk = readFileSync(vaultPath)

    disk.tmpReads = 0
    disk.corruptTmpRead = ROTATED_WRITE
    await expect(changePassword(PASSWORD, NEW_PASSWORD)).rejects.toThrow("Couldn't save the vault")
    disk.corruptTmpRead = undefined

    expect(readFileSync(vaultPath).equals(onDisk)).toBe(true)
    expect(existsSync(vaultPath + '.tmp')).toBe(false)
    expect(isVaultOpen()).toBe(true)
    await closeVault()
    await expect(openVault(vaultPath, PASSWORD)).resolves.not.toBeNull()
  }, 90_000)

  // The rename is what replaces the vault, so the file must be on disk before it, and the
  // folder entry it changes after it. Windows can't fsync a folder; NTFS journals the rename.
  it.each([
    { name: 'creating the vault', save: undefined, saves: 1 },
    { name: 'closing it', save: async (): Promise<void> => void (await closeVault()), saves: 1 },
    {
      name: 'changing the password',
      save: (): Promise<void> => changePassword(PASSWORD, NEW_PASSWORD),
      saves: 2
    }
  ])(
    '$name syncs the file to disk before replacing the vault, and its folder after',
    async ({ save, saves }) => {
      vaultDir = mkdtempSync(join(tmpdir(), 'notvex-test-'))
      const vaultPath = join(vaultDir, 'test.nvx')
      const tmp = vaultPath + '.tmp'
      await createVault(vaultPath, PASSWORD, false, CHEAP_LEVEL)
      if (save) {
        disk.events = []
        await save()
      }

      const ofThisVault = disk.events.filter((e) => e.endsWith(tmp) || e.endsWith(vaultDir!))
      const eachSave =
        process.platform === 'win32'
          ? [`fsync ${tmp}`, `rename ${tmp}`]
          : [`fsync ${tmp}`, `rename ${tmp}`, `fsync ${vaultDir}`]
      expect(ofThisVault).toEqual(Array.from({ length: saves }, () => eachSave).flat())
    },
    90_000
  )

  // SQLite writes its files from native code, out of reach of any fs spy, so they are read at the
  // rotation's fullest moment instead: the rotated copy's checkpoint, with its WAL still full of
  // re-encrypted notes. Whatever the app itself deletes is read just before it goes.
  it('every file a password change leaves on disk, even for a moment, is encrypted', async () => {
    vaultDir = mkdtempSync(join(tmpdir(), 'notvex-test-'))
    const vaultPath = join(vaultDir, 'test.nvx')
    const tempDbs = (): string[] =>
      readdirSync(tmpdir())
        .filter((name) => name.startsWith('notvex_'))
        .map((name) => join(tmpdir(), name))
    const earlier = new Set(tempDbs())
    await createVault(vaultPath, PASSWORD, false, CHEAP_LEVEL)
    await createTag(getDb(), { name: 'plain-tag-marker', color: 'red' })
    await createNote(getDb(), { title: 'Note', content: 'body' }, getNoteKey())

    const seen = new Map<string, Buffer>()
    const look = (path: string): void => {
      try {
        seen.set(path, readFileSync(path))
      } catch {
        /* gone already */
      }
    }
    const lookAtAll = (): void => {
      for (const path of tempDbs()) if (!earlier.has(path)) look(path)
      for (const name of readdirSync(vaultDir!)) look(join(vaultDir!, name))
    }
    disk.beforeUnlink = look
    const proto = Object.getPrototypeOf(getDb()) as sqlite3.Database
    const originalRun = proto.run
    const runSpy = vi.spyOn(proto, 'run').mockImplementation(function (
      this: sqlite3.Database,
      sql: string,
      ...rest: unknown[]
    ) {
      if (sql === 'PRAGMA wal_checkpoint(FULL)') lookAtAll()
      return originalRun.call(this, sql, ...(rest as Parameters<typeof originalRun>))
    })
    try {
      await changePassword(PASSWORD, NEW_PASSWORD)
    } finally {
      runSpy.mockRestore()
    }
    lookAtAll()

    const names = [...seen.keys()].map((path) => path.slice(path.lastIndexOf('notvex_')))
    expect(names.some((name) => name.endsWith('.db-wal'))).toBe(true)
    const readable = [...seen].filter(([, bytes]) =>
      ['SQLite format 3', 'plain-tag-marker'].some((text) => bytes.includes(text))
    )
    expect(readable.map(([path]) => path)).toEqual([])
  }, 90_000)

  it.each([
    { outcome: 'succeeds', fail: undefined },
    { outcome: "fails in the rotated copy's checkpoint", fail: 'checkpoint' },
    { outcome: 'fails reading the new file back', fail: 'read-back' }
  ])(
    'a password change that $outcome leaves no temporary file once the vault closes',
    async ({ fail }) => {
      vaultDir = mkdtempSync(join(tmpdir(), 'notvex-test-'))
      const vaultPath = join(vaultDir, 'test.nvx')
      tempDbs.created = []
      await createVault(vaultPath, PASSWORD, false, CHEAP_LEVEL)
      await createNote(getDb(), { title: 'Note', content: 'body' }, getNoteKey())
      const failCheckpoint =
        fail === 'checkpoint'
          ? forceNextDbRunToFail(
              (sql) => sql === 'PRAGMA wal_checkpoint(FULL)',
              'simulated failure'
            )
          : undefined
      disk.tmpReads = 0
      disk.corruptTmpRead = fail === 'read-back' ? ROTATED_WRITE : undefined

      try {
        const change = changePassword(PASSWORD, NEW_PASSWORD)
        await (fail ? expect(change).rejects.toThrow() : change)
      } finally {
        failCheckpoint?.mockRestore()
        disk.corruptTmpRead = undefined
      }
      await closeVault()

      const left = tempDbs.created
        .flatMap((path) => ['', '-wal', '-shm', '-journal'].map((suffix) => path + suffix))
        .filter((path) => existsSync(path))
      expect(tempDbs.created.length).toBeGreaterThan(1)
      expect(left).toEqual([])
      expect(readdirSync(vaultDir)).toEqual(['test.nvx'])
    },
    90_000
  )

  it.each([
    { part: 'its trailer', flipAt: -1 },
    // The fixed head is 42 bytes; the params block follows it.
    { part: 'its params block', flipAt: 60 }
  ])(
    'a credential change whose new file fails its own checks at $part never replaces the vault',
    async ({ flipAt }) => {
      vaultDir = mkdtempSync(join(tmpdir(), 'notvex-test-'))
      const vaultPath = join(vaultDir, 'test.nvx')
      tempDbs.created = []
      await createVault(vaultPath, PASSWORD, false, CHEAP_LEVEL)
      await closeVault()
      await openVault(vaultPath, PASSWORD)
      const onDisk = readFileSync(vaultPath)
      tempDbs.writes = 0
      tempDbs.corruptWrite = ROTATED_WRITE
      tempDbs.flipAt = flipAt

      await expect(changePassword(PASSWORD, NEW_PASSWORD)).rejects.toThrow(
        "Couldn't re-encrypt the vault"
      )
      tempDbs.corruptWrite = undefined

      expect(readFileSync(vaultPath).equals(onDisk)).toBe(true)
      expect(isVaultOpen()).toBe(true)
      expect(existsSync(vaultPath + '.tmp')).toBe(false)
      expect(tempDbs.created.filter((path) => existsSync(path))).toHaveLength(1)
    },
    90_000
  )

  // Whatever records the new words as unseen must be on disk before they are the only ones.
  const ISSUING = [
    {
      name: 'replaceRecoveryKey',
      issue: (beforeReplace: () => void): Promise<unknown> =>
        replaceRecoveryKey(PASSWORD, undefined, beforeReplace)
    },
    {
      name: 'rotateVaultCredentials',
      issue: (beforeReplace: () => void): Promise<unknown> =>
        rotateVaultCredentials(NEW_PASSWORD, beforeReplace)
    }
  ]

  it.each(ISSUING)(
    '$name() runs beforeReplace before the new file replaces the vault',
    async ({ issue }) => {
      vaultDir = mkdtempSync(join(tmpdir(), 'notvex-test-'))
      const vaultPath = join(vaultDir, 'test.nvx')
      await createVault(vaultPath, PASSWORD, false, CHEAP_LEVEL)
      disk.events = []

      await issue(() => disk.events.push('beforeReplace'))

      const renames = disk.events.filter((e) => e === `rename ${vaultPath}.tmp`)
      expect(renames).toHaveLength(2)
      expect(disk.events.indexOf('beforeReplace')).toBeGreaterThan(disk.events.indexOf(renames[0]))
      expect(disk.events.indexOf('beforeReplace')).toBeLessThan(disk.events.lastIndexOf(renames[1]))
    },
    90_000
  )

  it.each(ISSUING)(
    '$name() whose beforeReplace throws never replaces the vault',
    async ({ issue }) => {
      vaultDir = mkdtempSync(join(tmpdir(), 'notvex-test-'))
      const vaultPath = join(vaultDir, 'test.nvx')
      await createVault(vaultPath, PASSWORD, false, CHEAP_LEVEL)
      await closeVault()
      await openVault(vaultPath, PASSWORD)
      const onDisk = readFileSync(vaultPath)

      await expect(
        issue(() => {
          throw new Error('EACCES')
        })
      ).rejects.toThrow('EACCES')

      expect(readFileSync(vaultPath).equals(onDisk)).toBe(true)
      expect(isVaultOpen()).toBe(true)
      expect(existsSync(vaultPath + '.tmp')).toBe(false)
    },
    90_000
  )

  it('a credential change whose rename fails never replaces the vault, which stays open', async () => {
    vaultDir = mkdtempSync(join(tmpdir(), 'notvex-test-'))
    const vaultPath = join(vaultDir, 'test.nvx')
    tempDbs.created = []
    await createVault(vaultPath, PASSWORD, false, CHEAP_LEVEL)
    const note = await createNote(getDb(), { title: 'Note', content: 'kept' }, getNoteKey())
    await closeVault()
    await openVault(vaultPath, PASSWORD)
    const onDisk = readFileSync(vaultPath)
    // Packing pending writes renames first; the rotation's own rename is the one that fails.
    const proto = Object.getPrototypeOf(getDb()) as sqlite3.Database
    const originalRun = proto.run
    const runSpy = vi.spyOn(proto, 'run').mockImplementation(function (
      this: sqlite3.Database,
      sql: string,
      ...rest: unknown[]
    ) {
      if (sql === 'BEGIN TRANSACTION') disk.failRename = true
      return originalRun.call(this, sql, ...(rest as Parameters<typeof originalRun>))
    })

    try {
      await expect(changePassword(PASSWORD, NEW_PASSWORD)).rejects.toThrow(
        new Error("Couldn't save the vault: another program may be using the file")
      )
    } finally {
      runSpy.mockRestore()
    }

    expect(readFileSync(vaultPath).equals(onDisk)).toBe(true)
    expect(existsSync(vaultPath + '.tmp')).toBe(false)
    expect(isVaultOpen()).toBe(true)
    expect((await getNote(getDb(), note.id, getNoteKey()))?.content).toBe('kept')
    expect(tempDbs.created.filter((path) => existsSync(path))).toHaveLength(1)
    await closeVault()
    await expect(openVault(vaultPath, PASSWORD)).resolves.not.toBeNull()
  }, 90_000)
})
