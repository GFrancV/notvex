import type { Prefs } from '@shared/types'
import { fail, handle, ok } from '../ipc/core'
import { getPrefs, isPrefKey, isValidPref, removeRecentVault, setPref } from './prefs'

export function registerPrefsHandlers(): void {
  handle('prefs:get', () => ok(getPrefs()))

  handle('prefs:set', (_e, key: keyof Prefs, value: Prefs[keyof Prefs]) => {
    if (!isPrefKey(key)) return fail(`Unknown preference key: ${key}`)
    if (!isValidPref(key, value)) return fail(`Invalid value for preference: ${key}`)

    setPref(key, value)
    return ok(null)
  })

  handle('prefs:remove-recent-vault', (_e, filePath: unknown) => {
    if (typeof filePath !== 'string' || filePath === '') {
      return fail("Couldn't remove this vault from the list")
    }
    removeRecentVault(filePath)
    return ok(null)
  })
}
