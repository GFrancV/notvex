// @vitest-environment jsdom
import { createElement } from 'react'

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const ipc = vi.hoisted(() => ({ prefsSet: vi.fn(), toastError: vi.fn() }))

vi.mock('sonner', () => ({ toast: { error: ipc.toastError, dismiss: vi.fn() } }))
vi.mock('@/lib/ipc', () => ({
  notvex: { platform: 'win32', prefs: { set: ipc.prefsSet }, onWillLock: () => () => {} }
}))
vi.mock('@/components/sidebar', () => ({ Sidebar: () => null }))
vi.mock('@/components/command-palette', () => ({ CommandPalette: () => null }))
vi.mock('@/components/dialogs/RecoveryKeyUnconfirmedDialog', () => ({
  RecoveryKeyUnconfirmedDialog: () => null
}))
vi.mock('@/components/note-editor', () => ({ NoteEditor: () => null }))
vi.mock('@/components/note-list', () => ({ NoteList: () => null }))

const { Main } = await import('@/views/main')
const { usePrefsStore } = await import('@/store/prefs.store')
const { useVaultStore } = await import('@/store/vault.store')
const { TooltipProvider } = await import('@/components/ui/tooltip')

// jsdom has no layout: give the two panes and the divider a 1000px row, so a pane's
// percentage times ten is its width in px.
const GROUP_WIDTH = 1000

function box(el: HTMLElement): [x: number, width: number] {
  if (el.hasAttribute('data-separator')) return [500, 0]
  if (!el.hasAttribute('data-panel')) return [0, GROUP_WIDTH]

  const isFirst = el === el.parentElement?.querySelector('[data-panel]')
  return [isFirst ? 0 : 500, 500]
}

beforeAll(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe = vi.fn()
      unobserve = vi.fn()
      disconnect = vi.fn()
    }
  )
  Object.defineProperties(HTMLElement.prototype, {
    offsetWidth: {
      get(this: HTMLElement) {
        return box(this)[1]
      }
    },
    offsetHeight: { get: () => 500 },
    offsetLeft: {
      get(this: HTMLElement) {
        return box(this)[0]
      }
    }
  })
  HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
    const [x, width] = box(this)
    return {
      x,
      y: 0,
      left: x,
      top: 0,
      right: x + width,
      bottom: 500,
      width,
      height: 500
    } as DOMRect
  }
  // SidebarProvider's mobile detection needs matchMedia, which jsdom lacks.
  window.matchMedia ??= (() => ({
    matches: false,
    addEventListener: () => {},
    removeEventListener: () => {}
  })) as unknown as typeof window.matchMedia
})

beforeEach(() => {
  ipc.prefsSet.mockResolvedValue({ success: true, data: null })
  usePrefsStore.setState({ noteListWidth: 280, sidebarCollapsed: false })
  useVaultStore.setState({ status: 'unlocked', refreshAll: async () => {} })
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

async function renderMain(): Promise<HTMLElement> {
  await act(async () => {
    render(createElement(Main), { wrapper: TooltipProvider })
  })
  return screen.getByRole('separator', { name: 'Resize note list' })
}

const listWidth = (divider: HTMLElement): number =>
  Math.round(Number(divider.getAttribute('aria-valuenow')) * (GROUP_WIDTH / 100))

describe('note list width', () => {
  it('shows the list at the saved width', async () => {
    usePrefsStore.setState({ noteListWidth: 350 })

    const divider = await renderMain()

    expect(listWidth(divider)).toBe(350)
  })

  it('does not save the width when the view opens', async () => {
    await renderMain()

    expect(ipc.prefsSet).not.toHaveBeenCalled()
  })

  it('saves the new width after an arrow key', async () => {
    const divider = await renderMain()

    await act(async () => {
      fireEvent.keyDown(divider, { key: 'ArrowRight' })
    })

    // one key press moves the divider 5% of the row
    expect(ipc.prefsSet).toHaveBeenCalledExactlyOnceWith('noteListWidth', 330)
  })

  it('keeps the width between 220 and 400 px', async () => {
    const divider = await renderMain()

    await act(async () => {
      fireEvent.keyDown(divider, { key: 'Home' })
    })
    expect(ipc.prefsSet).toHaveBeenLastCalledWith('noteListWidth', 220)

    await act(async () => {
      fireEvent.keyDown(divider, { key: 'End' })
    })
    expect(ipc.prefsSet).toHaveBeenLastCalledWith('noteListWidth', 400)
  })

  it('returns to 280 px on double-click and saves it', async () => {
    usePrefsStore.setState({ noteListWidth: 350 })
    const divider = await renderMain()

    await act(async () => {
      // on the divider, which the layout stub places at x = 500
      fireEvent.doubleClick(divider, { clientX: 500, clientY: 1 })
    })

    expect(listWidth(divider)).toBe(280)
    expect(ipc.prefsSet).toHaveBeenCalledExactlyOnceWith('noteListWidth', 280)
  })

  it('restores the previous width and warns when saving fails', async () => {
    ipc.prefsSet.mockResolvedValue({ success: false, error: 'disk full' })
    usePrefsStore.setState({ noteListWidth: 350 })
    const divider = await renderMain()

    await act(async () => {
      fireEvent.keyDown(divider, { key: 'ArrowRight' })
    })

    expect(listWidth(divider)).toBe(350)
    expect(ipc.toastError).toHaveBeenCalledExactlyOnceWith("Couldn't save the note list width")
  })
})
