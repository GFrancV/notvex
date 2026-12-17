import * as bip39 from 'bip39'
import sodium from 'libsodium-wrappers-sumo'

import { kdf } from './crypto'

export function generateMnemonic(): string {
  return bip39.generateMnemonic(256)
}

export function mnemonicToMasterKey(mnemonic: string): Uint8Array {
  const seed = bip39.mnemonicToSeedSync(mnemonic) // 64-byte PBKDF2-SHA512 seed
  // Copy the first 32 bytes into an independent buffer, then zero the full seed
  // (including bytes 32-63 which would otherwise remain live in the V8 heap).
  const masterKey = Uint8Array.from(seed.subarray(0, 32))
  seed.fill(0)
  return masterKey // caller is responsible for memzero(masterKey) when done
}

// The full 64-byte BIP39 seed (English words, empty passphrase). The caller must memzero it.
export function recoverySeed(mnemonic: string): Uint8Array {
  return bip39.mnemonicToSeedSync(mnemonic)
}

export function validateMnemonic(mnemonic: string): boolean {
  return bip39.validateMnemonic(mnemonic)
}

export interface RecoveryKeyPair {
  publicKey: Uint8Array
  privateKey: Uint8Array
}

// The words are never stored: only the public key is, so the vault can seal a new master key
// after any credential change without them. The caller must memzero privateKey.
export function recoveryKeyPair(mnemonic: string): RecoveryKeyPair {
  const seed = recoverySeed(mnemonic)
  const privateSeed = kdf(seed, 'recovery-x25519')
  sodium.memzero(seed)
  const { publicKey, privateKey } = sodium.crypto_box_seed_keypair(privateSeed)
  sodium.memzero(privateSeed)
  return { publicKey, privateKey }
}

export function sealRecovery(
  masterKey: Uint8Array,
  fileId: Uint8Array,
  publicKey: Uint8Array
): Buffer {
  const plain = Buffer.concat([masterKey, fileId])
  const sealed = sodium.crypto_box_seal(plain, publicKey)
  sodium.memzero(plain)
  return Buffer.from(sealed)
}

// null: these words don't belong to this vault. The caller must memzero masterKey.
export function openRecovery(
  field: Uint8Array,
  keyPair: RecoveryKeyPair
): { masterKey: Buffer; fileId: Buffer } | null {
  let plain: Uint8Array
  try {
    plain = sodium.crypto_box_seal_open(field, keyPair.publicKey, keyPair.privateKey)
  } catch {
    return null
  }
  const opened = {
    masterKey: Buffer.from(plain.subarray(0, 32)),
    fileId: Buffer.from(plain.subarray(32))
  }
  sodium.memzero(plain)
  return opened
}
