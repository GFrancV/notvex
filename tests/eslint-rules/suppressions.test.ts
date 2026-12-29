import { existsSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

describe('suppressions record', () => {
  // ESLint ignores an entry for a missing file, so a file recreated at that path would pass.
  it('every file on the record exists', () => {
    const record: Record<string, unknown> = JSON.parse(
      readFileSync('eslint-suppressions.json', 'utf8')
    )
    expect(Object.keys(record).filter((file) => !existsSync(file))).toEqual([])
  })
})
