import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { readFileSync } from 'node:fs'

import { describe, expect, it } from 'vitest'

import { UPDATE_KEYS } from '@main/updater/update-keys'
import { verifyUpdateSignature } from '@main/updater/update-signature'

// Made with `ssh-keygen -Y sign -n notvex-update` from throwaway keys; the private halves were
// never kept, so these can only ever verify this exact file.
const LATEST_YML = [
  'version: 1.2.3',
  'files:',
  '  - url: notvex-1.2.3-setup.exe',
  '    sha512: abc',
  '    size: 1',
  'path: notvex-1.2.3-setup.exe',
  'sha512: abc',
  ''
].join('\n')

const PRIMARY_KEY =
  'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIM5dTXljRG6enZ62r6Acq1n1rO2PE7K9kb9vzgo7xupK test-primary'

const SIGNED_BY_PRIMARY = `-----BEGIN SSH SIGNATURE-----
U1NIU0lHAAAAAQAAADMAAAALc3NoLWVkMjU1MTkAAAAgzl1NeWNEbp6dnravoByrWfWs7Y
8Tsr2Rv2/OCjvG6koAAAANbm90dmV4LXVwZGF0ZQAAAAAAAAAGc2hhNTEyAAAAUwAAAAtz
c2gtZWQyNTUxOQAAAEB2pPl3N1XH43Urj1OEaiI2aM9K8vn7Sxq5qbK1dmVJ5kHnIEk16t
mN7LAbgsRtdN3dmukVKem3zwMyIj/tSDsH
-----END SSH SIGNATURE-----
`

const BACKUP_KEY =
  'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHs5I36GaULD5yJAVZNbWrpLw857eItBEkhvz/EWc+Fx test-backup'

const SIGNED_BY_BACKUP = `-----BEGIN SSH SIGNATURE-----
U1NIU0lHAAAAAQAAADMAAAALc3NoLWVkMjU1MTkAAAAgezkjfoZpQsPnIkBVk1taukvDzn
t4i0ESSG/P8RZz4XEAAAANbm90dmV4LXVwZGF0ZQAAAAAAAAAGc2hhNTEyAAAAUwAAAAtz
c2gtZWQyNTUxOQAAAEBsw3+OZkaoV6Tno9hqhw/6IAV0pKOuxKPJAjXM9YBhGNWxONkr69
WYnipp3R+Eo6Znbb5bv6kvEJDJWbAJDVUF
-----END SSH SIGNATURE-----
`

const APP_KEYS = [PRIMARY_KEY, BACKUP_KEY]

// The primary key signing the same file under `file`, the namespace `ssh-keygen` docs suggest
// for general file signing
const PRIMARY_IN_FILE_NAMESPACE = `-----BEGIN SSH SIGNATURE-----
U1NIU0lHAAAAAQAAADMAAAALc3NoLWVkMjU1MTkAAAAgzl1NeWNEbp6dnravoByrWfWs7Y
8Tsr2Rv2/OCjvG6koAAAAEZmlsZQAAAAAAAAAGc2hhNTEyAAAAUwAAAAtzc2gtZWQyNTUx
OQAAAEDPNqbfrycF9b4IY6LeORAnBBM8u5yAVzvBy/kmdMet0D7gTxLSns3Xvqn5e5wZx8
97geNc4e6loTTiiajot5EL
-----END SSH SIGNATURE-----
`

// A valid signature (`ssh-keygen -Y verify` accepts it against its own key) from a key the app
// doesn't embed
const SIGNED_BY_OTHER = `-----BEGIN SSH SIGNATURE-----
U1NIU0lHAAAAAQAAADMAAAALc3NoLWVkMjU1MTkAAAAguMfkSpD6i849n7l252aIyL6LhQ
fdCKjA2/ZmQ6ViqEwAAAANbm90dmV4LXVwZGF0ZQAAAAAAAAAGc2hhNTEyAAAAUwAAAAtz
c2gtZWQyNTUxOQAAAEAktgz7iKkbqG0qM+3KfQCCwMH1OSN3VGkMi4uIhAs74H9EyMlZ8V
ovNJLXqqDKtCeOi/BjPUWYOppyZRR5Vt8P
-----END SSH SIGNATURE-----
`

// OpenSSH's own test vector (openssh-portable regress/unittests/sshsig/testdata, ed25519_sk.*,
// commit 5edfa16): a real sk-ssh-ed25519 signature no key in this repo could have produced.
const OPENSSH_SK_KEY =
  'sk-ssh-ed25519@openssh.com AAAAGnNrLXNzaC1lZDI1NTE5QG9wZW5zc2guY29tAAAAIJsaDYXQYruc6bilCYDIK4YSOeG+zmrRO2M9t03//7LHAAAABHNzaDo= ED25519-SK test key'
