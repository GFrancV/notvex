import { mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

import { listNotes, listTags } from '@main/vault/db/queries'
import { readContainer } from '@main/vault/container'
import {
  closeVault,
  getDb,
  getMasterKey,
  openVault,
  openVaultWithRecovery
} from '@main/vault/engine'

import { generateVault } from '../../../scripts/lib/demo-vault'

const DEMO_PASSWORD = 'NotvexDemo2026!'

describe('generated demo vault', () => {
  let vaultDir: string
  let vaultPath: string
  let mnemonic: string

  beforeAll(async () => {
    vaultDir = mkdtempSync(join(tmpdir(), 'notvex-test-'))
    vaultPath = join(vaultDir, 'demo.nvx')
    ;({ mnemonic } = await generateVault(vaultPath))
  }, 90_000)

  afterEach(async () => {
    await closeVault()
  })

  afterAll(() => {
    rmSync(vaultDir, { recursive: true, force: true })
  })

  it('generates a dev vault that opens with the demo password and holds 28 notes and 12 tags', async () => {
    expect(readContainer(readFileSync(vaultPath)).devBuild).toBe(true)
    expect(await openVault(vaultPath, DEMO_PASSWORD)).not.toBeNull()

    const live = await listNotes(getDb(), getMasterKey())
    const trashed = await listNotes(getDb(), getMasterKey(), { trashed: true })
    expect(live.length + trashed.length).toBe(28)
    expect(await listTags(getDb())).toHaveLength(12)
  }, 90_000)

  it('keeps the pinned and trashed notes with dates in the past', async () => {
    await openVault(vaultPath, DEMO_PASSWORD)
    const live = await listNotes(getDb(), getMasterKey())
    const trashed = await listNotes(getDb(), getMasterKey(), { trashed: true })
    const pinned = live.filter((note) => note.isPinned)
    const yesterday = Date.now() - 24 * 60 * 60 * 1000

    expect(pinned.map((note) => note.title).sort()).toEqual([
      'Japan Trip 2026 — Itinerary',
      'Passwords to Rotate',
      'Q3 Product Roadmap'
    ])
    expect(trashed.map((note) => note.title).sort()).toEqual([
      'Duplicate — Sprint Retro notes',
      'SQL Cheatsheet (old)'
    ])
    for (const note of [...pinned, ...trashed]) {
      expect(note.createdAt).toBeLessThan(yesterday)
      expect(note.updatedAt).toBeLessThanOrEqual(Date.now())
    }
    for (const note of trashed) {
      expect(note.trashedAt).toBeLessThan(yesterday)
      expect(note.trashedAt).toBeGreaterThan(note.createdAt)
    }
  }, 90_000)

  it('opens the generated vault with the returned recovery phrase', async () => {
    expect(await openVaultWithRecovery(vaultPath, mnemonic)).not.toBeNull()
    expect(await listTags(getDb())).toHaveLength(12)
  }, 90_000)
})
