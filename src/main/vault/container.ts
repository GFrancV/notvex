import { randomBytes, timingSafeEqual } from 'crypto'
import { closeSync, existsSync, openSync, readdirSync, readSync, statSync, unlinkSync } from 'fs'
import sodium from 'libsodium-wrappers-sumo'
import os from 'os'
import { join } from 'path'

import { CURRENT_VERSION_MAJ, CURRENT_VERSION_MIN, type VaultFileStatus } from '@shared/types'
import { computeHeaderHmac, isValidKdfTier, KdfInputV1 } from './crypto'

// Layout: [4B "NVX\0"][u16le maj][u16le min][TLV: u8 id, u32le len, data]...[0x00][DB bytes]
// The header HMAC covers every byte before the HeaderHmac field (computeHeaderHmac()).
const MAGIC_NVX = Buffer.from('NVX\0')

const FieldId = {
  EndOfHeader: 0x00,
  ArgonSalt: 0x01,
  KdfTier: 0x02,
  RecoveryBlob: 0x03,
  HeaderHmac: 0x04,
  DevBuild: 0x05
} as const

export interface ContainerMetadata {
  versionMaj: number
  versionMin: number
  kdfInput: KdfInputV1
  recoveryBlob: Buffer
  storedHmac: Buffer
  hmacCoveredBytes: Buffer
  dbOffset: number
  // Set when a development build wrote the header. Absent on disk (so false) for vaults written
  // before the field existed, which therefore need no migration.
  devBuild: boolean
}

function tlvField(id: number, data: Buffer): Buffer {
  const field = Buffer.alloc(1 + 4 + data.length)
  field.writeUInt8(id, 0)
  field.writeUInt32LE(data.length, 1)
  data.copy(field, 5)
  return field
}

export function writeContainer(params: {
  masterKey: Buffer
  salt: Buffer
  kdfTier: number
  recoveryBlob: Buffer
  dbBytes: Buffer
  requiredMinVersion?: number
  existingVersionMin?: number
  devBuild?: boolean
}): Buffer {
  const effectiveMin = Math.max(
    params.requiredMinVersion ?? 0,
    params.existingVersionMin ?? 0,
    CURRENT_VERSION_MIN
  )

  const version = Buffer.alloc(4)
  version.writeUInt16LE(CURRENT_VERSION_MAJ, 0)
  version.writeUInt16LE(effectiveMin, 2)

  const saltField = tlvField(FieldId.ArgonSalt, params.salt)
  const tierField = tlvField(FieldId.KdfTier, Buffer.from([params.kdfTier]))
  const recoveryField = tlvField(FieldId.RecoveryBlob, params.recoveryBlob)
  // Omitted, not written as 0, so production headers stay byte-identical to pre-field ones.
  const devBuildField = params.devBuild
    ? tlvField(FieldId.DevBuild, Buffer.from([0x01]))
    : Buffer.alloc(0)

  const headerWithoutHmac = Buffer.concat([
    MAGIC_NVX,
    version,
    saltField,
    tierField,
    recoveryField,
    devBuildField
  ])
  const hmac = computeHeaderHmac(headerWithoutHmac, params.masterKey)
  const hmacField = tlvField(FieldId.HeaderHmac, Buffer.from(hmac))
  sodium.memzero(hmac)

  return Buffer.concat([
    headerWithoutHmac,
    hmacField,
    Buffer.from([FieldId.EndOfHeader]),
    params.dbBytes
  ])
}

function parseHeaderV1(fileBytes: Buffer, versionMin: number): ContainerMetadata {
  const fields: Partial<Record<number, Buffer>> = {}
  let offset = 8
  let hmacFieldStart = -1

  while (offset < fileBytes.length) {
    const fieldId = fileBytes.readUInt8(offset)
    if (fieldId === FieldId.EndOfHeader) {
      offset += 1
      break
    }
    if (offset + 5 > fileBytes.length) throw new Error('HEADER_TRUNCATED')
    const fieldLen = fileBytes.readUInt32LE(offset + 1)
    if (offset + 5 + fieldLen > fileBytes.length) throw new Error('HEADER_TRUNCATED')
    const fieldData = Buffer.from(fileBytes.subarray(offset + 5, offset + 5 + fieldLen))

    if (fieldId === FieldId.HeaderHmac) hmacFieldStart = offset
    fields[fieldId] = fieldData

    offset += 5 + fieldLen
  }

  const saltBuf = fields[FieldId.ArgonSalt]
  const tierBuf = fields[FieldId.KdfTier]
  const recoveryBuf = fields[FieldId.RecoveryBlob]
  const hmacBuf = fields[FieldId.HeaderHmac]

  if (!saltBuf) throw new Error('HEADER_MISSING_SALT')
  if (!tierBuf) throw new Error('HEADER_MISSING_KDF_TIER')
  if (!recoveryBuf) throw new Error('HEADER_MISSING_RECOVERY')
  if (!hmacBuf) throw new Error('HEADER_MISSING_HMAC')
  if (hmacFieldStart === -1) throw new Error('HEADER_MISSING_HMAC')

  const kdfTier = tierBuf.readUInt8(0)
  if (!isValidKdfTier(kdfTier)) throw new Error('HEADER_UNKNOWN_KDF_TIER')

  // Bytes the HMAC covers: everything before the HeaderHmac TLV field
  const hmacCoveredBytes = Buffer.from(fileBytes.subarray(0, hmacFieldStart))

  return {
    versionMaj: 1,
    versionMin,
    kdfInput: { version: 1, salt: saltBuf, kdfTier },
    recoveryBlob: recoveryBuf,
    storedHmac: hmacBuf,
    hmacCoveredBytes,
    dbOffset: offset,
    devBuild: fields[FieldId.DevBuild] !== undefined
  }
}

