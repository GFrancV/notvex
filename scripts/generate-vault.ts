import { mkdirSync } from 'fs'
import { dirname, resolve } from 'path'

import { DEFAULT_PASSWORD, generateVault } from './lib/demo-vault'

async function main(): Promise<void> {
  const vaultPath = resolve('.vaults/demo.nvx')
  mkdirSync(dirname(vaultPath), { recursive: true })
  const { mnemonic } = await generateVault(vaultPath)

  console.log(`Dev vault created (test data only, not for real notes)

Path:            ${vaultPath}
Password:        ${DEFAULT_PASSWORD}
Recovery phrase: ${mnemonic}`)
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err)
  process.exit(1)
})
