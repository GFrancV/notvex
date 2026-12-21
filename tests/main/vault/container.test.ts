import { randomBytes } from 'crypto'
import { existsSync, utimesSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import { beforeAll, describe, expect, it } from 'vitest'

import { initSodium } from '@main/vault/crypto'
import {
  type BuildKind,
  cleanupOrphanedTempDbs,
  openParams,
  readContainer,
  sealParams,
  shouldWarnOpeningInDevBuild,
  type VaultParams,
  verifyTrailer,
  writeContainer
} from '@main/vault/container'

describe('shouldWarnOpeningInDevBuild (issue #34)', () => {
  it('warns: a development build opening a release vault', () => {
    expect(shouldWarnOpeningInDevBuild(false, { buildKind: 'release' })).toBe(true)
  })

  it("doesn't warn: a development build opening its own development vault", () => {
    expect(shouldWarnOpeningInDevBuild(false, { buildKind: 'development' })).toBe(false)
  })

  it("doesn't warn: a packaged build opening a production vault (the normal case)", () => {
    expect(shouldWarnOpeningInDevBuild(true, { buildKind: 'release' })).toBe(false)
  })

  it("doesn't warn: a packaged build opening a development vault", () => {
    expect(shouldWarnOpeningInDevBuild(true, { buildKind: 'development' })).toBe(false)
  })
})

interface SampleInput {
  salt: Buffer
  kdfTier: number
  buildKind: BuildKind
  fileId: Buffer
  params: VaultParams
  paramsKey: Buffer
  recoveryField: Buffer
  macKey: Buffer
  dbBytes: Buffer
}

function sampleInput(): SampleInput {
  return {
    salt: randomBytes(16),
    kdfTier: 4,
    buildKind: 'development',
    fileId: randomBytes(16),
    params: { factorTypes: 1, rpId: randomBytes(16), prfSalt: randomBytes(32) },
    paramsKey: randomBytes(32),
    recoveryField: randomBytes(96),
    macKey: randomBytes(32),
    dbBytes: randomBytes(4096)
  }
}

function write(input: SampleInput): Buffer {
  return writeContainer({
    head: input,
    paramsBlock: sealParams(input, input.params, input.paramsKey),
    recoveryField: input.recoveryField,
    macKey: input.macKey,
    dbBytes: input.dbBytes
  })
}

describe('vault container v2', () => {
  beforeAll(initSodium)

  it('a v2 file written and read back gives the same salt, tier, fileId, build kind, params and recovery field', () => {
    const input = sampleInput()

    const header = readContainer(write(input))

    expect(header.versionMaj).toBe(2)
    expect(header.salt).toEqual(input.salt)
    expect(header.kdfTier).toBe(4)
    expect(header.buildKind).toBe('development')
    expect(header.fileId).toEqual(input.fileId)
    expect(header.recoveryField).toEqual(input.recoveryField)
    expect(header.dbBytes).toEqual(input.dbBytes)
    expect(openParams(header, input.paramsKey)).toEqual(input.params)
  })

  it('every v2 header has the same size with or without a key file', () => {
    const withoutKeyFile = sampleInput()
    withoutKeyFile.params.factorTypes = 0
    const withKeyFile = { ...sampleInput(), dbBytes: withoutKeyFile.dbBytes }
    withKeyFile.params.factorTypes = 1

    const sizeWithout = write(withoutKeyFile).length
    const sizeWith = write(withKeyFile).length

    expect(sizeWith).toBe(sizeWithout)
  })

  it('refuses a build-kind byte other than 0x00 or 0x01', () => {
    const file = write(sampleInput())
    const buildKindOffset = 4 + 2 + 2 + 16 + 1
    file[buildKindOffset] = 0x02

    expect(() => readContainer(file)).toThrow('VERSION_TOO_NEW')
  })

  it('refuses an unknown KDF tier', () => {
    const file = write(sampleInput())
    const kdfTierOffset = 4 + 2 + 2 + 16
    file[kdfTierOffset] = 11

    expect(() => readContainer(file)).toThrow('VERSION_TOO_NEW')
  })

  it('refuses a file shorter than the fixed header plus trailer', () => {
    const file = write({ ...sampleInput(), dbBytes: Buffer.alloc(0) })
    const truncated = file.subarray(0, file.length - 1)

    expect(() => readContainer(truncated)).toThrow('FILE_DAMAGED')
  })

  it('the trailer check fails when one byte of the header, the database or the trailer changes', () => {
    const input = sampleInput()
    const file = write(input)
    const saltOffset = 8
    const dbOffset = file.length - 32 - input.dbBytes.length
    const trailerOffset = file.length - 1

    const results = [saltOffset, dbOffset, trailerOffset].map((offset) => {
      const tampered = Buffer.from(file)
      tampered[offset] ^= 0x01
      return verifyTrailer(tampered, input.macKey)
    })

    expect(verifyTrailer(file, input.macKey)).toBe(true)
    expect(results).toEqual([false, false, false])
  })

  it("the params block doesn't open with another password's key", () => {
    const input = sampleInput()
    const header = readContainer(write(input))

    const params = openParams(header, randomBytes(32))

    expect(params).toBeNull()
  })
})

describe('cleanupOrphanedTempDbs', () => {
  // A crash mid-rotation can leave any of the files SQLite keeps beside a database.
  it.each(['', '-wal', '-shm', '-journal'])(
    'removes an abandoned session database file ending in "%s"',
    (suffix) => {
      const path = join(tmpdir(), `notvex_${randomBytes(8).toString('hex')}.db${suffix}`)
      writeFileSync(path, 'encrypted pages')
      const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000)
      utimesSync(path, twoHoursAgo, twoHoursAgo)

      cleanupOrphanedTempDbs()

      expect(existsSync(path)).toBe(false)
    }
  )
})
