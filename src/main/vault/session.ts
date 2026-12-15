import type { WebContents } from 'electron'

// What the vault session has in progress: nothing, an unlock or a create, with what each one is
// waiting for. Whether a vault is open is not kept here: the engine derives it from its database
// and master key (isVaultOpen()), so there is no second copy to drift from it.

// lockPending: a hard lock that found nothing open yet; the unlock or create applies it once the
// vault exists. orphaned: the renderer that asked for the unlock or create was replaced (reload,
// crash) while its window stayed alive, so nobody is left to show the vault to. gate: a prompt
// the unlock is parked on (dev-build warning, header or schema migration); only the renderer it
// was sent to answers it. Gates run in sequence, so at most one is up.
type Session =
  | { kind: 'idle' }
  | {
      kind: 'unlocking'
      path: string | null
      lockPending: boolean
      orphaned: boolean
      gate: Gate | null
    }
  | { kind: 'creating'; lockPending: boolean; orphaned: boolean }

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

/**
 * Starts an unlock if nothing else is in progress.
 *
 * @returns null once started, or the refusal the handler answers with.
 * @example
 * const refused = startUnlock()
 * if (refused) return fail(refused) // 'Unlock already in progress'
 */
export function startUnlock(filePath?: string): string | null {
  switch (session.kind) {
    case 'idle':
      session = {
        kind: 'unlocking',
        path: filePath ?? null,
        lockPending: false,
        orphaned: false,
        gate: null
      }
      return null
    case 'unlocking':
      return 'Unlock already in progress'
    case 'creating':
      return "Couldn't open the vault: a vault is being created"
  }
}

/** The vault file being unlocked, or null when no unlock is running. */
export function unlockingPath(): string | null {
  return session.kind === 'unlocking' ? session.path : null
}

let createEnded: Promise<void> = Promise.resolve()
let settleCreate = (): void => {}

// Same contract as startUnlock(), for a create.
export function startCreate(): string | null {
  switch (session.kind) {
    case 'idle':
      session = { kind: 'creating', lockPending: false, orphaned: false }
      createEnded = new Promise((resolve) => (settleCreate = resolve))
      return null
    case 'unlocking':
      return "Couldn't create the vault: another vault is being unlocked"
    case 'creating':
      return "Couldn't create the vault: another vault is being created"
  }
}

/**
 * What an unlock that opened the vault does with it. Read before endUnlock() (see unlockVault()).
 *
 * @param senderLive the window that asked is still the one the user sees.
 * @returns 'show' to answer with the vault; 'relock' to close it unseen, since nobody is left to
 * show it to; 'lock' to close it because a hard lock arrived meanwhile.
 */
export function unlockOutcome(senderLive: boolean): 'show' | 'relock' | 'lock' {
  if (session.kind !== 'unlocking') return 'show'
  if (!senderLive || session.orphaned) return 'relock'
  return session.lockPending ? 'lock' : 'show'
}

// Same contract as unlockOutcome(), for a create.
export function createOutcome(): 'show' | 'relock' | 'lock' {
  if (session.kind !== 'creating') return 'show'
  if (session.orphaned) return 'relock'
  return session.lockPending ? 'lock' : 'show'
}

// A gate is always settled by then: the unlock awaited it.
export function endUnlock(): void {
  if (session.kind === 'unlocking') session = { kind: 'idle' }
}

export function endCreate(): void {
  if (session.kind !== 'creating') return
  session = { kind: 'idle' }
  settleCreate()
}

// Resolves once no create is running: at once when none is, else when it ends, however it ends.
export function whenCreateEnds(): Promise<void> {
  return createEnded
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
    case 'creating':
      session = { ...session, orphaned: true }
      return
    case 'idle':
      return
  }
}

// Parks the unlock until requester answers, or until a cancel settles it as not confirmed.
// Refuses by throwing at once, so the caller never sends a prompt nobody will wait for.
export function waitForGate(kind: GateKind, requester: WebContents): Promise<GateAnswer> {
  if (session.kind !== 'unlocking') throw new Error('No unlock is running')
  if (session.gate) {
    throw new Error('A confirmation dialog is already open. Complete or cancel it first.')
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
// Resolving, not just dropping the gate, lets the parked unlock unwind through its own cleanup
// instead of hanging.
export function cancelPendingConfirmations(): void {
  settleGate({ confirmed: false, createBackup: false })
}

// ─── Marks of the open vault ─────────────────────────────────────────────────
// What the soft locks (inactivity, minimize) wait for.

// A new recovery key may still be on screen. Memory only and dropped on any close: the prefs flag
// is what warns the next unlock, this one must never keep a later session from locking.
let keyOnScreen = false

// A lock started mid-rotation queues behind the rekey and closes right after the new key is
// issued, before the renderer can show it, so the soft locks wait for the rotation too.
let rotationsRunning = 0

export function isRecoveryConfirmPending(): boolean {
  return keyOnScreen || rotationsRunning > 0
}

export function markKeyOnScreen(): void {
  keyOnScreen = true
}

// On confirmation, and after a close resolves (see closeVaultDrained()).
export function clearKeyOnScreen(): void {
  keyOnScreen = false
}

export async function withRotation<T>(rotate: () => Promise<T>): Promise<T> {
  rotationsRunning += 1
  try {
    return await rotate()
  } finally {
    rotationsRunning -= 1
  }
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
