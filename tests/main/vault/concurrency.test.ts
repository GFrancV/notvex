import { mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import type sqlite3 from '@journeyapps/sqlcipher'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createNote, getNote } from '@main/vault/db/queries'
import {
  changePassword,
  closeVault,
  createVault,
  getDb,
  getNoteKey,
  withVaultLock
} from '@main/vault/engine'

// Characterization: reproduces with real data the race that makes note handlers need
// withVaultLock (a write landing mid-rotation), with deterministic timing.
describe('note write races a credential rotation (issue #25 — characterization)', () => {
  let vaultDir: string | undefined

  afterEach(async () => {
    try {
      await closeVault()
    } catch {
      /* ignore */
    }
    if (vaultDir) rmSync(vaultDir, { recursive: true, force: true })
    vaultDir = undefined
  })

  it('a note written mid-rotation makes the rotation fail, and the note stays in the session', async () => {
    vaultDir = mkdtempSync(join(tmpdir(), 'notvex-test-'))
    const vaultPath = join(vaultDir, 'test.nvx')
    const oldPassword = 'correct horse battery staple'
    const newPassword = 'a different correct horse battery staple'

    await createVault(vaultPath, oldPassword)
    const onDisk = readFileSync(vaultPath)

    const proto = Object.getPrototypeOf(getDb()) as sqlite3.Database
    const originalRun = proto.run

    let markWindowReached!: () => void
    const windowReached = new Promise<void>((resolve) => {
      markWindowReached = resolve
    })
    let releaseWindow!: () => void
    const windowGate = new Promise<void>((resolve) => {
      releaseWindow = resolve
    })

    // Held at the rotated copy's wal_checkpoint(FULL): the copy is taken and its COMMIT done, but
    // the session still holds the previous database, so a write here lands where the swap drops it.
    const runSpy = vi.spyOn(proto, 'run').mockImplementation(function (
      this: sqlite3.Database,
      sql: string,
      ...rest: unknown[]
    ) {
      if (typeof sql === 'string' && sql === 'PRAGMA wal_checkpoint(FULL)') {
        markWindowReached()
        void windowGate.then(() => {
          originalRun.call(this, sql, ...(rest as Parameters<typeof originalRun>))
        })
        return this
      }
      return originalRun.call(this, sql, ...(rest as Parameters<typeof originalRun>))
    })

    try {
      const rotation = changePassword(oldPassword, newPassword)
      await windowReached

      // An unwrapped notes:create handler: reads getDb()/getNoteKey()
      // directly, with no withVaultLock around either call.
      const racingNote = await createNote(
        getDb(),
        { title: 'Racing note', content: 'Written mid-rotation' },
        getNoteKey()
      )

      releaseWindow()

      // The note landed in the session after the copy was taken, so the copy no longer matches.
      await expect(rotation).rejects.toThrow("Couldn't re-encrypt the vault")
      expect((await getNote(getDb(), racingNote.id, getNoteKey()))?.content).toBe(
        'Written mid-rotation'
      )
      expect(readFileSync(vaultPath).equals(onDisk)).toBe(true)
    } finally {
      runSpy.mockRestore()
    }
  }, 90_000)
})

// No rotation involved: two ordinary writes through the shared FIFO must both land, using the
// handlers' withVaultLock(() => op(getDb(), ..., getNoteKey())) shape.
describe('note/tag operations serialize with each other (issue #25 — concurrency)', () => {
  let vaultDir: string | undefined

  afterEach(async () => {
    try {
      await closeVault()
    } catch {
      /* ignore */
    }
    if (vaultDir) rmSync(vaultDir, { recursive: true, force: true })
    vaultDir = undefined
  })

  it('two concurrent note writes routed through withVaultLock run one at a time, not interleaved, and both land correctly', async () => {
    vaultDir = mkdtempSync(join(tmpdir(), 'notvex-test-'))
    const vaultPath = join(vaultDir, 'test.nvx')
    await createVault(vaultPath, 'correct horse battery staple')

    const order: string[] = []

    // Same shape as the notes:create handler.
    const writeNote = (title: string): Promise<{ id: string }> =>
      withVaultLock(async () => {
        order.push(`${title}-start`)
        const note = await createNote(getDb(), { title, content: 'Body' }, getNoteKey())
        order.push(`${title}-end`)
        return note
      })

    const [first, second] = await Promise.all([writeNote('First'), writeNote('Second')])

    // FIFO, not interleaved: the second call's closure can't start until the
    // first one's has fully settled.
    expect(order).toEqual(['First-start', 'First-end', 'Second-start', 'Second-end'])

    const firstPersisted = await getNote(getDb(), first.id, getNoteKey())
    const secondPersisted = await getNote(getDb(), second.id, getNoteKey())
    expect(firstPersisted?.title).toBe('First')
    expect(secondPersisted?.title).toBe('Second')
  }, 60_000)
})