const OPENSSH_SK_DATA = 'This is a test, this is only a test'
const OPENSSH_SK_NAMESPACE = 'unittest'
const OPENSSH_SK_SIG = `-----BEGIN SSH SIGNATURE-----
U1NIU0lHAAAAAQAAAEoAAAAac2stc3NoLWVkMjU1MTlAb3BlbnNzaC5jb20AAAAgmxoNhd
Biu5zpuKUJgMgrhhI54b7OatE7Yz23Tf//sscAAAAEc3NoOgAAAAh1bml0dGVzdAAAAAAA
AAAGc2hhNTEyAAAAZwAAABpzay1zc2gtZWQyNTUxOUBvcGVuc3NoLmNvbQAAAEAi+7eTjW
/+LQ2M+sCD+KFtH1n7VFFJon/SZFsxODyV8cWTlFKj617Ys1Ur5TV6uaEXQhck8rBA2oQI
HTPANLIPARI0Vng=
-----END SSH SIGNATURE-----
`

function sshString(value: Buffer | string): Buffer {
  const bytes = Buffer.from(value)
  const length = Buffer.alloc(4)
  length.writeUInt32BE(bytes.length)
  return Buffer.concat([length, bytes])
}

// A security key won't sign without user presence, so this builds an sk-ssh-ed25519 signature
// by hand. The OpenSSH vector above is what pins the format; this only varies the flags byte.
function handMadeSkSignature(message: string, flags: number): { key: string; sig: string } {
  const type = 'sk-ssh-ed25519@openssh.com'
  const application = 'ssh:'
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const raw = Buffer.from(publicKey.export({ format: 'jwk' }).x ?? '', 'base64url')
  const keyBlob = Buffer.concat([sshString(type), sshString(raw), sshString(application)])
  const signedData = Buffer.concat([
    Buffer.from('SSHSIG'),
    sshString('notvex-update'),
    sshString(''),
    sshString('sha512'),
    sshString(createHash('sha512').update(message).digest())
  ])
  const tail = Buffer.from([flags, 0, 0, 0, 1])
  const envelope = Buffer.concat([
    createHash('sha256').update(application).digest(),
    tail,
    createHash('sha256').update(signedData).digest()
  ])
  const inner = Buffer.concat([sshString(type), sshString(sign(null, envelope, privateKey)), tail])
  const version = Buffer.from([0, 0, 0, 1])
  const blob = Buffer.concat([
    Buffer.from('SSHSIG'),
    version,
    sshString(keyBlob),
    sshString('notvex-update'),
    sshString(''),
    sshString('sha512'),
    sshString(inner)
  ])
  return {
    key: `${type} ${keyBlob.toString('base64')}`,
    sig: `-----BEGIN SSH SIGNATURE-----\n${blob.toString('base64')}\n-----END SSH SIGNATURE-----\n`
  }
}

describe('update signature', () => {
  it('accepts a yml signed with the primary key', () => {
    expect(verifyUpdateSignature(LATEST_YML, SIGNED_BY_PRIMARY, APP_KEYS)).toBe(true)
  })

  it('accepts a yml signed with the backup key', () => {
    expect(verifyUpdateSignature(LATEST_YML, SIGNED_BY_BACKUP, APP_KEYS)).toBe(true)
  })

  it('accepts a security-key (sk-ssh-ed25519) signature', () => {
    expect(
      verifyUpdateSignature(OPENSSH_SK_DATA, OPENSSH_SK_SIG, [OPENSSH_SK_KEY], OPENSSH_SK_NAMESPACE)
    ).toBe(true)
  })

  it('refuses a security-key signature without the user-presence flag', () => {
    const present = handMadeSkSignature(LATEST_YML, 0x01)
    const absent = handMadeSkSignature(LATEST_YML, 0x00)

    expect(verifyUpdateSignature(LATEST_YML, present.sig, [present.key])).toBe(true)
    expect(verifyUpdateSignature(LATEST_YML, absent.sig, [absent.key])).toBe(false)
  })

  it("a malformed key doesn't stop the backup key from verifying", () => {
    const keys = ['ssh-ed25519 not-base64-at-all primary', BACKUP_KEY]

    expect(verifyUpdateSignature(LATEST_YML, SIGNED_BY_BACKUP, keys)).toBe(true)
  })

  it("refuses a signature from a key the app doesn't embed", () => {
    expect(verifyUpdateSignature(LATEST_YML, SIGNED_BY_OTHER, APP_KEYS)).toBe(false)
  })

  it('refuses a yml changed after signing', () => {
    const swapped = LATEST_YML.replaceAll('sha512: abc', 'sha512: evil')

    expect(verifyUpdateSignature(swapped, SIGNED_BY_PRIMARY, APP_KEYS)).toBe(false)
  })

  it('refuses a signature made for another namespace', () => {
    expect(verifyUpdateSignature(LATEST_YML, PRIMARY_IN_FILE_NAMESPACE, APP_KEYS)).toBe(false)
  })
})

// Empty, every update is refused: this keeps a release without them from passing CI
describe('embedded update keys', () => {
  it('the app embeds a primary and a backup key, both published in SECURITY.md', () => {
    const security = readFileSync('SECURITY.md', 'utf8')
    expect(UPDATE_KEYS.length).toBeGreaterThanOrEqual(2)
    for (const key of UPDATE_KEYS) expect(security).toContain(key)
  })
})
