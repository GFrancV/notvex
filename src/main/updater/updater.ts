import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { rm } from 'node:fs/promises'
import { basename } from 'node:path'
import { pipeline } from 'node:stream/promises'

import { app, BrowserWindow, net } from 'electron'
import { autoUpdater, type UpdateDownloadedEvent } from 'electron-updater'

import type { UpdateInfo } from '@shared/types'

import { logError } from '../log/log'
import { getPref, setPref } from '../prefs/prefs'
import { parseInAppBlock, type InAppNotes } from './release-notes'
import { UPDATE_KEYS } from './update-keys'
import { verifyUpdateSignature } from './update-signature'

const RELEASE_API_URL = 'https://api.github.com/repos/GFrancV/notvex/releases/tags/v'
const RELEASE_PAGE_URL = 'https://github.com/GFrancV/notvex/releases/tag/v'
const RELEASE_API_TIMEOUT_MS = 5000
const RELEASE_DOWNLOAD_URL = 'https://github.com/GFrancV/notvex/releases/download/v'
// The dialog sits on a full progress bar with no buttons until verification answers
const VERIFY_FETCH_TIMEOUT_MS = 15_000
// The update file electron-builder publishes for this platform
const UPDATE_FILE =
  { darwin: 'latest-mac.yml', linux: 'latest-linux.yml' }[process.platform as string] ??
  'latest.yml'
// Short enough that a patch still shows up inside its 7-day release window
const SNOOZE_MS = 3 * 24 * 60 * 60 * 1000
// prefs.json can be hand-edited to skip a version for up to one minor release cycle; a longer
// expiry (a wrong clock when snoozing, a huge value) is ignored so no version stays hidden for good
const MAX_SNOOZE_MS = 30 * 24 * 60 * 60 * 1000

export function snoozeUpdate(version: string): void {
  setPref('updateSnooze', { version, until: Date.now() + SNOOZE_MS })
}

// Closing the dialog hides the version until the app quits, so it lives in memory, not prefs
let dismissedVersion: string | null = null

export function dismissUpdateForSession(version: string): void {
  dismissedVersion = version
}

// A manual check is an explicit request to see the update, so it forgets both
export function clearUpdateSilences(): void {
  dismissedVersion = null
  setPref('updateSnooze', null)
}

function isSilenced(version: string): boolean {
  if (version === dismissedVersion) return true
  const snooze = getPref('updateSnooze')
  if (snooze && snooze.until > Date.now() + MAX_SNOOZE_MS) return false
  return snooze?.version === version && Date.now() < snooze.until
}

// electron-updater points its install at a new file before announcing it, and verifications can
// finish out of order: installing needs the newest download to be the one that passed, not just
// the renderer asking
let latestDownload = 0
let verifiedDownload = -1

export function installUpdate(): void {
  if (verifiedDownload !== latestDownload) throw new Error("Couldn't verify the update")
  autoUpdater.quitAndInstall(false, true)
}

// electron-updater emits 'error' before the download promise rejects, so the error listener
// still sees this set and can say which step failed
let downloading = false

export async function downloadUpdate(): Promise<void> {
  latestDownload++
  downloading = true
  try {
    await autoUpdater.downloadUpdate()
  } finally {
    downloading = false
  }
}

// Any failure falls back to the full notes from latest.yml: the dialog must never wait on
// or break because of GitHub's API.
async function fetchInAppNotes(version: string): Promise<InAppNotes | null> {
  // The timer covers reading the body too: a stalled stream must not hold the dialog back.
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), RELEASE_API_TIMEOUT_MS)
  try {
    const res = await net.fetch(RELEASE_API_URL + version, { signal: controller.signal })
    if (!res.ok) return null
    const { body } = (await res.json()) as { body?: unknown }
    return typeof body === 'string' ? parseInAppBlock(body) : null
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

async function fetchText(url: string): Promise<string> {
  // Covers reading the body too, like fetchInAppNotes
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), VERIFY_FETCH_TIMEOUT_MS)
  try {
    const res = await net.fetch(url, { signal: controller.signal })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return await res.text()
  } finally {
    clearTimeout(timer)
  }
}

