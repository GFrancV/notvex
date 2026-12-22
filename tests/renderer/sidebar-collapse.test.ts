// @vitest-environment jsdom
import { createElement } from 'react'

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const ipc = vi.hoisted(() => ({
  prefsGet: vi.fn(),
  prefsSet: vi.fn(),
  toastError: vi.fn()
}))

vi.mock('sonner', () => ({ toast: { error: ipc.toastError, dismiss: vi.fn() } }))
vi.mock('@/lib/ipc', () => ({
  notvex: {
    platform: 'win32',
    app: { isDev: async () => ({ success: true, data: false }) },
    prefs: { get: ipc.prefsGet, set: ipc.prefsSet },
    updater: { getCurrentVersion: async () => ({ success: true, data: '1.0.0' }) },
    vault: { close: vi.fn() },
    onWillLock: () => () => {}
  }
}))
vi.mock('@/components/command-palette', () => ({ CommandPalette: () => null }))
vi.mock('@/components/dialogs/RecoveryKeyUnconfirmedDialog', () => ({
  RecoveryKeyUnconfirmedDialog: () => null
}))
vi.mock('@/components/note-editor', () => ({ NoteEditor: () => null }))
vi.mock('@/components/note-list', () => ({ NoteList: () => null }))

const { Main } = await import('@/views/main')
const { usePrefsStore } = await import('@/store/prefs.store')
const { useUiStore } = await import('@/store/ui.store')
const { useVaultStore } = await import('@/store/vault.store')
const { TooltipProvider } = await import('@/components/ui/tooltip')

// Radix positions tooltips with ResizeObserver, which jsdom doesn't implement.
vi.stubGlobal(
  'ResizeObserver',
  class {
    observe = vi.fn()
    unobserve = vi.fn()
    disconnect = vi.fn()
  }
)

beforeAll(() => {
  // SidebarProvider's mobile detection needs matchMedia, which jsdom lacks.
  window.matchMedia ??= ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false
  })) as typeof window.matchMedia
})

beforeEach(() => {
  ipc.prefsSet.mockResolvedValue({ success: true, data: null })
  usePrefsStore.setState({ sidebarCollapsed: false, recentVaults: [], privacyMode: false })
  useVaultStore.setState({
    status: 'unlocked',
    notes: [],
    tags: [],
    tagCounts: {},
    refreshAll: async () => {},
    loadTags: async () => undefined,
    loadTagCounts: async () => undefined
  })
  useUiStore.setState({ activeTags: [], showTrash: false, showPinned: false, searchQuery: '' })
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  vi.restoreAllMocks()
})

const sidebarState = (): string | undefined =>
  document.querySelector<HTMLElement>('[data-slot="sidebar"]')?.dataset.state

async function renderMain(): Promise<void> {
  await act(async () => {
    render(createElement(Main), { wrapper: TooltipProvider })
  })
}

async function press(key: string, target: Element | Window = window): Promise<void> {
  await act(async () => {
    fireEvent.keyDown(target, { key, ctrlKey: true, shiftKey: key === 'B' })
  })
}

describe('sidebar collapse pref', () => {
  it('loads sidebarCollapsed from the saved prefs', async () => {
    ipc.prefsGet.mockResolvedValue({
      success: true,
      data: { sidebarCollapsed: true, recentVaults: [] }
    })

    await usePrefsStore.getState().load()

    expect(usePrefsStore.getState().sidebarCollapsed).toBe(true)
  })

  it('opens collapsed when the pref says so, also after the vault is locked and unlocked', async () => {
    usePrefsStore.setState({ sidebarCollapsed: true })
    await renderMain()
    expect(sidebarState()).toBe('collapsed')

    cleanup()
    await renderMain()

    expect(sidebarState()).toBe('collapsed')
  })

  it('Ctrl+Shift+B collapses and expands the sidebar, also with the editor focused', async () => {
    await renderMain()
    const field = document.body.appendChild(document.createElement('input'))
    field.focus()

    await press('B')
    expect(sidebarState()).toBe('collapsed')
    expect(ipc.prefsSet).toHaveBeenLastCalledWith('sidebarCollapsed', true)

    await press('B', field)
    expect(sidebarState()).toBe('expanded')
    expect(ipc.prefsSet).toHaveBeenLastCalledWith('sidebarCollapsed', false)
  })

  it('Ctrl+B alone does not toggle the sidebar', async () => {
    await renderMain()

    await press('b')

    expect(sidebarState()).toBe('expanded')
    expect(ipc.prefsSet).not.toHaveBeenCalled()
  })

  it('a failed save reverts the state and shows "Couldn\'t save the sidebar state"', async () => {
    ipc.prefsSet.mockResolvedValue({ success: false, error: 'disk full' })
    await renderMain()

    await press('B')

    expect(sidebarState()).toBe('expanded')
    expect(ipc.toastError).toHaveBeenCalledWith("Couldn't save the sidebar state")
  })
})

