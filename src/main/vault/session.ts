import type { WebContents } from 'electron'

// What the vault session has in progress: nothing, an unlock or a create, with what each one is
// waiting for. Whether a vault is open is not kept here: the engine derives it from its database
// and master key (isVaultOpen()), so there is no second copy to drift from it.

// lockPending: a hard lock that found nothing open yet; the unlock or create applies it once the
// vault exists. orphaned: the renderer that asked for the unlock was replaced (reload, crash) while
// its window stayed alive, so nobody is left to show the vault to. gate: a prompt the unlock is
// parked on (dev-build warning, header or schema migration); only the renderer it was sent to
// answers it. Gates run in sequence, so at most one is up.
type Session =
  | { kind: 'idle' }
  | { kind: 'unlocking'; lockPending: boolean; orphaned: boolean; gate: Gate | null }
  | { kind: 'creating'; lockPending: boolean }

type GateKind = 'dev-build' | 'migration'
export interface GateAnswer {
  confirmed: boolean
  createBackup: boolean
}
interface Gate {
  kind: GateKind
  requester: WebContents
  resolve: (answer: GateAnswer) => void
}

let session: Session = { kind: 'idle' }

export function sessionState(): Session['kind'] {
  return session.kind
}

// The start transitions return the refusal the handler answers with, or null once started.
export function startUnlock(): string | null {
  switch (session.kind) {
    case 'idle':
      session = { kind: 'unlocking', lockPending: false, orphaned: false, gate: null }
      return null
    case 'unlocking':
      return 'Unlock already in progress'
    case 'creating':
      return "Couldn't open the vault: a vault is being created"
  }
}

export function startCreate(): string | null {
  switch (session.kind) {
    case 'idle':
      session = { kind: 'creating', lockPending: false }
      return null
    case 'unlocking':
      return "Couldn't create the vault: another vault is being unlocked"
    case 'creating':
      return "Couldn't create the vault: another vault is being created"
  }
}

// What an unlock that opened the vault does with it. Read while still unlocking: the session only
// ends (endUnlock) after the handler has acted on it, so a retry can't start mid-close.
// senderLive: the window that asked is still the one the user sees.
export function unlockOutcome(senderLive: boolean): 'show' | 'relock' | 'lock' {
  if (session.kind !== 'unlocking') return 'show'
  if (!senderLive || session.orphaned) return 'relock'
  return session.lockPending ? 'lock' : 'show'
}

// Same contract as unlockOutcome(), for a create.
export function createOutcome(): 'show' | 'lock' {
  return session.kind === 'creating' && session.lockPending ? 'lock' : 'show'
}

// Called from the handler's finally, after it acted on the outcome. A gate is always settled by
// then: the unlock awaited it.
export function endUnlock(): void {
  if (session.kind === 'unlocking') session = { kind: 'idle' }
}

export function endCreate(): void {
  if (session.kind === 'creating') session = { kind: 'idle' }
}

export function holdHardLock(): void {
  switch (session.kind) {
    case 'idle':
      return
    case 'unlocking':
    case 'creating':
      session = { ...session, lockPending: true }
      return
  }
}

export function markRendererReplaced(): void {
  switch (session.kind) {
    case 'unlocking':
      session = { ...session, orphaned: true }
      return
    case 'idle':
    case 'creating':
      return
  }
}

// Parks the unlock until requester answers, or until a cancel settles it as not confirmed.
export function waitForGate(kind: GateKind, requester: WebContents): Promise<GateAnswer> {
  if (session.kind !== 'unlocking') return Promise.reject(new Error('No unlock is running'))
  if (session.gate) {
    return Promise.reject(
      new Error('A confirmation dialog is already open. Complete or cancel it first.')
    )
  }
  const unlocking = session
  return new Promise((resolve) => {
    session = { ...unlocking, gate: { kind, requester, resolve } }
  })
}

function settleGate(answer: GateAnswer): void {
  if (session.kind !== 'unlocking' || !session.gate) return
  const { resolve } = session.gate
  session = { ...session, gate: null }
  resolve(answer)
}

function askedWindow(sender: WebContents, kind?: GateKind): boolean {
  if (session.kind !== 'unlocking' || !session.gate) return false
  return session.gate.requester === sender && (kind === undefined || session.gate.kind === kind)
}

export function confirmGate(sender: WebContents, kind: GateKind, createBackup: boolean): void {
  if (askedWindow(sender, kind)) settleGate({ confirmed: true, createBackup })
}

export function cancelGate(sender: WebContents): void {
  if (askedWindow(sender)) settleGate({ confirmed: false, createBackup: false })
}

// For a requester that can never answer: its window closed or its renderer was replaced.
export function cancelPendingConfirmations(): void {
  settleGate({ confirmed: false, createBackup: false })
}

// createVault() only reports the vault open once it returns, so until then a reload would find it
// closed, skip the confirmation and drop the recovery phrase the page is about to show.
export function reloadRefusal(): string | null {
  switch (session.kind) {
    case 'creating':
      return 'A vault is being created. Try again once it is ready.'
    case 'idle':
    case 'unlocking':
      return null
  }
}
