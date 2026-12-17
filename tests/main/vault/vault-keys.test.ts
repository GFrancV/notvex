import { randomBytes } from 'crypto'

import { beforeAll, describe, expect, it } from 'vitest'

import { initSodium, kdf, keyFileSecret } from '@main/vault/crypto'
import {
  generateMnemonic,
  openRecovery,
  recoveryKeyPair,
  recoverySeed,
  sealRecovery
} from '@main/vault/recovery'

// Expected values computed with Python's hashlib, an implementation independent of libsodium:
// blake2b(b'nvx2/' + ctx + b'\x00' + b''.join(len(p).to_bytes(4, 'little') + p for p in parts),
//         key=bytes(range(32)), digest_size=32)
const KEY = Uint8Array.from({ length: 32 }, (_, i) => i)
const FILE_ID = new Uint8Array(16).fill(0xaa)

describe('vault key derivation', () => {
  beforeAll(initSodium)

  it('KDF() matches vectors computed independently with Python hashlib.blake2b (keyed, 32 bytes)', () => {
    const noParts = kdf(KEY, 'sqlcipher')
    const twoParts = kdf(KEY, 'mk', FILE_ID, Uint8Array.of(1))
    const sameBytesOnePart = kdf(KEY, 'mk', Uint8Array.of(...FILE_ID, 1))

    expect(Buffer.from(noParts).toString('hex')).toBe(
      '6ccfce5cf8364fe9586d1c5d40b53804223db43dd53904e3c173626a420e1f5f'
    )
    expect(Buffer.from(twoParts).toString('hex')).toBe(
      '0cc8910eaf2f2fb170ef663e16312b1e7117dd6693513e11b130e91e5056155a'
    )
    expect(Buffer.from(sameBytesOnePart).toString('hex')).toBe(
      'd665fa722b6bfba5da3266d4e978aa34cb8f453c41a22f8b21963e703e8c804f'
    )
  })

  // Computed with hashlib: blake2b(struct.pack('<Q', len(c)) + c, key=b'nvx2-keyfile',
  // digest_size=32). The length prefix keeps an empty file distinct from no input at all.
  it('the key file secret matches vectors computed independently with Python hashlib.blake2b', () => {
    const contents = keyFileSecret(Buffer.from('notvex key file contents'))
    const empty = keyFileSecret(new Uint8Array(0))

    expect(Buffer.from(contents).toString('hex')).toBe(
      '5664bccc5596c5b097635c2fa186dd1b537572fa1d3d296015b199a1ce906727'
    )
    expect(Buffer.from(empty).toString('hex')).toBe(
      '8520585c7a6726fdaeb3d739ad5f8c1de591f1b6700221f88f2b5ce317b4f5c9'
    )
  })

  // BIP39 seed = PBKDF2-HMAC-SHA512(NFKD(words), "mnemonic" + passphrase, 2048). The same Python
  // formula reproduces the official Trezor vector for these words with passphrase "TREZOR"
  // (bda85446c684...fcc8); Notvex uses the empty passphrase.
  it('the recovery seed matches BIP39 for 24 English words with an empty passphrase', () => {
    const words = [...Array(23).fill('abandon'), 'art'].join(' ')

    const seed = recoverySeed(words)

    expect(Buffer.from(seed).toString('hex')).toBe(
      '408b285c123836004f4b8842c89324c1f01382450c0d439af345ba7fc49acf70' +
        '5489c6fc77dbd4e3dc1dd8cc6bc9f043db8ada1e243c4a0eafb290d399480840'
    )
  })
  it("the same 24 words always give the same public key; different words give a different one, and they don't unseal the field", () => {
    const words = generateMnemonic()
    const otherWords = generateMnemonic()
    const masterKey = randomBytes(32)
    const fileId = randomBytes(16)

    const keyPair = recoveryKeyPair(words)
    const field = sealRecovery(masterKey, fileId, keyPair.publicKey)

    expect(recoveryKeyPair(words).publicKey).toEqual(keyPair.publicKey)
    expect(recoveryKeyPair(otherWords).publicKey).not.toEqual(keyPair.publicKey)
    expect(field.length).toBe(96)
    expect(openRecovery(field, recoveryKeyPair(otherWords))).toBeNull()
    expect(openRecovery(field, recoveryKeyPair(words))).toEqual({ masterKey, fileId })
  })
})
