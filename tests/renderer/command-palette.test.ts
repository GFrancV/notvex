// @vitest-environment jsdom
import { createElement } from 'react'

import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import type { NoteListItem } from '@shared/types'

const note = (id: string, title: string, isTrashed = false): NoteListItem => ({
  id,
  title,
  isPinned: false,
  isTrashed,
  createdAt: 0,
  updatedAt: 0,
  trashedAt: null,
  tags: []
})

const duplicate = vi.hoisted(() => vi.fn(async (): Promise<void> => undefined))

const clipboardWrite = vi.hoisted(() => vi.fn(async () => ({ success: true, data: null })))
const ipc = vi.hoisted(() => ({
  notvex: {
    platform: 'win32',
    clipboard: { write: clipboardWrite },
    prefs: { set: vi.fn(async () => ({ success: true, data: null })) }
  }
}))
vi.mock('@/lib/ipc', () => ipc)
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))
// The duplicate flow itself is covered in duplicate-note.test.ts; here only the wiring matters.
vi.mock('@/hooks/use-duplicate-note', () => ({ useDuplicateNote: () => duplicate }))
vi.mock('@/lib/bug-report', () => ({
  openBugReport: vi.fn(async () => undefined),
  loadDebugInfo: vi.fn(async () => 'REPORT BODY'),
  openLogsFolder: vi.fn(async () => undefined)
}))
vi.mock('@/lib/reload-window', () => ({ requestReload: vi.fn(async () => undefined) }))

const { useCreateNote } = await import('@/hooks/use-create-note')
const { CommandPalette } = await import('@/components/command-palette')
const { toast } = await import('sonner')
const { usePrefsStore } = await import('@/store/prefs.store')
const { useUiStore } = await import('@/store/ui.store')
const { useVaultStore } = await import('@/store/vault.store')

const createNote = vi.fn((input?: { title: string }) =>
  Promise.resolve(note('n-new', input?.title ?? 'Untitled'))
)

beforeAll(() => {
  // cmdk measures and scrolls its list; jsdom implements neither.
  globalThis.ResizeObserver ??= class {
    observe = (): void => {}
    unobserve = (): void => {}
    disconnect = (): void => {}
  }
  Element.prototype.scrollIntoView ??= (): void => {}
})

beforeEach(() => {
  useVaultStore.setState({ createNote, activeNoteId: null, notes: [], noteTagsMap: {} })
  useUiStore.setState({ searchQuery: '', commandPaletteOpen: false })
})

afterEach(() => {
  cleanup()
  ipc.notvex.platform = 'win32'
  vi.clearAllMocks()
})

const NATO = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel', 'india']

function openPalette(notes: NoteListItem[]): void {
  useVaultStore.setState({ notes })
  useUiStore.setState({ commandPaletteOpen: true })
  render(createElement(CommandPalette))
}

function type(query: string): void {
  fireEvent.change(screen.getByRole('combobox'), { target: { value: query } })
}

function press(key: string): void {
  fireEvent.keyDown(screen.getByRole('combobox'), { key })
}

const option = (name: string): HTMLElement | null => screen.queryByRole('option', { name })

