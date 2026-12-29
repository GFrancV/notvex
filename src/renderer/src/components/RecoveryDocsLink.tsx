import { ExternalLinkIcon } from 'lucide-react'
import type { ReactNode } from 'react'

import { Button } from '@/components/ui/button'
import { notvex } from '@/lib/ipc'
import { RECOVERY_KEY_DOCS_URL } from '@/lib/links'

// Sits under the text it expands on, inside a space-y-4 container.
export function RecoveryDocsLink(): ReactNode {
  return (
    <Button
      variant="link"
      className="-mt-4 flex h-auto w-fit gap-1 p-0 font-normal has-[>svg]:px-0"
      aria-label="About recovery keys (opens in your browser)"
      onClick={() => void notvex.shell.openExternal(RECOVERY_KEY_DOCS_URL)}
    >
      About recovery keys
      <ExternalLinkIcon className="size-3" aria-hidden />
    </Button>
  )
}
