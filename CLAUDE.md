# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

**Never weaken a check to make a change pass** (a lint or dependency-cruiser rule, a test, the coverage floor): fix the change, or change the check in its own commit with a stated reason. Contributor workflow, test rules and the coverage floor are in [`CONTRIBUTING.md`](./CONTRIBUTING.md).

## What This Project Is

**Notvex** is a cross-platform Electron desktop app for secure, fully-local encrypted notes. All data lives in a single SQLCipher-encrypted SQLite database — no account, no server, no network. Core crypto stack: Argon2id (KDF), XChaCha20-Poly1305 (note encryption), SQLCipher (AES-256 database), BIP39 recovery key, optional key-file second factor.

## Commands

```bash
pnpm dev            # Start Electron + Vite dev server
pnpm build          # Production build (all processes)
pnpm build:win      # Windows installer
pnpm build:mac      # macOS installer
pnpm build:linux    # Linux installer
pnpm typecheck      # Type-check main + preload + renderer
pnpm lint           # ESLint (zero warnings allowed)
pnpm lint:fix       # ESLint with auto-fix
pnpm lint:prune     # Drop entries for fixed problems from eslint-suppressions.json
pnpm format         # Prettier format (TS, CSS, JSON)
pnpm format:check   # Check formatting without writing
pnpm validate       # typecheck + lint + format:check
pnpm depcruise      # IPC/vault boundary check (.dependency-cruiser.cjs)
pnpm test           # Vitest, all tests (test:watch for watch mode)
pnpm test:<area>    # One folder under tests/: main, vault, db, ipc, app, preload, renderer
pnpm test:coverage  # Vitest with coverage
pnpm doctor         # react-doctor scan (doctor:staged for staged files only)
pnpm check:fast     # typecheck + lint — edit loop
pnpm check          # validate + depcruise + tests with coverage — run before calling work done
```

