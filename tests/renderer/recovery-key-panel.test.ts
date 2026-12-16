// @vitest-environment jsdom
import { createElement } from 'react'

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const ipc = vi.hoisted(() => ({
  getHasKeyFile: vi.fn(),
  regenerateRecoveryKey: vi.fn(),
  confirmRecoverySaved: vi.fn(),
  selectKeyFile: vi.fn()
}))

vi.mock('@/lib/ipc', () => ({ notvex: { vault: ipc } }))

const { RecoveryKeyPanel } = await import('@/components/settings/RecoveryKeyPanel')

const MNEMONIC = 'one two three four five six seven eight nine ten eleven twelve'
const onBack = vi.fn()
const onLockChange = vi.fn()

async function submit(chooseKeyFile = false): Promise<void> {
  await act(async () => {
    render(createElement(RecoveryKeyPanel, { onBack, onLockChange }))
  })
  if (chooseKeyFile) {
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Browse' }))
    })
  }
  fireEvent.change(screen.getByLabelText('Current password'), {
    target: { value: 'my password 123' }
  })
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Generate new recovery key' }))
  })
}

beforeEach(() => {
  ipc.getHasKeyFile.mockResolvedValue({ success: true, data: false })
  ipc.confirmRecoverySaved.mockResolvedValue({ success: true, data: null })
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('RecoveryKeyPanel', () => {
  it('sends the current password and shows the new words, saying the previous key no longer works', async () => {
    ipc.regenerateRecoveryKey.mockResolvedValue({ success: true, data: { mnemonic: MNEMONIC } })

    await submit()

    expect(ipc.regenerateRecoveryKey).toHaveBeenCalledExactlyOnceWith('my password 123', undefined)
    await screen.findByRole('heading', { name: 'Save your new recovery key' })
    expect(screen.getByText('eleven')).toBeTruthy()
    expect(
      screen.getByText(/^Your recovery key has changed and the previous one no longer works\./)
    ).toBeTruthy()
  })

  it('generates the new key when Enter is pressed in the password field', async () => {
    ipc.regenerateRecoveryKey.mockResolvedValue({ success: true, data: { mnemonic: MNEMONIC } })
    await act(async () => {
      render(createElement(RecoveryKeyPanel, { onBack, onLockChange }))
    })
    const field = screen.getByLabelText('Current password')
    fireEvent.change(field, { target: { value: 'my password 123' } })

    await act(async () => {
      fireEvent.keyDown(field, { key: 'Enter' })
    })

    expect(ipc.regenerateRecoveryKey).toHaveBeenCalledExactlyOnceWith('my password 123', undefined)
  })

  it('shows the error and keeps the form when the password or key file is wrong', async () => {
    ipc.regenerateRecoveryKey.mockResolvedValue({
      success: false,
      error: 'Incorrect password or key file'
    })

    await submit()

    expect(screen.getByText('Incorrect password or key file')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Generate new recovery key' })).toBeTruthy()
    expect(screen.queryByRole('heading', { name: 'Save your new recovery key' })).toBeNull()
  })

  describe('locking while the new recovery key is at stake', () => {
    const back = (): HTMLElement => screen.getByRole('button', { name: 'Security' })

    it('cannot be left while re-encrypting', async () => {
      ipc.regenerateRecoveryKey.mockReturnValue(new Promise(() => undefined))

      await submit()

      expect(screen.getByRole('button', { name: /Re-encrypting vault…/ })).toBeTruthy()
      expect(back().hasAttribute('disabled')).toBe(true)
      expect(screen.getByRole('button', { name: 'Cancel' }).hasAttribute('disabled')).toBe(true)
      expect(onLockChange).toHaveBeenLastCalledWith(true)
    })

    it('stays locked while the words are on screen, then confirms them and leaves', async () => {
      ipc.regenerateRecoveryKey.mockResolvedValue({ success: true, data: { mnemonic: MNEMONIC } })

      await submit()
      await screen.findByRole('heading', { name: 'Save your new recovery key' })

      expect(back().hasAttribute('disabled')).toBe(true)
      expect(onLockChange).toHaveBeenLastCalledWith(true)
      expect(ipc.confirmRecoverySaved).not.toHaveBeenCalled()

      fireEvent.click(screen.getByLabelText('Recovery key saved somewhere safe'))
      fireEvent.click(screen.getByRole('button', { name: 'Done' }))

      expect(ipc.confirmRecoverySaved).toHaveBeenCalledOnce()
      expect(onLockChange).toHaveBeenLastCalledWith(false)
      expect(onBack).toHaveBeenCalledOnce()
    })

    it('unlocks when main refuses or the call itself rejects', async () => {
      ipc.regenerateRecoveryKey.mockResolvedValue({
        success: false,
        error: 'Incorrect password or key file'
      })
      await submit()

      expect(onLockChange.mock.calls).toEqual([[true], [false]])
      expect(back().hasAttribute('disabled')).toBe(false)
      cleanup()
      onLockChange.mockClear()

      ipc.regenerateRecoveryKey.mockRejectedValue(new Error('IPC gone'))
      await submit()

      expect(onLockChange.mock.calls).toEqual([[true], [false]])
      expect(screen.getByText('Something went wrong. Try again.')).toBeTruthy()
    })
  })

  describe('on a vault with a key file', () => {
    const key = new Uint8Array([1, 2, 3])

    beforeEach(() => {
      ipc.getHasKeyFile.mockResolvedValue({ success: true, data: true })
      ipc.selectKeyFile.mockResolvedValue({
        success: true,
        data: { contents: key, filename: 'vault.nvxkey', sizeBytes: 3 }
      })
      ipc.regenerateRecoveryKey.mockResolvedValue({ success: true, data: { mnemonic: MNEMONIC } })
    })

    it('asks for the key file and sends nothing until one is chosen', async () => {
      await submit()

      expect(screen.getByText('Choose your key file')).toBeTruthy()
      expect(ipc.regenerateRecoveryKey).not.toHaveBeenCalled()
    })

    it('sends the chosen key file with the password', async () => {
      await submit(true)

      expect(ipc.regenerateRecoveryKey).toHaveBeenCalledExactlyOnceWith('my password 123', key)
    })
  })
})
