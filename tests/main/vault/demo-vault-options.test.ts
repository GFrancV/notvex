import { mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { listNotes, listTags } from '@main/db/queries'
import { readContainer } from '@main/vault/container'
import {
  closeVault,
  getDb,
  getKdfLevelFromOpenVault,
  getMasterKey,
  openVault
} from '@main/vault/vault'

import { generateFromArgs } from '../../../scripts/lib/demo-vault'

const DEMO_PASSWORD = 'NotvexDemo2026!'

describe('vault generator options', () => {
  let baseDir: string

  beforeEach(() => {
    baseDir = mkdtempSync(join(tmpdir(), 'notvex-test-'))
  })

  afterEach(async () => {
    await closeVault()
    rmSync(baseDir, { recursive: true, force: true })
  })

  it('generates the minimal preset with 3 notes and 2 tags, one pinned and one trashed', async () => {
    const { vaultPath } = await generateFromArgs(['--preset', 'minimal'], baseDir)

    expect(vaultPath).toBe(join(baseDir, '.vaults', 'minimal.nvx'))
    await openVault(vaultPath, DEMO_PASSWORD)
    const live = await listNotes(getDb(), getMasterKey())
    const trashed = await listNotes(getDb(), getMasterKey(), { trashed: true })
    expect(live).toHaveLength(2)
    expect(live.filter((note) => note.isPinned)).toHaveLength(1)
    expect(trashed).toHaveLength(1)
    expect(await listTags(getDb())).toHaveLength(2)
  }, 90_000)

  it('writes the vault to the --out path with the --password given', async () => {
    const { vaultPath, password } = await generateFromArgs(
      ['--preset', 'minimal', '--out', 'custom/mine.nvx', '--password', 'another long password'],
      baseDir
    )

    expect(vaultPath).toBe(join(baseDir, 'custom', 'mine.nvx'))
    expect(password).toBe('another long password')
    expect(await openVault(vaultPath, 'another long password')).not.toBeNull()
  }, 90_000)

  it('derives the key at 64 MiB by default and at the --kdf-level given', async () => {
    const byDefault = await generateFromArgs(['--preset', 'minimal'], baseDir)
    await openVault(byDefault.vaultPath, DEMO_PASSWORD)
    expect(getKdfLevelFromOpenVault().memoryMiB).toBe(64)
    await closeVault()

    const chosen = await generateFromArgs(
      ['--preset', 'minimal', '--out', 'chosen.nvx', '--kdf-level', '128'],
      baseDir
    )
    await openVault(chosen.vaultPath, DEMO_PASSWORD)
    expect(getKdfLevelFromOpenVault().memoryMiB).toBe(128)
  }, 90_000)

  it('creates a vault without the dev mark with --real', async () => {
    const { vaultPath, real } = await generateFromArgs(['--preset', 'minimal', '--real'], baseDir)

    expect(real).toBe(true)
    expect(readContainer(readFileSync(vaultPath)).devBuild).toBe(false)
  }, 90_000)
})
