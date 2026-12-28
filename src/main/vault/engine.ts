/**
 * SQLCipher vault lifecycle. The .nvx container (layout: container.ts) is unpacked to a temp
 * DB in os.tmpdir() for the session and repacked on sync and close. The master key and its
 * subkeys live in page-locked native Buffers (memlock.ts). Every keyFileContents argument has
 * already been validated by readKeyFileContents() in the IPC handler.
 */
import { randomBytes, timingSafeEqual } from 'crypto'
import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync
} from 'fs'
import { dirname } from 'path'

import type sqlite3 from '@journeyapps/sqlcipher'
import sqlcipher from '@journeyapps/sqlcipher'

import { DEFAULT_KDF_LEVEL_ID, type KdfLevel } from '@shared/kdf-levels'
import { CURRENT_VERSION_MIN, PASSWORD_MIN_LENGTH, type VaultVersion } from '@shared/types'
import { logError } from '../log/log'
import { runMigrations, type SchemaMigrationGate } from './db/migrations'
import { dbAll, dbGet, dbRun } from './db/queries'
import {
  type Container,
  type ContainerHead,
  FILE_ID_BYTES,
  isValidNotvexFile,
  makeTempDbPath,
  openParams,
  PRF_SALT_BYTES,
  readContainer,
  RP_ID_BYTES,
  sealParams,
  verifyTrailer,
  writeContainer
} from './container'
import {
  decryptField,
  deriveKey,
  encryptField,
  generateSalt,
  getArgon2Params,
  initSodium,
  kdf,
  keyFileSecret,
  memzero
} from './crypto'
import { allocSecure, freeSecure } from './memlock'
import {
  generateMnemonic,
  openRecovery,
  recoveryKeyPair,
  sealRecovery,
  validateMnemonic
} from './recovery'

interface RawNote {
  id: string
  title: Buffer
  title_iv: Buffer
  content: Buffer
  content_iv: Buffer
}

const KEY_FILE_FACTOR = 0x01

// ─── Concurrency lock ────────────────────────────────────────────────────────

// Serializes every operation on the open vault: packs, closes, credential rotations and the
// note/tag IPC handlers. A rotation rekeys the temp DB several awaits before it swaps the
// keys; a pack or note write interleaved there would use the stale key and brick the vault or
// the note. FIFO, not coalescing: queued calls may carry different arguments.
//
// Not reentrant: a call from inside the lock waits on its own caller and wedges the queue
// for good, leaving the keys un-zeroed. Code already inside calls the unlocked do*() bodies
// (doPackContainer, doCloseVault) directly.
//
// fn is wrapped, not passed to .then(): .then() would hand it the predecessor's result as its
// first argument.
let vaultOpLock: Promise<unknown> = Promise.resolve()
export function withVaultLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = vaultOpLock.then(() => fn())
  vaultOpLock = run.catch(() => undefined)
  return run
}

// ─── Module state ────────────────────────────────────────────────────────────

// One subkey per layer, never the master key itself: SQLCipher, the note fields and the file
// MAC must not share a key.
interface SessionKeys {
  masterKey: Buffer
  noteKey: Buffer
  macKey: Buffer
}

interface OpenVault {
  db: sqlite3.Database
  path: string
  tempDbPath: string
  // The fields a save writes back unchanged. dbBytes is emptied: the temp DB holds the database.
  container: Container
  hasKeyFile: boolean
  recoveryPublicKey: Buffer
  keys: SessionKeys
}

let vault: OpenVault | null = null

function requireOpenVault(): OpenVault {
  if (!vault) throw new Error('Vault is not open')
  return vault
}

// ─── Lock state ──────────────────────────────────────────────────────────────

let currentLockPath: string | null = null

// Exclusive per-vault lock via a sidecar .lock holding our PID. A lock whose PID is dead,
// or whose file is unreadable, is stale and taken over.
function acquireLock(vaultPath: string, action: 'create' | 'open'): void {
  const lockPath = vaultPath + '.lock'

  if (existsSync(lockPath)) {
    let shouldProceed = false
    try {
      const { pid } = JSON.parse(readFileSync(lockPath, 'utf-8')) as { pid: number }
      try {
        process.kill(pid, 0)
        // process.kill returned without error → process is alive → vault is in use
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException).code === 'ESRCH') {
          shouldProceed = true // process is dead — orphaned lock
        }
        // EPERM: process exists but we can't signal it → treat as in use
      }
    } catch {
      shouldProceed = true // corrupted or unreadable lock file — proceed
    }

    if (!shouldProceed) {
      throw new Error(
        'This vault is already open in another Notvex window. Close the other window before opening it here.'
      )
    }
    try {
      unlinkSync(lockPath)
    } catch {
      /* ignore — proceeding is safe even if we can't clean up the old lock */
    }
  }

  try {
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid, openedAt: Date.now() }))
  } catch {
    throw new Error(`Couldn't ${action} the vault: its folder can't be written to`)
  }
  currentLockPath = lockPath
}

function releaseLock(): void {
  if (currentLockPath) {
    try {
      unlinkSync(currentLockPath)
    } catch {
      /* ignore */
    }
    currentLockPath = null
  }
}

