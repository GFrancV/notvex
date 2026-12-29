// @vitest-environment jsdom
import { createElement } from 'react'

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const MNEMONIC = Array.from({ length: 24 }, (_, i) => `word${i}`).join(' ')

const ipc = vi.hoisted(() => ({
  recoveryUnconfirmed: vi.fn(),
  recoveryNeedsReissue: vi.fn(),
  getHasKeyFile: vi.fn(),
  selectKeyFile: vi.fn(),
  regenerateRecoveryKey: vi.fn(),
  confirmRecoverySaved: vi.fn()
}))

const openExternal = vi.hoisted(() => vi.fn())

vi.mock('@/lib/ipc', () => ({ notvex: { vault: ipc, shell: { openExternal } } }))

const { RecoveryKeyUnconfirmedDialog } =
  await import('@/components/dialogs/RecoveryKeyUnconfirmedDialog')
const { useUiStore } = await import('@/store/ui.store')

const TITLE = /recovery key was never confirmed/i

async function renderDialog(): Promise<void> {
  await act(async () => {
    render(createElement(RecoveryKeyUnconfirmedDialog))
  })
}

async function click(name: string | RegExp): Promise<void> {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name }))
  })
}

async function generate(password = 'my password 123'): Promise<void> {
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: password } })
  await click('Generate new recovery key')
}

beforeEach(() => {
  ipc.recoveryUnconfirmed.mockResolvedValue({ success: true, data: true })
  ipc.recoveryNeedsReissue.mockResolvedValue({ success: true, data: false })
  ipc.getHasKeyFile.mockResolvedValue({ success: true, data: false })
  ipc.regenerateRecoveryKey.mockResolvedValue({ success: true, data: { mnemonic: MNEMONIC } })
  ipc.confirmRecoverySaved.mockResolvedValue({ success: true, data: null })
})

afterEach(() => {
  cleanup()
  useUiStore.setState({ settingsLocked: false })
  vi.clearAllMocks()
})

describe('RecoveryKeyUnconfirmedDialog', () => {
  it('stays hidden when the vault has no unconfirmed key', async () => {
    ipc.recoveryUnconfirmed.mockResolvedValue({ success: true, data: false })
    await renderDialog()

    expect(screen.queryByText(TITLE)).toBeNull()
  })

  it('warns after unlock when the last key was never confirmed', async () => {
    await renderDialog()

    expect(screen.getByText(TITLE)).toBeTruthy()
    expect(
      screen.getByRole('dialog', { description: /closed before you confirmed you'd saved it/ })
    ).toBeTruthy()
  })

  it('generates a new key, shows it, and confirms it once saved', async () => {
    await renderDialog()

    await generate()

    expect(ipc.regenerateRecoveryKey).toHaveBeenCalledExactlyOnceWith('my password 123', undefined)
    expect(screen.getByText('word23')).toBeTruthy()
    expect(ipc.confirmRecoverySaved).not.toHaveBeenCalled()

    fireEvent.click(screen.getByLabelText('Recovery key saved somewhere safe'))
    await click('Done')

    expect(ipc.confirmRecoverySaved).toHaveBeenCalledOnce()
    expect(screen.queryByText('word23')).toBeNull()
    expect(useUiStore.getState().settingsLocked).toBe(false)
  })

  it('titles the words step "Save your new recovery key" and drops the "never confirmed" explanation', async () => {
    await renderDialog()

    await generate()

    expect(screen.getByRole('dialog', { name: 'Save your new recovery key' })).toBeTruthy()
    expect(screen.queryByText(TITLE)).toBeNull()
    expect(screen.queryByText(/closed before you confirmed/)).toBeNull()
  })

  it('shows the words step from the top, even if the form was scrolled down', async () => {
    await renderDialog()
    const dialog = screen.getByRole('dialog')
    dialog.scrollTop = 33

    await generate()

    expect(dialog.scrollTop).toBe(0)
  })

  it('cannot be left while the new words are on screen', async () => {
    await renderDialog()
    await generate()

    expect(useUiStore.getState().settingsLocked).toBe(true)
    expect(screen.queryByRole('button', { name: 'Later' })).toBeNull()

    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })

    expect(screen.getByText('word23')).toBeTruthy()
  })

  it('shows a wrong password and stays on the form', async () => {
    ipc.regenerateRecoveryKey.mockResolvedValue({
      success: false,
      error: 'Incorrect password or key file'
    })
    await renderDialog()

    await generate('wrong')

    expect(screen.getByText('Incorrect password or key file')).toBeTruthy()
    expect(useUiStore.getState().settingsLocked).toBe(false)
  })

  it('a rejected call releases the lock and can be left again', async () => {
    ipc.regenerateRecoveryKey.mockRejectedValue(new Error('ipc gone'))
    await renderDialog()

    await generate()

    expect(screen.getByText('Something went wrong. Try again.')).toBeTruthy()
    expect(useUiStore.getState().settingsLocked).toBe(false)
    expect((screen.getByRole('button', { name: 'Later' }) as HTMLButtonElement).disabled).toBe(
      false
    )
  })

  it('asks for the key file when the vault has one', async () => {
    ipc.getHasKeyFile.mockResolvedValue({ success: true, data: true })
    await renderDialog()

    expect(screen.getByText('Key file')).toBeTruthy()
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'my password 123' } })
    await click('Generate new recovery key')

    expect(screen.getByRole('alert').textContent).toBe('Choose your key file')
    expect(ipc.regenerateRecoveryKey).not.toHaveBeenCalled()
  })

  it('"Later" closes it without changing anything', async () => {
    await renderDialog()

    await click('Later')

    expect(screen.queryByText(TITLE)).toBeNull()
    expect(ipc.regenerateRecoveryKey).not.toHaveBeenCalled()
    expect(ipc.confirmRecoverySaved).not.toHaveBeenCalled()
  })
})

