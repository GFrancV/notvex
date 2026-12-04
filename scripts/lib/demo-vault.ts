import { addTagToNote, createNote, createTag, dbRun, trashNote, updateNote } from '@main/db/queries'
import { closeVault, createVault, getDb, getMasterKey } from '@main/vault/vault'

import { NOTES, TAGS } from '../fixtures/demo'

export const DEFAULT_PASSWORD = 'NotvexDemo2026!'

const DAY_MS = 24 * 60 * 60 * 1000

export async function generateVault(filePath: string): Promise<{ mnemonic: string }> {
  const { mnemonic } = await createVault(filePath, DEFAULT_PASSWORD, true)
  const db = getDb()
  const masterKey = getMasterKey()
  const now = Date.now()
  const daysAgo = (days: number): number => now - days * DAY_MS

  const tagIds = new Map<string, string>()
  for (const tag of TAGS) {
    tagIds.set(tag.name, (await createTag(db, tag)).id)
  }

  for (const note of NOTES) {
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
