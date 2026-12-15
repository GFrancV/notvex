import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { GateAnswer } from '@main/vault/session'

type Session = typeof import('@main/vault/session')

let s: Session

// The window a gate was sent to, and another one
const asked = { id: 1 } as never
const other = { id: 2 } as never

beforeEach(async () => {
  vi.resetModules()
  s = await import('@main/vault/session')
})

// Whether a gate's answer has settled yet, and with what
function watch(answer: Promise<GateAnswer>): { settled?: GateAnswer } {
  const seen: { settled?: GateAnswer } = {}
  void answer.then((a) => (seen.settled = a))
  return seen
}
const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

describe('unlock', () => {
  it('rejects a second unlock, keeps a hard lock pending and ends idle', () => {
    expect(s.startUnlock()).toBeNull()
    expect(s.sessionState()).toBe('unlocking')

    expect(s.startUnlock()).toBe('Unlock already in progress')
    expect(s.sessionState()).toBe('unlocking')

    expect(s.unlockOutcome(true)).toBe('show')
    s.holdHardLock()
    expect(s.unlockOutcome(true)).toBe('lock')

    s.endUnlock()
    expect(s.sessionState()).toBe('idle')
  })

  it('a hard lock with no unlock running is not held for the next one', () => {
    s.holdHardLock()
    expect(s.startUnlock()).toBeNull()
    expect(s.unlockOutcome(true)).toBe('show')
  })
})

describe('create', () => {
  it('keeps a hard lock pending and refuses a reload', () => {
    expect(s.reloadRefusal()).toBeNull()
    expect(s.startCreate()).toBeNull()
    expect(s.sessionState()).toBe('creating')
    expect(s.reloadRefusal()).toBe('A vault is being created. Try again once it is ready.')

    expect(s.createOutcome()).toBe('show')
    s.holdHardLock()
    expect(s.createOutcome()).toBe('lock')

    s.endCreate()
    expect(s.sessionState()).toBe('idle')
    expect(s.reloadRefusal()).toBeNull()
  })

  it('refuses to start while an unlock or another create runs', () => {
    s.startUnlock()
    expect(s.startCreate()).toBe("Couldn't create the vault: another vault is being unlocked")
    expect(s.sessionState()).toBe('unlocking')
    s.endUnlock()

    s.startCreate()
    expect(s.startCreate()).toBe("Couldn't create the vault: another vault is being created")
    expect(s.startUnlock()).toBe("Couldn't open the vault: a vault is being created")
    expect(s.sessionState()).toBe('creating')
  })
})

describe('renderer replaced', () => {
  it('orphans the unlock running when it happens, and only that one', () => {
    s.markRendererReplaced()
    s.startUnlock()
    expect(s.unlockOutcome(true)).toBe('show')

    s.markRendererReplaced()
    expect(s.unlockOutcome(true)).toBe('relock')
    expect(s.sessionState()).toBe('unlocking')

    s.endUnlock()
    s.startUnlock()
    expect(s.unlockOutcome(true)).toBe('show')
  })

  it('an unlock whose window is gone is relocked, even with a hard lock pending', () => {
    s.startUnlock()
    expect(s.unlockOutcome(false)).toBe('relock')
    s.holdHardLock()
    expect(s.unlockOutcome(false)).toBe('relock')
  })

  it('leaves a gate up: the window replacing it cancels the gate itself', async () => {
    s.startUnlock()
    const answer = watch(s.waitForGate('dev-build', asked))
    s.markRendererReplaced()
    await flush()
    expect(answer.settled).toBeUndefined()
  })

  it('orphans the create running when it happens', () => {
    s.startCreate()
    s.markRendererReplaced()

    expect(s.sessionState()).toBe('creating')
    expect(s.createOutcome()).toBe('relock')
  })
})

describe('gates', () => {
  it('count an answer only from the window that was asked, for the gate that is up', async () => {
    s.startUnlock()
    const answer = watch(s.waitForGate('migration', asked))

    s.confirmGate(other, 'migration', true)
    s.cancelGate(other)
    s.confirmGate(asked, 'dev-build', false)
    await flush()
    expect(answer.settled).toBeUndefined()

    s.confirmGate(asked, 'migration', true)
    await flush()
    expect(answer.settled).toEqual({ confirmed: true, createBackup: true })
  })

  it('let the window that was asked cancel either gate', async () => {
    s.startUnlock()
    const answer = s.waitForGate('dev-build', asked)
    s.cancelGate(asked)
    await expect(answer).resolves.toEqual({ confirmed: false, createBackup: false })
  })

  it('stay up through a hard lock, which only waits for the unlock to end', async () => {
    s.startUnlock()
    const answer = watch(s.waitForGate('dev-build', asked))
    s.holdHardLock()
    await flush()
    expect(answer.settled).toBeUndefined()
    expect(s.unlockOutcome(true)).toBe('lock')

    s.cancelPendingConfirmations()
    await flush()
    expect(answer.settled).toEqual({ confirmed: false, createBackup: false })
    expect(s.sessionState()).toBe('unlocking')
  })

  it('refuse a second gate while one is up, and take one again once it is answered', async () => {
    s.startUnlock()
    void s.waitForGate('migration', asked)
    expect(() => s.waitForGate('dev-build', asked)).toThrow(
      'A confirmation dialog is already open. Complete or cancel it first.'
    )

    s.cancelGate(asked)
    const next = s.waitForGate('dev-build', asked)
    s.confirmGate(asked, 'dev-build', false)
    await expect(next).resolves.toEqual({ confirmed: true, createBackup: false })
  })

  it('cancelling with no gate up does nothing', () => {
    expect(() => s.cancelPendingConfirmations()).not.toThrow()
  })
})

describe('open vault marks', () => {
  it('soft locks wait while a new recovery key is on screen, until it is confirmed or the vault closes', () => {
    expect(s.isRecoveryConfirmPending()).toBe(false)
    s.markKeyOnScreen()
    expect(s.isRecoveryConfirmPending()).toBe(true)

    s.clearKeyOnScreen()
    expect(s.isRecoveryConfirmPending()).toBe(false)
  })

  it('soft locks wait while any rotation runs, including one that fails', async () => {
    let finishFirst!: () => void
    const first = s.withRotation(() => new Promise<void>((resolve) => (finishFirst = resolve)))
    const second = s.withRotation(() => Promise.reject(new Error('wrong password')))
    await expect(second).rejects.toThrow('wrong password')
    expect(s.isRecoveryConfirmPending()).toBe(true)

    finishFirst()
    await first
    expect(s.isRecoveryConfirmPending()).toBe(false)
  })

  it('a close drops the key on screen but not a rotation still running', async () => {
    let finish!: () => void
    const rotation = s.withRotation(() => new Promise<void>((resolve) => (finish = resolve)))
    s.markKeyOnScreen()
    s.clearKeyOnScreen()
    expect(s.isRecoveryConfirmPending()).toBe(true)

    finish()
    await rotation
    expect(s.isRecoveryConfirmPending()).toBe(false)
  })
})