// electron-updater only checks the download against the update file served next to it, so this
// fetches that file again and needs it signed by a key the app ships with
async function isVerified(event: UpdateDownloadedEvent): Promise<boolean> {
  const url = `${RELEASE_DOWNLOAD_URL}${event.version}/${UPDATE_FILE}`
  const [yml, signature] = await Promise.all([fetchText(url), fetchText(`${url}.sig`)])
  if (!verifyUpdateSignature(yml, signature, UPDATE_KEYS)) return false
  const lines = yml.split('\n').map((line) => line.trimEnd())
  // Top level only, so an older release's signed file can't be replayed under a newer tag
  if (!lines.includes(`version: ${event.version}`)) return false
  // The name is electron-updater's, from its unsigned file, and installers put it in a shell
  // command; only a name the signed file lists gets through
  const listed = `url: ${basename(event.downloadedFile)}`
  if (!lines.some((line) => line.trim().replace(/^- /, '') === listed)) return false
  // Streamed: installers run to a few hundred MB
  const hash = createHash('sha512')
  await pipeline(createReadStream(event.downloadedFile), hash)
  const sha512 = `sha512: ${hash.digest('base64')}`
  return lines.some((line) => line.trim() === sha512)
}

// latest.yml comes from the release: a malformed field would throw while the dialog formats it,
// and the only error boundary is the app's root
function validDate(value: unknown): string | null {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? value : null
}

function validSize(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

// autoUpdater is app-wide but createWindow() calls this once per window, and
// macOS `activate` creates more than one. Listeners are registered once and
// send to the latest window, skipping it while it's destroyed.
let currentWin: BrowserWindow | null = null
let listenersRegistered = false

function send(channel: string, ...args: unknown[]): void {
  if (currentWin && !currentWin.isDestroyed()) currentWin.webContents.send(channel, ...args)
}

export function initAutoUpdater(mainWindow: BrowserWindow): void {
  currentWin = mainWindow
  if (listenersRegistered) return
  listenersRegistered = true

  // Its default logger is console and prints full stacks and cache paths; the
  // 'error' listener below logs through logError instead.
  autoUpdater.logger = null
  autoUpdater.autoDownload = false
  autoUpdater.autoInstallOnAppQuit = false

  if (!app.isPackaged) {
    autoUpdater.forceDevUpdateConfig = true
  }

  autoUpdater.on('update-available', async (info) => {
    // Main decides, not the renderer: the renderer is recycled on every lock and would forget
    if (isSilenced(info.version)) return
    const notes = await fetchInAppNotes(info.version)
    const payload: UpdateInfo = {
      version: info.version,
      releaseNotes: typeof info.releaseNotes === 'string' ? info.releaseNotes : null,
      summary: notes?.summary ?? null,
      security: notes?.security ?? false,
      releaseDate: validDate(info.releaseDate),
      size: validSize(info.files[0]?.size),
      releaseUrl: RELEASE_PAGE_URL + info.version
    }
    send('updater:update-available', payload)
  })

  autoUpdater.on('update-not-available', () => {
    send('updater:update-not-available')
  })

  autoUpdater.on('download-progress', (progress) => {
    send('updater:download-progress', {
      percent: Math.round(progress.percent),
      bytesPerSecond: progress.bytesPerSecond,
      transferred: progress.transferred,
      total: progress.total
    })
  })

  autoUpdater.on('update-downloaded', async (event: UpdateDownloadedEvent) => {
    const download = ++latestDownload
    // No fallback: a missing or unreachable signature refuses the update like a bad one
    const ok = await isVerified(event).catch(() => false)
    if (download !== latestDownload) return
    if (ok) {
      verifiedDownload = download
      send('updater:update-downloaded')
      return
    }
    // Makes the next download fetch a fresh file; a cached one would still be verified, since
    // every update-downloaded is
    await rm(event.downloadedFile, { force: true }).catch(() => {})
    // Retrying would download the same file and fail the same way
    send('updater:error', { message: "Couldn't verify the update", retry: false })
  })

  autoUpdater.on('error', (err) => {
    logError('[updater] error:', err)
    send('updater:error', {
      message: downloading ? "Couldn't download the update" : "Couldn't check for updates"
    })
  })
}
