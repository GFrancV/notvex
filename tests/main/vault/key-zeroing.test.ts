import { randomBytes } from 'crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import * as bip39 from 'bip39'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { deriveKey, kdf, memzero } from '@main/vault/crypto'
import { allocSecure } from '@main/vault/memlock'
import {
  changePassword,
  closeVault,
  configureKeyFile,
  createVault,
  openVault,
  openVaultWithRecovery,
  removeKeyFile,
  rotateVaultCredentials
} from '@main/vault/engine'
import {
  forceNextDbRunToFail,
  expectNewRawKeyZeroed,
  expectNewRawKeyCopiesZeroed,
  expectZeroedByReference
} from './helpers'

// Pass-through spies: tests capture the exact buffer a rotation derives and prove that
// instance is wiped, not merely that some memzero() ran.
vi.mock('@main/vault/crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@main/vault/crypto')>()
  return {
    ...actual,
    memzero: vi.fn(actual.memzero),
    deriveKey: vi.fn(actual.deriveKey),
    kdf: vi.fn(actual.kdf)
  }
})

vi.mock('@main/vault/memlock', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@main/vault/memlock')>()
  return { ...actual, allocSecure: vi.fn(actual.allocSecure) }
})

vi.mock('bip39', async (importOriginal) => {
  const actual = await importOriginal<typeof import('bip39')>()
  return { ...actual, mnemonicToSeedSync: vi.fn(actual.mnemonicToSeedSync) }
})

