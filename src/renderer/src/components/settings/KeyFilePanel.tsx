import { useState, type ReactNode } from 'react'

import { AlertTriangleIcon } from 'lucide-react'
import { toast } from 'sonner'

import { FieldErrorSlot } from '@/components/FieldErrorSlot'
import { KeyFileInput } from '@/components/KeyFileInput'
import { PasswordInput } from '@/components/PasswordInput'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Field, FieldError, FieldLabel } from '@/components/ui/field'
import { Spinner } from '@/components/ui/spinner'
import { useFieldErrors } from '@/hooks/use-field-errors'
import { notvex } from '@/lib/ipc'
import { SubpageHeader } from './SettingRow'

export type KeyFileMode =
  { kind: 'add'; contents: Uint8Array; filename: string; sizeBytes: number } | { kind: 'remove' }

interface KeyFilePanelProps {
  mode: KeyFileMode
  onBack: () => void
  onHasKeyFileChange: (hasKeyFile: boolean) => void
  /** True while the vault re-encrypts; see SettingsDialog. */
  onLockChange: (locked: boolean) => void
}

// One step per change: the consequences sit next to the button that commits it. Mounted only
// while the subpage is open, so leaving it discards every field.
export function KeyFilePanel({
  mode,
  onBack,
  onHasKeyFileChange,
  onLockChange
}: KeyFilePanelProps): ReactNode {
  const adding = mode.kind === 'add'
  const [password, setPassword] = useState('')
  const [keyFile, setKeyFile] = useState<Uint8Array | null>(
    mode.kind === 'add' ? mode.contents : null
  )
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')

  const fields = useFieldErrors({
    keyFile: keyFile ? null : 'Choose your key file',
    password: password ? null : 'Enter your current password'
  })
  const submitLabel = adding
    ? { idle: 'Activate', busy: 'Activating…' }
    : { idle: 'Remove', busy: 'Removing…' }

  const handleSubmit = async (): Promise<void> => {
    if (loading || !fields.submit() || !keyFile) return
    setLoading(true)
    setError('')
    onLockChange(true)
    // A rejected call must still release the lock, or the dialog could never be left.
    const res = await (
      adding
        ? notvex.vault.configureKeyFile(password, keyFile)
        : notvex.vault.removeKeyFile(password, keyFile)
    ).catch(() => ({ success: false as const, error: 'Something went wrong. Try again.' }))
    setLoading(false)
    onLockChange(false)
    if (!res.success) {
      setError(res.error)
      return
    }
    // The row's new badge is easy to miss after a wait of seconds on another page, and a screen
    // reader doesn't announce it; the toast does.
    onHasKeyFileChange(adding)
    toast.success(adding ? 'Key file added' : 'Key file removed')
    onBack()
  }

  return (
    <div className="space-y-4">
      <SubpageHeader
        parent="Security"
        title={adding ? 'Add key file' : 'Remove key file'}
        onBack={onBack}
        backDisabled={loading}
      />

      <Alert variant={adding ? 'warning' : 'destructive'}>
        <AlertTriangleIcon />
        <AlertDescription>
          <p>
            {adding ? 'Adding' : 'Removing'} a key file changes your vault encryption; your recovery
            key keeps working.{' '}
            {adding
              ? 'From then on you need both your password and this file to unlock; if you lose the file, only your recovery key opens the vault.'
              : 'After removal your vault is protected by your password only.'}
          </p>
        </AlertDescription>
      </Alert>

      <Field data-invalid={!!fields.error('keyFile')}>
        <FieldLabel>Key file</FieldLabel>
        <KeyFileInput
          initialFile={
            mode.kind === 'add' ? { filename: mode.filename, sizeBytes: mode.sizeBytes } : undefined
          }
          onChange={(contents) => setKeyFile(contents)}
          onClear={() => setKeyFile(null)}
          autoFocus={!adding}
        />
        {adding && (
          <p className="text-muted-foreground text-xs">
            Any file up to 1 MB; larger files use only the first 1 MB. For best security, use a
            generated .nvxkey file.
          </p>
        )}
        <FieldErrorSlot>{fields.error('keyFile')}</FieldErrorSlot>
      </Field>

      <Field data-invalid={!!fields.error('password')}>
        <FieldLabel htmlFor="kf-password">Current password</FieldLabel>
        <PasswordInput
          id="kf-password"
          autoFocus={adding}
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          onBlur={fields.touch('password')}
          placeholder="Enter your password to confirm"
          onKeyDown={(e) => {
            if (e.key === 'Enter') void handleSubmit()
          }}
          aria-invalid={!!fields.error('password')}
        />
        <FieldErrorSlot>{fields.error('password')}</FieldErrorSlot>
      </Field>

      <FieldError>{error}</FieldError>

      <div className="flex justify-end gap-2">
        <Button variant="ghost" onClick={onBack} disabled={loading}>
          Cancel
        </Button>
        <Button
          variant={adding ? 'default' : 'destructive'}
          disabled={loading}
          onClick={() => void handleSubmit()}
        >
          {loading && <Spinner aria-hidden />}
          {loading ? submitLabel.busy : submitLabel.idle}
        </Button>
      </div>
    </div>
  )
}
