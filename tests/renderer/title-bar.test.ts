// @vitest-environment jsdom
import { createElement } from 'react'

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const ipc = vi.hoisted(() => ({
  isDev: vi.fn(),
  prefsSet: vi.fn(),
  platform: 'win32'
}))

vi.mock('@/lib/ipc', () => ({
  notvex: {
    get platform() {
      return ipc.platform
    },
    app: { isDev: ipc.isDev },
    prefs: { get: vi.fn(), set: ipc.prefsSet }
  }
}))

// The dialog itself is covered by settings-dialog.test.ts; here only the wiring matters.
vi.mock('@/components/settings-dialog', () => ({
  SettingsDialog: ({ open, initialTab }: { open: boolean; initialTab?: string }) =>
    open ? createElement('h2', null, `Settings: ${initialTab ?? 'security'}`) : null
}))

const { TitleBar } = await import('@/components/TitleBar')
const { TooltipProvider } = await import('@/components/ui/tooltip')
const { usePrefsStore } = await import('@/store/prefs.store')

// Radix positions tooltips with ResizeObserver, which jsdom doesn't implement.
vi.stubGlobal(
  'ResizeObserver',
  class {
    observe = vi.fn()
    unobserve = vi.fn()
    disconnect = vi.fn()
  }
)

beforeEach(() => {
  ipc.platform = 'win32'
  ipc.prefsSet.mockResolvedValue({ success: true, data: null })
  usePrefsStore.setState({ sidebarCollapsed: false })
  // jsdom reads a Radix menu's own auto-focus as a focus outside it and closes it at once.
  vi.spyOn(HTMLElement.prototype, 'focus').mockImplementation(() => {})
  ipc.isDev.mockResolvedValue({ success: true, data: false })
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  vi.restoreAllMocks()
})

async function renderTitleBar(showActions = true): Promise<HTMLElement> {
  let container!: HTMLElement
  await act(async () => {
    container = render(createElement(TitleBar, { showActions }), {
      wrapper: TooltipProvider
    }).container
  })
  return container
}

describe('TitleBar', () => {
  it('shows the app name and the logo', async () => {
    const container = await renderTitleBar()

    expect(screen.getByText('Notvex')).toBeTruthy()
    expect(container.querySelector('svg')).toBeTruthy()
  })

  it('shows the Dev badge only in a dev build', async () => {
    await renderTitleBar()
    expect(screen.queryByText('Dev')).toBeNull()

    cleanup()
    ipc.isDev.mockResolvedValue({ success: true, data: true })
    await renderTitleBar()

    expect(screen.getByText('Dev')).toBeTruthy()
  })

  it('has Privacy mode, Help and Settings buttons', async () => {
    await renderTitleBar()

    expect(screen.getByRole('button', { name: 'Privacy mode' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Help' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Settings' })).toBeTruthy()
  })

  it('opens Settings on the security tab from the gear button', async () => {
    await renderTitleBar()

    fireEvent.click(screen.getByRole('button', { name: 'Settings' }))

    expect(await screen.findByRole('heading', { name: 'Settings: security' })).toBeTruthy()
  })

  it('opens Settings on About from the Help menu', async () => {
    await renderTitleBar()

    fireEvent.keyDown(screen.getByRole('button', { name: 'Help' }), { key: 'Enter' })
    fireEvent.click(await screen.findByRole('menuitem', { name: 'About Notvex' }))

    expect(await screen.findByRole('heading', { name: 'Settings: about' })).toBeTruthy()
  })

  it('keeps every button outside the drag region', async () => {
    await renderTitleBar()

    const buttons = screen.getAllByRole('button')
    expect(buttons).toHaveLength(4)
    for (const button of buttons) expect(button.classList).toContain('titlebar-no-drag')
  })

  it('on macOS leaves room on the left for the traffic lights and none on the right', async () => {
    ipc.platform = 'darwin'
    await renderTitleBar()

    const bar = screen.getByRole('banner')
    expect(bar.classList).toContain('pl-19')
    expect(bar.classList).not.toContain('pr-36')
  })

  it('on Windows and Linux leaves room on the right for the window controls and none on the left', async () => {
    await renderTitleBar()

    const bar = screen.getByRole('banner')
    expect(bar.classList).toContain('pr-36')
    // Puts the 28 px toggle's centre 24 px from the window's edge, over the centre of the rail icons.
    expect(bar.classList).toContain('pl-2.5')
    expect(bar.classList).not.toContain('pl-19')
  })

  it('shows no actions outside the main view', async () => {
    ipc.isDev.mockResolvedValue({ success: true, data: true })
    await renderTitleBar(false)

    expect(screen.getByText('Notvex')).toBeTruthy()
    expect(screen.getByText('Dev')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Toggle sidebar' })).toBeNull()
    expect(screen.queryAllByRole('button')).toHaveLength(0)
  })

  it('has a "Toggle sidebar" button with its shortcut in the tooltip, before the app name', async () => {
    await renderTitleBar()
    const button = screen.getByRole('button', { name: 'Toggle sidebar' })

    fireEvent.focus(button)

    expect((await screen.findByRole('tooltip')).textContent).toBe('Toggle sidebar Ctrl Shift B')
    expect(
      button.compareDocumentPosition(screen.getByText('Notvex')) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
  })

  it('collapses an expanded sidebar and expands a collapsed one from the button', async () => {
    await renderTitleBar()
    const button = screen.getByRole('button', { name: 'Toggle sidebar' })

    fireEvent.click(button)
    expect(usePrefsStore.getState().sidebarCollapsed).toBe(true)
    expect(ipc.prefsSet).toHaveBeenLastCalledWith('sidebarCollapsed', true)

    fireEvent.click(button)
    expect(usePrefsStore.getState().sidebarCollapsed).toBe(false)
    expect(ipc.prefsSet).toHaveBeenLastCalledWith('sidebarCollapsed', false)
  })
})