export function readContainer(fileBytes: Buffer): ContainerMetadata {
  if (fileBytes.length < 8) throw new Error('NOT_NOTVEX_FILE')

  const magic = fileBytes.subarray(0, 4)
  if (!magic.equals(MAGIC_NVX)) throw new Error('NOT_NOTVEX_FILE')

  const versionMaj = fileBytes.readUInt16LE(4)
  const versionMin = fileBytes.readUInt16LE(6)

  if (versionMaj > CURRENT_VERSION_MAJ) throw new Error('VERSION_TOO_NEW')

  switch (versionMaj) {
    case 1:
      return parseHeaderV1(fileBytes, versionMin)
    default:
      throw new Error('UNSUPPORTED_VERSION')
  }
}

// ─── Format v2 ────────────────────────────────────────────────────────────────

// Fixed layout, the same size for every vault whatever its factors:
// [magic 4][u16le maj][u16le min][salt 16][kdfTier 1][buildKind 1][fileId 16]
// [params: nonce 24 | AEAD(factorTypes 1, rpId 16, prfSalt 32) 49+16][recovery 96][DB][MAC 32]
// The params AEAD's associated data is every byte before it, so those fields can't be swapped.
const VERSION_MAJ = 2
const VERSION_MIN = 0
const SALT_BYTES = 16
const FILE_ID_BYTES = 16
const NONCE_BYTES = 24
const RP_ID_BYTES = 16
const PRF_SALT_BYTES = 32
const PARAMS_PLAIN_BYTES = 1 + RP_ID_BYTES + PRF_SALT_BYTES
const PARAMS_BLOCK_BYTES = NONCE_BYTES + PARAMS_PLAIN_BYTES + 16
const RECOVERY_BYTES = 96
const MAC_BYTES = 32

const PARAMS_OFFSET = 8 + SALT_BYTES + 1 + 1 + FILE_ID_BYTES
const RECOVERY_OFFSET = PARAMS_OFFSET + PARAMS_BLOCK_BYTES
const DB_OFFSET = RECOVERY_OFFSET + RECOVERY_BYTES

// Which kind of build wrote the vault: 0x00 release, 0x01 development.
export type BuildKind = 'release' | 'development'

export interface VaultParams {
  factorTypes: number
  rpId: Buffer
  prfSalt: Buffer
}

export interface ContainerV2 {
  versionMaj: number
  versionMin: number
  salt: Buffer
  kdfTier: number
  buildKind: BuildKind
  fileId: Buffer
  paramsBlock: Buffer
  paramsAad: Buffer
  recoveryField: Buffer
  dbBytes: Buffer
}

export function writeContainerV2(input: {
  salt: Buffer
  kdfTier: number
  buildKind: BuildKind
  fileId: Buffer
  params: VaultParams
  paramsKey: Uint8Array
  recoveryField: Buffer
  macKey: Uint8Array
  dbBytes: Buffer
}): Buffer {
  const head = Buffer.alloc(PARAMS_OFFSET)
  MAGIC_NVX.copy(head, 0)
  head.writeUInt16LE(VERSION_MAJ, 4)
  head.writeUInt16LE(VERSION_MIN, 6)
  input.salt.copy(head, 8)
  head.writeUInt8(input.kdfTier, 8 + SALT_BYTES)
  head.writeUInt8(input.buildKind === 'development' ? 1 : 0, 8 + SALT_BYTES + 1)
  input.fileId.copy(head, 8 + SALT_BYTES + 2)

  const plain = Buffer.concat([
    Buffer.from([input.params.factorTypes]),
    input.params.rpId,
    input.params.prfSalt
  ])
  const nonce = sodium.randombytes_buf(NONCE_BYTES)
  const sealed = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(
    plain,
    head,
    null,
    nonce,
    input.paramsKey
  )
  sodium.memzero(plain)

  const body = Buffer.concat([head, nonce, sealed, input.recoveryField, input.dbBytes])
  const mac = sodium.crypto_generichash(MAC_BYTES, body, input.macKey)
  return Buffer.concat([body, mac])
}