describe('command palette notes', () => {
  const notes = [...NATO.map((t) => note(`n-${t}`, t)), note('n-kilo', 'kilo', true)]

  it('lists only the 8 most recent non-trashed notes while the query is empty', () => {
    openPalette(notes)
    for (const t of NATO.slice(0, 8)) expect(option(t)).not.toBeNull()
    expect(option('india')).toBeNull()
    expect(option('kilo')).toBeNull()
  })

  it('finds a note beyond the 8 most recent', () => {
    openPalette(notes)
    type('india')
    expect(option('india')).not.toBeNull()
  })

  it('never shows trashed notes', () => {
    openPalette(notes)
    type('kilo')
    expect(option('kilo')).toBeNull()
  })

  it('starts with an empty query after reopening', () => {
    openPalette(notes)
    type('india')
    act(() => useUiStore.setState({ commandPaletteOpen: false }))
    act(() => useUiStore.setState({ commandPaletteOpen: true }))
    expect(screen.getByRole<HTMLInputElement>('combobox').value).toBe('')
    expect(option('india')).toBeNull()
  })

  it('keeps notes that share a title apart', () => {
    openPalette([1, 2, 3, 4, 5, 6].map((i) => note(`n-${i}`, 'Untitled')))
    type('Untitled')
    const options = screen.getAllByRole('option', { name: 'Untitled' })
    expect(new Set(options.map((el) => el.dataset.value)).size).toBe(6)
    expect(options.filter((el) => el.getAttribute('aria-selected') === 'true')).toHaveLength(1)
  })

  it('opens the highlighted note among duplicates on Enter', () => {
    openPalette([1, 2, 3, 4, 5, 6].map((i) => note(`n-${i}`, 'Untitled')))
    type('Untitled')
    for (let i = 0; i < 4; i++) press('ArrowDown')
    press('Enter')
    expect(useVaultStore.getState().activeNoteId).toBe('n-5')
  })

  it('keeps apart a title that already ends in a zero-width character', () => {
    // index 0 "q" + ZWNJ and index 4 "q" would both end up as "q" + ZWNJ + ZWSP
    const zwnj = String.fromCharCode(0x200c)
    openPalette([`q${zwnj}`, 'b', 'c', 'd', 'q'].map((t, i) => note(`n-${i}`, t)))
    type('q')
    const values = screen.getAllByRole('option').map((el) => el.dataset.value)
    expect(new Set(values).size).toBe(values.length)
    const selected = screen
      .getAllByRole('option')
      .filter((el) => el.getAttribute('aria-selected') === 'true')
    expect(selected).toHaveLength(1)
  })
})

describe('command palette shortcuts', () => {
  const newNoteKeys = (): string[] =>
    [
      ...screen.getByRole('option', { name: /^New note/ }).querySelectorAll('[data-slot="kbd"]')
    ].map((k) => k.textContent ?? '')

  it('shows Ctrl on Windows', () => {
    openPalette([])
    expect(newNoteKeys()).toEqual(['Ctrl', 'N'])
  })

  it('shows ⌘ on macOS, where Cmd is what works', () => {
    ipc.notvex.platform = 'darwin'
    openPalette([])
    expect(newNoteKeys()).toEqual(['⌘', 'N'])
  })
})

describe('useCreateNote', () => {
  it('uses the given title over the sidebar search query', async () => {
    useUiStore.setState({ searchQuery: 'sidebar text' })
    const { result } = renderHook(() => useCreateNote())
    await act(() => result.current('palette text'))
    expect(createNote).toHaveBeenCalledWith({ title: 'palette text', content: '' })
    expect(useVaultStore.getState().activeNoteId).toBe('n-new')
  })

  it('falls back to the sidebar search query without a title', async () => {
    useUiStore.setState({ searchQuery: '  sidebar text ' })
    const { result } = renderHook(() => useCreateNote())
    await act(() => result.current())
    expect(createNote).toHaveBeenCalledWith({ title: 'sidebar text', content: '' })
    expect(useUiStore.getState().searchQuery).toBe('')
  })

  it('creates an untitled note when there is no title and no query', async () => {
    const { result } = renderHook(() => useCreateNote())
    await act(() => result.current())
    expect(createNote).toHaveBeenCalledWith(undefined)
  })

  it('leaves the trash, where a new note has no place', async () => {
    useUiStore.setState({ showTrash: true })
    const { result } = renderHook(() => useCreateNote())
    await act(() => result.current())
    expect(useUiStore.getState().showTrash).toBe(false)
    expect(useVaultStore.getState().activeNoteId).toBe('n-new')
  })
})

