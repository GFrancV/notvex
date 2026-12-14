import { TAG_NAME_MAX } from '@shared/types'
import type { CreateTagInput, TagPatch } from '../vault/db/queries'
import {
  addTagToNote,
  createTag,
  createTagAndAssign,
  deleteTag,
  getAllNoteTags,
  getNoteCountPerTag,
  getNoteTags,
  listTags,
  removeTagFromNote,
  updateTag
} from '../vault/db/queries'
import { handle, ok, requireVault } from '../ipc/core'
import { getDb, withVaultLock } from '../vault/engine'

// The renderer's maxLength and color picker only limit what the UI offers, so any caller of
// window.notvex.tags.* reaches here unchecked. Validated on write only: tags stored before these
// checks stay readable.
function validTagName(name: unknown): string {
  const trimmed = typeof name === 'string' ? name.trim() : ''
  if (trimmed.length === 0) throw new Error('Tag name cannot be empty')
  if (trimmed.length > TAG_NAME_MAX) {
    throw new Error(`Tag name must be at most ${TAG_NAME_MAX} characters`)
  }
  return trimmed
}

// The renderer builds a translucent background by appending a hex alpha, so only #rrggbb works.
function validTagColor(color: unknown): string {
  if (typeof color !== 'string' || !/^#[0-9a-f]{6}$/i.test(color)) {
    throw new Error('Tag color must be a #rrggbb hex value')
  }
  return color.toLowerCase()
}

export function registerTagsHandlers({ touchActivity }: { touchActivity: () => void }): void {
  handle('tags:create', async (_e, input: CreateTagInput) => {
    requireVault()
    const name = validTagName(input?.name)
    const color = validTagColor(input?.color)
    touchActivity()
    return ok(await withVaultLock(() => createTag(getDb(), { ...input, name, color })))
  })

  handle(
    'tags:create-and-assign',
    async (_e, input: { noteId: string; name: string; color: string }) => {
      requireVault()
      const name = validTagName(input?.name)
      const color = validTagColor(input?.color)
      touchActivity()
      return ok(await withVaultLock(() => createTagAndAssign(getDb(), { ...input, name, color })))
    }
  )

  handle('tags:list', async () => {
    requireVault()
    touchActivity()
    return ok(await withVaultLock(() => listTags(getDb())))
  })

  handle('tags:update', async (_e, id: string, patch: TagPatch) => {
    requireVault()
    const checked = {
      ...patch,
      ...(patch?.name !== undefined && { name: validTagName(patch.name) }),
      ...(patch?.color !== undefined && { color: validTagColor(patch.color) })
    }
    touchActivity()
    await withVaultLock(() => updateTag(getDb(), id, checked))
    return ok(null)
  })

  handle('tags:delete', async (_e, id: string) => {
    requireVault()
    touchActivity()
    await withVaultLock(() => deleteTag(getDb(), id))
    return ok(null)
  })

  // ── Note-tags ─────────────────────────────────────────────────────────────

  handle('note-tags:add', async (_e, noteId: string, tagId: string) => {
    requireVault()
    touchActivity()
    await withVaultLock(() => addTagToNote(getDb(), noteId, tagId))
    return ok(null)
  })

  handle('note-tags:remove', async (_e, noteId: string, tagId: string) => {
    requireVault()
    touchActivity()
    await withVaultLock(() => removeTagFromNote(getDb(), noteId, tagId))
    return ok(null)
  })

  handle('note-tags:list', async (_e, noteId: string) => {
    requireVault()
    touchActivity()
    return ok(await withVaultLock(() => getNoteTags(getDb(), noteId)))
  })

  handle('note-tags:counts', async () => {
    requireVault()
    touchActivity()
    return ok(await withVaultLock(() => getNoteCountPerTag(getDb())))
  })

  handle('note-tags:all', async () => {
    requireVault()
    touchActivity()
    return ok(await withVaultLock(() => getAllNoteTags(getDb())))
  })
}