export function readContainerV2(fileBytes: Buffer): ContainerV2 {
  if (fileBytes.length < DB_OFFSET + MAC_BYTES) throw new Error('FILE_DAMAGED')

  // A value this build doesn't know can only come from a newer one, never a reason to guess.
  const buildKindByte = fileBytes.readUInt8(8 + SALT_BYTES + 1)
  if (buildKindByte > 1) throw new Error('VERSION_TOO_NEW')
  const kdfTier = fileBytes.readUInt8(8 + SALT_BYTES)
  if (!isValidKdfTier(kdfTier)) throw new Error('VERSION_TOO_NEW')

  return {
    versionMaj: fileBytes.readUInt16LE(4),
    versionMin: fileBytes.readUInt16LE(6),
    salt: Buffer.from(fileBytes.subarray(8, 8 + SALT_BYTES)),
    kdfTier,
    buildKind: buildKindByte === 1 ? 'development' : 'release',
    fileId: Buffer.from(fileBytes.subarray(8 + SALT_BYTES + 2, PARAMS_OFFSET)),
    paramsAad: Buffer.from(fileBytes.subarray(0, PARAMS_OFFSET)),
    paramsBlock: Buffer.from(fileBytes.subarray(PARAMS_OFFSET, RECOVERY_OFFSET)),
    recoveryField: Buffer.from(fileBytes.subarray(RECOVERY_OFFSET, DB_OFFSET)),
    dbBytes: Buffer.from(fileBytes.subarray(DB_OFFSET, fileBytes.length - MAC_BYTES))
  }
}

// Checked on the same bytes the database is then opened from, so nothing can change in between.
export function verifyTrailerV2(fileBytes: Buffer, macKey: Uint8Array): boolean {
  const body = fileBytes.subarray(0, fileBytes.length - MAC_BYTES)
  const expected = Buffer.from(sodium.crypto_generichash(MAC_BYTES, body, macKey))
  const valid = timingSafeEqual(expected, fileBytes.subarray(fileBytes.length - MAC_BYTES))
  sodium.memzero(expected)
  return valid
}

// null: the key isn't this vault's, which is how a wrong password shows up (or an altered header,
// which can't be told apart from one).
export function openParams(container: ContainerV2, paramsKey: Uint8Array): VaultParams | null {
  let plain: Uint8Array
  try {
    plain = sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(
      null,
      container.paramsBlock.subarray(NONCE_BYTES),
      container.paramsAad,
      container.paramsBlock.subarray(0, NONCE_BYTES),
      paramsKey
    )
  } catch {
    return null
  }
  const params = {
    factorTypes: plain[0],
    rpId: Buffer.from(plain.subarray(1, 1 + RP_ID_BYTES)),
    prfSalt: Buffer.from(plain.subarray(1 + RP_ID_BYTES))
  }
  sodium.memzero(plain)
  return params
}

// Verifies the header HMAC after the master key is available (post-Argon2id).
// Uses timingSafeEqual to prevent timing side-channel attacks.
export function verifyHeaderHmac(
  hmacCoveredBytes: Buffer,
  storedHmac: Buffer,
  masterKey: Buffer
): boolean {
  const expected = computeHeaderHmac(hmacCoveredBytes, masterKey)
  const valid = timingSafeEqual(expected, storedHmac)
  sodium.memzero(expected)
  return valid
}

// A real vault (no devBuild field) opened by a dev build risks corruption by in-progress code
// with no backup to fall back on. The reverse is out of scope: devBuild vaults are disposable,
// and VERSION_TOO_NEW already guards schema incompatibility.
export function shouldWarnOpeningInDevBuild(
  isPackaged: boolean,
  header: Pick<ContainerMetadata, 'devBuild'>
): boolean {
  return !isPackaged && !header.devBuild
}

export function vaultFileStatus(filePath: string): VaultFileStatus {
  if (!existsSync(filePath)) return 'missing'
  try {
    const buf = Buffer.alloc(4)
    const fd = openSync(filePath, 'r')
    try {
      readSync(fd, buf, 0, 4, 0)
    } finally {
      closeSync(fd)
    }
    return buf.equals(MAGIC_NVX) ? 'usable' : 'not-vault'
  } catch {
    return 'unreadable'
  }
}

export function isValidNotvexFile(filePath: string): boolean {
  return vaultFileStatus(filePath) === 'usable'
}

export function makeTempDbPath(): string {
  return join(os.tmpdir(), `notvex_${randomBytes(8).toString('hex')}.db`)
}

export function cleanupOrphanedTempDbs(): void {
  const tmpDir = os.tmpdir()
  const ONE_HOUR_MS = 60 * 60 * 1000
  const now = Date.now()
  // Pattern matches exactly what makeTempDbPath() produces: notvex_<16 hex>.db
  const notvexTempPattern = /^notvex_[a-f0-9]{16}\.db(-wal|-shm)?$/
  try {
    const files = readdirSync(tmpDir)
    for (const file of files) {
      if (!notvexTempPattern.test(file)) continue
      try {
        const { mtimeMs } = statSync(join(tmpDir, file))
        if (now - mtimeMs > ONE_HOUR_MS) {
          unlinkSync(join(tmpDir, file))
        }
      } catch {
        /* in use, already deleted, or no permissions — skip */
      }
    }
  } catch {
    /* tmpdir not accessible — skip */
  }
}