// Removes a <vault>.tmp left by a crash mid-atomicWrite(). Never deletes <vault>.bak: older
// versions could leave one behind as the user's only recovery copy.
function cleanupOrphanedTempFiles(vaultPath: string): void {
  const p = vaultPath + '.tmp'
  if (existsSync(p)) {
    try {
      unlinkSync(p)
    } catch {
      /* ignore — not critical */
    }
  }
}

function unlinkQuietly(path: string): void {
  try {
    unlinkSync(path)
  } catch {
    /* ignore */
  }
}

// ─── Internal helpers ─────────────────────────────────────────────────────────

function openDatabase(path: string): Promise<sqlite3.Database> {
  return new Promise((resolve, reject) => {
    const database = new sqlcipher.Database(path, (err) => {
      if (err) reject(err)
      else resolve(database)
    })
  })
}

function closeDatabase(database: sqlite3.Database): Promise<void> {
  return new Promise((resolve, reject) => {
    database.close((err) => (err ? reject(err) : resolve()))
  })
}

// SQLCipher's Node binding has no binary PRAGMA path, so the key passes through an immutable
// JS hex string that can't be zeroed. A view, not a copy: a copied Buffer would leave the key
// on the heap with nothing to zero it.
function keyHex(key: Uint8Array): string {
  return Buffer.from(key.buffer, key.byteOffset, key.byteLength).toString('hex')
}

async function runPragmaKey(
  database: sqlite3.Database,
  pragma: 'key' | 'rekey',
  key: Uint8Array
): Promise<void> {
  const hex = keyHex(key)
  await new Promise<void>((resolve, reject) => {
    database.serialize(() => {
      database.run(`PRAGMA ${pragma} = "x'${hex}'"`, (err: Error | null) =>
        err ? reject(err) : resolve()
      )
    })
  })
}

// Copies the database into a new file under key. A rekey in place would carry over the free
// pages a vault keeps from before secure_delete, deleted plaintext included.
async function exportDatabase(
  database: sqlite3.Database,
  path: string,
  key: Uint8Array
): Promise<void> {
  await dbRun(database, 'ATTACH DATABASE ? AS rotated KEY ?', [path, `x'${keyHex(key)}'`])
  try {
    await dbRun(database, "SELECT sqlcipher_export('rotated')")
  } finally {
    await dbRun(database, 'DETACH DATABASE rotated').catch(() => {})
  }
}

// Moves rawKey (WASM-backed or native Uint8Array) into a locked native Buffer
// and zeros the original immediately.
function storeKey(rawKey: Uint8Array): Buffer {
  try {
    const secure = allocSecure(rawKey.length)
    secure.set(rawKey)
    return secure
  } finally {
    memzero(rawKey)
  }
}

// Frees a secure buffer, falling back to a plain wipe if releasing the
// memory lock throws — for the spots where a failure must not propagate.
function freeSecureOrWipe(buf: Buffer): void {
  try {
    freeSecure(buf)
  } catch {
    buf.fill(0)
  }
}

function freeSessionKeys(keys: SessionKeys): void {
  freeSecureOrWipe(keys.masterKey)
  freeSecureOrWipe(keys.noteKey)
  freeSecureOrWipe(keys.macKey)
}

