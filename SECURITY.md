# Security Policy

Notvex stores notes in a single SQLCipher-encrypted local database. There is no
account, no server, and no network sync — but the crypto stack (Argon2id, XChaCha20-Poly1305,
SQLCipher, BIP39 recovery, IPC boundary between main/renderer) is exactly the
kind of code where a subtle bug can quietly break the guarantees users are
trusting. If you find one, please report it privately rather than opening a
public issue.

## Supported Versions

Notvex ships auto-updates via `electron-updater` and does not maintain parallel
release branches. Only the **latest released version** (see
[Releases](https://github.com/GFrancV/notvex/releases)) receives security fixes.
If you're on an older version, please update before reporting — the issue may
already be fixed.

Notvex checks GitHub for a new version on startup. If you turn that off
(**Settings → Updates**), you won't be told about security fixes:
check manually from **Settings → About** to stay on the latest version.

## Verified updates

Since v0.4.0, Notvex installs an update only if the release's `latest.yml`
(`latest-mac.yml` on macOS, `latest-linux.yml` on Linux) carries an OpenSSH
signature from one of the keys below, and the downloaded file's name, sha512 and
version match that signed file. The keys are kept outside GitHub, so control of
the GitHub account or a CI token isn't enough to ship an update. A missing or
invalid signature means the update isn't installed. A new key is trusted only
through a release signed by a key already listed here.

Update keys, in `allowed_signers` format:

```
notvex namespaces="notvex-update" sk-ssh-ed25519@openssh.com AAAAGnNrLXNzaC1lZDI1NTE5QG9wZW5zc2guY29tAAAAILw2sLgfq5C5WYbdEfiMoAXNum4FMwjrVq+41G+ah1WkAAAAEXNzaDpub3R2ZXgtdXBkYXRl
notvex namespaces="notvex-update" sk-ssh-ed25519@openssh.com AAAAGnNrLXNzaC1lZDI1NTE5QG9wZW5zc2guY29tAAAAIPG66hNcl4EJa5Oxoa4WUKFiuYvAk+n94dVQlvrErO4kAAAAEXNzaDpub3R2ZXgtdXBkYXRl
```

To check a release by hand, see
[Verify downloads](https://notvex.vercel.app/docs/verify-downloads#update-signature).

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.

Instead, report privately using:

- **GitHub Private Vulnerability Reporting**: go to the
  [Security tab](https://github.com/GFrancV/notvex/security/advisories/new) of
  this repository and click "Report a vulnerability".

Please include:
- A description of the vulnerability and its potential impact
- Steps to reproduce (a minimal repro is ideal)
- The affected version/commit and platform (Windows/macOS/Linux)

### What to expect

- **Acknowledgement** within 5 business days.
- An initial assessment (confirmed / needs more info / declined) within
  14 days of acknowledgement.
- If confirmed, a fix is prioritized and a coordinated disclosure timeline is
  agreed with you before any public write-up. Credit is given in the release
  notes / advisory unless you'd prefer to stay anonymous.
- If declined (not a vulnerability, out of scope, etc.), an explanation of why.

## Scope

**In scope:**
- Key derivation, encryption, or memory-handling bugs in `src/main/vault/`
  (e.g. weak KDF params, key material left unzeroed, nonce reuse, timing
  leaks in comparisons)
- Database encryption issues in `src/main/vault/db/` or the SQLCipher integration
- IPC boundary issues that let the renderer read/derive secrets it shouldn't
  (`src/main/ipc/core.ts`, the `ipc.ts` in each `src/main` feature folder
  including `src/main/vault/ipc.ts`, `src/preload/`) — e.g. the master key or
  decrypted note content leaking outside the main process
- Recovery key (BIP39) or key-file handling flaws
- Ways to bypass vault lock, `setContentProtection`, or auto-lock behavior
- Supply-chain concerns in build/release tooling (`electron-builder.yml`,
  `.github/workflows/`)

**Out of scope:**
- Attacks requiring physical access to an already-unlocked device
- Social engineering
- Issues in third-party dependencies without a demonstrated path to impact in
  Notvex itself (report those upstream)
- Missing security headers/best-practice nitpicks with no demonstrated
  exploit, given Notvex loads no remote content and has no network surface
