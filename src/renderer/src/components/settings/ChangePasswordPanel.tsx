import { type ReactNode, useEffect, useState } from 'react'
import { toast } from 'sonner'

import { FieldErrorSlot } from '@/components/FieldErrorSlot'
import { KeyFileInput } from '@/components/KeyFileInput'
import { PasswordInput } from '@/components/PasswordInput'
import { PasswordStrengthBar } from '@/components/password-strength-bar'
import { Button } from '@/components/ui/button'
import { Field, FieldError, FieldLabel } from '@/components/ui/field'
import { Spinner } from '@/components/ui/spinner'
import { useFieldErrors } from '@/hooks/use-field-errors'
import { notvex } from '@/lib/ipc'
import { confirmError, newPasswordError } from '@/lib/password-rules'
import { SubpageHeader } from './SettingRow'

interface ChangePasswordPanelProps {
  onBack: () => void
  /** True while the vault re-encrypts; see SettingsDialog. */
  onLockChange: (locked: boolean) => void
}

// Mounted only while the subpage is open, so leaving it discards every field.
export function ChangePasswordPanel({ onBack, onLockChange }: ChangePasswordPanelProps): ReactNode {
  const [currentPw, setCurrentPw] = useState('')
  const [newPw, setNewPw] = useState('')
  const [confirmPw, setConfirmPw] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [hasKeyFile, setHasKeyFile] = useState(false)
  const [keyFileContents, setKeyFileContents] = useState<Uint8Array | null>(null)

  useEffect(() => {
    void notvex.vault.getHasKeyFile().then((r) => {
      setHasKeyFile(r.success ? r.data : false)
    })
  }, [])

  const fields = useFieldErrors({
    current: currentPw ? null : 'Enter your current password',
    keyFile: hasKeyFile && !keyFileContents ? 'Choose your key file' : null,
    newPw: newPasswordError(newPw, currentPw),
    confirm: confirmError(newPw, confirmPw)
  })

  const handleSubmit = async (): Promise<void> => {
    setError('')
    if (!fields.submit()) return
    setLoading(true)
    onLockChange(true)
    // A rejected call must still release the lock, or the dialog could never be left.
    const res = await notvex.vault
      .changePassword(currentPw, newPw, keyFileContents ?? undefined)
      .catch(() => ({ success: false as const, error: 'Something went wrong. Try again.' }))
    setLoading(false)
    onLockChange(false)
    if (!res.success) {
      setError(res.error)
      return
    }
    // The new password shows nowhere, so only a toast says it took.
    toast.success('Password changed')
    onBack()
  }

  return (
    <div className="space-y-2">
      <SubpageHeader
        parent="Security"
        title="Change password"
        onBack={onBack}
        backDisabled={loading}
      />

      <div className="mt-2 space-y-4">
        {/* Current password */}
        <Field data-invalid={!!fields.error('current')}>
          <FieldLabel htmlFor="current-password">Current password</FieldLabel>
          <PasswordInput
            id="current-password"
            autoFocus
            value={currentPw}
            onChange={(e) => setCurrentPw(e.target.value)}
            onBlur={fields.touch('current')}
            placeholder="Your current password"
            aria-invalid={!!fields.error('current')}
          />
          <FieldErrorSlot>{fields.error('current')}</FieldErrorSlot>
        </Field>

        {/* Key file (only shown when vault has one configured) */}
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

        {/* New password */}
        <Field data-invalid={!!fields.error('newPw')}>
          <FieldLabel htmlFor="new-password">New password</FieldLabel>
          <PasswordInput
            id="new-password"
            value={newPw}
            onChange={(e) => setNewPw(e.target.value)}
            onBlur={fields.touch('newPw')}
            placeholder="At least 12 characters"
            aria-invalid={!!fields.error('newPw')}
          />
          {newPw.length > 0 && <PasswordStrengthBar password={newPw} />}
          <FieldErrorSlot>{fields.error('newPw')}</FieldErrorSlot>
        </Field>

        {/* Confirm new password */}
        <Field data-invalid={!!fields.error('confirm')}>
          <FieldLabel htmlFor="confirm-password">Confirm new password</FieldLabel>
          <PasswordInput
            id="confirm-password"
            value={confirmPw}
            onChange={(e) => setConfirmPw(e.target.value)}
            onBlur={fields.touch('confirm')}
            placeholder="Repeat new password"
            onKeyDown={(e): void => {
              if (e.key === 'Enter' && !loading) void handleSubmit()
            }}
            aria-invalid={!!fields.error('confirm')}
          />
          <FieldErrorSlot>{fields.error('confirm')}</FieldErrorSlot>
        </Field>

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
            {loading ? 'Re-encrypting vault…' : 'Change password'}
          </Button>
        </div>
      </div>
    </div>
  )
}
