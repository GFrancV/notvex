import { generateFromArgs } from './lib/demo-vault'

async function main(): Promise<void> {
  const { vaultPath, password, mnemonic, real } = await generateFromArgs(
    process.argv.slice(2),
    process.cwd()
  )
  const kind = real ? 'Real vault' : 'Dev vault'

  console.log(`${kind} created (test data only, not for real notes)

Path:            ${vaultPath}
Password:        ${password}
Recovery phrase: ${mnemonic}`)
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err)
  process.exit(1)
})
