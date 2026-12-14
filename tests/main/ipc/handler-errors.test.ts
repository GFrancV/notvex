import { pathToFileURL } from 'node:url'

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { rendererIndexPath } from '@main/security/url-guard'

// A handler's exception must reach the renderer as a failed reply: a rejected invoke surfaces as
// Electron's generic "Error invoking remote method" instead of a message the app can show.

type Handler = (event: unknown, ...args: unknown[]) => unknown

const handlers = new Map<string, Handler>()

vi.mock('electron', () => ({
  app: { isPackaged: false },
  ipcMain: {
    handle: (channel: string, fn: Handler): void => {
      handlers.set(channel, fn)
    }
  }
}))

vi.mock('@main/vault/engine', () => ({ isVaultOpen: vi.fn(() => false) }))

const APP_FRAME = { sender: {}, senderFrame: { url: pathToFileURL(rendererIndexPath).href } }

async function invoke(channel: string): Promise<unknown> {
  const fn = handlers.get(channel)
  if (!fn) throw new Error(`no handler for ${channel}`)
  return await fn(APP_FRAME)
}

describe('ipc handlers: exceptions become a failed reply', () => {
  let core: typeof import('@main/ipc/core')

  beforeEach(async () => {
    handlers.clear()
    core = await import('@main/ipc/core')
  })

  it('replies with a failed result when a handler throws', async () => {
    core.handle('test:throws', () => {
      throw new Error('disk full')
    })

    const reply = invoke('test:throws')

    await expect(reply).resolves.toEqual({ success: false, error: 'disk full' })
  })

  it('replies with a failed result when a handler rejects', async () => {
    core.handle('test:rejects', async () => {
      throw new Error('disk full')
    })

    const reply = invoke('test:rejects')

    await expect(reply).resolves.toEqual({ success: false, error: 'disk full' })
  })
})