describe('master key zeroing on vault creation and credential rotation (issues #24, #38, #40, #81)', () => {
  let vaultDir: string | undefined

  afterEach(async () => {
    try {
      await closeVault()
    } catch {
      /* ignore */
    }
    if (vaultDir) rmSync(vaultDir, { recursive: true, force: true })
    vaultDir = undefined
  })

  it('openVault(): wipes every session key when locking one in memory fails', async () => {
    vaultDir = mkdtempSync(join(tmpdir(), 'notvex-test-'))
    const vaultPath = join(vaultDir, 'test.nvx')
    await createVault(vaultPath, 'correct horse battery staple')
    await closeVault()
    const { allocSecure: realAllocSecure } =
      await vi.importActual<typeof import('@main/vault/memlock')>('@main/vault/memlock')
    vi.mocked(kdf).mockClear()
    vi.mocked(allocSecure)
      .mockClear()
      .mockImplementationOnce(realAllocSecure)
      .mockImplementationOnce(() => {
        throw new Error('simulated memory lock failure')
      })

    await expect(openVault(vaultPath, 'correct horse battery staple')).rejects.toThrow(
      'simulated memory lock failure'
    )

    const subkeys = vi
      .mocked(kdf)
      .mock.calls.flatMap((args, i) =>
        args[1] === 'note-aead' || args[1] === 'file-mac'
          ? [vi.mocked(kdf).mock.results[i].value as Uint8Array]
          : []
      )
    const locked = vi.mocked(allocSecure).mock.results[0].value as Buffer
    // The trailer check derives a file-mac key of its own; the session's pair comes after it.
    expect(subkeys.length).toBeGreaterThanOrEqual(2)
    for (const key of [...subkeys, locked]) expect(key.every((byte) => byte === 0)).toBe(true)
  }, 60_000)

  it('createVault(): zeroes every Buffer.from(rawKey) copy of the new master key (issue #81)', async () => {
    vaultDir = mkdtempSync(join(tmpdir(), 'notvex-test-'))
    const vaultPath = join(vaultDir, 'test.nvx')

    const deriveKeySpy = vi.mocked(deriveKey)
    deriveKeySpy.mockClear()
    const bufferFromSpy = vi.spyOn(Buffer, 'from')

    try {
      await createVault(vaultPath, 'correct horse battery staple')

      expect(deriveKeySpy).toHaveBeenCalledTimes(1)
      const rawKeyRef = deriveKeySpy.mock.results[0].value as Uint8Array
      // Every key is derived from the password-derived key, never copied from it.
      expectNewRawKeyCopiesZeroed(bufferFromSpy, rawKeyRef, 0)
      expectZeroedByReference(vi.mocked(memzero), rawKeyRef)
    } finally {
      bufferFromSpy.mockRestore()
    }
  }, 60_000)

  it('rotateVaultCredentials(): zeroes newRawKey even when copying the database under the new key fails', async () => {
    vaultDir = mkdtempSync(join(tmpdir(), 'notvex-test-'))
    const vaultPath = join(vaultDir, 'test.nvx')
    const originalPassword = 'correct horse battery staple'

    await createVault(vaultPath, originalPassword)

    const runSpy = forceNextDbRunToFail(
      (sql) => sql.startsWith('SELECT sqlcipher_export'),
      'simulated export failure'
    )

    // No verification step here: the only deriveKey() call is newRawKey.
    const deriveKeySpy = vi.mocked(deriveKey)
    const memzeroSpy = vi.mocked(memzero)
    deriveKeySpy.mockClear()
    memzeroSpy.mockClear()

    try {
      await expect(
        rotateVaultCredentials('a different correct horse battery staple')
      ).rejects.toThrow('simulated export failure')
    } finally {
      runSpy.mockRestore()
    }

    expectNewRawKeyZeroed(deriveKeySpy, memzeroSpy, 1)
  }, 90_000)

  it('rotateVaultCredentials(): zeroes newRawKey when the transaction fails and rollback runs (issue #24)', async () => {
    vaultDir = mkdtempSync(join(tmpdir(), 'notvex-test-'))
    const vaultPath = join(vaultDir, 'test.nvx')
    const originalPassword = 'correct horse battery staple'

    await createVault(vaultPath, originalPassword)

    const runSpy = forceNextDbRunToFail(
      (sql) => sql === 'BEGIN TRANSACTION',
      'simulated transaction failure'
    )

    const deriveKeySpy = vi.mocked(deriveKey)
    const memzeroSpy = vi.mocked(memzero)
    deriveKeySpy.mockClear()
    memzeroSpy.mockClear()

    try {
      await expect(
        rotateVaultCredentials('a different correct horse battery staple')
      ).rejects.toThrow('simulated transaction failure')
    } finally {
      runSpy.mockRestore()
    }

    expectNewRawKeyZeroed(deriveKeySpy, memzeroSpy, 1)
  }, 90_000)

  it('rotateVaultCredentials(): zeroes the newHex and writeContainer Buffer.from(newRawKey) copies on the success path (issues #38, #40)', async () => {
    vaultDir = mkdtempSync(join(tmpdir(), 'notvex-test-'))
    const vaultPath = join(vaultDir, 'test.nvx')
    const originalPassword = 'correct horse battery staple'

    await createVault(vaultPath, originalPassword)

    const deriveKeySpy = vi.mocked(deriveKey)
    const memzeroSpy = vi.mocked(memzero)
    deriveKeySpy.mockClear()
    memzeroSpy.mockClear()
    const bufferFromSpy = vi.spyOn(Buffer, 'from')

    try {
      await expect(
        rotateVaultCredentials('a different correct horse battery staple')
      ).resolves.toMatchObject({ mnemonic: expect.any(String) })

      // No verification step here: the only deriveKey() call is newRawKey.
      const newRawKeyRef = deriveKeySpy.mock.results[0].value as Uint8Array
      expectNewRawKeyCopiesZeroed(bufferFromSpy, newRawKeyRef, 0)
      expectZeroedByReference(memzeroSpy, newRawKeyRef)
    } finally {
      bufferFromSpy.mockRestore()
    }
  }, 90_000)

  it('changePassword(): zeroes newRawKey even when copying the database under the new key fails', async () => {
    vaultDir = mkdtempSync(join(tmpdir(), 'notvex-test-'))
    const vaultPath = join(vaultDir, 'test.nvx')
    const originalPassword = 'correct horse battery staple'

    await createVault(vaultPath, originalPassword)

    const runSpy = forceNextDbRunToFail(
      (sql) => sql.startsWith('SELECT sqlcipher_export'),
      'simulated export failure'
    )

    const deriveKeySpy = vi.mocked(deriveKey)
    const memzeroSpy = vi.mocked(memzero)
    deriveKeySpy.mockClear()
    memzeroSpy.mockClear()

    try {
      await expect(
        changePassword(originalPassword, 'a different correct horse battery staple')
      ).rejects.toThrow('simulated export failure')
    } finally {
      runSpy.mockRestore()
    }

    // Call 1 = the current credentials' verification derive; call 2 = newRawKey.
    expectNewRawKeyZeroed(deriveKeySpy, memzeroSpy, 2)
  }, 90_000)

  it('changePassword(): zeroes newRawKey when the transaction fails and rollback runs (issue #24)', async () => {
    vaultDir = mkdtempSync(join(tmpdir(), 'notvex-test-'))
    const vaultPath = join(vaultDir, 'test.nvx')
    const originalPassword = 'correct horse battery staple'

    await createVault(vaultPath, originalPassword)

    const runSpy = forceNextDbRunToFail(
      (sql) => sql === 'BEGIN TRANSACTION',
      'simulated transaction failure'
    )

    const deriveKeySpy = vi.mocked(deriveKey)
    const memzeroSpy = vi.mocked(memzero)
    deriveKeySpy.mockClear()
    memzeroSpy.mockClear()

    try {
      await expect(
        changePassword(originalPassword, 'a different correct horse battery staple')
      ).rejects.toThrow('simulated transaction failure')
    } finally {
      runSpy.mockRestore()
    }

    expectNewRawKeyZeroed(deriveKeySpy, memzeroSpy, 2)
  }, 90_000)

  it('changePassword(): zeroes the newHex and writeContainer Buffer.from(newRawKey) copies on the success path (issues #38, #40)', async () => {
    vaultDir = mkdtempSync(join(tmpdir(), 'notvex-test-'))
    const vaultPath = join(vaultDir, 'test.nvx')
    const originalPassword = 'correct horse battery staple'

    await createVault(vaultPath, originalPassword)

    const deriveKeySpy = vi.mocked(deriveKey)
    const memzeroSpy = vi.mocked(memzero)
    deriveKeySpy.mockClear()
    memzeroSpy.mockClear()
    const bufferFromSpy = vi.spyOn(Buffer, 'from')

    try {
      await expect(
        changePassword(originalPassword, 'a different correct horse battery staple')
      ).resolves.toBeUndefined()

      // Call 1 = the current credentials' verification derive; call 2 = newRawKey.
      const newRawKeyRef = deriveKeySpy.mock.results[1].value as Uint8Array
      expectNewRawKeyCopiesZeroed(bufferFromSpy, newRawKeyRef, 0)
      expectZeroedByReference(memzeroSpy, newRawKeyRef)
      expectZeroedByReference(memzeroSpy, deriveKeySpy.mock.results[0].value)
    } finally {
      bufferFromSpy.mockRestore()
    }
  }, 90_000)

  it('configureKeyFile(): zeroes newRawKey even when copying the database under the new key fails', async () => {
    vaultDir = mkdtempSync(join(tmpdir(), 'notvex-test-'))
    const vaultPath = join(vaultDir, 'test.nvx')
    const originalPassword = 'correct horse battery staple'

    await createVault(vaultPath, originalPassword)

    const runSpy = forceNextDbRunToFail(
      (sql) => sql.startsWith('SELECT sqlcipher_export'),
      'simulated export failure'
    )

    const deriveKeySpy = vi.mocked(deriveKey)
    const memzeroSpy = vi.mocked(memzero)
    deriveKeySpy.mockClear()
    memzeroSpy.mockClear()

    const keyFileContents = randomBytes(32)
    try {
      await expect(configureKeyFile(originalPassword, keyFileContents)).rejects.toThrow(
        'simulated export failure'
      )
    } finally {
      runSpy.mockRestore()
    }

    // Call 1 = the current credentials' verification derive; call 2 = newRawKey.
    expectNewRawKeyZeroed(deriveKeySpy, memzeroSpy, 2)
  }, 90_000)

  it('configureKeyFile(): zeroes newRawKey when the transaction fails and rollback runs (issue #24)', async () => {
    vaultDir = mkdtempSync(join(tmpdir(), 'notvex-test-'))
    const vaultPath = join(vaultDir, 'test.nvx')
    const originalPassword = 'correct horse battery staple'

    await createVault(vaultPath, originalPassword)

    const runSpy = forceNextDbRunToFail(
      (sql) => sql === 'BEGIN TRANSACTION',
      'simulated transaction failure'
    )

    const deriveKeySpy = vi.mocked(deriveKey)
    const memzeroSpy = vi.mocked(memzero)
    deriveKeySpy.mockClear()
    memzeroSpy.mockClear()

    const keyFileContents = randomBytes(32)
    try {
      await expect(configureKeyFile(originalPassword, keyFileContents)).rejects.toThrow(
        'simulated transaction failure'
      )
    } finally {
      runSpy.mockRestore()
    }

    expectNewRawKeyZeroed(deriveKeySpy, memzeroSpy, 2)
  }, 90_000)

  it('configureKeyFile(): zeroes the newHex and writeContainer Buffer.from(newRawKey) copies on the success path (issues #38, #40)', async () => {
    vaultDir = mkdtempSync(join(tmpdir(), 'notvex-test-'))
    const vaultPath = join(vaultDir, 'test.nvx')
    const originalPassword = 'correct horse battery staple'

    await createVault(vaultPath, originalPassword)

    const deriveKeySpy = vi.mocked(deriveKey)
    const memzeroSpy = vi.mocked(memzero)
    deriveKeySpy.mockClear()
    memzeroSpy.mockClear()
    const bufferFromSpy = vi.spyOn(Buffer, 'from')

    const keyFileContents = randomBytes(32)
    try {
      await expect(configureKeyFile(originalPassword, keyFileContents)).resolves.toBeUndefined()

      // Call 1 = the current credentials' verification derive; call 2 = newRawKey.
      const newRawKeyRef = deriveKeySpy.mock.results[1].value as Uint8Array
      expectNewRawKeyCopiesZeroed(bufferFromSpy, newRawKeyRef, 0)
      expectZeroedByReference(memzeroSpy, newRawKeyRef)
      expectZeroedByReference(memzeroSpy, deriveKeySpy.mock.results[0].value)
    } finally {
      bufferFromSpy.mockRestore()
    }
  }, 90_000)

  it('removeKeyFile(): zeroes newRawKey even when copying the database under the new key fails', async () => {
    vaultDir = mkdtempSync(join(tmpdir(), 'notvex-test-'))
    const vaultPath = join(vaultDir, 'test.nvx')
    const originalPassword = 'correct horse battery staple'

    await createVault(vaultPath, originalPassword)

    // removeKeyFile() requires a key file to already be configured.
    const keyFileContents = randomBytes(32)
    await configureKeyFile(originalPassword, keyFileContents)

    const runSpy = forceNextDbRunToFail(
      (sql) => sql.startsWith('SELECT sqlcipher_export'),
      'simulated export failure'
    )

    const deriveKeySpy = vi.mocked(deriveKey)
    const memzeroSpy = vi.mocked(memzero)
    deriveKeySpy.mockClear()
    memzeroSpy.mockClear()

    try {
      await expect(removeKeyFile(originalPassword, keyFileContents)).rejects.toThrow(
        'simulated export failure'
      )
    } finally {
      runSpy.mockRestore()
    }

    // Call 1 = the current credentials' verification derive; call 2 = newRawKey.
    expectNewRawKeyZeroed(deriveKeySpy, memzeroSpy, 2)
  }, 90_000)

  it('removeKeyFile(): zeroes newRawKey when the transaction fails and rollback runs (issue #24)', async () => {
    vaultDir = mkdtempSync(join(tmpdir(), 'notvex-test-'))
    const vaultPath = join(vaultDir, 'test.nvx')
    const originalPassword = 'correct horse battery staple'

    await createVault(vaultPath, originalPassword)

    const keyFileContents = randomBytes(32)
    await configureKeyFile(originalPassword, keyFileContents)

    const runSpy = forceNextDbRunToFail(
      (sql) => sql === 'BEGIN TRANSACTION',
      'simulated transaction failure'
    )

    const deriveKeySpy = vi.mocked(deriveKey)
    const memzeroSpy = vi.mocked(memzero)
    deriveKeySpy.mockClear()
    memzeroSpy.mockClear()

    try {
      await expect(removeKeyFile(originalPassword, keyFileContents)).rejects.toThrow(
        'simulated transaction failure'
      )
    } finally {
      runSpy.mockRestore()
    }

    expectNewRawKeyZeroed(deriveKeySpy, memzeroSpy, 2)
  }, 90_000)

  it('removeKeyFile(): zeroes the newHex and writeContainer Buffer.from(newRawKey) copies on the success path (issues #38, #40)', async () => {
    vaultDir = mkdtempSync(join(tmpdir(), 'notvex-test-'))
    const vaultPath = join(vaultDir, 'test.nvx')
    const originalPassword = 'correct horse battery staple'

    await createVault(vaultPath, originalPassword)

    const keyFileContents = randomBytes(32)
    await configureKeyFile(originalPassword, keyFileContents)

    const deriveKeySpy = vi.mocked(deriveKey)
    const memzeroSpy = vi.mocked(memzero)
    deriveKeySpy.mockClear()
    memzeroSpy.mockClear()
    const bufferFromSpy = vi.spyOn(Buffer, 'from')

    try {
      await expect(removeKeyFile(originalPassword, keyFileContents)).resolves.toBeUndefined()

      // Call 1 = the current credentials' verification derive; call 2 = newRawKey.
      const newRawKeyRef = deriveKeySpy.mock.results[1].value as Uint8Array
      expectNewRawKeyCopiesZeroed(bufferFromSpy, newRawKeyRef, 0)
      expectZeroedByReference(memzeroSpy, newRawKeyRef)
      expectZeroedByReference(memzeroSpy, deriveKeySpy.mock.results[0].value)
    } finally {
      bufferFromSpy.mockRestore()
    }
  }, 90_000)

  it('changePassword(): rejects a wrong current password and zeroes the verify key via memzero (issue #40)', async () => {
    // Covers the verification's wrong-password branch.
    vaultDir = mkdtempSync(join(tmpdir(), 'notvex-test-'))
    const vaultPath = join(vaultDir, 'test.nvx')

    await createVault(vaultPath, 'correct horse battery staple')

    const deriveKeySpy = vi.mocked(deriveKey)
    const memzeroSpy = vi.mocked(memzero)
    deriveKeySpy.mockClear()
    memzeroSpy.mockClear()
    const bufferFromSpy = vi.spyOn(Buffer, 'from')

    try {
      await expect(
        changePassword('not the password', 'a different correct horse battery staple')
      ).rejects.toThrow('Incorrect password or key file')

      // Only the verification derive runs; it never reaches newRawKey.
      expect(deriveKeySpy).toHaveBeenCalledTimes(1)
      expectZeroedByReference(memzeroSpy, deriveKeySpy.mock.results[0].value)
    } finally {
      bufferFromSpy.mockRestore()
    }
  }, 90_000)
})