describe('command palette create note from query', () => {
  const createOption = (q: string): HTMLElement | null => option(`Create note "${q}"`)

  it('is hidden while the query is empty', () => {
    openPalette([note('n-1', 'alpha')])
    expect(screen.queryByRole('option', { name: /^Create note/ })).toBeNull()
  })

  it('shows when nothing else matches, without the empty message', () => {
    openPalette([note('n-1', 'alpha')])
    type('qqq')
    expect(createOption('qqq')).not.toBeNull()
    expect(screen.queryByText('No results found.')).toBeNull()
  })

  it('comes after matching notes so Enter still opens the match', () => {
    openPalette([note('n-1', 'alpha')])
    type('alpha')
    const options = screen.getAllByRole('option')
    expect(options[0].textContent).toBe('alpha')
    expect(options[0].getAttribute('aria-selected')).toBe('true')
    expect(options.at(-1)).toBe(createOption('alpha'))
  })

  it('opens the matching note on Enter instead of creating one', () => {
    openPalette([note('n-1', 'alpha')])
    type('alpha')
    press('Enter')
    expect(useVaultStore.getState().activeNoteId).toBe('n-1')
    expect(createNote).not.toHaveBeenCalled()
    expect(useUiStore.getState().commandPaletteOpen).toBe(false)
  })

  it('is hidden for a whitespace-only query', () => {
    openPalette([note('n-1', 'alpha')])
    type('   ')
    expect(screen.queryByRole('option', { name: /^Create note/ })).toBeNull()
  })

  it('creates and opens a note titled with the trimmed query', async () => {
    openPalette([note('n-1', 'alpha')])
    type('  my idea ')
    await act(async () => fireEvent.click(createOption('my idea')!))
    expect(createNote).toHaveBeenCalledWith({ title: 'my idea', content: '' })
    expect(useVaultStore.getState().activeNoteId).toBe('n-new')
    expect(useUiStore.getState().commandPaletteOpen).toBe(false)
  })

  it.each([
    ['Create note "qqq"', 'qqq'],
    [/^New note/, 'new note']
  ])('toasts when creating from %s fails', async (name, query) => {
    createNote.mockRejectedValueOnce(new Error('db locked'))
    openPalette([])
    type(query)
    await act(async () => fireEvent.click(screen.getByRole('option', { name })))
    expect(toast.error).toHaveBeenCalledWith("Couldn't create the note")
  })
})

describe('command palette duplicate note', () => {
  const duplicateOption = (): HTMLElement | null => option('Duplicate note')

  it('is offered for the open note', () => {
    useVaultStore.setState({ activeNoteId: 'n-1' })
    openPalette([note('n-1', 'alpha')])
    expect(duplicateOption()).not.toBeNull()
  })

  it('is hidden with no open note', () => {
    openPalette([note('n-1', 'alpha')])
    expect(duplicateOption()).toBeNull()
  })

  it('is hidden when the open note is in the trash', () => {
    useVaultStore.setState({ activeNoteId: 'n-1' })
    openPalette([note('n-1', 'alpha', true)])
    expect(duplicateOption()).toBeNull()
  })

  it('duplicates the open note and closes the palette', () => {
    useVaultStore.setState({ activeNoteId: 'n-1' })
    openPalette([note('n-1', 'alpha')])
    fireEvent.click(duplicateOption()!)
    expect(duplicate).toHaveBeenCalledWith('n-1')
    expect(useUiStore.getState().commandPaletteOpen).toBe(false)
  })
})

describe('command palette note-editing commands', () => {
  const editOptions = (): HTMLElement[] => [
    ...screen.queryAllByRole('option', { name: /^Tag note with/ }),
    ...screen.queryAllByRole('option', { name: /^Remove tag from note/ }),
    ...screen.queryAllByRole('option', { name: /^Toggle reading view/ })
  ]

  it('are offered for the open note', () => {
    useVaultStore.setState({ activeNoteId: 'n-1', noteTagsMap: { 'n-1': ['t-1'] } })
    openPalette([note('n-1', 'alpha')])
    expect(editOptions()).toHaveLength(3)
  })

  it('are hidden when the open note is in the trash, which is read-only', () => {
    useVaultStore.setState({ activeNoteId: 'n-1', noteTagsMap: { 'n-1': ['t-1'] } })
    openPalette([note('n-1', 'alpha', true)])
    expect(editOptions()).toHaveLength(0)
  })
})

