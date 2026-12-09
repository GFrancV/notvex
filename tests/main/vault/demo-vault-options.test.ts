import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createTag, listNotes, listTags } from '@main/vault/db/queries'
import { readContainer } from '@main/vault/container'
import {
  closeVault,
  getDb,
  getKdfLevelFromOpenVault,
  getMasterKey,
  openVault
} from '@main/vault/engine'

import { generateFromArgs } from '../../../scripts/lib/demo-vault'

const DEMO_PASSWORD = 'NotvexDemo2026!'

vi.mock('@main/vault/db/queries', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@main/vault/db/queries')>()
  return { ...actual, createTag: vi.fn(actual.createTag) }
})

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

  it('refuses an existing target without --force and leaves it untouched', async () => {
    const target = join(baseDir, 'taken.nvx')
    writeFileSync(target, 'something else')

    await expect(
      generateFromArgs(['--preset', 'minimal', '--out', 'taken.nvx'], baseDir)
    ).rejects.toThrow('--force')
    expect(readFileSync(target, 'utf-8')).toBe('something else')
    expect(existsSync(target + '.lock')).toBe(false)
  }, 90_000)

  it('replaces an existing target with --force', async () => {
    const args = ['--preset', 'minimal', '--out', 'taken.nvx']
    await generateFromArgs(args, baseDir)

    const { vaultPath } = await generateFromArgs(
      [...args, '--password', 'the replacement password', '--force'],
      baseDir
    )

    expect(await openVault(vaultPath, 'the replacement password')).not.toBeNull()
  }, 90_000)

  it('refuses --force when a live process holds the vault lock and leaves it untouched', async () => {
    const target = join(baseDir, 'taken.nvx')
    writeFileSync(target, 'something else')
    writeFileSync(target + '.lock', JSON.stringify({ pid: process.pid }))

    await expect(
      generateFromArgs(['--preset', 'minimal', '--out', 'taken.nvx', '--force'], baseDir)
    ).rejects.toThrow('open in Notvex')
    expect(readFileSync(target, 'utf-8')).toBe('something else')
    expect(existsSync(target + '.lock')).toBe(true)
  }, 90_000)

  it("refuses --force when the vault lock can't be read and leaves it untouched", async () => {
    const target = join(baseDir, 'taken.nvx')
    writeFileSync(target, 'something else')

    for (const lock of ['not json', 'null', '{}', '{"pid":"12"}', '{"pid":0}', '{"pid":-1}']) {
      writeFileSync(target + '.lock', lock)

      await expect(
        generateFromArgs(['--preset', 'minimal', '--out', 'taken.nvx', '--force'], baseDir),
        lock
      ).rejects.toThrow(`Delete ${target}.lock`)
      expect(readFileSync(target, 'utf-8')).toBe('something else')
      expect(readFileSync(target + '.lock', 'utf-8')).toBe(lock)
    }
  }, 90_000)

  it('rejects an invalid option before touching anything, saying what to fix', async () => {
    const target = join(baseDir, 'taken.nvx')
    writeFileSync(target, 'something else')

    const invalid = [
      { option: ['--preset', 'full'], fix: 'Use --preset demo or minimal' },
      { option: ['--kdf-level', '100'], fix: 'Use --kdf-level 64, 128, 256 or 512' },
      { option: ['--password', 'short'], fix: 'at least 12 characters' },
      { option: ['--colour', 'red'], fix: '--colour' }
    ]
    for (const { option, fix } of invalid) {
      await expect(
        generateFromArgs(['--out', 'taken.nvx', '--force', ...option], baseDir),
        option.join(' ')
      ).rejects.toThrow(fix)
      expect(readFileSync(target, 'utf-8')).toBe('something else')
      expect(existsSync(target + '.lock')).toBe(false)
    }
  }, 90_000)

  it('leaves no vault or lock behind when filling the vault fails halfway', async () => {
    vi.mocked(createTag).mockRejectedValueOnce(new Error('disk full'))

    await expect(generateFromArgs(['--preset', 'minimal'], baseDir)).rejects.toThrow('disk full')
    expect(readdirSync(join(baseDir, '.vaults'))).toEqual([])
  }, 90_000)

  it("refuses --force on a target that isn't a Notvex vault and leaves it untouched", async () => {
    writeFileSync(join(baseDir, 'notes.txt'), 'something else')
    mkdirSync(join(baseDir, 'folder'))

    for (const out of ['notes.txt', 'folder']) {
      await expect(
        generateFromArgs(['--preset', 'minimal', '--out', out, '--force'], baseDir),
        out
      ).rejects.toThrow("isn't a Notvex vault")
    }
    expect(readFileSync(join(baseDir, 'notes.txt'), 'utf-8')).toBe('something else')
    expect(existsSync(join(baseDir, 'folder'))).toBe(true)
  }, 90_000)

  it('accepts the options after a leading --', async () => {
    const { vaultPath } = await generateFromArgs(['--', '--preset', 'minimal'], baseDir)

    expect(vaultPath).toBe(join(baseDir, '.vaults', 'minimal.nvx'))
  }, 90_000)
})
