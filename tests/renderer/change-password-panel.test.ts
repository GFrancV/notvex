// @vitest-environment jsdom
import { createElement } from 'react'

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const toast = vi.hoisted(() => ({ success: vi.fn() }))
vi.mock('sonner', () => ({ toast }))

const ipc = vi.hoisted(() => ({
  getHasKeyFile: vi.fn(),
  changePassword: vi.fn(),
  confirmRecoverySaved: vi.fn()
}))

vi.mock('@/lib/ipc', () => ({
  notvex: {
    vault: {
      getHasKeyFile: ipc.getHasKeyFile,
      changePassword: ipc.changePassword,
      confirmRecoverySaved: ipc.confirmRecoverySaved
    }
  }
}))

const { ChangePasswordPanel } = await import('@/components/settings/ChangePasswordPanel')

const onBack = vi.fn()
const onLockChange = vi.fn()

const back = (): HTMLElement => screen.getByRole('button', { name: 'Security' })

async function submitValidForm(): Promise<void> {
  await act(async () => {
    render(createElement(ChangePasswordPanel, { onBack, onLockChange }))
  })
  fireEvent.change(screen.getByLabelText('Current password'), {
    target: { value: 'old password 123' }
  })
  fireEvent.change(screen.getByLabelText('New password'), {
    target: { value: 'new password 456' }
  })
  fireEvent.change(screen.getByLabelText('Confirm new password'), {
    target: { value: 'new password 456' }
  })
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Change password' }))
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

describe('ChangePasswordPanel', () => {
  it('puts focus on the first field when it opens', async () => {
    await act(async () => {
      render(createElement(ChangePasswordPanel, { onBack, onLockChange }))
    })

    expect(document.activeElement).toBe(screen.getByLabelText('Current password'))
  })
})

// Leaving while main re-encrypts would let the panel unmount under a rotation that is still
// running, so the subpage stays locked until main answers.
describe('ChangePasswordPanel: locking while the vault re-encrypts', () => {
  it('finishes without a words step: unlocks, goes back to Security and says the password changed', async () => {
    ipc.changePassword.mockResolvedValue({ success: true, data: undefined })
    await submitValidForm()

    expect(ipc.changePassword).toHaveBeenCalledWith(
      'old password 123',
      'new password 456',
      undefined
    )
    expect(onLockChange.mock.calls).toEqual([[true], [false]])
    expect(onBack).toHaveBeenCalledOnce()
    expect(toast.success).toHaveBeenCalledExactlyOnceWith('Password changed')
    expect(screen.queryByRole('heading', { name: 'Save your new recovery key' })).toBeNull()
    expect(ipc.confirmRecoverySaved).not.toHaveBeenCalled()
  })

  it('unlocks when the change call itself rejects', async () => {
    ipc.changePassword.mockRejectedValue(new Error('IPC gone'))
    await submitValidForm()

    expect(onLockChange.mock.calls).toEqual([[true], [false]])
    expect(screen.getByText(/something went wrong/i)).toBeTruthy()
    expect(back().hasAttribute('disabled')).toBe(false)
  })

  it('unlocks and shows the error when the change fails', async () => {
    ipc.changePassword.mockResolvedValue({ success: false, error: 'Incorrect password' })
    await submitValidForm()

    expect(onLockChange.mock.calls).toEqual([[true], [false]])
    expect(screen.getByText('Incorrect password')).toBeTruthy()
    expect(back().hasAttribute('disabled')).toBe(false)
  })
})

describe('ChangePasswordPanel: validation', () => {
  const errors = (): string[] => screen.queryAllByRole('alert').map((e) => e.textContent ?? '')

  beforeEach(async () => {
    await act(async () => {
      render(createElement(ChangePasswordPanel, { onBack, onLockChange }))
    })
  })

  it('says why the new password is refused when it matches the current one', () => {
    fireEvent.change(screen.getByLabelText('Current password'), {
      target: { value: 'same password 1' }
    })
    fireEvent.change(screen.getByLabelText('New password'), {
      target: { value: 'same password 1' }
    })
    fireEvent.blur(screen.getByLabelText('New password'))

    expect(errors()).toEqual(['Use a different password from the current one'])
  })

  it('shows every error on submit and changes nothing; the button stays usable', async () => {
    const button = screen.getByRole('button', { name: 'Change password' }) as HTMLButtonElement
    expect(button.disabled).toBe(false)

    await act(async () => {
      fireEvent.click(button)
    })

    expect(errors()).toEqual(['Enter your current password', 'Use at least 12 characters'])
    expect(ipc.changePassword).not.toHaveBeenCalled()
    expect(onLockChange).not.toHaveBeenCalled()
  })

  it('flags a confirmation that differs once it is left', () => {
    fireEvent.change(screen.getByLabelText('New password'), {
      target: { value: 'new password 456' }
    })
    fireEvent.change(screen.getByLabelText('Confirm new password'), {
      target: { value: 'new password 45' }
    })
    fireEvent.blur(screen.getByLabelText('Confirm new password'))

    expect(errors()).toEqual(["Passwords don't match"])
  })

  it("keeps the error's space in the layout whether or not the error shows", () => {
    const input = screen.getByLabelText('Current password')
    const slot = (): Element | null =>
      input.closest('[data-slot=field]')!.querySelector('[data-slot=field-error-slot]')
    const before = slot()
    expect(before).not.toBeNull()
    expect(errors()).toEqual([])

    fireEvent.blur(input)
    expect(slot()).toBe(before)
    expect(before!.querySelector('[role=alert]')?.textContent).toBe('Enter your current password')
    expect(input.getAttribute('aria-invalid')).toBe('true')

    fireEvent.change(input, { target: { value: 'old password 123' } })
    expect(slot()).toBe(before)
    expect(errors()).toEqual([])
  })
})

describe('ChangePasswordPanel: while re-encrypting', () => {
  it('shows a spinner and the verb, and stays disabled until main answers', async () => {
    ipc.changePassword.mockReturnValue(new Promise(() => {}))
    await submitValidForm()

    const busy = screen.getByRole('button', { name: 'Re-encrypting vault…' }) as HTMLButtonElement
    expect(busy.disabled).toBe(true)
    expect(busy.querySelector('.animate-spin')).not.toBeNull()
  })
})