describe('sidebar rail', () => {
  const tag = { id: 't1', name: 'secret tag', color: '#888888', createdAt: 0 }
  const createNote = vi.fn(async () => ({ id: 'n-new' }))

  beforeEach(() => {
    usePrefsStore.setState({ sidebarCollapsed: true })
    useVaultStore.setState({
      tags: [tag],
      tagCounts: { t1: 2 },
      noteCounts: { live: 3, pinned: 1, trashed: 1 },
      createNote: createNote as never
    })
  })

  it('shows search, new note, All notes, Pinned, Trash and one dot per tag, with no counts, no "New tag" and no tag names', async () => {
    await renderMain()

    for (const name of [
      'Search',
      'New note',
      'All notes',
      'Pinned',
      'Trash',
      'Filter by secret tag',
      'Vault menu'
    ]) {
      expect(screen.getByRole('button', { name })).toBeTruthy()
    }
    for (const label of ['All notes', 'Pinned', 'Trash']) {
      expect(screen.queryByText(label), label).toBeNull()
    }
    expect(screen.queryByText('3')).toBeNull()
    expect(screen.queryByText('2')).toBeNull()
    expect(screen.queryByText('secret tag')).toBeNull()
    expect(screen.queryByRole('button', { name: 'New tag' })).toBeNull()
  })

  it.each([
    ['All notes', 'All notes'],
    ['Pinned', 'Pinned'],
    ['Trash', 'Trash'],
    ['Filter by secret tag', 'secret tag']
  ])('shows the name of "%s" in a tooltip', async (button, text) => {
    await renderMain()

    fireEvent.focus(screen.getByRole('button', { name: button }))

    expect((await screen.findByRole('tooltip')).textContent).toBe(text)
  })

  it('masks the tag name in its tooltip in privacy mode', async () => {
    usePrefsStore.setState({ privacyMode: true })
    await renderMain()

    fireEvent.focus(screen.getByRole('button', { name: 'Filter by hidden tag' }))

    const tooltip = await screen.findByRole('tooltip')
    expect(tooltip.textContent).not.toContain('secret tag')
  })

  it('the search icon expands the sidebar and focuses the search field', async () => {
    await renderMain()

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Search' }))
    })

    expect(sidebarState()).toBe('expanded')
    expect(document.activeElement).toBe(screen.getByPlaceholderText('Search…'))
  })

  it('Ctrl+Shift+F expands a collapsed sidebar and focuses the search field', async () => {
    await renderMain()

    await act(async () => {
      fireEvent.keyDown(window, { key: 'F', ctrlKey: true, shiftKey: true })
    })

    expect(sidebarState()).toBe('expanded')
    expect(document.activeElement).toBe(screen.getByPlaceholderText('Search…'))
  })

  it('clicking a tag dot filters by it and Ctrl-click adds another', async () => {
    useVaultStore.setState({
      tags: [tag, { id: 't2', name: 'other', color: '#111111', createdAt: 0 }]
    })
    await renderMain()

    fireEvent.click(screen.getByRole('button', { name: 'Filter by secret tag' }))
    expect(useUiStore.getState().activeTags).toEqual(['t1'])

    fireEvent.click(screen.getByRole('button', { name: 'Filter by other' }), { ctrlKey: true })
    expect(useUiStore.getState().activeTags).toEqual(['t1', 't2'])
  })

  it('the new note icon creates a note, and is hidden in Pinned and Trash', async () => {
    await renderMain()

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'New note' }))
    })
    expect(createNote).toHaveBeenCalledOnce()

    cleanup()
    useUiStore.setState({ showTrash: true })
    await renderMain()
    expect(screen.queryByRole('button', { name: 'New note' })).toBeNull()

    cleanup()
    useUiStore.setState({ showTrash: false, showPinned: true })
    await renderMain()
    expect(screen.queryByRole('button', { name: 'New note' })).toBeNull()
  })

  it('shows the vault name in a tooltip on the vault icon', async () => {
    useVaultStore.setState({ currentVaultPath: 'C:/vaults/work.nvx' })
    await renderMain()

    fireEvent.focus(screen.getByRole('button', { name: 'Vault menu' }))

    expect((await screen.findByRole('tooltip')).textContent).toBe('vaults • work.nvx')
  })

  it('the vault icon opens the vault menu', async () => {
    // jsdom reads a Radix menu's own auto-focus as a focus outside it and closes it at once.
    vi.spyOn(HTMLElement.prototype, 'focus').mockImplementation(() => {})
    await renderMain()

    fireEvent.keyDown(screen.getByRole('button', { name: 'Vault menu' }), { key: 'Enter' })

    expect(await screen.findByRole('menu')).toBeTruthy()
  })
})
