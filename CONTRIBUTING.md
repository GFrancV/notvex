# Contributing to Notvex

Thanks for helping. Notvex keeps people's notes encrypted on their own computer, so changes are held to a strict bar on security and privacy. This guide covers what you need to get a change merged.

## Before you start

- **Bugs:** open an issue with the bug report form. Never include note content, passwords or a recovery key.
- **Security vulnerabilities:** don't open an issue. Report them privately as described in [SECURITY.md](./SECURITY.md).
- **New features or larger changes:** open an issue first and wait for a go-ahead, so no one spends time on work that won't be merged.
- **Small fixes** (a typo, an obvious bug with a clear fix) can go straight to a pull request.

Search the existing issues before opening a new one.

## Setup

Prerequisites and install steps are in the README's [Development](./README.md#development) section. `pnpm dev` starts the app.

## Making a change

1. Fork the repository and branch from `main`: `fix/short-name` or `feat/short-name`, or `fix/issue-123-short-name` when there's an issue.
2. Read [CLAUDE.md](./CLAUDE.md). Despite its name, it's the project guide for people and coding agents alike: architecture, the IPC pattern, code style, UI rules and security rules.
3. The rules that matter most:
   - The renderer never imports crypto, SQLCipher or vault code. Everything goes through IPC (main's handlers in each feature's `ipc.ts`, `vault/ipc.ts` included → `preload/index.ts` → `lib/ipc.ts`).
   - UI: reuse what's in `src/renderer/src/components/ui/`, use the semantic color tokens from `main.css`, no inline styles, dark mode only.
   - Copy: sentence case, and error messages start with "Couldn't …".
   - Tests go in `tests/`, in the folder that mirrors `src/`, never next to the code.
   - Comments explain why, never history: issue numbers and "fixed in…" go in the commit or PR.

## Checks

```bash
pnpm check
```

It runs typecheck, lint, format, the IPC boundary check and the tests. CI runs the same checks on every pull request. Commit messages are not part of it: they are checked on each commit and on the pull request. Coverage is not part of it because CI does not gate on it; run `pnpm test:coverage` to compare against the floor in [Tests](#tests).

`check` takes about 3 minutes, most of it typecheck (three `tsc` runs without incremental builds). While you work, `pnpm check:fast` or `pnpm lint` and `pnpm depcruise` are enough.

`pnpm test:vault` and `pnpm test:main` derive keys with Argon2id and use a lot of memory. On a machine with little RAM, run the other areas (`pnpm test:renderer`, `pnpm test:db`, …) while you work.

## Tests

- Tests live in `tests/`, in the folder that mirrors the code (`tests/main/vault/` tests `src/main/vault/`), never in `src/`: lint, format and typecheck only cover `tests/**`. Split a file by topic once it grows past a few hundred lines; fixtures shared by several files go in a non-`.test.ts` module next to them (`tests/main/vault/helpers.ts`).
- React tests go in `tests/renderer/` with a `// @vitest-environment jsdom` docblock. They typecheck under `tsconfig.web.json`; `tests/main/**`, `tests/preload/**` and `tests/eslint-rules/**` under `tsconfig.node.json`, which excludes `tests/renderer`.
- Import source through the path aliases (`@main/…`, `@/…`) in `import`, `vi.mock` and `typeof import()` alike.
- `vi.mock` is hoisted only within its own file. A shared harness can hold the mocks (`tests/main/ipc/confirmation-gates/harness.ts`) only when the tests import the mocked code dynamically; with static imports, keep `vi.mock` in each file.
- A test that depends on effects re-running must pass `reactStrictMode: true` to `render`/`renderHook`. Wrapping the tree in `<StrictMode>` does not re-run effects under Testing Library.

### Coverage

Measured with `pnpm test:coverage`, not gated in CI. It must not fall below this floor; update the table when it rises.

| Statements         | Branches           | Functions         | Lines              |
| ------------------ | ------------------ | ----------------- | ------------------ |
| 55.99% (2387/4263) | 48.63% (1019/2095) | 48.87% (521/1066) | 57.38% (2183/3804) |

A drop is fine only when the code shrank under the same tests: record the before/after counts in the commit. Don't invent a target.

## Commits

- [Conventional Commits](https://www.conventionalcommits.org/) in lowercase: `feat:`, `fix:`, `refactor:`, `perf:`, `style:`, `test:`, `docs:`, `chore:`, `build:` or `revert:`, with an optional scope (`fix(editor): …`).
- The first line is at most 72 characters.
- One logical change per commit. Pull requests are merged with a merge commit, so your commits reach `main` as you wrote them.

commitlint checks every commit locally and in CI.

## Pull requests

- Fill in the template: what changes and why, a test plan that says what you actually checked, and `Closes #123` when there's an issue.
- Keep a pull request to one change. Unrelated fixes go in their own.
- Screenshots: use a test vault, never your real notes. Turn off **Settings → Security → Prevent screen capture** first, or they come out black on Windows and macOS.

### Using AI tools

They're welcome. You're responsible for what you submit: read and understand every line, run the checks, and be ready to explain any of it in review.

## License

By contributing, you agree that your contributions are licensed under the [GNU AGPL-3.0](./LICENSE), the project's license.
