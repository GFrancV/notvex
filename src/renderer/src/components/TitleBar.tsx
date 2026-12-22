import React, { useState } from 'react'

import { PanelLeftIcon, SettingsIcon } from 'lucide-react'
import { cn } from 'cn'

import { useIsDev } from '@/hooks/use-is-dev'
import { toggleSidebarCollapsed } from '@/hooks/use-sidebar-collapsed'
import { notvex } from '@/lib/ipc'
import { TITLEBAR_ROW } from '@/lib/titlebar'
import { AppLogo } from './AppLogo'
import { HelpMenu } from './HelpMenu'
import { PrivacyModeToggle } from './PrivacyModeToggle'
import { SettingsDialog, type SettingsTab } from './settings-dialog'
import { Shortcut } from './Shortcut'
import { Badge } from './ui/badge'
import { Button } from './ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from './ui/tooltip'

// showActions: the vault is unlocked and showing the main view, the only place these actions apply
export function TitleBar({ showActions }: { showActions: boolean }): React.ReactNode {
  const isDev = useIsDev()
  // null = closed; the value is the tab it opens on.
  const [settingsTab, setSettingsTab] = useState<SettingsTab | null>(null)

  return (
    <header
      className={cn(
        // bg-sidebar matches the overlay colour Electron paints the window controls with
        'bg-sidebar border-sidebar-border flex shrink-0 items-center justify-between border-b',
        TITLEBAR_ROW,
        // The window controls are drawn over this bar: the traffic lights on the left on macOS,
        // the overlay (138 px on Windows, wider on some Linux desktops) on the right elsewhere.
        // pl-2.5 centres the 28 px toggle 24 px from the edge, over the rail icons.
        notvex.platform === 'darwin' ? 'pr-4 pl-19' : 'pr-36 pl-2.5'
      )}
    >
      <div className="flex items-center gap-1.5">
        {showActions && (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon-sm"
                className="titlebar-no-drag text-muted-foreground z-50"
                aria-label="Toggle sidebar"
                onClick={() => void toggleSidebarCollapsed()}
              >
                <PanelLeftIcon />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom">
              Toggle sidebar <Shortcut keys="Mod-Shift-b" />
            </TooltipContent>
          </Tooltip>
        )}
        <span className="flex items-center gap-1.5 text-sm font-semibold select-none">
          <AppLogo className="size-5 rounded" />
          Notvex
          {isDev && <Badge variant="secondary">Dev</Badge>}
        </span>
      </div>
      {showActions && (
        <>
          <div className="flex items-center gap-1">
            <PrivacyModeToggle />
            <HelpMenu onOpenAbout={() => setSettingsTab('about')} />
            <Button
              variant="ghost"
              size="icon-sm"
              className="titlebar-no-drag text-muted-foreground z-50"
              aria-label="Settings"
              onClick={() => setSettingsTab('security')}
            >
              <SettingsIcon />
            </Button>
          </div>
          <SettingsDialog
            open={settingsTab !== null}
            initialTab={settingsTab ?? undefined}
            onOpenChange={(open) => !open && setSettingsTab(null)}
          />
        </>
      )}
    </header>
  )
}
