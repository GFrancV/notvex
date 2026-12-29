// Annotates each lint exception a change adds, so none is merged unseen. It never fails the run.
import { execFileSync } from 'node:child_process'

const [base, head] = process.argv.slice(2)

const git = (...args: string[]): string =>
  execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })

const diff = git(
  'diff',
  '-U0',
  `${base}...${head}`,
  '--',
  '*.ts',
  '*.tsx',
  '*.js',
  '*.mjs',
  '*.cjs'
)

// A disable directive, or a comment that reconfigures rules. Either may open on the line above.
const EXCEPTION = /(\/\/|\/\*|^)\s*eslint-disable|(\/\*|^)\s*eslint(\s*$|\s+["']?[@\w/-]+["']?\s*:)/

let file = ''
let line = 0
for (const text of diff.split('\n')) {
  const hunk = /^@@ \S+ \+(\d+)/.exec(text)
  if (text.startsWith('+++ b/')) file = text.slice(6)
  else if (hunk) line = Number(hunk[1])
  else if (text.startsWith('+')) {
    if (EXCEPTION.test(text.slice(1))) {
      console.log(
        `::warning file=${file},line=${line}::Lint exception added: ${text.slice(1).trim()}`
      )
    }
    line++
  }
}

type Counts = Record<string, Record<string, { count: number }>>

// Compared as data: pruning rewrites neighbouring lines, which a diff would show as additions.
const RECORD = 'eslint-suppressions.json'
const read = (rev: string): string => {
  try {
    return git('show', `${rev}:${RECORD}`)
  } catch {
    return '{}'
  }
}

const before: Counts = JSON.parse(read(git('merge-base', base, head).trim()))
const source = read(head)
const rows = source.split('\n')
for (const [path, rules] of Object.entries(JSON.parse(source) as Counts)) {
  for (const [rule, { count }] of Object.entries(rules)) {
    const was = before[path]?.[rule]?.count ?? 0
    if (count <= was) continue
    const entry = rows.findIndex((row) => row.includes(`"${path}": {`))
    const at = rows.findIndex((row, i) => i > entry && row.includes(`"${rule}": {`))
    console.log(
      `::warning file=${RECORD},line=${at + 1}::Record grew: ${path} has ${count} ${rule}, was ${was}`
    )
  }
}
