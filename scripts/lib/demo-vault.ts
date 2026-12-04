import { mkdirSync } from 'fs'
import { dirname, resolve } from 'path'
import { parseArgs } from 'util'

import { addTagToNote, createNote, createTag, dbRun, trashNote, updateNote } from '@main/db/queries'
import { closeVault, createVault, getDb, getMasterKey } from '@main/vault/vault'
import { KDF_LEVELS } from '@shared/kdf-levels'

import * as demo from '../fixtures/demo'
import * as minimal from '../fixtures/minimal'

export const DEFAULT_PASSWORD = 'NotvexDemo2026!'

const DAY_MS = 24 * 60 * 60 * 1000
// The cheapest of the app's levels: test vaults are opened over and over
const DEFAULT_MEMORY_MIB = 64

function kdfTier(memoryMiB: number): number | undefined {
  return KDF_LEVELS.find((level) => level.memoryMiB === memoryMiB)?.id
}

export async function generateFromArgs(
  args: string[],
  baseDir: string
): Promise<{ vaultPath: string; password: string; mnemonic: string; real: boolean }> {
  const { values } = parseArgs({
    args,
    options: {
      preset: { type: 'string' },
      out: { type: 'string' },
      password: { type: 'string' },
      'kdf-level': { type: 'string' },
      real: { type: 'boolean' }
    }
  })
  const preset = values.preset === 'minimal' ? 'minimal' : 'demo'
  const vaultPath = resolve(baseDir, values.out ?? `.vaults/${preset}.nvx`)
  const password = values.password ?? DEFAULT_PASSWORD
  mkdirSync(dirname(vaultPath), { recursive: true })
  const data = preset === 'minimal' ? minimal : demo
  const tier = kdfTier(Number(values['kdf-level'] ?? DEFAULT_MEMORY_MIB))
  const real = values.real ?? false
  const { mnemonic } = await generateVault(vaultPath, { data, password, tier, devBuild: !real })
  return { vaultPath, password, mnemonic, real }
}

interface VaultOptions {
  data?: { TAGS: demo.TagDef[]; NOTES: demo.NoteDef[] }
  password?: string
  tier?: number
  devBuild?: boolean
}

export async function generateVault(
  filePath: string,
  {
    data = demo,
    password = DEFAULT_PASSWORD,
    tier = kdfTier(DEFAULT_MEMORY_MIB),
    devBuild = true
  }: VaultOptions = {}
): Promise<{ mnemonic: string }> {
  const { mnemonic } = await createVault(filePath, password, devBuild, tier)
  const db = getDb()
  const masterKey = getMasterKey()
  const now = Date.now()
  const daysAgo = (days: number): number => now - days * DAY_MS

  const tagIds = new Map<string, string>()
  for (const tag of data.TAGS) {
    tagIds.set(tag.name, (await createTag(db, tag)).id)
  }

  for (const note of data.NOTES) {
    const { id } = await createNote(db, { title: note.title, content: note.content }, masterKey)
    for (const name of note.tags) {
      const tagId = tagIds.get(name)
      if (!tagId) throw new Error(`Unknown tag "${name}" in note "${note.title}"`)
      await addTagToNote(db, id, tagId)
    }

    if (note.pinned) await updateNote(db, id, { isPinned: true }, masterKey)
    if (note.trashed) await trashNote(db, id)

    // Last, since the queries above stamp the current time
    const trashedAt = note.trashed ? daysAgo(note.trashedDaysAgo ?? note.updatedDaysAgo) : null
    await dbRun(
      db,
      'UPDATE notes SET created_at = ?, updated_at = ?, trashed_at = ? WHERE id = ?',
      [daysAgo(note.createdDaysAgo), daysAgo(note.updatedDaysAgo), trashedAt, id]
    )
  }

  const { packFailed } = await closeVault()
  if (packFailed) throw new Error("Couldn't write the notes into the vault")
  return { mnemonic }
}
