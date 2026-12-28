import { ESLint } from 'eslint'
import { describe, expect, it } from 'vitest'

const eslint = new ESLint()

async function ruleIds(code: string, filePath: string): Promise<(string | null)[]> {
  const [result] = await eslint.lintText(code, { filePath })
  return result.messages.map((m) => m.ruleId)
}

// A function starts at 1 and each `if` adds one path.
const withComplexity = (n: number): string =>
  `export function f(x: number): number {\n${'  if (x) x++\n'.repeat(n - 1)}  return x\n}\n`

const linesOfCode = (n: number): string =>
  Array.from({ length: n }, (_, i) => `export const a${i} = ${i}\n`).join('')

// The first lintText() loads the full config and its plugins, which takes seconds.
describe('size limits', { timeout: 30_000 }, () => {
  it('rejects a function with complexity 16 and accepts one with 15', async () => {
    expect(await ruleIds(withComplexity(16), 'src/main/some-module.ts')).toContain('complexity')
    expect(await ruleIds(withComplexity(15), 'src/main/some-module.ts')).not.toContain('complexity')
  })

  it('rejects a file with 401 lines of code and accepts one with 400', async () => {
    expect(await ruleIds(linesOfCode(401), 'src/main/some-module.ts')).toContain('max-lines')
    expect(await ruleIds(linesOfCode(400), 'src/main/some-module.ts')).not.toContain('max-lines')
  })

  it('does not count blank lines or comments toward the file limit', async () => {
    const code = linesOfCode(400) + '\n// why\n/* why\n */\n'.repeat(20)
    expect(await ruleIds(code, 'src/main/some-module.ts')).not.toContain('max-lines')
  })

  it.each([
    'src/renderer/src/components/ui/some-primitive.tsx',
    'tests/main/some.test.ts',
    'scripts/some-script.ts'
  ])('skips components/ui, tests and scripts: %s', async (filePath) => {
    const ids = await ruleIds(withComplexity(16) + linesOfCode(401), filePath)
    expect(ids).not.toContain('complexity')
    expect(ids).not.toContain('max-lines')
  })
})