`pnpm check` is the before-done gate. Test rules and the coverage floor are in [`CONTRIBUTING.md` § Tests](./CONTRIBUTING.md#tests).

## Architecture

The project uses electron-vite with three separate build targets. Directories are described by responsibility — read the tree for their current contents.

**`src/main/`** — Electron main process (Node.js backend)
- `index.ts` — Entry point: app lifecycle (single-instance lock, `.nvx` file association), delegates window creation to `window.ts`
- `window.ts` — Creates the `BrowserWindow` (`contextIsolation`/`nodeIntegration` config lives here), applies `setContentProtection`, triggers vault lock on suspend/lock-screen/blur/minimize
- `ipc-handlers.ts` — `registerIpcHandlers`, the single entry point: registers the vault's and every feature's handlers once, and hands each new window to the vault
- `ipc/core.ts` — What every handler module shares: `handle()` (refuses calls from any frame but the app's own page, and turns a handler's exception into a failed reply), the `ok`/`fail` envelope, `requireVault` and `readFully`
- `<feature>/ipc.ts` — That feature's IPC handlers (`vault/`, `notes/`, `tags/`, `prefs/`, `updater/`, `log/`, `clipboard/`, `security/`). Features never import `vault/session.ts`, `vault/lock.ts` or `vault/ipc.ts` (`features-no-vault-session` in `pnpm depcruise`), and no `src/main` folder imports `ipc-handlers.ts` (`no-folder-imports-ipc-loader`); what they need from the vault session comes in as parameters
- `vault/` — The vault: `engine.ts` (open/close, the database and the master key; no Electron), `session.ts` (the unlock or create in progress and its confirmation gates), `lock.ts` (closing on lock: renderer drain and recycle, auto-lock, the current window), `ipc.ts` (the `vault:*` handlers), `db/` (SQLite/SQLCipher queries and schema migrations), and the crypto helpers (KDF, memory locking, BIP39 recovery, key container, backups)
- `log/` — Redacted console logging, the allowlist-only error log file, and crash handlers
- `security/` — Process hardening and the navigation, permission and URL guards
- `prefs/`, `updater/`, `clipboard/`, `notes/`, `tags/` — One folder per main-process service: preferences, auto-update and release notes, clipboard writes with auto-clear, Markdown import/export, tag and note-tag IPC
- Remaining top-level modules are app-lifecycle pieces (menu, file opening, the pending vault, renderer drain on lock, last dialog folder)

**`src/preload/index.ts`** — Exposes `window.notvex` API surface to the renderer via `contextBridge`. Any new IPC channel must be declared here.

**`src/renderer/src/`** — React 19 frontend
- `views/` — Top-level screens (setup, unlock, main app, post-recovery reset)
- `components/` — Feature components, grouped into subfolders by feature; `components/ui/` holds shadcn/ui primitives (see UI Rules)
- `hooks/` — Custom React hooks
- `store/` — Zustand stores (vault state, UI state, preferences)
- `lib/ipc.ts` — Typed IPC client (renderer side); the renderer's only route to main
- `lib/` — Other renderer utilities, including the CodeMirror 6 markdown editor (`lib/editor/`)

**`src/shared/types.ts`** — TypeScript types shared across all three processes.

**`tests/`** — Vitest tests, one folder per area mirroring `src/`: `tests/main/{vault,ipc,app}/` (`tests/main/vault/db/` for the database), `tests/preload/`, `tests/eslint-rules/`, `tests/depcruise/` and `tests/scripts/` run in node, `tests/renderer/` in jsdom. One file per topic, not per module. Never colocate tests in `src/`. Placement and typecheck rules: [`CONTRIBUTING.md` § Tests](./CONTRIBUTING.md#tests).

### IPC Pattern

All renderer↔main communication goes through IPC:
1. Define the handler in its feature folder's `ipc.ts` through `handle()` from `src/main/ipc/core.ts`, and register it from `src/main/ipc-handlers.ts` if the feature is new
2. Expose channel in `src/preload/index.ts` via `contextBridge`
3. Call from renderer via `src/renderer/src/lib/ipc.ts`

### Vault Files on Disk

- `vault.nvx` — SQLCipher-encrypted SQLite database (notes + tags) with metadata, recovery-key-encrypted master key, salt, settings
- `userData/vault-backups/<sha256 of vault path>/` — copies of a vault taken before a header/schema migration; the newest 3 per vault are kept (`vault/backups.ts`)

---

## Code Style

- **Prettier:** no semicolons, single quotes, 2-space indent, 100-char line width, `prettier-plugin-tailwindcss` for class ordering
- **Path aliases:** `@/*` → `src/renderer/src/*` in the renderer; `@main/*` → `src/main/*` in the main process; `@shared/*` -> `src/shared/*`
- **Tailwind CSS 4** — config lives in CSS (`src/renderer/src/assets/main.css`), not `tailwind.config.js`
- **No `any` in TypeScript** — use `unknown` with narrowing or proper types
- **File naming:** React components in PascalCase (`NoteEditor.tsx`), everything else in kebab-case (`ipc-handlers.ts`, `vault.store.ts`)
- **Commits:** Conventional Commits format (`feat:`, `fix:`, `chore:`, etc.), lowercase subject, max 72 chars
- **Comments explain *why*, never history.** A comment states a constraint the code can't
  express, in the present tense, for a reader who has never seen the issue tracker.
  - Never in a comment: issue/PR numbers (`#36`), task/phase numbers, "found by"/"flagged by
    <skill>", "verified by hand", line references (`vault.ts:657`), pointers to `tasks/*.md`.
    That history goes in the **commit body or PR description** — don't copy the PR text into code.
  - One canonical explanation per concept (e.g. `withVaultLock` reentrancy lives in its
    docstring); elsewhere a one-line pointer at most. Never paste the same block twice.
  - If the code already says it, don't comment it.
  - ✅ `// rekey succeeded but the checkpoint threw: newRawKey must still be zeroed`
  - ❌ `// Failure point the issue's literal suggested diff did NOT cover (#24)…`
  - Enforced by `pnpm lint` (`local/no-history-comments`); narrative and duplication aren't
    machine-checkable, so they're on you.

## Design rules

- **Never split code to meet a number.** Extract when the piece has a responsibility of its own
  that you can name, or more than one consumer. A helper with one consumer stays in that
  consumer's file.
- **Read only what you use from a store:** `useVaultStore((s) => s.notes)`, or `useShallow` for
  several values.
- **Don't store what can be derived** from other state or props; compute it where it's used.
- **Reuse before repeating:** look for an existing hook, component or helper first.
- **Limits** (`pnpm lint`, `src/` except `components/ui/`): complexity 15 per function, 400 lines
  of code per file. If meeting one would make the code worse, say why on the spot
  (`// eslint-disable-next-line complexity -- reason`, or `/* eslint-disable max-lines -- reason */`
  at the top of the file). This is only for those two limits, never for a security rule.

---

## UI Rules — read before writing any component or style

### 1. Never use raw HTML elements — always check for an existing component first

Before writing any `<button>`, `<input>`, `<dialog>`, `<select>`, or any other 
interactive element, follow this order:

**Step 1 — Check `src/renderer/src/components/ui/`**
List the folder first — its contents change with every `shadcn add`, so don't rely on
memory. If a component exists there that covers the use case, use it. Do not reimplement it.

None of the items in this folder can be changed without the user's prior confirmation.

**Step 2 — If not in `components/ui/`, check shadcn/ui via MCP**
Use the installed shadcn MCP to search if shadcn/ui has a component for the use case.
If it does, **stop and ask** before adding it:
> "shadcn/ui has a `<ComponentName>` component that covers this. Should I add it with 
> `npx shadcn@latest add <component>`?"

Do not add shadcn components without explicit approval.

**Step 3 — Only if neither exists, build a custom component**
Place it in `src/renderer/src/components/` (not in `components/ui/` — that folder 
is reserved for shadcn primitives).

### 2. Never hardcode colors — use CSS variables from main.css

All colors are defined as CSS custom properties in `src/renderer/src/assets/main.css`.
Always use Tailwind semantic tokens that map to those variables.

```
✅ Correct — semantic tokens
bg-background       text-foreground
bg-card             text-card-foreground
bg-popover          text-popover-foreground
bg-primary          text-primary-foreground
bg-secondary        text-secondary-foreground
bg-muted            text-muted-foreground
bg-accent           text-accent-foreground
bg-destructive      text-destructive-foreground
border-border
ring-ring

❌ Wrong — never use these
bg-[#121212]        text-[#ffffff]
bg-zinc-900         text-zinc-100
bg-neutral-800      border-gray-700
```

If a color in main.css doesn't have a Tailwind token mapped, add the mapping 
in main.css rather than hardcoding the hex value.

### 3. Dark mode only

Notvex has no light mode. Do not add `dark:` variants — all styles apply to 
dark mode by default. Do not add any light/dark toggle logic.

### 4. No inline styles

Never use the `style` prop for colors, spacing, or layout. All styling goes 
through Tailwind classes using the tokens above.

### 5. Copy

- **Sentence case** for every label, button, menu item, tab, heading and tooltip. Proper nouns
  keep their capitals (Notvex, GitHub, Markdown). The native macOS menu (`main/app-menu.ts`)
  follows the platform's Title Case.
- **`…` (U+2026), never `...`**, and only on commands that ask for more input before acting
  (`Open vault…`, `Tag note with…`). `pnpm lint` (`local/ellipsis`) rejects three dots.
- **Actions that open the browser** get no ellipsis. They end with
  `<ExternalLinkIcon aria-hidden />` and set an `aria-label` of the visible label plus
  " (opens in your browser)". Menu and palette items keep their leading icon (the column every
  item shares); buttons carry only the external icon, since two icons crowd a button.
- **One name per action** everywhere it appears: menu, palette, button. A button may put a verb
  in front (`Documentation` in a menu, `Open documentation` on a Settings button), since a
  Settings row pairs a noun label with a verb button. Section headings use
  shadcn's style (`text-xs font-medium text-muted-foreground`), not uppercase.
- **Errors start "Couldn't …"** (`Couldn't move the note to the trash`), never "Failed to …" or
  "Could not …". This covers main's IPC errors too, since the renderer shows them as-is.
- **A field's validation message says what to do** (`Use at least 12 characters`,
  `Passwords don't match`), shown as a `FieldError` once the field is left or the form submitted.
  "Couldn't …" is for an action that failed.
- **Success toasts only when the result isn't on screen** (copied, exported, logs cleared), and
  never "successfully". A change the user can see (a new tag in the sidebar) needs no toast.

```tsx
// ✅
<DropdownMenuItem onClick={openBugReport} aria-label="Report a bug (opens in your browser)">
  <BugIcon />
  Report a bug
  <ExternalLinkIcon className="ml-auto" aria-hidden />
</DropdownMenuItem>

// ❌ Title Case, an ellipsis on a browser action, and a second name for it elsewhere
<CommandItem>Report a Bug...</CommandItem>
<Button>Report bug</Button>
```

### 6. Hints and shortcuts

- **Hover hints use `Tooltip`, never `title=`.** A native title ignores the theme and the delay.
  An icon-only button also gets an `aria-label`: a tooltip describes, it doesn't name.
- **Shortcuts use `<Shortcut keys="Mod-Shift-e" />`** (CodeMirror notation), never hand-written
  key text. It shows `Ctrl Shift E`, or `⌘ ⇧ E` on macOS.

---

## Security Rules — never violate these

### Crypto and vault
- The renderer **never** imports or calls crypto functions directly
- The renderer **never** imports `@journeyapps/sqlcipher`, `libsodium-wrappers-sumo`, or any vault module
- All crypto and DB operations go through IPC → the main-process handlers (`<feature>/ipc.ts`, including `vault/ipc.ts`) → the vault modules
- The master key lives only in the main process memory (`sodium.malloc`), never in the renderer

### Memory
- Use `sodium.memzero` on any decrypted buffer when it goes out of scope
- The Zustand store never holds decrypted note content — only decrypted titles (needed for the sidebar list)
- Decrypted note content lives only in the active editor's local React state
- On vault lock: clear all decrypted content from memory before navigating to Unlock

### IPC
- `contextIsolation: true`, `nodeIntegration: false` and `sandbox: true` — never change these
- Every IPC handler returns `{ success: true, data }` or `{ success: false, error: string }`
- Never let exceptions propagate unhandled from main to renderer

### Content protection
- `mainWindow.setContentProtection(true)` unless `allowScreenCapture` is `true` in `prefs.json`
- Never load remote URLs in any BrowserWindow

---

## Adding New Features — checklist

1. **IPC first:** define the handler in its feature's `ipc.ts` and expose it in `preload/index.ts` before touching the renderer
2. **Types in `shared/types.ts`:** any type used across processes goes there
3. **Check `components/ui/`** before building any UI element (see UI Rules above)
4. **Use semantic color tokens** — no hardcoded colors (see UI Rules above)
5. **Optimistic updates:** UI updates immediately, IPC call follows, revert + toast on error
6. **`sodium.memzero`** on any sensitive buffer when done with it
7. **Comments: why only** — history goes in the commit/PR, not the code (see Code Style)
8. **Run `pnpm check`** before considering any feature complete