describe('command palette toggle sidebar', () => {
  it('lists "Toggle sidebar" with Ctrl Shift B', () => {
    openPalette([])

    const keys = [
      ...screen
        .getByRole('option', { name: /^Toggle sidebar/ })
        .querySelectorAll('[data-slot="kbd"]')
    ].map((k) => k.textContent ?? '')

    expect(keys).toEqual(['Ctrl', 'Shift', 'B'])
  })

  it('collapses the sidebar and closes the palette when picked', async () => {
    usePrefsStore.setState({ sidebarCollapsed: false })
    openPalette([])

    await act(async () => fireEvent.click(screen.getByRole('option', { name: /^Toggle sidebar/ })))

    expect(usePrefsStore.getState().sidebarCollapsed).toBe(true)
    expect(useUiStore.getState().commandPaletteOpen).toBe(false)
  })
})

describe('command palette reload', () => {
  // requestReload() decides whether to confirm first; the palette only closes and hands over.
  it('closes and requests a reload', async () => {
    const { requestReload } = await import('@/lib/reload-window')
    openPalette([])
    await act(async () => fireEvent.click(screen.getByRole('option', { name: /^Reload window/ })))
    expect(requestReload).toHaveBeenCalledOnce()
    expect(useUiStore.getState().commandPaletteOpen).toBe(false)
  })
})

describe('command palette help', () => {
  const pick = async (name: RegExp): Promise<void> => {
    openPalette([])
    await act(async () => fireEvent.click(screen.getByRole('option', { name })))
  }

  it('opens a prefilled bug report and closes', async () => {
    const { openBugReport } = await import('@/lib/bug-report')
    await pick(/^Report a bug \(opens in your browser\)$/)
    expect(openBugReport).toHaveBeenCalledOnce()
    expect(useUiStore.getState().commandPaletteOpen).toBe(false)
  })

  it('copies the debug info', async () => {
    Object.assign(navigator, { clipboard: { writeText: vi.fn(async () => undefined) } })
    await pick(/^Copy debug info/)
    expect(clipboardWrite).toHaveBeenCalledWith('REPORT BODY', {
      secret: false,
      fromUnlockedView: false
    })
  })

  it('opens the logs folder', async () => {
    const { openLogsFolder } = await import('@/lib/bug-report')
    await pick(/^Open logs folder/)
    expect(openLogsFolder).toHaveBeenCalledOnce()
  })
})

describe('command palette synonyms', () => {
  it.each([
    ['create note', /^New note/],
    ['add note', /^New note/],
    ['preview', /^Toggle reading view/],
    ['bin', /^Show trash/],
    ['logout', /^Lock vault/],
    ['refresh', /^Reload window/],
    ['assign tag', /^Tag note with/],
    ['untag', /^Remove tag from note/],
    ['clone', /^Duplicate note/],
    ['issue', /^Report a bug/],
    ['feedback', /^Report a bug/],
    ['diagnostics', /^Copy debug info/],
    ['logs', /^Open logs folder/]
  ])('"%s" finds %s', (query, command) => {
    useVaultStore.setState({ activeNoteId: 'n-1', noteTagsMap: { 'n-1': ['t-1'] } })
    openPalette([note('n-1', 'zzz')])
    type(query)
    expect(screen.queryByRole('option', { name: command })).not.toBeNull()
  })
})

describe('command palette accessibility', () => {
  const title = 'Command palette'
  const description = 'Search notes, run commands or create a note from your search.'

  it('announces the palette as a dialog named "Command palette" with its description', () => {
    openPalette([])
    expect(screen.getByRole('dialog', { name: title, description })).toBeTruthy()
  })

  it('leaves neither title nor description in the document while closed', () => {
    render(createElement(CommandPalette))
    expect(screen.queryByText(title)).toBeNull()
    expect(screen.queryByText(description)).toBeNull()

    act(() => useUiStore.setState({ commandPaletteOpen: true }))
    expect(screen.queryByText(title)).not.toBeNull()
    act(() => useUiStore.setState({ commandPaletteOpen: false }))
    expect(screen.queryByText(title)).toBeNull()
    expect(screen.queryByText(description)).toBeNull()
  })
})