describe('key zeroing when a v2 vault is created or opened', () => {
  const PASSWORD = 'correct horse battery staple'
  let vaultDir: string | undefined

  afterEach(async () => {
    await closeVault()
    if (vaultDir) rmSync(vaultDir, { recursive: true, force: true })
    vaultDir = undefined
  })

  // Every key derived along the way: the password key, the master key, each subkey and the
  // recovery seed. The session's own copies live in secure memory, never in these buffers.
  function derivedBuffers(): Uint8Array[] {
    return [
      ...vi.mocked(deriveKey).mock.results,
      ...vi.mocked(kdf).mock.results,
      ...vi.mocked(bip39.mnemonicToSeedSync).mock.results
    ].map((result) => result.value as Uint8Array)
  }

  async function newVault(): Promise<{ vaultPath: string; mnemonic: string }> {
    vaultDir = mkdtempSync(join(tmpdir(), 'notvex-test-'))
    const vaultPath = join(vaultDir, 'test.nvx')
    const { mnemonic } = await createVault(vaultPath, PASSWORD)
    await closeVault()
    return { vaultPath, mnemonic }
  }

  it.each<[string, () => Promise<() => Promise<unknown>>]>([
    [
      'create',
      async () => {
        vaultDir = mkdtempSync(join(tmpdir(), 'notvex-test-'))
        const vaultPath = join(vaultDir, 'test.nvx')
        return () => createVault(vaultPath, PASSWORD)
      }
    ],
    [
      'create that fails writing the file',
      async () => {
        vaultDir = mkdtempSync(join(tmpdir(), 'notvex-test-'))
        const vaultPath = join(vaultDir, 'test.nvx')
        mkdirSync(vaultPath + '.tmp')
        return () => expect(createVault(vaultPath, PASSWORD)).rejects.toThrow()
      }
    ],
    [
      'open with the password',
      async () => {
        const { vaultPath } = await newVault()
        return () => openVault(vaultPath, PASSWORD)
      }
    ],
    [
      'open with a wrong password',
      async () => {
        const { vaultPath } = await newVault()
        return () => expect(openVault(vaultPath, 'not the password at all')).resolves.toBeNull()
      }
    ],
    [
      'open with the words',
      async () => {
        const { vaultPath, mnemonic } = await newVault()
        return () => openVaultWithRecovery(vaultPath, mnemonic)
      }
    ],
    [
      'open with the words on a damaged file',
      async () => {
        const { vaultPath, mnemonic } = await newVault()
        const damaged = readFileSync(vaultPath)
        damaged[damaged.length - 33] ^= 0x01
        writeFileSync(vaultPath, damaged)
        return () =>
          expect(openVaultWithRecovery(vaultPath, mnemonic)).rejects.toThrow('FILE_DAMAGED')
      }
    ]
  ])(
    '%s: every derived key and the recovery seed end zeroed',
    async (_name, prepare) => {
      const run = await prepare()
      vi.mocked(deriveKey).mockClear()
      vi.mocked(kdf).mockClear()
      vi.mocked(bip39.mnemonicToSeedSync).mockClear()

      await run()

      const buffers = derivedBuffers()
      expect(buffers.length).toBeGreaterThan(0)
      for (const buf of buffers) {
        expect(Array.from(buf).every((byte) => byte === 0)).toBe(true)
      }
    },
    90_000
  )
})
