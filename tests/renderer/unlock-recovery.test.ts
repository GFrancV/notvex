// @vitest-environment jsdom
import { createElement } from 'react'

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const VAULT = '/vaults/main.nvx'
const WORDS = Array.from({ length: 24 }, (_, i) => `word${i}`).join(' ')

vi.mock('@/lib/ipc', () => ({
  notvex: {
    app: { isDev: vi.fn().mockResolvedValue({ success: true, data: false }) },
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
})
