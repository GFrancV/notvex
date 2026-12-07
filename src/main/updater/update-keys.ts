// Public keys allowed to sign the release's latest*.yml (primary and backup), as the type and key
// of an OpenSSH `.pub` line. A new key is trusted only through a release signed by a key already
// listed here. SECURITY.md publishes the same keys.
export const UPDATE_KEYS: readonly string[] = [
  'sk-ssh-ed25519@openssh.com AAAAGnNrLXNzaC1lZDI1NTE5QG9wZW5zc2guY29tAAAAILw2sLgfq5C5WYbdEfiMoAXNum4FMwjrVq+41G+ah1WkAAAAEXNzaDpub3R2ZXgtdXBkYXRl',
  'sk-ssh-ed25519@openssh.com AAAAGnNrLXNzaC1lZDI1NTE5QG9wZW5zc2guY29tAAAAIPG66hNcl4EJa5Oxoa4WUKFiuYvAk+n94dVQlvrErO4kAAAAEXNzaDpub3R2ZXgtdXBkYXRl'
]
