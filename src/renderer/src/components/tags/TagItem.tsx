import type React from 'react'

import { MoreHorizontalIcon, PenIcon, Trash2Icon } from 'lucide-react'

import { usePrivacyMode } from '@/hooks/use-privacy-mode'
import type { Tag } from '@shared/types'
import { Masked } from '../Masked'
import { Checkbox } from '../ui/checkbox'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from '../ui/dropdown-menu'
import {
  SidebarMenuAction,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem
} from '../ui/sidebar'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip'

interface TagItemProps {
  tag: Tag
  count: number
  active: boolean
  /** The sidebar is an icon rail: just the tag's dot, with its name in a tooltip. */
  collapsed?: boolean
  onClick: (e: React.MouseEvent) => void
  onToggle: () => void
  onEdit: () => void
  onDelete: () => void
}

export function TagItem({
  tag,
  count,
  active,
  collapsed = false,
  onClick,
  onToggle,
  onEdit,
  onDelete
}: TagItemProps): React.ReactNode {
  const { privacyMode } = usePrivacyMode()

  if (collapsed) {
    return (
      <SidebarMenuItem>
        <SidebarMenuButton
          isActive={active}
          onClick={onClick}
          className="justify-center"
          aria-label={privacyMode ? 'Filter by hidden tag' : `Filter by ${tag.name}`}
          tooltip={{ children: <Masked text={tag.name} /> }}
        >
          <span className="size-2 rounded-full" style={{ backgroundColor: tag.color }} />
        </SidebarMenuButton>
      </SidebarMenuItem>
    )
  }

  return (
    <SidebarMenuItem>
      {/* A sibling, not a child: Radix Checkbox is a <button>, and nested inside the row
          button its click would also fire the exclusive select. */}
      <Checkbox
        checked={active}
        onCheckedChange={onToggle}
        aria-label={privacyMode ? 'Filter by hidden tag' : `Filter by ${tag.name}`}
        className="absolute top-1/2 left-2 z-10 -translate-y-1/2 opacity-0 group-focus-within/menu-item:opacity-100 group-hover/menu-item:opacity-100"
      />
      <SidebarMenuButton isActive={active} onClick={onClick}>
        <span
          className="size-2 rounded-full group-focus-within/menu-item:invisible group-hover/menu-item:invisible"
          style={{ backgroundColor: tag.color }}
        />
        <Tooltip>
          <TooltipTrigger asChild>
            <span>
              <Masked text={tag.name} />
            </span>
          </TooltipTrigger>
          <TooltipContent>
            <Masked text={tag.name} />
          </TooltipContent>
        </Tooltip>
      </SidebarMenuButton>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <SidebarMenuAction showOnHover onClick={(e) => e.stopPropagation()}>
            <MoreHorizontalIcon />
          </SidebarMenuAction>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-32">
          <DropdownMenuItem onClick={onEdit}>
            <PenIcon />
            Edit tag
          </DropdownMenuItem>
          <DropdownMenuItem variant="destructive" onClick={onDelete}>
            <Trash2Icon />
            Delete tag
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {count > 0 && (
        <SidebarMenuBadge className="group-hover/menu-item:hidden">{count}</SidebarMenuBadge>
      )}
    </SidebarMenuItem>
  )
}
