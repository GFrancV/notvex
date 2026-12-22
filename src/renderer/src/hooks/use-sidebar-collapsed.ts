import { toast } from 'sonner'

import { usePrefsStore } from '@/store/prefs.store'
import { useUiStore } from '@/store/ui.store'

/**
 * Collapses or expands the sidebar; reverts and says so if it can't be saved. A plain function,
 * so a caller that only switches it (a shortcut, the title bar) doesn't re-render on every change.
 */
export async function setSidebarCollapsed(collapsed: boolean): Promise<void> {
  if (!(await usePrefsStore.getState().setPref('sidebarCollapsed', collapsed))) {
    toast.error("Couldn't save the sidebar state")
  }
}

export function toggleSidebarCollapsed(): Promise<void> {
  return setSidebarCollapsed(!usePrefsStore.getState().sidebarCollapsed)
}

/** Focuses the sidebar's search field, expanding the sidebar first when it is a rail. */
export function focusSearch(): void {
  if (usePrefsStore.getState().sidebarCollapsed) void setSidebarCollapsed(false)

  useUiStore.getState().requestFocusSearch()
}
