import { type ReactNode, useEffect, useState } from 'react'

import { FieldErrorSlot } from '@/components/FieldErrorSlot'
import { KeyFileInput } from '@/components/KeyFileInput'
import { PasswordInput } from '@/components/PasswordInput'
import { KEY_REPLACED, RecoveryKeyStep } from '@/components/RecoveryKeyStep'
import { Button } from '@/components/ui/button'
import { Field, FieldError, FieldLabel } from '@/components/ui/field'
import { Spinner } from '@/components/ui/spinner'
import { useFieldErrors } from '@/hooks/use-field-errors'
import { notvex } from '@/lib/ipc'
import { SubpageHeader } from './SettingRow'

interface RecoveryKeyPanelProps {
  onBack: () => void
  /** True while leaving would discard the new recovery key; see SettingsDialog. */
  onLockChange: (locked: boolean) => void
}

// The password stays: a new one guards nothing against the lost words, which keep opening every
// older copy whatever the password. A password exposed with them is what Change password is for.
export function RecoveryKeyPanel({ onBack, onLockChange }: RecoveryKeyPanelProps): ReactNode {
  const [password, setPassword] = useState('')
  const [hasKeyFile, setHasKeyFile] = useState(false)
  const [keyFileContents, setKeyFileContents] = useState<Uint8Array | null>(null)
  const [mnemonic, setMnemonic] = useState('')
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)

  useEffect(() => {
    void notvex.vault.getHasKeyFile().then((r) => {
      setHasKeyFile(r.success ? r.data : false)
    })
  }, [])

  const fields = useFieldErrors({
    current: password ? null : 'Enter your current password',
    keyFile: hasKeyFile && !keyFileContents ? 'Choose your key file' : null
  })

  const handleSubmit = async (): Promise<void> => {
    setError('')
    if (!fields.submit()) return
    setLoading(true)
    onLockChange(true)
    // A rejected call must still release the lock, or the dialog could never be left.
    const res = await notvex.vault
      .regenerateRecoveryKey(password, keyFileContents ?? undefined)
      .catch(() => ({ success: false as const, error: 'Something went wrong. Try again.' }))
    setLoading(false)
    if (!res.success) {
      onLockChange(false)
      setError(res.error)
      return
    }
    setPassword('')
    setMnemonic(res.data.mnemonic)
  }

  const finish = (): void => {
    // See ChangePasswordPanel: a failed confirm only means the next unlock warns.
    void notvex.vault.confirmRecoverySaved().catch(() => undefined)
    onLockChange(false)
    onBack()
  }

  // Main has already re-keyed the vault by the time the mnemonic arrives, so it must be seen.
  const locked = loading || mnemonic !== ''

  return (
    <div className="space-y-2">
      <SubpageHeader
        parent="Security"
        title="Generate new recovery key"
        onBack={onBack}
        backDisabled={locked}
      />

      {mnemonic === '' ? (
        <div className="mt-2 space-y-4">
          <p className="text-muted-foreground text-xs">
            If your password may have been seen too, change it as well: a new recovery key
            doesn&apos;t change your password.
          </p>

          <Field data-invalid={!!fields.error('current')}>
            <FieldLabel htmlFor="current-password">Current password</FieldLabel>
            <PasswordInput
              id="current-password"
              autoFocus
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              onBlur={fields.touch('current')}
              onKeyDown={(e): void => {
                if (e.key === 'Enter' && !loading) void handleSubmit()
              }}
              placeholder="Your current password"
              aria-invalid={!!fields.error('current')}
            />
            <FieldErrorSlot>{fields.error('current')}</FieldErrorSlot>
          </Field>

          {hasKeyFile && (
            <Field data-invalid={!!fields.error('keyFile')}>
              <FieldLabel>Key file</FieldLabel>
              <KeyFileInput
                onChange={(c) => setKeyFileContents(c)}
                onClear={() => setKeyFileContents(null)}
              />
              <FieldErrorSlot>{fields.error('keyFile')}</FieldErrorSlot>
            </Field>
          )}

          <FieldError>{error}</FieldError>

          <div className="flex justify-end gap-2 pt-1">
            <Button variant="ghost" onClick={onBack} disabled={loading}>
              Cancel
            </Button>
            <Button
              onClick={(): void => {
                void handleSubmit()
              }}
              disabled={loading}
            >
              {loading && <Spinner aria-hidden />}
              {loading ? 'Re-encrypting vault…' : 'Generate new recovery key'}
            </Button>
          </div>
        </div>
      ) : (
        <div className="mt-2 space-y-4">
          <h3 className="font-semibold">Save your new recovery key</h3>
          <RecoveryKeyStep
            mnemonic={mnemonic}
            context={KEY_REPLACED}
            confirmLabel="Done"
            onConfirm={finish}
          />
        </div>
      )}
    </div>
  )
}
