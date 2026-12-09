/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: 'renderer-no-vault-crypto',
      comment:
        'The master key and decrypted data live only in main. The renderer reaches crypto and the database through IPC (main handlers -> vault modules), never by importing them.',
      severity: 'error',
      from: { path: '^src/renderer' },
      to: {
        path: [
          '^src/main/vault',
          'node_modules/@journeyapps/sqlcipher',
          'node_modules/libsodium-wrappers-sumo'
        ]
      }
    },
    {
      name: 'preload-sandbox-compatible',
      comment:
        'The renderer is sandboxed, so the preload can only require electron at runtime. Node builtins or other packages build fine but leave window.notvex undefined.',
      severity: 'error',
      from: { path: '^src/preload' },
      to: {
        dependencyTypes: [
          'core',
          'npm',
          'npm-dev',
          'npm-optional',
          'npm-peer',
          'npm-no-pkg',
          'npm-unknown'
        ],
        dependencyTypesNot: ['type-only'],
        pathNot: '(^|/)node_modules/electron/'
      }
    },
    {
      name: 'features-no-vault-session',
      comment:
        "vault/session.ts, vault/lock.ts and vault/ipc.ts hold the state of a vault being opened or open. Other src/main folders get what they need from it as parameters, so none of them can read or change that state directly; main's top-level modules start the app and wire it, so they may.",
      severity: 'error',
      from: { path: '^src/main/[^/]+/', pathNot: '^src/main/vault/' },
      to: { path: '^src/main/vault/(session|lock|ipc)\\.ts$' }
    },
    {
      name: 'no-folder-imports-ipc-loader',
      comment:
        'ipc-handlers.ts registers every handler and hands each new window to the vault. Only the window setup calls it; from a src/main folder, vault/ included, it could swap the window the vault reports to and restart the auto-lock.',
      severity: 'error',
      from: { path: '^src/main/[^/]+/' },
      to: { path: '^src/main/ipc-handlers\\.ts$' }
    },
    {
      name: 'no-circular',
      comment: 'Circular imports make the IPC/vault boundary harder to reason about.',
      severity: 'warn',
      from: {},
      to: { circular: true }
    }
  ],
  options: {
    doNotFollow: { path: 'node_modules' },
    tsPreCompilationDeps: true,
    // Without it @main/* and @shared/* stay unresolved, and no rule matches an aliased import.
    tsConfig: { fileName: 'tsconfig.node.json' },
    enhancedResolveOptions: {
      exportsFields: ['exports'],
      conditionNames: ['import', 'require', 'node', 'default']
    }
  }
}
