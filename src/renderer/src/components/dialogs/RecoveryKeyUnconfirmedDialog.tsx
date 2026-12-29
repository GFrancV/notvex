import { ExternalLinkIcon } from 'lucide-react'
import { useEffect, useState, type ReactNode } from 'react'

import { FieldErrorSlot } from '@/components/FieldErrorSlot'
import { KeyFileInput } from '@/components/KeyFileInput'
import { PasswordInput } from '@/components/PasswordInput'
import { KEY_REPLACED, RecoveryKeyStep } from '@/components/RecoveryKeyStep'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import { Field, FieldError, FieldLabel } from '@/components/ui/field'
import { Spinner } from '@/components/ui/spinner'
import { useFieldErrors } from '@/hooks/use-field-errors'
import { notvex } from '@/lib/ipc'
import { RECOVERY_KEY_DOCS_URL } from '@/lib/links'
import { useUiStore } from '@/store/ui.store'

// Both cases replace the recovery key the same way; only the explanation differs.
const COPY = {
  unconfirmed: {
    title: 'Your new recovery key was never confirmed',
    description:
      "A new recovery key was created for this vault, but Notvex closed before you confirmed you'd saved it. The previous key no longer works.",
    prompt: "If you didn't save it, generate a new one now. Your password stays the same."
  },
  reissue: {
    title: 'Your recovery key needs to be replaced',
    description:
      "An older version of Notvex tied this vault's recovery key to the key file. Recovery now uses the 24 words alone, so that key no longer works. Until you replace it, forgetting your password means losing the vault.",
    prompt: 'Enter your password and key file to generate a new key. Both stay the same.',
    note: 'These 24 words alone open your vault. Keep them as safe as your password and key file.'
  }
} as const

// The words replace the form inside the same scroller, which would keep the form's offset.
// Module-level so React calls it only when the words mount.
const scrollDialogToTop = (words: HTMLDivElement | null): void => {
  if (words?.parentElement) words.parentElement.scrollTop = 0
}

// Mounted with Main, so it asks once per unlock and comes back on every unlock until the user
// confirms a key, or gets one that doesn't need the key file.
export function RecoveryKeyUnconfirmedDialog(): ReactNode {
  const [open, setOpen] = useState(false)
  const [reason, setReason] = useState<keyof typeof COPY>('unconfirmed')
  const [hasKeyFile, setHasKeyFile] = useState(false)
  const [password, setPassword] = useState('')
  const [keyFileContents, setKeyFileContents] = useState<Uint8Array | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [mnemonic, setMnemonic] = useState('')
  // Shared with Settings: Ctrl+L also waits on it (see settingsLocked).
  const locked = useUiStore((s) => s.settingsLocked)
  const setLocked = useUiStore((s) => s.setSettingsLocked)

  useEffect(() => {
    void (async () => {
      // A key that needs replacing doesn't work even if it was confirmed, so that case explains more.
      const reissue = await notvex.vault.recoveryNeedsReissue()
      if (reissue.success && reissue.data) setReason('reissue')
      else {
        const unconfirmed = await notvex.vault.recoveryUnconfirmed()
        if (!unconfirmed.success || !unconfirmed.data) return
      }
      const kf = await notvex.vault.getHasKeyFile()
      setHasKeyFile(kf.success ? kf.data : false)
      setOpen(true)
    })()
  }, [])

  const fields = useFieldErrors({
    password: password ? null : 'Enter your password',
    keyFile: hasKeyFile && !keyFileContents ? 'Choose your key file' : null
  })

  const handleGenerate = async (): Promise<void> => {
    setError('')
    if (loading || !fields.submit()) return
    setLoading(true)
    setLocked(true)
    // A rejected call must still release the lock, or the dialog could never be left.
    const res = await notvex.vault
      .regenerateRecoveryKey(password, keyFileContents ?? undefined)
      .catch(() => ({ success: false as const, error: 'Something went wrong. Try again.' }))
    setLoading(false)
    if (!res.success) {
      setLocked(false)
      setError(res.error)
      return
    }
    setPassword('')
    setMnemonic(res.data.mnemonic)
  }

  const finish = (): void => {
    // See ChangePasswordPanel: a failed confirm only means the next unlock warns.
    void notvex.vault.confirmRecoverySaved().catch(() => undefined)
    setLocked(false)
    setOpen(false)
  }

  return (
    <Dialog open={open} onOpenChange={(next) => (locked && !next ? undefined : setOpen(next))}>
      {/* The words step has no description: RecoveryKeyStep's warning already explains it. */}
      <DialogContent
        className="max-h-[85vh] overflow-y-auto"
        {...(mnemonic !== '' && { 'aria-describedby': undefined })}
      >
        <DialogHeader>
          <DialogTitle>
            {mnemonic === '' ? COPY[reason].title : 'Save your new recovery key'}
          </DialogTitle>
        </DialogHeader>
        {mnemonic === '' && <DialogDescription>{COPY[reason].description}</DialogDescription>}

        {mnemonic === '' ? (
          <div className="space-y-4">
            <p className="text-muted-foreground text-sm">{COPY[reason].prompt}</p>
            <Field data-invalid={!!fields.error('password')}>
              <FieldLabel htmlFor="regenerate-password">Password</FieldLabel>
              <PasswordInput
                id="regenerate-password"
                autoFocus
                value={password}
                disabled={loading}
                onChange={(e) => setPassword(e.target.value)}
                onBlur={fields.touch('password')}
                onKeyDown={(e): void => {
                  if (e.key === 'Enter') void handleGenerate()
                }}
                aria-invalid={!!fields.error('password')}
              />
              <FieldErrorSlot>{fields.error('password')}</FieldErrorSlot>
            </Field>
            {hasKeyFile && (
              <Field data-invalid={!!fields.error('keyFile')}>
                <FieldLabel>Key file</FieldLabel>
                <KeyFileInput
                  disabled={loading}
                  onChange={(c) => setKeyFileContents(c)}
                  onClear={() => setKeyFileContents(null)}
                />
                <FieldErrorSlot>{fields.error('keyFile')}</FieldErrorSlot>
              </Field>
            )}
            <FieldError>{error}</FieldError>
            {reason === 'reissue' && (
              <Button
                variant="link"
                className="-mt-4 flex h-auto w-fit gap-1 p-0 font-normal has-[>svg]:px-0"
                aria-label="About recovery keys (opens in your browser)"
                onClick={() => void notvex.shell.openExternal(RECOVERY_KEY_DOCS_URL)}
              >
                About recovery keys
                <ExternalLinkIcon className="size-3" aria-hidden />
              </Button>
            )}
            <DialogFooter>
              <Button variant="ghost" disabled={loading} onClick={() => setOpen(false)}>
                Later
              </Button>
              <Button
                disabled={loading}
                onClick={(): void => {
                  void handleGenerate()
                }}
              >
                {loading && <Spinner aria-hidden />}
                {loading ? 'Re-encrypting vault…' : 'Generate new recovery key'}
              </Button>
            </DialogFooter>
          </div>
        ) : (
          <div ref={scrollDialogToTop} className="space-y-4">
            <RecoveryKeyStep
              mnemonic={mnemonic}
              context={KEY_REPLACED}
              confirmLabel="Done"
              note={reason === 'reissue' ? COPY.reissue.note : undefined}
              onConfirm={finish}
            />
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}
