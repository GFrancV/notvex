import type { NoteDef, TagDef } from './demo'

export const TAGS: TagDef[] = [
  { name: 'Work', color: '#3b82f6' },
  { name: 'Personal', color: '#6366f1' }
]

export const NOTES: NoteDef[] = [
  {
    title: 'Welcome',
    tags: ['Personal'],
    createdDaysAgo: 10,
    updatedDaysAgo: 1,
    pinned: true,
    content: '# Welcome\n\nA pinned note.\n'
  },
  {
    title: 'Meeting notes',
    tags: ['Work'],
    createdDaysAgo: 5,
    updatedDaysAgo: 5,
    content: '- [ ] Send the summary\n'
  },
  {
    title: 'Old draft',
    tags: ['Work'],
    createdDaysAgo: 30,
    updatedDaysAgo: 20,
    trashed: true,
    trashedDaysAgo: 3,
    content: 'A trashed note.\n'
  }
]
