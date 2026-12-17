import { randomBytes } from 'crypto'

import { beforeAll, describe, expect, it } from 'vitest'

import { initSodium } from '@main/vault/crypto'
import {
  openParams,
  readContainer,
  readContainerV2,
  verifyTrailerV2,
  shouldWarnOpeningInDevBuild,
  verifyHeaderHmac,
  writeContainer,
  writeContainerV2
} from '@main/vault/container'

async function baseParams(devBuild?: boolean): Promise<Parameters<typeof writeContainer>[0]> {
  await initSodium()
  return {
    masterKey: Buffer.alloc(32, 7),
    salt: Buffer.alloc(16, 1),
    kdfTier: 4,
    recoveryBlob: Buffer.alloc(8, 2),
    dbBytes: Buffer.from('fake-sqlcipher-body'),
    devBuild
  }
}

describe('container devBuild field (issue #34)', () => {
  it('round-trips devBuild: true', async () => {
    const bytes = writeContainer(await baseParams(true))
    const metadata = readContainer(bytes)
    expect(metadata.devBuild).toBe(true)
  })

  it('round-trips devBuild: false as an omitted field', async () => {
    const bytes = writeContainer(await baseParams(false))
    const metadata = readContainer(bytes)
    expect(metadata.devBuild).toBe(false)
  })

  it('parses a pre-existing header with no devBuild field as devBuild: false', async () => {
    // Simulates a vault written before this field existed.
    const params = await baseParams(undefined)
    const bytes = writeContainer(params)
    const metadata = readContainer(bytes)
    expect(metadata.devBuild).toBe(false)
  })

  it('fails HMAC verification if only the devBuild byte is tampered with', async () => {
    const params = await baseParams(true)
    const bytes = writeContainer(params)

    // Flip the devBuild field's data byte in place without touching anything else.
    const devBuildByteOffset = bytes.indexOf(Buffer.from([0x05, 0x01, 0x00, 0x00, 0x00, 0x01]))
    expect(devBuildByteOffset).toBeGreaterThan(-1)
    const tampered = Buffer.from(bytes)
    tampered[devBuildByteOffset + 5] = 0x00
    const tamperedMetadata = readContainer(tampered)

    expect(
      verifyHeaderHmac(
        tamperedMetadata.hmacCoveredBytes,
        tamperedMetadata.storedHmac,
        params.masterKey
      )
    ).toBe(false)
  })
})

describe('shouldWarnOpeningInDevBuild (issue #34)', () => {
  it('warns: a development build opening a vault with no devBuild field (production, or pre-existing)', () => {
    expect(shouldWarnOpeningInDevBuild(false, { devBuild: false })).toBe(true)
  })

  it("doesn't warn: a development build opening its own devBuild vault", () => {
    expect(shouldWarnOpeningInDevBuild(false, { devBuild: true })).toBe(false)
  })

  it("doesn't warn: a packaged build opening a production vault (the normal case)", () => {
    expect(shouldWarnOpeningInDevBuild(true, { devBuild: false })).toBe(false)
  })

  it("doesn't warn: a packaged build opening a devBuild vault (out of scope — see SPEC.md)", () => {
    expect(shouldWarnOpeningInDevBuild(true, { devBuild: true })).toBe(false)
  })
})

function sampleInput(): Parameters<typeof writeContainerV2>[0] {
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

describe('vault container v2', () => {
  beforeAll(initSodium)

  it('a v2 file written and read back gives the same salt, tier, fileId, build kind, params and recovery field', () => {
    const input = sampleInput()

    const header = readContainerV2(writeContainerV2(input))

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

    const sizeWithout = writeContainerV2(withoutKeyFile).length
    const sizeWith = writeContainerV2(withKeyFile).length

    expect(sizeWith).toBe(sizeWithout)
  })

  it('refuses a build-kind byte other than 0x00 or 0x01', () => {
    const file = writeContainerV2(sampleInput())
    const buildKindOffset = 4 + 2 + 2 + 16 + 1
    file[buildKindOffset] = 0x02

    expect(() => readContainerV2(file)).toThrow('VERSION_TOO_NEW')
  })

  it('refuses an unknown KDF tier', () => {
    const file = writeContainerV2(sampleInput())
    const kdfTierOffset = 4 + 2 + 2 + 16
    file[kdfTierOffset] = 11

    expect(() => readContainerV2(file)).toThrow('VERSION_TOO_NEW')
  })

  it('refuses a file shorter than the fixed header plus trailer', () => {
    const file = writeContainerV2({ ...sampleInput(), dbBytes: Buffer.alloc(0) })
    const truncated = file.subarray(0, file.length - 1)

    expect(() => readContainerV2(truncated)).toThrow('FILE_DAMAGED')
  })

  it('the trailer check fails when one byte of the header, the database or the trailer changes', () => {
    const input = sampleInput()
    const file = writeContainerV2(input)
    const saltOffset = 8
    const dbOffset = file.length - 32 - input.dbBytes.length
    const trailerOffset = file.length - 1

    const results = [saltOffset, dbOffset, trailerOffset].map((offset) => {
      const tampered = Buffer.from(file)
      tampered[offset] ^= 0x01
      return verifyTrailerV2(tampered, input.macKey)
    })

    expect(verifyTrailerV2(file, input.macKey)).toBe(true)
    expect(results).toEqual([false, false, false])
  })

  it("the params block doesn't open with another password's key", () => {
    const input = sampleInput()
    const header = readContainerV2(writeContainerV2(input))

    const params = openParams(header, randomBytes(32))

    expect(params).toBeNull()
  })
})
