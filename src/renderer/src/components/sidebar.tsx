import React, { useEffect, useRef, useState } from 'react'

import { FileIcon, PinIcon, PlusIcon, SearchIcon, Trash2Icon, XIcon } from 'lucide-react'
import { useShallow } from 'zustand/react/shallow'
import { cn } from 'cn'

import { useCreateNote } from '@/hooks/use-create-note'
import { focusSearch } from '@/hooks/use-sidebar-collapsed'
import { usePrefsStore } from '@/store/prefs.store'
import { useUiStore } from '@/store/ui.store'
import { useVaultStore } from '@/store/vault.store'
import type { Tag } from '@shared/types'
import { Shortcut } from './Shortcut'
import { TagCreateModal } from './tags/TagCreateModal'
import { TagDeleteModal } from './tags/TagDeleteModal'
import { TagItem } from './tags/TagItem'
import { Button } from './ui/button'
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from './ui/empty'
import { InputGroup, InputGroupAddon, InputGroupInput } from './ui/input-group'
import {
  Sidebar as ShadcnSidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupAction,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarSeparator
} from './ui/sidebar'
import { Tooltip, TooltipContent, TooltipTrigger } from './ui/tooltip'
import { VaultSwitcher } from './VaultSwitcher'

// shadcn's icon-mode menu button size: every rail control matches it so they share one axis
const RAIL_ICON = 'size-8'

