import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const SCRIPT = resolve('scripts/report-exceptions.ts')
const TSX = resolve('node_modules/tsx/dist/cli.mjs')

/** Commits `before`, then `after`, and reports on that change. */
function report(before: Record<string, string>, after: Record<string, string>): string[] {
  const root = mkdtempSync(join(tmpdir(), 'exceptions-'))
  const git = (...args: string[]): void => {
    const config = ['user.name=t', 'user.email=t@t', 'commit.gpgsign=false', 'core.autocrlf=false']
    execFileSync('git', [...config.flatMap((c) => ['-c', c]), ...args], { cwd: root })
  }
  try {
    git('init', '-q')
    for (const files of [before, after]) {
      for (const [file, content] of Object.entries(files)) {
        mkdirSync(join(root, dirname(file)), { recursive: true })
        writeFileSync(join(root, file), content)
      }
      git('add', '-A')
      git('commit', '-qm', 'step', '--allow-empty')
    }
    const out = execFileSync(process.execPath, [TSX, SCRIPT, 'HEAD~1', 'HEAD'], { cwd: root })
    return out.toString().split('\n').filter(Boolean)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

type Record_ = { [file: string]: { [rule: string]: { count: number } } }

const record = (entries: Record_): Record<string, string> => ({
  'eslint-suppressions.json': JSON.stringify(entries, null, 2)
})

const where = (lines: string[]): (string | undefined)[] =>
  lines.map((line) => /^::warning (file=[^:]+)::/.exec(line)?.[1])

describe('report-exceptions', { timeout: 30_000 }, () => {
  it('warns on the line of a new lint exception', () => {
    const lines = report(
      { 'src/a.ts': 'export const a = 1\n' },
      {
        'src/a.ts': [
          'export const a = 1',
          '// eslint-disable-next-line complexity -- reason',
          'export const b = 2 // eslint-disable-line no-console',
          '/* eslint-disable max-lines -- reason */',
          ''
        ].join('\n')
      }
    )
    expect(where(lines)).toEqual([
      'file=src/a.ts,line=2',
      'file=src/a.ts,line=3',
      'file=src/a.ts,line=4'
    ])
  })

  it('ignores exceptions that were already there', () => {
    const excepted = '// eslint-disable-next-line complexity -- reason\nexport const a = 1\n'
    const lines = report(
      { 'src/a.ts': excepted },
      { 'src/a.ts': `export const b = 2\n${excepted}` }
    )
    expect(lines).toEqual([])
  })

  it('warns when the record gains an entry or a higher count', () => {
    const lines = report(
      record({ 'src/a.ts': { complexity: { count: 1 } } }),
      record({
        'src/a.ts': { complexity: { count: 2 } },
        'src/b.ts': { 'max-lines': { count: 1 } }
      })
    )
    // The line of each rule in the new record.
    expect(where(lines)).toEqual([
      'file=eslint-suppressions.json,line=3',
      'file=eslint-suppressions.json,line=8'
    ])
  })

  it('stays quiet when the record only shrinks', () => {
    const lines = report(
      record({
        'src/a.ts': { complexity: { count: 2 } },
        'src/b.ts': { 'max-lines': { count: 1 } }
      }),
      record({ 'src/a.ts': { complexity: { count: 1 } } })
    )
    expect(lines).toEqual([])
  })

  it('exits successfully even when it warns', () => {
    // report() runs the script with execFileSync, which throws on a non-zero exit.
    const run = (): string[] =>
      report({ 'src/a.ts': '' }, { 'src/a.ts': '/* eslint-disable max-lines */\n' })
    expect(run).not.toThrow()
    expect(run()).toHaveLength(1)
  })

  it('warns on a rule configuration comment and on a split block comment', () => {
    const lines = report(
      { 'src/a.ts': '' },
      {
        'src/a.ts': [
          '/* eslint complexity: "off" */',
          '/*',
          '  eslint-disable max-lines */',
          '/* eslint',
          '  no-console: 0 */',
          '// eslint runs on: every file',
          ''
        ].join('\n')
      }
    )
    expect(where(lines)).toEqual([
      'file=src/a.ts,line=1',
      'file=src/a.ts,line=3',
      'file=src/a.ts,line=4'
    ])
  })
})
