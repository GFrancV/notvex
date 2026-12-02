import { createHash, createPublicKey, verify } from 'node:crypto'

// Verifies an OpenSSH `ssh-keygen -Y sign` signature (PROTOCOL.sshsig). The namespace and hash
// are fixed in the signed data rather than read from the signature, so a signature made for
// anything else simply fails to verify.
const NAMESPACE = 'notvex-update'
const HASH = 'sha512'
const ED25519 = 'ssh-ed25519'
// An sk-ssh-ed25519 (FIDO security key) signature covers a U2F envelope around the data
// (PROTOCOL.u2f)
const SK_ED25519 = 'sk-ssh-ed25519@openssh.com'
// FIDO user-presence flag: without it, the signature didn't need anyone at the key
const USER_PRESENT = 0x01

function sshString(value: Buffer | string): Buffer {
  const bytes = Buffer.from(value)
  const length = Buffer.alloc(4)
  length.writeUInt32BE(bytes.length)
  return Buffer.concat([length, bytes])
}

// Reads SSH wire strings in order; throws on a truncated blob
function wireReader(buf: Buffer): { string: () => Buffer; rest: () => Buffer } {
  let offset = 0
  return {
    string: () => {
      const length = buf.readUInt32BE(offset)
      const value = buf.subarray(offset + 4, offset + 4 + length)
      if (value.length !== length) throw new Error('Truncated SSH string')
      offset += 4 + length
      return value
    },
    rest: () => buf.subarray(offset)
  }
}

interface TrustedKey {
  type: string
  key: ReturnType<typeof createPublicKey>
  application: Buffer
}

function parseKey(openSshLine: string): TrustedKey {
  const read = wireReader(Buffer.from(openSshLine.split(' ')[1] ?? '', 'base64'))
  const type = read.string().toString()
  if (type !== ED25519 && type !== SK_ED25519) throw new Error('Unsupported key type')
  const key = createPublicKey({
    key: { kty: 'OKP', crv: 'Ed25519', x: read.string().toString('base64url') },
    format: 'jwk'
  })
  return { type, key, application: type === SK_ED25519 ? read.string() : Buffer.alloc(0) }
}

interface Signature {
  type: string
  bytes: Buffer
  // flags and counter of an sk-ssh-ed25519 signature
  skTail: Buffer
}

function parseSignature(armored: string): Signature {
  const blob = Buffer.from(armored.replace(/-----[^-]+-----/g, ''), 'base64')
  if (blob.subarray(0, 6).toString() !== 'SSHSIG') throw new Error('Not an SSH signature')
  // Skips the version, then publickey, namespace, reserved and hash_algorithm
  const read = wireReader(blob.subarray(10))
  for (let i = 0; i < 4; i++) read.string()
  const inner = wireReader(read.string())
  return { type: inner.string().toString(), bytes: inner.string(), skTail: inner.rest() }
}

function verifyWith(trusted: TrustedKey, signature: Signature, signedData: Buffer): boolean {
  if (trusted.type !== signature.type) return false
  if (trusted.type === ED25519) return verify(null, signedData, trusted.key, signature.bytes)
  if (signature.skTail.length !== 5 || (signature.skTail[0] & USER_PRESENT) === 0) return false
  const envelope = Buffer.concat([
    createHash('sha256').update(trusted.application).digest(),
    signature.skTail,
    createHash('sha256').update(signedData).digest()
  ])
  return verify(null, envelope, trusted.key, signature.bytes)
}

export function verifyUpdateSignature(
  message: Buffer | string,
  armoredSignature: string,
  trustedKeys: readonly string[],
  // Only for checking against OpenSSH's own test vectors, which use another namespace
  namespace = NAMESPACE
): boolean {
  try {
    const signature = parseSignature(armoredSignature)
    const signedData = Buffer.concat([
      Buffer.from('SSHSIG'),
      sshString(namespace),
      sshString(''),
      sshString(HASH),
      sshString(createHash(HASH).update(message).digest())
    ])
    return trustedKeys.some((key) => {
      // Each key on its own: a bad line must not take the backup key down with it
      try {
        return verifyWith(parseKey(key), signature, signedData)
      } catch {
        return false
      }
    })
  } catch {
    return false
  }
}
