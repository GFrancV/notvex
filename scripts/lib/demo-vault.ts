import { existsSync, mkdirSync, readFileSync, rmSync } from 'fs'
import { dirname, resolve } from 'path'
import { parseArgs } from 'util'

import {
  addTagToNote,
  createNote,
  createTag,
  dbRun,
  trashNote,
  updateNote
} from '@main/vault/db/queries'
import { isValidNotvexFile } from '@main/vault/container'
import { closeVault, createVault, getDb, getMasterKey } from '@main/vault/engine'
import { KDF_LEVELS } from '@shared/kdf-levels'
import { PASSWORD_MIN_LENGTH } from '@shared/types'

import * as demo from '../fixtures/demo'
import * as minimal from '../fixtures/minimal'

export const DEFAULT_PASSWORD = 'NotvexDemo2026!'

const DAY_MS = 24 * 60 * 60 * 1000
// The cheapest of the app's levels: test vaults are opened over and over
const DEFAULT_MEMORY_MIB = 64

function kdfTier(memoryMiB: number): number | undefined {
  return KDF_LEVELS.find((level) => level.memoryMiB === memoryMiB)?.id
}

// Signal 0 only asks whether the pid exists. EPERM means it does, under another user.
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

function readLockPid(lockPath: string): number | undefined {
  try {
    const pid = (JSON.parse(readFileSync(lockPath, 'utf-8')) as { pid?: unknown } | null)?.pid
    // 0 and negative numbers address process groups, not one process
    return typeof pid === 'number' && Number.isInteger(pid) && pid > 0 ? pid : undefined
  } catch {
    return undefined
  }
}

function assertNotInUse(vaultPath: string): void {
  const lockPath = vaultPath + '.lock'
  if (!existsSync(lockPath)) return
  const pid = readLockPid(lockPath)
  if (pid === undefined) {
    throw new Error(
      `Couldn't replace the vault: its lock file can't be read. Delete ${lockPath} if the vault isn't open, then try again`
    )
  }
  if (isAlive(pid)) {
    throw new Error("Couldn't replace the vault: it is open in Notvex. Close it and try again")
  }
}

export async function generateFromArgs(
  args: string[],
  baseDir: string
): Promise<{ vaultPath: string; password: string; mnemonic: string; real: boolean }> {
  const { values } = parseArgs({
    // pnpm forwards the `--` of `pnpm vault:generate -- --flag`, which would end the options
    args: args[0] === '--' ? args.slice(1) : args,
    options: {
      preset: { type: 'string' },
      out: { type: 'string' },
      password: { type: 'string' },
      'kdf-level': { type: 'string' },
      real: { type: 'boolean' },
      force: { type: 'boolean' }
    }
  })
  // Every option is checked before --force deletes anything
  const preset = values.preset ?? 'demo'
  if (preset !== 'demo' && preset !== 'minimal') {
    throw new Error("Couldn't create the vault: unknown preset. Use --preset demo or minimal")
  }
  const tier = kdfTier(Number(values['kdf-level'] ?? DEFAULT_MEMORY_MIB))
  if (tier === undefined) {
    throw new Error(
      "Couldn't create the vault: unknown KDF level. Use --kdf-level 64, 128, 256 or 512"
    )
  }
  const password = values.password ?? DEFAULT_PASSWORD
  if (password.length < PASSWORD_MIN_LENGTH) {
    throw new Error(
      `Couldn't create the vault: use a --password of at least ${PASSWORD_MIN_LENGTH} characters`
    )
  }
  const vaultPath = resolve(baseDir, values.out ?? `.vaults/${preset}.nvx`)
  if (existsSync(vaultPath)) {
    if (!values.force) {
      throw new Error(
        `Couldn't create the vault: ${vaultPath} already exists. Use --force to replace it`
      )
    }
    assertNotInUse(vaultPath)
    // A mistyped --out must not cost an unrelated file
    if (!isValidNotvexFile(vaultPath)) {
      throw new Error(`Couldn't replace ${vaultPath}: it isn't a Notvex vault`)
    }
    rmSync(vaultPath)
  }
  mkdirSync(dirname(vaultPath), { recursive: true })
  const data = preset === 'minimal' ? minimal : demo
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
  try {
    await fillVault(data)
    const { packFailed } = await closeVault()
    if (packFailed) throw new Error("Couldn't write the notes into the vault")
  } catch (err) {
    // Closing releases the lock; a half-filled vault must not pass for a generated one
    await closeVault()
    rmSync(filePath, { force: true })
    rmSync(filePath + '.tmp', { force: true })
    throw err
  }
  return { mnemonic }
}

async function fillVault(data: NonNullable<VaultOptions['data']>): Promise<void> {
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
}
