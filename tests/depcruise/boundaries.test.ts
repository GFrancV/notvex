import { execFile } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import type { ICruiseResult } from 'dependency-cruiser'
import { describe, expect, it } from 'vitest'

const BIN = resolve('node_modules/dependency-cruiser/bin/dependency-cruiser.mjs')

// The CLI exits non-zero when a rule fails, with the report still on stdout.
async function cruise(cwd: string): Promise<ICruiseResult> {
  const args = [BIN, 'src', '--config', '.dependency-cruiser.cjs', '--output-type', 'json']
  const { stdout } = await promisify(execFile)(process.execPath, args, {
    cwd,
    maxBuffer: 64 * 1024 * 1024
  }).catch((error: { stdout: string }) => error)
  return JSON.parse(stdout)
}

// Cruises a throwaway project under the real config, so no violation has to live in src.
async function violations(files: Record<string, string>): Promise<string[]> {
  const root = mkdtempSync(join(tmpdir(), 'depcruise-'))
  try {
    for (const file of ['.dependency-cruiser.cjs', 'tsconfig.json']) {
      copyFileSync(file, join(root, file))
    }
    for (const [file, code] of Object.entries(files)) {
      mkdirSync(join(root, dirname(file)), { recursive: true })
      writeFileSync(join(root, file), code)
    }
    const { summary } = await cruise(root)
    return summary.violations.map((v) => `${v.rule.severity} ${v.rule.name}`)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

describe('dependency boundaries', { timeout: 60_000 }, () => {
  it('resolves every path alias import in src', async () => {
    const { modules } = await cruise(process.cwd())
    const aliased = modules
      .flatMap((m) => m.dependencies)
      .filter((d) => /^@(\/|main\/|shared\/)/.test(d.module))

    expect(aliased.length).toBeGreaterThan(0)
    expect(aliased.filter((d) => d.couldNotResolve).map((d) => d.module)).toEqual([])
  })

  it('fails on a circular import in the renderer through an alias', async () => {
    const found = await violations({
      'src/renderer/src/a.ts': "import { b } from '@/b'\nexport const a = (): unknown => b\n",
      'src/renderer/src/b.ts': "import { a } from '@/a'\nexport const b = (): unknown => a\n"
    })
    expect(found).toContain('error no-circular')
  })

  it('fails on a circular import in main', async () => {
    const found = await violations({
      'src/main/a.ts': "import { b } from '@main/b'\nexport const a = (): unknown => b\n",
      'src/main/b.ts': "import { a } from './a'\nexport const b = (): unknown => a\n"
    })
    expect(found).toContain('error no-circular')
  })

  it('still fails when the renderer imports the vault', async () => {
    const found = await violations({
      'src/main/vault/engine.ts': 'export const key = 1\n',
      'src/renderer/src/a.ts':
        "import { key } from '../../main/vault/engine'\nexport const a = key\n",
      'src/renderer/src/b.ts': "import { key } from '@main/vault/engine'\nexport const b = key\n"
    })
    expect(found).toEqual(['error renderer-no-vault-crypto', 'error renderer-no-vault-crypto'])
  })
})