// Writes container bytes atomically: write to .tmp and sync it to disk, read it back, then
// rename. A .tmp that doesn't read back as written never replaces the vault.
function atomicWrite(filePath: string, bytes: Buffer): void {
  const tmp = filePath + '.tmp'
  const fd = openSync(tmp, 'w')
  try {
    writeFileSync(fd, bytes)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  if (!readFileSync(tmp).equals(bytes)) {
    unlinkQuietly(tmp)
    throw new Error("Couldn't save the vault: the file didn't read back as written")
  }
  try {
    renameSync(tmp, filePath)
  } catch (err) {
    // Windows refuses to replace a file that an antivirus, indexer or sync client holds open.
    logError('[save] rename failed:', err)
    unlinkQuietly(tmp)
    throw new Error("Couldn't save the vault: another program may be using the file", {
      cause: err
    })
  }
  syncFolder(dirname(filePath))
}

// Makes a rename in folder survive a power cut. The vault is already replaced when this runs, so
// a failure is only logged. Windows can't open a folder to sync it; NTFS journals the rename.
function syncFolder(folder: string): void {
  if (process.platform === 'win32') return
  try {
    const fd = openSync(folder, 'r')
    try {
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
  } catch (err) {
    logError('[save] folder sync failed:', err)
  }
}

// ─── Keys ─────────────────────────────────────────────────────────────────────

function passwordKey(password: string, salt: Buffer, kdfTier: number): Uint8Array {
  const { params } = getArgon2Params({ version: 1, salt, kdfTier })
  return deriveKey(password, salt, params)
}

// The master key binds every factor the vault requires, the vault's fileId and which factors
// those are. keyFileContents is only read when factorTypes asks for it.
function deriveMasterKey(
  passwordDerived: Uint8Array,
  fileId: Buffer,
  factorTypes: number,
  keyFileContents?: Uint8Array
): Uint8Array {
  if (!(factorTypes & KEY_FILE_FACTOR)) {
    return kdf(passwordDerived, 'mk', fileId, Uint8Array.of(factorTypes))
  }
  if (!keyFileContents) throw new Error('This vault needs its key file')
  const secret = keyFileSecret(keyFileContents)
  try {
    return kdf(passwordDerived, 'mk', fileId, Uint8Array.of(factorTypes), secret)
  } finally {
    memzero(secret)
  }
}

function dbKeyOf(masterKey: Uint8Array): Uint8Array {
  return kdf(masterKey, 'sqlcipher')
}

// Zeros masterKey: its secure copy and the subkeys take its place.
function storeSessionKeys(masterKey: Uint8Array): SessionKeys {
  const raw = [masterKey, kdf(masterKey, 'note-aead'), kdf(masterKey, 'file-mac')]
  const stored: Buffer[] = []
  try {
    for (const key of raw) stored.push(storeKey(key))
  } catch (err) {
    for (const key of raw) memzero(key)
    for (const key of stored) freeSecureOrWipe(key)
    throw err
  }
  const [mk, noteKey, macKey] = stored
  return { masterKey: mk, noteKey, macKey }
}

// Random-filled while a factor is off, so every vault's params block looks the same.
function newParams(factorTypes: number): Parameters<typeof sealParams>[1] {
  return {
    factorTypes,
    rpId: randomBytes(RP_ID_BYTES),
    prfSalt: randomBytes(PRF_SALT_BYTES)
  }
}

// A fresh container for a new master key: new params block, recovery sealed to the words'
// public key, every byte under the new MAC.
function buildContainer(input: {
  head: ContainerHead
  passwordDerived: Uint8Array
  factorTypes: number
  masterKey: Uint8Array
  recoveryPublicKey: Uint8Array
  dbBytes: Buffer
}): Buffer {
  const paramsKey = kdf(input.passwordDerived, 'params')
  const macKey = kdf(input.masterKey, 'file-mac')
  try {
    return writeContainer({
      head: input.head,
      paramsBlock: sealParams(input.head, newParams(input.factorTypes), paramsKey),
      recoveryField: sealRecovery(input.masterKey, input.head.fileId, input.recoveryPublicKey),
      macKey,
      dbBytes: input.dbBytes
    })
  } finally {
    memzero(paramsKey)
    memzero(macKey)
  }
}

// Saves copy the params block and recovery field as they are: only a rotation changes them.
function packedBytes(open: OpenVault): Buffer {
  return writeContainer({
    head: open.container,
    paramsBlock: open.container.paramsBlock,
    recoveryField: open.container.recoveryField,
    macKey: open.keys.macKey,
    dbBytes: readFileSync(open.tempDbPath)
  })
}

// Checkpoints the WAL into the temp DB, then repacks the .nvx from it. The checkpoint is
// required: packing reads only the main file, and small sessions may never auto-checkpoint.
export function packContainer(): Promise<void> {
  return withVaultLock(doPackContainer)
}

async function doPackContainer(): Promise<void> {
  if (!vault) return
  // A partial checkpoint reports busy=1 instead of throwing; refuse to pack rather than read a
  // possibly under-flushed file.
  const checkpoint = await dbGet<{ busy: number; log: number; checkpointed: number }>(
    vault.db,
    'PRAGMA wal_checkpoint(TRUNCATE)'
  )
  if (checkpoint?.busy) {
    throw new Error('WAL checkpoint incomplete (busy) — refusing to pack a possibly stale DB')
  }
  atomicWrite(vault.path, packedBytes(vault))
}

// ─── Public API ───────────────────────────────────────────────────────────────

export function isVaultOpen(): boolean {
  return vault !== null
}

export function getNoteKey(): Uint8Array {
  if (!vault) throw new Error('Vault is locked')
  return vault.keys.noteKey
}

export function getDb(): sqlite3.Database {
  if (!vault) throw new Error('Vault is locked')
  return vault.db
}

export function getVaultPath(): string | null {
  return vault?.path ?? null
}

export function getHasKeyFileFromOpenVault(): boolean {
  return vault?.hasKeyFile ?? false
}

// Older versions wrote 1 to vault_meta.version and bound the recovery key to the key file; every
// recovery key issued while a key file is set writes 2, since it comes from the words alone.
export async function recoveryKeyNeedsReissue(): Promise<boolean> {
  if (!vault || !vault.hasKeyFile) return false
  const meta = await dbGet<{ version: number }>(
    vault.db,
    'SELECT version FROM vault_meta WHERE id = 1'
  )
  return (meta?.version ?? 1) < 2
}

// An older vault can sit on a tier outside KDF_LEVELS, so the id is returned with its parameters.
export function getKdfLevelFromOpenVault(): KdfLevel {
  const { container } = requireOpenVault()
  const { params } = getArgon2Params({
    version: 1,
    salt: container.salt,
    kdfTier: container.kdfTier
  })
  return {
    id: container.kdfTier,
    memoryMiB: params.memory / (1024 * 1024),
    passes: params.iterations
  }
}

// No-op for v1.0 — scaffolding for future minor version migrations.
// Called by the vault:open IPC handler after the user confirms the migration dialog.
export async function migrateHeaderIfNeeded(
  _vaultPath: string,
  _currentMin: number
): Promise<void> {
  if (_currentMin >= CURRENT_VERSION_MIN) return
  // Future: apply chained header migrations here
}

export interface CreateVaultResult {
  mnemonic: string
}

// Runs before any KDF work, so a refused password costs nothing.
function requireNewPasswordLength(password: string): void {
  if (password.length < PASSWORD_MIN_LENGTH) {
    throw new Error(
      `Couldn't set the password: it needs at least ${PASSWORD_MIN_LENGTH} characters`
    )
  }
}

export async function createVault(
  filePath: string,
  password: string,
  devBuild = false,
  tier = DEFAULT_KDF_LEVEL_ID
): Promise<CreateVaultResult> {
  await initSodium()

  requireNewPasswordLength(password)

  if (isValidNotvexFile(filePath)) {
    throw new Error('A vault already exists at this location.')
  }

  // Claimed before the derivation, so another process creating or opening this path fails fast
  acquireLock(filePath, 'create')

  const head: ContainerHead = {
    salt: Buffer.from(generateSalt()),
    kdfTier: tier,
    buildKind: devBuild ? 'development' : 'release',
    fileId: randomBytes(FILE_ID_BYTES)
  }
  let passwordDerived: Uint8Array
  try {
    passwordDerived = passwordKey(password, head.salt, tier)
  } catch {
    releaseLock()
    throw new Error("Couldn't create the vault: this computer doesn't have enough memory for it")
  }

  const masterKey = deriveMasterKey(passwordDerived, head.fileId, 0)
  const dbKey = dbKeyOf(masterKey)
  const tmp = makeTempDbPath()
  let database: sqlite3.Database | null = null
  let keys: SessionKeys | null = null
  try {
    const mnemonic = generateMnemonic()
    const recovery = recoveryKeyPair(mnemonic)
    memzero(recovery.privateKey)

    database = await openDatabase(tmp)
    await runPragmaKey(database, 'key', dbKey)
    await runMigrations(database)
    await dbRun(
      database,
      'INSERT INTO vault_meta (id, version, created_at, has_key_file, recovery_public_key) VALUES (1, 2, ?, 0, ?)',
      [Date.now(), Buffer.from(recovery.publicKey)]
    )

    // Close DB to flush all pages to the temp file, then pack the .nvx container
    await closeDatabase(database)
    database = null
    const containerBytes = buildContainer({
      head,
      passwordDerived,
      factorTypes: 0,
      masterKey,
      recoveryPublicKey: recovery.publicKey,
      dbBytes: readFileSync(tmp)
    })
    const container = { ...readContainer(containerBytes), dbBytes: Buffer.alloc(0) }

    // Everything that can fail runs before the write, so a failure never leaves a .nvx behind
    database = await openDatabase(tmp)
    await runPragmaKey(database, 'key', dbKey)
    // Connection settings don't persist in the file, so the session connection needs them again.
    await runMigrations(database)
    keys = storeSessionKeys(masterKey) // zeros masterKey
    atomicWrite(filePath, containerBytes)

    vault = {
      db: database,
      path: filePath,
      tempDbPath: tmp,
      container,
      hasKeyFile: false,
      recoveryPublicKey: Buffer.from(recovery.publicKey),
      keys
    }
    return { mnemonic }
  } catch (err) {
    releaseLock()
    if (keys) freeSessionKeys(keys)
    if (database) await closeDatabase(database).catch(() => {})
    unlinkQuietly(tmp)
    unlinkQuietly(filePath + '.tmp')
    throw err
  } finally {
    memzero(passwordDerived)
    memzero(masterKey) // no-op once storeSessionKeys() zeroed it
    memzero(dbKey)
  }
}

// Finishes an unlock once a master key is in hand: checks the file's MAC, then opens the
// database from the very bytes the MAC covered. Zeros masterKey on every path. Returns null
// when the MAC fails and a factor the caller couldn't verify (a key file) may be the reason;
// throws FILE_DAMAGED when the credentials were already proven.
async function openSession(
  filePath: string,
  fileBytes: Buffer,
  container: Container,
  masterKey: Uint8Array,
  credentialsProven: boolean,
  onSchemaMigrationNeeded?: SchemaMigrationGate,
  recoveryPublicKey?: Uint8Array
): Promise<VaultVersion | null> {
  const macKey = kdf(masterKey, 'file-mac')
  const trailerValid = verifyTrailer(fileBytes, macKey)
  memzero(macKey)
  if (!trailerValid) {
    memzero(masterKey)
    releaseLock()
    if (credentialsProven) throw new Error('FILE_DAMAGED')
    return null
  }

  const dbKey = dbKeyOf(masterKey)
  const tmp = makeTempDbPath()
  let database: sqlite3.Database | null = null
  try {
    writeFileSync(tmp, container.dbBytes)
    database = await openDatabase(tmp)
    await runPragmaKey(database, 'key', dbKey)
    await runMigrations(database, onSchemaMigrationNeeded)

    const meta = await dbGet<{ has_key_file: number; recovery_public_key: Buffer }>(
      database,
      'SELECT has_key_file, recovery_public_key FROM vault_meta WHERE id = 1'
    )
    if (!meta) {
      memzero(masterKey)
      releaseLock()
      await closeDatabase(database).catch(() => {})
      unlinkQuietly(tmp)
      return null
    }
    // Whoever holds the master key can seal it to their own words; only the key stored inside
    // the database names the words this vault was given.
    if (recoveryPublicKey && !meta.recovery_public_key?.equals(recoveryPublicKey)) {
      throw new Error('FILE_DAMAGED')
    }

    vault = {
      db: database,
      path: filePath,
      tempDbPath: tmp,
      container: { ...container, dbBytes: Buffer.alloc(0) },
      hasKeyFile: meta.has_key_file === 1,
      recoveryPublicKey: meta.recovery_public_key,
      keys: storeSessionKeys(masterKey) // zeros masterKey
    }
    return { maj: container.versionMaj, min: container.versionMin }
  } catch (err) {
    releaseLock()
    memzero(masterKey)
    if (database) await closeDatabase(database).catch(() => {})
    unlinkQuietly(tmp)
    throw err
  } finally {
    memzero(dbKey)
  }
}

export async function openVault(
  filePath: string,
  password: string,
  keyFileContents?: Uint8Array,
  preReadBytes?: Buffer,
  onSchemaMigrationNeeded?: SchemaMigrationGate
): Promise<VaultVersion | null> {
  await initSodium()

  if (!existsSync(filePath)) throw new Error('Vault not found at the specified location.')

  cleanupOrphanedTempFiles(filePath)

  const fileBytes = preReadBytes ?? readFileSync(filePath)
  const container = readContainer(fileBytes)

  acquireLock(filePath, 'open')

  let passwordDerived: Uint8Array
  try {
    passwordDerived = passwordKey(password, container.salt, container.kdfTier)
  } catch (err) {
    releaseLock()
    throw err
  }
  const paramsKey = kdf(passwordDerived, 'params')
  const params = openParams(container, paramsKey)
  memzero(paramsKey)

  const missingKeyFile = params !== null && params.factorTypes & KEY_FILE_FACTOR && !keyFileContents
  if (!params || missingKeyFile) {
    memzero(passwordDerived)
    releaseLock()
    return null
  }

  const masterKey = deriveMasterKey(
    passwordDerived,
    container.fileId,
    params.factorTypes,
    keyFileContents
  )
  memzero(passwordDerived)
  const credentialsProven = params.factorTypes === 0
  return openSession(
    filePath,
    fileBytes,
    container,
    masterKey,
    credentialsProven,
    onSchemaMigrationNeeded
  )
}

export async function openVaultWithRecovery(
  filePath: string,
  mnemonic: string,
  onSchemaMigrationNeeded?: SchemaMigrationGate
): Promise<VaultVersion | null> {
  await initSodium()

  if (!existsSync(filePath)) throw new Error('Vault not found at the specified location.')
  if (!validateMnemonic(mnemonic)) return null

  const fileBytes = readFileSync(filePath)
  const container = readContainer(fileBytes)

  cleanupOrphanedTempFiles(filePath)
  acquireLock(filePath, 'open')

  const keyPair = recoveryKeyPair(mnemonic)
  const opened = openRecovery(container.recoveryField, keyPair)
  memzero(keyPair.privateKey)

  if (!opened) {
    releaseLock()
    return null
  }
  // A valid trailer only proves the master key; the sealed file id ties it to this header.
  if (!opened.fileId.equals(container.fileId)) {
    memzero(opened.masterKey)
    releaseLock()
    throw new Error('FILE_DAMAGED')
  }

  return openSession(
    filePath,
    fileBytes,
    container,
    opened.masterKey,
    true,
    onSchemaMigrationNeeded,
    keyPair.publicKey
  )
}

// The rotations' point of no return. Everything that can fail (parsing the new container,
// allocating the new secure keys, the write itself) runs before vaultPath changes, so a failure
// leaves the session on its previous database and keys; after atomicWrite nothing throws.
async function commitRotatedContainer(
  open: OpenVault,
  containerBytes: Buffer,
  newMasterKey: Uint8Array,
  hasKeyFile: boolean,
  rotated: { recoveryPublicKey: Uint8Array; db: sqlite3.Database; path: string }
): Promise<void> {
  const container = { ...readContainer(containerBytes), dbBytes: Buffer.alloc(0) }
  const newKeys = storeSessionKeys(newMasterKey) // zeros newMasterKey
  try {
    atomicWrite(open.path, containerBytes)
  } catch (err) {
    freeSessionKeys(newKeys)
    throw err
  }

  const previous = { keys: open.keys, db: open.db, path: open.tempDbPath }
  open.container = container
  open.keys = newKeys
  open.hasKeyFile = hasKeyFile
  open.recoveryPublicKey = Buffer.from(rotated.recoveryPublicKey)
  open.db = rotated.db
  open.tempDbPath = rotated.path
  freeSessionKeys(previous.keys)
  await closeDatabase(previous.db).catch(() => {})
  unlinkQuietly(previous.path)
}

// Throws unless the current credentials give the open vault's master key. Pass the key file only
// if the vault has one.
function verifyCurrentCredentials(
  open: OpenVault,
  password: string,
  keyFileContents: Uint8Array | undefined
): void {
  const passwordDerived = passwordKey(password, open.container.salt, open.container.kdfTier)
  let candidate: Uint8Array | null = null
  try {
    const paramsKey = kdf(passwordDerived, 'params')
    const params = openParams(open.container, paramsKey)
    memzero(paramsKey)
    if (params && (!(params.factorTypes & KEY_FILE_FACTOR) || keyFileContents)) {
      candidate = deriveMasterKey(
        passwordDerived,
        open.container.fileId,
        params.factorTypes,
        keyFileContents
      )
    }
    if (!candidate || !timingSafeEqual(candidate, open.keys.masterKey)) {
      throw new Error('Incorrect password or key file')
    }
  } finally {
    memzero(passwordDerived)
    if (candidate) memzero(candidate)
  }
}

// The body every credential change shares: a fresh salt and fileId, the database copied under the
// new key with its notes re-encrypted under the new subkeys, and the container rewritten. The
// session keeps its database until the new container is on disk, so a failure leaves it open on
// the previous key. The new master key is
// sealed to the vault's recovery key, so its words keep working; newWords replaces that key and
// returns the new words. beforeReplace runs once the new file is ready and before it replaces the
// vault; a throw from it fails the change. The caller holds withVaultLock, has packed pending
// writes and has verified whatever it requires.
async function rotateMasterKey(params: {
  newPassword: string
  keyFileContents?: Uint8Array
  kdfTier: number
  metaUpdateSql: string
  hasKeyFile: boolean
  newWords: boolean
  beforeReplace?: () => void
}): Promise<string | undefined> {
  const open = requireOpenVault()
  const factorTypes = params.hasKeyFile ? KEY_FILE_FACTOR : 0
  const head: ContainerHead = {
    salt: Buffer.from(generateSalt()),
    kdfTier: params.kdfTier,
    buildKind: open.container.buildKind,
    fileId: randomBytes(FILE_ID_BYTES)
  }
  const passwordDerived = passwordKey(params.newPassword, head.salt, params.kdfTier)
  let newMasterKey: Uint8Array | null = null
  let newDbKey: Uint8Array | null = null
  let newNoteKey: Uint8Array | null = null

  try {
    newMasterKey = deriveMasterKey(
      passwordDerived,
      head.fileId,
      factorTypes,
      params.keyFileContents
    )
    newDbKey = dbKeyOf(newMasterKey)
    newNoteKey = kdf(newMasterKey, 'note-aead')

    const mnemonic = params.newWords ? generateMnemonic() : undefined
    let recoveryPublicKey: Uint8Array = open.recoveryPublicKey
    if (mnemonic) {
      const recovery = recoveryKeyPair(mnemonic)
      memzero(recovery.privateKey)
      recoveryPublicKey = recovery.publicKey
    }

    const rotatedPath = makeTempDbPath()
    let rotated: sqlite3.Database | null = null
    try {
      await exportDatabase(open.db, rotatedPath, newDbKey)
      rotated = await openDatabase(rotatedPath)
      await runPragmaKey(rotated, 'key', newDbKey)
      await runMigrations(rotated)

      await dbRun(rotated, 'BEGIN TRANSACTION')
      try {
        await dbRun(rotated, params.metaUpdateSql)
        await dbRun(rotated, 'UPDATE vault_meta SET recovery_public_key = ? WHERE id = 1', [
          Buffer.from(recoveryPublicKey)
        ])
        await reencryptNotes(rotated, open.keys.noteKey, newNoteKey)
        await dbRun(rotated, 'COMMIT')
      } catch (txErr) {
        await dbRun(rotated, 'ROLLBACK').catch(() => {})
        throw txErr
      }

      await dbRun(rotated, 'PRAGMA wal_checkpoint(FULL)')
      await verifyRotatedCopy(open, rotated, newNoteKey)

      const containerBytes = buildContainer({
        head,
        passwordDerived,
        factorTypes,
        masterKey: newMasterKey,
        recoveryPublicKey,
        dbBytes: readFileSync(rotatedPath)
      })
      verifyBuiltContainer(containerBytes, passwordDerived, newMasterKey, params.keyFileContents)
      params.beforeReplace?.()
      await commitRotatedContainer(open, containerBytes, newMasterKey, params.hasKeyFile, {
        recoveryPublicKey,
        db: rotated,
        path: rotatedPath
      })

      return mnemonic
    } catch (err) {
      unlinkQuietly(open.path + '.tmp')
      if (rotated) await closeDatabase(rotated).catch(() => {})
      unlinkQuietly(rotatedPath)
      throw err
    }
  } finally {
    memzero(passwordDerived)
    for (const key of [newMasterKey, newDbKey, newNoteKey]) if (key) memzero(key)
  }
}

export async function changePassword(
  currentPassword: string,
  newPassword: string,
  keyFileContents?: Uint8Array,
  kdfTier?: number
): Promise<void> {
  await withVaultLock(() =>
    doChangePassword(currentPassword, newPassword, keyFileContents, kdfTier)
  )
}

// New words for the open vault: the previous ones stop opening it. beforeReplace: see
// rotateMasterKey.
export async function replaceRecoveryKey(
  password: string,
  keyFileContents?: Uint8Array,
  beforeReplace: () => void = () => {}
): Promise<{ mnemonic: string }> {
  const mnemonic = await withVaultLock(() =>
    doChangePassword(password, password, keyFileContents, undefined, beforeReplace)
  )
  return { mnemonic: mnemonic! }
}

async function doChangePassword(
  currentPassword: string,
  newPassword: string,
  keyFileContents: Uint8Array | undefined,
  kdfTier: number | undefined,
  // Given only when the change issues new words.
  beforeReplace?: () => void
): Promise<string | undefined> {
  // The same password means no new one is being chosen (a level change or a new recovery key), so
  // a vault whose password predates the length rule keeps working; authentication alone decides.
  if (newPassword !== currentPassword) requireNewPasswordLength(newPassword)
  const open = requireOpenVault()

  // Pack first: a crash during the rotation, which takes seconds, then loses nothing.
  await doPackContainer()
  verifyCurrentCredentials(open, currentPassword, open.hasKeyFile ? keyFileContents : undefined)

  return rotateMasterKey({
    newPassword,
    keyFileContents,
    kdfTier: kdfTier ?? open.container.kdfTier,
    metaUpdateSql: 'UPDATE vault_meta SET version = 2 WHERE id = 1',
    hasKeyFile: open.hasKeyFile,
    newWords: beforeReplace !== undefined,
    beforeReplace
  })
}

// beforeReplace: see rotateMasterKey.
export async function rotateVaultCredentials(
  newPassword: string,
  beforeReplace: () => void = () => {}
): Promise<{ mnemonic: string }> {
  const mnemonic = await withVaultLock(() => doRotateVaultCredentials(newPassword, beforeReplace))
  return { mnemonic: mnemonic! }
}

async function doRotateVaultCredentials(
  newPassword: string,
  beforeReplace: () => void
): Promise<string | undefined> {
  requireNewPasswordLength(newPassword)
  const open = requireOpenVault()

  // Pack first: a crash during the rotation, which takes seconds, then loses nothing.
  await doPackContainer()

  // Recovery never asks for the key file, so the vault leaves recovery without one.
  return rotateMasterKey({
    newPassword,
    kdfTier: open.container.kdfTier,
    metaUpdateSql: 'UPDATE vault_meta SET has_key_file = 0 WHERE id = 1',
    hasKeyFile: false,
    newWords: true,
    beforeReplace
  })
}

// Add or change the key file on the open vault.
export async function configureKeyFile(
  password: string,
  keyFileContents: Uint8Array
): Promise<void> {
  await withVaultLock(() => doConfigureKeyFile(password, keyFileContents))
}

async function doConfigureKeyFile(
  password: string,
  keyFileContents: Uint8Array
): Promise<string | undefined> {
  const open = requireOpenVault()

  // Pack first: a crash during the rotation, which takes seconds, then loses nothing.
  await doPackContainer()
  verifyCurrentCredentials(open, password, open.hasKeyFile ? keyFileContents : undefined)

  return rotateMasterKey({
    newPassword: password,
    keyFileContents,
    kdfTier: open.container.kdfTier,
    metaUpdateSql: 'UPDATE vault_meta SET has_key_file = 1, version = 2 WHERE id = 1',
    hasKeyFile: true,
    newWords: false
  })
}

// Remove the key file from the open vault. Requires the current password + key file.
export async function removeKeyFile(password: string, keyFileContents: Uint8Array): Promise<void> {
  await withVaultLock(() => doRemoveKeyFile(password, keyFileContents))
}

async function doRemoveKeyFile(
  password: string,
  keyFileContents: Uint8Array
): Promise<string | undefined> {
  const open = requireOpenVault()
  if (!open.hasKeyFile) {
    throw new Error('No key file is configured for this vault')
  }

  // Pack first: a crash during the rotation, which takes seconds, then loses nothing.
  await doPackContainer()
  verifyCurrentCredentials(open, password, keyFileContents)

  return rotateMasterKey({
    newPassword: password,
    kdfTier: open.container.kdfTier,
    metaUpdateSql: 'UPDATE vault_meta SET has_key_file = 0 WHERE id = 1',
    hasKeyFile: false,
    newWords: false
  })
}

// Repacks the .nvx container from the current temp DB without closing the session.
// Called periodically for crash safety. No-op if vault is closed.
export async function syncContainer(): Promise<void> {
  if (!isVaultOpen()) return
  try {
    await packContainer()
  } catch {
    /* don't disrupt the session */
  }
}

// Never throws on a failed pack: resolves { packFailed } so the caller can warn the user.
export function closeVault(): Promise<{ packFailed: boolean }> {
  return withVaultLock(doCloseVault)
}

async function doCloseVault(): Promise<{ packFailed: boolean }> {
  let packFailed = false
  if (!vault) {
    releaseLock()
    return { packFailed }
  }
  const open = vault
  // Pack while db is still open so the checkpoint runs through it. doPackContainer(), not
  // packContainer(): already inside withVaultLock.
  try {
    await doPackContainer()
  } catch (e) {
    // Don't throw on close, not even from here: the key wipe and lock release
    // below depend on it.
    logError('[close] pack failed:', e)
    packFailed = true
  }
  vault = null
  await closeDatabase(open.db).catch(() => {})
  unlinkQuietly(open.tempDbPath)
  freeSessionKeys(open.keys)
  releaseLock()
  return { packFailed }
}

const COPY_UNVERIFIED = "Couldn't re-encrypt the vault: the new copy didn't match it"

// Nothing replaces the vault until the copy has been read back: fully checkpointed into its
// file, sound, and holding every row the session does, each note's text the same under the new
// key. Notes carry no AAD, so decrypting alone wouldn't catch two notes' texts swapped.
async function verifyRotatedCopy(
  open: OpenVault,
  rotated: sqlite3.Database,
  newNoteKey: Uint8Array
): Promise<void> {
  const checkpoint = await dbGet<{ log: number; checkpointed: number }>(
    rotated,
    'PRAGMA wal_checkpoint(PASSIVE)'
  )
  const integrity = await dbGet<{ integrity_check: string }>(rotated, 'PRAGMA integrity_check')
  if (checkpoint?.log !== checkpoint?.checkpointed || integrity?.integrity_check !== 'ok') {
    throw new Error(COPY_UNVERIFIED)
  }

  for (const sql of [
    'SELECT * FROM tags ORDER BY id',
    'SELECT * FROM note_tags ORDER BY note_id, tag_id',
    'SELECT id, is_pinned, is_trashed, created_at, updated_at, trashed_at FROM notes ORDER BY id'
  ]) {
    const [was, now] = await Promise.all([dbAll(open.db, sql), dbAll(rotated, sql)])
    if (JSON.stringify(was) !== JSON.stringify(now)) throw new Error(COPY_UNVERIFIED)
  }

  const sql = 'SELECT id, title, title_iv, content, content_iv FROM notes ORDER BY id'
  const [was, now] = await Promise.all([dbAll<RawNote>(open.db, sql), dbAll<RawNote>(rotated, sql)])
  const text = (note: RawNote, key: Uint8Array): string[] => [
    decryptField(new Uint8Array(note.title), new Uint8Array(note.title_iv), key),
    decryptField(new Uint8Array(note.content), new Uint8Array(note.content_iv), key)
  ]
  try {
    for (const [i, note] of was.entries()) {
      const [title, content] = text(note, open.keys.noteKey)
      const [newTitle, newContent] = text(now[i], newNoteKey)
      if (title !== newTitle || content !== newContent) throw new Error(COPY_UNVERIFIED)
    }
  } catch {
    throw new Error(COPY_UNVERIFIED)
  }
}

// Opens the new file the way unlocking will, before it replaces the vault.
function verifyBuiltContainer(
  bytes: Buffer,
  passwordDerived: Uint8Array,
  masterKey: Uint8Array,
  keyFileContents: Uint8Array | undefined
): void {
  const container = readContainer(bytes)
  const paramsKey = kdf(passwordDerived, 'params')
  const params = openParams(container, paramsKey)
  memzero(paramsKey)
  const macKey = kdf(masterKey, 'file-mac')
  const trailerValid = verifyTrailer(bytes, macKey)
  memzero(macKey)

  let derived: Uint8Array | null = null
  try {
    derived = params
      ? deriveMasterKey(passwordDerived, container.fileId, params.factorTypes, keyFileContents)
      : null
    if (!trailerValid || !derived || !timingSafeEqual(derived, masterKey)) {
      throw new Error(COPY_UNVERIFIED)
    }
  } finally {
    if (derived) memzero(derived)
  }
}

// Re-encrypts every note under newKey inside the caller's open transaction.
async function reencryptNotes(
  database: sqlite3.Database,
  oldKey: Uint8Array,
  newKey: Uint8Array
): Promise<void> {
  const notes = await dbAll<RawNote>(
    database,
    'SELECT id, title, title_iv, content, content_iv FROM notes',
    []
  )
  for (const note of notes) {
    const titlePlain = decryptField(
      new Uint8Array(note.title),
      new Uint8Array(note.title_iv),
      oldKey
    )
    const contentPlain = decryptField(
      new Uint8Array(note.content),
      new Uint8Array(note.content_iv),
      oldKey
    )
    const { ciphertext: newTitle, nonce: newTitleIv } = encryptField(titlePlain, newKey)
    const { ciphertext: newContent, nonce: newContentIv } = encryptField(contentPlain, newKey)
    await dbRun(
      database,
      'UPDATE notes SET title = ?, title_iv = ?, content = ?, content_iv = ? WHERE id = ?',
      [
        Buffer.from(newTitle),
        Buffer.from(newTitleIv),
        Buffer.from(newContent),
        Buffer.from(newContentIv),
        note.id
      ]
    )
  }
}