export function Sidebar(): React.ReactNode {
  const { loadTags, loadTagCounts } = useVaultStore()
  const { tags, tagCounts, noteCounts } = useVaultStore(
    useShallow((s) => ({
      tags: s.tags,
      tagCounts: s.tagCounts,
      noteCounts: s.noteCounts
    }))
  )

  const { toggleActiveTag, clearActiveTags, setShowTrash, setShowPinned, setSearchQuery } =
    useUiStore()
  const { activeTags, showTrash, showPinned, searchQuery, focusSearchRequest } = useUiStore(
    useShallow((s) => ({
      activeTags: s.activeTags,
      showTrash: s.showTrash,
      showPinned: s.showPinned,
      searchQuery: s.searchQuery,
      focusSearchRequest: s.focusSearchRequest
    }))
  )

  const handleNewNote = useCreateNote()
  const collapsed = usePrefsStore((s) => s.sidebarCollapsed)

  const searchContainerRef = useRef<HTMLDivElement>(null)
  const [createModalOpen, setCreateModalOpen] = useState(false)
  const [createModalKey, setCreateModalKey] = useState(0)
  const [editingTag, setEditingTag] = useState<Tag | null>(null)
  const [deletingTag, setDeletingTag] = useState<Tag | null>(null)

  useEffect(() => {
    if (focusSearchRequest === 0) return
    searchContainerRef.current?.querySelector('input')?.focus()
  }, [focusSearchRequest])

  useEffect(() => {
    void loadTags()
    void loadTagCounts()
  }, [loadTags, loadTagCounts])

  const { live: allNotesCount, pinned: pinnedCount, trashed: trashCount } = noteCounts

  const allNotesActive = activeTags.length === 0 && !showTrash && !showPinned

  const railButton = collapsed ? 'justify-center' : undefined

  const newNoteButton = (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          variant="secondary"
          size="icon"
          onClick={(): void => {
            void handleNewNote()
          }}
          aria-label="New note"
          className={cn('text-muted-foreground shrink-0', collapsed && RAIL_ICON)}
        >
          <PlusIcon />
        </Button>
      </TooltipTrigger>
      <TooltipContent>
        New note <Shortcut keys="Mod-n" />
      </TooltipContent>
    </Tooltip>
  )

  return (
    // top-9 is the title bar's height (TITLEBAR_ROW): the rail's fixed container must start below it
    <ShadcnSidebar
      collapsible="icon"
      className="border-sidebar-border inset-y-auto top-9 bottom-0 h-auto border-r"
    >
      <SidebarHeader className="gap-0 p-0">
        {collapsed ? (
          <div className="flex flex-col items-start gap-1.5 px-2 py-2.5">
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon"
                  className={RAIL_ICON}
                  aria-label="Search"
                  onClick={focusSearch}
                >
                  <SearchIcon />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="right">
                Search <Shortcut keys="Mod-Shift-f" />
              </TooltipContent>
            </Tooltip>

            {!showTrash && !showPinned && newNoteButton}
          </div>
        ) : (
          <div className="flex gap-1.5 px-3 py-2.5">
            <div ref={searchContainerRef} className="w-full">
              <InputGroup className="w-full">
                <Tooltip>
                  <TooltipTrigger asChild>
                    <InputGroupInput
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      onKeyDown={(e) => {
                        if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                          e.preventDefault()
                          void handleNewNote()
                        }
                      }}
                      placeholder="Search…"
                    />
                  </TooltipTrigger>
                  <TooltipContent>
                    Search <Shortcut keys="Mod-Shift-f" />
                  </TooltipContent>
                </Tooltip>
                <InputGroupAddon>
                  <SearchIcon />
                </InputGroupAddon>
                {searchQuery && (
                  <InputGroupAddon align="inline-end">
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Button
                          variant="ghost"
                          size="icon-xs"
                          onClick={() => setSearchQuery('')}
                          aria-label="Clear search"
                        >
                          <XIcon />
                        </Button>
                      </TooltipTrigger>
                      <TooltipContent>Clear search</TooltipContent>
                    </Tooltip>
                  </InputGroupAddon>
                )}
              </InputGroup>
            </div>

            {!showTrash && !showPinned && newNoteButton}
          </div>
        )}
      </SidebarHeader>

      {/* Scrolls in the rail too (shadcn clips it there), so tags past the fold stay reachable */}
      <SidebarContent className="group-data-[collapsible=icon]:overflow-x-hidden group-data-[collapsible=icon]:overflow-y-auto">
        {/* Nav items */}
        <SidebarGroup>
          <SidebarMenu>
            <SidebarMenuItem>
              <SidebarMenuButton
                isActive={allNotesActive}
                tooltip="All notes"
                aria-label="All notes"
                className={railButton}
                onClick={() => {
                  clearActiveTags()
                  setShowTrash(false)
                  setShowPinned(false)
                }}
              >
                <FileIcon />
                {!collapsed && <span>All notes</span>}
              </SidebarMenuButton>
              {!collapsed && allNotesCount > 0 && (
                <SidebarMenuBadge>{allNotesCount}</SidebarMenuBadge>
              )}
            </SidebarMenuItem>

            <SidebarMenuItem>
              <SidebarMenuButton
                isActive={showPinned}
                tooltip="Pinned"
                aria-label="Pinned"
                className={railButton}
                onClick={() => setShowPinned(true)}
              >
                <PinIcon />
                {!collapsed && <span>Pinned</span>}
              </SidebarMenuButton>
              {!collapsed && pinnedCount > 0 && <SidebarMenuBadge>{pinnedCount}</SidebarMenuBadge>}
            </SidebarMenuItem>

            <SidebarMenuItem>
              <SidebarMenuButton
                isActive={showTrash}
                tooltip="Trash"
                aria-label="Trash"
                className={railButton}
                onClick={() => setShowTrash(true)}
              >
                <Trash2Icon />
                {!collapsed && <span>Trash</span>}
              </SidebarMenuButton>
              {!collapsed && trashCount > 0 && <SidebarMenuBadge>{trashCount}</SidebarMenuBadge>}
            </SidebarMenuItem>
          </SidebarMenu>
        </SidebarGroup>

        <SidebarSeparator />

        {/* Tags */}
        <SidebarGroup>
          {!collapsed && (
            <>
              <SidebarGroupLabel>Tags</SidebarGroupLabel>
              <Tooltip>
                <TooltipTrigger asChild>
                  <SidebarGroupAction
                    aria-label="New tag"
                    onClick={() => {
                      setCreateModalKey((k) => k + 1)
                      setCreateModalOpen(true)
                    }}
                  >
                    <PlusIcon />
                  </SidebarGroupAction>
                </TooltipTrigger>
                <TooltipContent>New tag</TooltipContent>
              </Tooltip>
            </>
          )}
          <SidebarMenu>
            {tags.length === 0 ? (
              collapsed ? null : (
                <Empty className="gap-0 p-2 md:p-2">
                  <EmptyHeader className="gap-0">
                    <EmptyTitle className="text-muted-foreground text-xs font-normal">
                      No tags yet
                    </EmptyTitle>
                    <EmptyDescription className="text-xs">Click + to create one</EmptyDescription>
                  </EmptyHeader>
                </Empty>
              )
            ) : (
              tags.map((tag) => (
                <TagItem
                  key={tag.id}
                  tag={tag}
                  count={tagCounts[tag.id] ?? 0}
                  active={activeTags.includes(tag.id)}
                  collapsed={collapsed}
                  onClick={(e) => toggleActiveTag(tag.id, e.ctrlKey || e.metaKey)}
                  onToggle={() => toggleActiveTag(tag.id, true)}
                  onEdit={() => setEditingTag(tag)}
                  onDelete={() => setDeletingTag(tag)}
                />
              ))
            )}
          </SidebarMenu>
        </SidebarGroup>
      </SidebarContent>

      <SidebarFooter className={cn('border-sidebar-border border-t', collapsed && 'p-2')}>
        <VaultSwitcher />
      </SidebarFooter>

      <TagCreateModal
        key={createModalKey}
        open={createModalOpen}
        onClose={() => setCreateModalOpen(false)}
      />
      <TagCreateModal
        key={editingTag?.id ?? 'edit-none'}
        open={!!editingTag}
        editTag={editingTag}
        onClose={() => setEditingTag(null)}
      />
      <TagDeleteModal open={!!deletingTag} tag={deletingTag} onClose={() => setDeletingTag(null)} />
    </ShadcnSidebar>
  )
}
