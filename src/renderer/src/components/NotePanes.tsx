import { type ReactNode, useState } from 'react'
import { usePanelRef } from 'react-resizable-panels'
import { toast } from 'sonner'

import { NoteEditor } from '@/components/note-editor'
import { NoteList } from '@/components/note-list'
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from '@/components/ui/resizable'
import { usePrefsStore } from '@/store/prefs.store'
import { NOTE_LIST_WIDTH } from '@shared/types'

/** The note list and the editor, with a divider that sets how wide the list is. */
export function NotePanes(): ReactNode {
  // Read once: the panel owns its width after this, and a new default would register it again.
  const [savedWidth] = useState(() => usePrefsStore.getState().noteListWidth)
  const listRef = usePanelRef()
  const editorRef = usePanelRef()

  const persist = async (width: number): Promise<void> => {
    const previous = usePrefsStore.getState().noteListWidth
    if (await usePrefsStore.getState().setPref('noteListWidth', width)) return

    listRef.current?.resize(previous)
    toast.error("Couldn't save the note list width")
  }

  // The library reports percentages of the two panes' combined width.
  const saveWidth = (listPercent: number): void => {
    const list = listRef.current?.getSize().inPixels
    const editor = editorRef.current?.getSize().inPixels
    if (list === undefined || editor === undefined) return

    void persist(Math.round((listPercent / 100) * (list + editor)))
  }

  // The library's double-click returns to the default size, which here is the saved width.
  const resetWidth = (): void => {
    listRef.current?.resize(NOTE_LIST_WIDTH.default)
    void persist(NOTE_LIST_WIDTH.default)
  }

  return (
    <ResizablePanelGroup
      // Fires once a move ends, and also when the panes are laid out or the window resizes.
      onLayoutChanged={(layout, { isUserInteraction }) => {
        if (isUserInteraction) saveWidth(layout['note-list'])
      }}
    >
      <ResizablePanel
        id="note-list"
        panelRef={listRef}
        className="flex"
        defaultSize={savedWidth}
        minSize={NOTE_LIST_WIDTH.min}
        maxSize={NOTE_LIST_WIDTH.max}
        groupResizeBehavior="preserve-pixel-size"
      >
        <NoteList />
      </ResizablePanel>
      <ResizableHandle
        aria-label="Resize note list"
        // as wide as the grab area, so a double-click lands wherever a drag would start
        className="after:w-2.5"
        disableDoubleClick
        onDoubleClick={resetWidth}
      />
      <ResizablePanel id="note-editor" panelRef={editorRef} className="flex">
        <NoteEditor />
      </ResizablePanel>
    </ResizablePanelGroup>
  )
}
