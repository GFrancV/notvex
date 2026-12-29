import { ESLint, RuleTester } from 'eslint'
import { describe, expect, it } from 'vitest'

import rule from '../../eslint-rules/no-whole-store.mjs'

// RuleTester registers its own describe/it; vitest globals are off.
RuleTester.describe = describe
RuleTester.it = it
RuleTester.itOnly = it.only

const wholeStore = [{ messageId: 'wholeStore' }]

new RuleTester().run('no-whole-store', rule, {
  // rejects a store hook called without a selector
  valid: [
    'const notes = useVaultStore((s) => s.notes)',
    'const store = createStore()',
    // accepts a selector, with or without useShallow
    'const sort = usePrefsStore((s) => s.noteSort)',
    'const locked = useUiStore((state) => state.settingsLocked)',
    'const { tags } = useVaultStore(useShallow((s) => ({ tags: s.tags })))'
  ],
  invalid: [
    { code: 'const { notes } = useVaultStore()', errors: wholeStore },
    { code: 'const prefs = usePrefsStore()', errors: wholeStore },
    // rejects a selector that returns the whole state
    { code: 'const state = useVaultStore((s) => s)', errors: wholeStore },
    { code: 'const state = useUiStore((state) => state)', errors: wholeStore },
    { code: 'const state = useVaultStore(useShallow((s) => s))', errors: wholeStore }
  ]
})

describe('no-whole-store scope', { timeout: 30_000 }, () => {
  const eslint = new ESLint()
  const enabled = async (filePath: string): Promise<boolean> =>
    (await eslint.calculateConfigForFile(filePath)).rules?.['local/no-whole-store'] !== undefined

  it.each([
    'src/renderer/src/components/some-component.tsx',
    'src/renderer/src/hooks/use-something.ts'
  ])('applies to %s', async (filePath) => {
    expect(await enabled(filePath)).toBe(true)
  })

  it.each(['src/renderer/src/components/ui/some-primitive.tsx', 'tests/renderer/some.test.ts'])(
    'skips %s',
    async (filePath) => {
      expect(await enabled(filePath)).toBe(false)
    }
  )
})