describe('RecoveryKeyUnconfirmedDialog for a recovery key that still needs the key file', () => {
  const KEY_FILE = new Uint8Array([1, 2, 3])

  beforeEach(() => {
    ipc.recoveryUnconfirmed.mockResolvedValue({ success: true, data: false })
    ipc.recoveryNeedsReissue.mockResolvedValue({ success: true, data: true })
    ipc.getHasKeyFile.mockResolvedValue({ success: true, data: true })
    ipc.selectKeyFile.mockResolvedValue({
      success: true,
      data: { contents: KEY_FILE, filename: 'my.key', sizeBytes: 3 }
    })
  })

  it('after unlock, says the recovery key no longer works and generates a new one', async () => {
    await renderDialog()

    expect(screen.getByText('Your recovery key needs to be replaced')).toBeTruthy()
    expect(
      screen.getByRole('dialog', {
        description: /Until you replace it, forgetting your password means losing the vault\./
      })
    ).toBeTruthy()
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'my password 123' } })
    await click('Browse')
    await screen.findByText('my.key')
    await click('Generate new recovery key')

    expect(ipc.regenerateRecoveryKey).toHaveBeenCalledExactlyOnceWith('my password 123', KEY_FILE)
    expect(screen.getByText('word23')).toBeTruthy()
    expect(screen.getByText(/These 24 words alone open your vault/)).toBeTruthy()
  })

  it('once replaced, a key-file era key is no longer described as needing replacement', async () => {
    await renderDialog()

    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'my password 123' } })
    await click('Browse')
    await screen.findByText('my.key')
    await click('Generate new recovery key')

    expect(screen.getByRole('dialog', { name: 'Save your new recovery key' })).toBeTruthy()
    expect(screen.queryByText('Your recovery key needs to be replaced')).toBeNull()
    expect(screen.queryByText(/Until you replace it/)).toBeNull()
  })

  it('explains the replacement even when the last key was also never confirmed', async () => {
    ipc.recoveryUnconfirmed.mockResolvedValue({ success: true, data: true })

    await renderDialog()

    expect(screen.getByText('Your recovery key needs to be replaced')).toBeTruthy()
  })

  it('links to how recovery keys work, in the browser', async () => {
    await renderDialog()

    await click('About recovery keys (opens in your browser)')

    expect(openExternal).toHaveBeenCalledExactlyOnceWith(
      'https://notvex.vercel.app/docs/recovery#recovery-key'
    )
  })
  it('a failed reissue shows the error and keeps the dialog open', async () => {
    ipc.regenerateRecoveryKey.mockResolvedValue({
      success: false,
      error: 'Incorrect password or key file'
    })
    await renderDialog()

    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'wrong password' } })
    await click('Browse')
    await screen.findByText('my.key')
    await click('Generate new recovery key')

    expect(screen.getByText('Incorrect password or key file')).toBeTruthy()
    expect(screen.getByText('Your recovery key needs to be replaced')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Generate new recovery key' })).toBeTruthy()
    expect(ipc.confirmRecoverySaved).not.toHaveBeenCalled()
  })
})
