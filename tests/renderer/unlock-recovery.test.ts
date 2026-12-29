// @vitest-environment jsdom
import { createElement } from 'react'

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const VAULT = '/vaults/main.nvx'
const WORDS = Array.from({ length: 24 }, (_, i) => `word${i}`).join(' ')

vi.mock('@/lib/ipc', () => ({
  notvex: {
    app: { isDev: vi.fn().mockResolvedValue({ success: true, data: false }) },
    shell: { openExternal: vi.fn() },
    vault: {
      getUnlockThrottleStatus: vi.fn().mockResolvedValue({
        success: true,
        data: { isThrottled: false, waitSeconds: 0, failedAttempts: 0 }
      }),
      hasVault: vi.fn().mockResolvedValue({ success: true, data: 'usable' }),
      openWithRecovery: vi.fn().mockResolvedValue({ success: true, data: null })
    }
  }
}))

const { Unlock } = await import('@/views/unlock')
const { RECOVERY_KEY_DOCS_URL } = await import('@/lib/links')
const { notvex } = await import('@/lib/ipc')
const { useVaultStore } = await import('@/store/vault.store')
const { usePrefsStore } = await import('@/store/prefs.store')
const { TooltipProvider } = await import('@/components/ui/tooltip')

describe('Unlock recovery mode', () => {
  afterEach(cleanup)

  beforeEach(() => {
    vi.clearAllMocks()
    useVaultStore.setState({ status: 'locked', pendingOpenVaultPath: null })
    usePrefsStore.setState({ recentVaults: [{ path: VAULT, lastOpenedAt: 1 }] })
  })

  it('asks only for the 24 words, with no key file field', async () => {
    render(createElement(Unlock), { wrapper: TooltipProvider })
    await waitFor(() => expect(notvex.vault.getUnlockThrottleStatus).toHaveBeenCalled())
    fireEvent.click(screen.getByRole('button', { name: /Use recovery key/ }))

    fireEvent.change(screen.getByLabelText('Recovery phrase'), { target: { value: WORDS } })
    fireEvent.click(screen.getByRole('button', { name: 'Recover access' }))

    expect(screen.queryByRole('button', { name: 'Advanced options' })).toBeNull()
    expect(screen.queryByText('Key file')).toBeNull()
    await waitFor(() =>
      expect(notvex.vault.openWithRecovery).toHaveBeenCalledExactlyOnceWith(VAULT, WORDS)
    )
  })

  it('says a key file from an older version may be why the words are refused', async () => {
    render(createElement(Unlock), { wrapper: TooltipProvider })
    await waitFor(() => expect(notvex.vault.getUnlockThrottleStatus).toHaveBeenCalled())
    fireEvent.click(screen.getByRole('button', { name: /Use recovery key/ }))
    fireEvent.change(screen.getByLabelText('Recovery phrase'), { target: { value: WORDS } })
    fireEvent.click(screen.getByRole('button', { name: 'Recover access' }))

    expect((await screen.findByRole('alert')).textContent).toBe(
      "Couldn't open the vault with these words. Check them for typos. If this vault used a key file when the recovery key was created in an older version, the words alone won't open it."
    )
  })

  it('offers no key file explanation when recovery fails for another reason', async () => {
    vi.mocked(notvex.vault.openWithRecovery).mockResolvedValueOnce({
      success: false,
      error: "Couldn't read the vault file"
    })
    render(createElement(Unlock), { wrapper: TooltipProvider })
    await waitFor(() => expect(notvex.vault.getUnlockThrottleStatus).toHaveBeenCalled())
    fireEvent.click(screen.getByRole('button', { name: /Use recovery key/ }))
    fireEvent.change(screen.getByLabelText('Recovery phrase'), { target: { value: WORDS } })
    fireEvent.click(screen.getByRole('button', { name: 'Recover access' }))

    expect((await screen.findByRole('alert')).textContent).toBe("Couldn't read the vault file")
    expect(screen.queryByRole('button', { name: /About recovery keys/ })).toBeNull()
  })

  it('opens the recovery key documentation from the refused words error', async () => {
    render(createElement(Unlock), { wrapper: TooltipProvider })
    await waitFor(() => expect(notvex.vault.getUnlockThrottleStatus).toHaveBeenCalled())
    fireEvent.click(screen.getByRole('button', { name: /Use recovery key/ }))
    fireEvent.change(screen.getByLabelText('Recovery phrase'), { target: { value: WORDS } })
    fireEvent.click(screen.getByRole('button', { name: 'Recover access' }))

    fireEvent.click(
      await screen.findByRole('button', { name: 'About recovery keys (opens in your browser)' })
    )

    expect(notvex.shell.openExternal).toHaveBeenCalledExactlyOnceWith(RECOVERY_KEY_DOCS_URL)
  })

  it('drops the explanation and link after going back to unlock', async () => {
    render(createElement(Unlock), { wrapper: TooltipProvider })
    await waitFor(() => expect(notvex.vault.getUnlockThrottleStatus).toHaveBeenCalled())
    fireEvent.click(screen.getByRole('button', { name: /Use recovery key/ }))
    fireEvent.change(screen.getByLabelText('Recovery phrase'), { target: { value: WORDS } })
    fireEvent.click(screen.getByRole('button', { name: 'Recover access' }))
    await screen.findByRole('button', { name: /About recovery keys/ })

    fireEvent.click(screen.getByRole('button', { name: /Back to unlock/ }))
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByRole('button', { name: /About recovery keys/ })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /Use recovery key/ }))
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByRole('button', { name: /About recovery keys/ })).toBeNull()
  })

  it('drops the explanation and link when another vault is opened', async () => {
    render(createElement(Unlock), { wrapper: TooltipProvider })
    await waitFor(() => expect(notvex.vault.getUnlockThrottleStatus).toHaveBeenCalled())
    fireEvent.click(screen.getByRole('button', { name: /Use recovery key/ }))
    fireEvent.change(screen.getByLabelText('Recovery phrase'), { target: { value: WORDS } })
    fireEvent.click(screen.getByRole('button', { name: 'Recover access' }))
    await screen.findByRole('button', { name: /About recovery keys/ })

    act(() => useVaultStore.setState({ pendingOpenVaultPath: '/vaults/other.nvx' }))

    fireEvent.click(await screen.findByRole('button', { name: /Use recovery key/ }))
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByRole('button', { name: /About recovery keys/ })).toBeNull()
  })

  it('accepts the words whatever their spacing and capitals', async () => {
    render(createElement(Unlock), { wrapper: TooltipProvider })
    await waitFor(() => expect(notvex.vault.getUnlockThrottleStatus).toHaveBeenCalled())
    fireEvent.click(screen.getByRole('button', { name: /Use recovery key/ }))
    const typed = `  ${WORDS.replace('word0 word1 ', 'Word0\nWORD1  ')}\n`
    fireEvent.change(screen.getByLabelText('Recovery phrase'), { target: { value: typed } })
    fireEvent.click(screen.getByRole('button', { name: 'Recover access' }))

    await waitFor(() =>
      expect(notvex.vault.openWithRecovery).toHaveBeenCalledExactlyOnceWith(VAULT, WORDS)
    )
  })
})
