import React, { createContext, memo, useContext } from "react";
import { useDraggable } from "@dnd-kit/core";
import { createStore, useStore, type StoreApi } from "zustand";
import type { Folder, Session } from "../stores/sessionStore";
import { useSessionStore } from "../stores/sessionStore";
import type { DragItem, DropMark } from "../treeDrop";
import { FolderIcon, SharedFolderIcon, SessionIconComponent } from "./SessionIcons";

/**
 * The folders and sessions of the tree by the folder they are in, each list
 * in the order the tree shows it. Made once for all of them: a tree that
 * went through every folder and session for each folder it lists took as
 * long as the two multiplied, and a search can list many folders at once.
 */
export interface TreeIndex {
  /** The folders in a folder; under `null`, those at the top. */
  folders: ReadonlyMap<string | null, readonly Folder[]>;
  /** The sessions in a folder. */
  sessions: ReadonlyMap<string, readonly Session[]>;
}

export function indexTree(folders: readonly Folder[], sessions: readonly Session[]): TreeIndex {
  const foldersIn = new Map<string | null, Folder[]>();
  for (const folder of folders) {
    const siblings = foldersIn.get(folder.parent_id);
    if (siblings) siblings.push(folder);
    else foldersIn.set(folder.parent_id, [folder]);
  }
  const sessionsIn = new Map<string, Session[]>();
  for (const session of sessions) {
    const siblings = sessionsIn.get(session.folder_id);
    if (siblings) siblings.push(session);
    else sessionsIn.set(session.folder_id, [session]);
  }
  return { folders: foldersIn, sessions: sessionsIn };
}

const NO_FOLDERS: readonly Folder[] = [];
const NO_SESSIONS: readonly Session[] = [];

/**
 * What a tree is told that lists the content of a folder a search found.
 *
 * An item can be on the page more than once there: a session under its
 * folder and as a result of its own, and a folder that was found under
 * another that was. The items of such a tree are therefore not dragged, and
 * their drag-and-drop IDs get the ID of the folder that was found in front
 * (`of`), so that no two are alike.
 *
 * A folder in it that was found as well (`found`) is listed by its name and
 * is not opened there: it lists its content as a result of its own. Were it
 * opened in both places, a chain of folders that are all found, each open in
 * the tree, would be listed once for every folder of it, the chain's length
 * squared.
 */
export interface TreeResult {
  of: string;
  found: ReadonlySet<string>;
}

interface SessionTreeProps {
  parentId: string | null;
  depth: number;
  index: TreeIndex;
  onContextMenu: (e: React.MouseEvent, id: string, type: "folder" | "session") => void;
  onSessionDoubleClick: (id: string) => void;
  /** Set for a tree that lists what is in a folder a search found. */
  result?: TreeResult;
}

/** Item entry in the flattened visible tree, used for keyboard navigation. */
export interface FlatTreeItem {
  id: string;
  type: "folder" | "session";
}

/**
 * Walk the tree in render order and return visible items as a flat list.
 * Only recurses into expanded folders. Used by the sidebar keyboard
 * navigation handler to map arrow-key presses to the correct next item.
 */
export function flattenVisibleItems(
  folders: Folder[],
  sessions: Session[],
  expandedFolderIds: Set<string>,
  parentId: string | null = null,
): FlatTreeItem[] {
  const result: FlatTreeItem[] = [];
  const childFolders = folders.filter((f) => f.parent_id === parentId);
  const childSessions = sessions.filter((s) => s.folder_id === parentId);

  for (const folder of childFolders) {
    result.push({ id: folder.id, type: "folder" });
    if (expandedFolderIds.has(folder.id)) {
      result.push(...flattenVisibleItems(folders, sessions, expandedFolderIds, folder.id));
    }
  }
  for (const session of childSessions) {
    result.push({ id: session.id, type: "session" });
  }
  return result;
}

/** Prefix helpers to create globally-unique DnD IDs. */
export function folderDndId(id: string): string {
  return `folder-${id}`;
}
export function sessionDndId(id: string): string {
  return `session-${id}`;
}
export function parseDndId(dndId: string): { type: "folder" | "session"; id: string } | null {
  if (dndId.startsWith("folder-")) return { type: "folder", id: dndId.slice(7) };
  if (dndId.startsWith("session-")) return { type: "session", id: dndId.slice(8) };
  return null;
}

/**
 * The selector of an item's row: in the search results, the one in the
 * content of the folder `of` that was found, or the item's row of its own
 * where `of` is `null`. In the tree, where no row is in such content, every
 * row of the item is the second kind.
 */
export function rowSelector(id: string, of: string | null): string {
  const item = `[data-item-id="${CSS.escape(id)}"]`;
  return of === null
    ? `${item}:not([data-result-of])`
    : `${item}[data-result-of="${CSS.escape(of)}"]`;
}

/** Scrolls an item's row into view, the one `rowSelector` says. */
export function scrollRowIntoView(id: string, of: string | null): void {
  document.querySelector<HTMLElement>(rowSelector(id, of))?.scrollIntoView({ block: "nearest" });
}

/**
 * Whether a row is the selected one. In the search results an item can be
 * listed twice, and only the row the selection was made at is selected.
 */
function isSelectedRow(
  state: {
    selectedItemId: string | null;
    selectedItemType: "folder" | "session" | null;
    selectedIn: string | null;
  },
  type: "folder" | "session",
  id: string,
  result: TreeResult | undefined,
): boolean {
  return (
    state.selectedItemId === id &&
    state.selectedItemType === type &&
    (result === undefined || state.selectedIn === result.of)
  );
}

/**
 * The drag-and-drop ID of an item in the content of a folder a search found
 * (`resultOf`, that folder's ID), or the item's own in the tree. `parseDndId` reads only the
 * second kind: an item of the first is not dragged.
 */
export function dndIdIn(resultOf: string | undefined, dndId: string): string {
  return resultOf === undefined ? dndId : `result-${resultOf}:${dndId}`;
}

/**
 * What the sidebar tells the rows of its tree about dragging: which of them
 * can be picked up, which one is being dragged, and where a drop would go
 * just now (`mark`). A tree without a sidebar around it lets every row be
 * picked up, and dims and marks none.
 *
 * The dragged row is the sidebar's to say, not the library's: the sidebar
 * ends a drag when a dialog opens or a release was missed, and has the
 * library end its own after that.
 */
export interface TreeDrag {
  canDrag: (item: DragItem) => boolean;
  dragged: DragItem | null;
  mark: DropMark | null;
}

const ANY_ROW: TreeDrag = { canDrag: () => true, dragged: null, mark: null };

/** Whether a row is the one being dragged. */
function isDragged(drag: TreeDrag, type: DragItem["type"], id: string): boolean {
  return drag.dragged?.type === type && drag.dragged.id === id;
}

/**
 * The sidebar's `TreeDrag`, in a store of its own, from which each row reads
 * what it shows of it. A row is rendered again only when that changes: as a
 * value of the context, every change of the mark, at each row the pointer
 * passes, rendered every row of the tree again.
 */
export type TreeDragStore = StoreApi<TreeDrag>;

/**
 * What a sidebar's store holds until the sidebar has said what can be
 * dragged: nothing, so that no row is ever taken for one that can be.
 */
export const NO_ROW: TreeDrag = { canDrag: () => false, dragged: null, mark: null };

export function createTreeDragStore(initial: TreeDrag = ANY_ROW): TreeDragStore {
  return createStore<TreeDrag>(() => initial);
}

/**
 * Outside a sidebar every row can be picked up and none is marked. That
 * store is shared by every such tree and is never changed.
 */
export const TreeDragContext = createContext<TreeDragStore>(createTreeDragStore());

/** What a row of the tree shows of the drag. */
function useRowDrag(
  type: DragItem["type"],
  id: string,
  result: TreeResult | undefined,
): { draggable: boolean; marked: string; isDragging: boolean } {
  const drag = useContext(TreeDragContext);
  const inTree = result === undefined;
  const draggable = useStore(drag, (d) => inTree && d.canDrag({ type, id }));
  const marked = useStore(drag, (d) => (inTree ? markClasses(d.mark, id) : ""));
  const isDragging = useStore(drag, (d) => inTree && isDragged(d, type, id));
  return { draggable, marked, isDragging };
}

/** The classes that show a drop's mark on a row. */
function markClasses(mark: DropMark | null, id: string): string {
  if (mark === null) return "";
  if (mark.kind === "into") return mark.folderId === id ? " tree-item-drop-into" : "";
  if (mark.kind === "line" && mark.rowId === id) {
    return mark.edge === "top" ? " tree-item-drop-before" : " tree-item-drop-after";
  }
  return "";
}

const DraggableFolder = memo(function DraggableFolder({
  folder,
  depth,
  index,
  onContextMenu,
  onSessionDoubleClick,
  result,
}: {
  folder: Folder;
  depth: number;
  index: TreeIndex;
  onContextMenu: SessionTreeProps["onContextMenu"];
  onSessionDoubleClick: SessionTreeProps["onSessionDoubleClick"];
  result: SessionTreeProps["result"];
}): React.JSX.Element {
  // Each row reads what concerns it alone, so that a change of the
  // selection or of another folder renders only the rows it changes.
  const open = useSessionStore((s) => s.expandedFolderIds.has(folder.id));
  const isSelected = useSessionStore((s) => isSelectedRow(s, "folder", folder.id, result));
  const toggleFolder = useSessionStore((s) => s.toggleFolder);
  const selectItem = useSessionStore((s) => s.selectItem);
  // A folder that was found itself has its content as a result of its own.
  const listedApart = result?.found.has(folder.id) === true;
  const isExpanded = !listedApart && open;
  // Where in the search results this row is, for its selection.
  const resultOf = result?.of ?? null;

  const { draggable, marked, isDragging } = useRowDrag("folder", folder.id, result);
  // The row is what is picked up; what the folder lists goes with it, dimmed.
  // The library's attributes for a draggable are left out: they call the row
  // a button to be picked up with the space bar, and it is a tree item that
  // is picked up with the pointer.
  const { listeners, setNodeRef } = useDraggable({
    id: dndIdIn(result?.of, folderDndId(folder.id)),
    data: { type: "folder" as const, id: folder.id, parentId: folder.parent_id },
    disabled: !draggable,
  });

  return (
    <div style={{ opacity: isDragging ? 0.4 : undefined }}>
      <div
        ref={setNodeRef}
        {...listeners}
        className={`tree-item tree-folder${isSelected ? " tree-item-selected" : ""}${marked}`}
        style={{ "--tree-depth": depth } as React.CSSProperties}
        data-item-id={folder.id}
        data-item-type="folder"
        data-result-of={result?.of}
        onClick={() => {
          selectItem(folder.id, "folder", resultOf);
        }}
        onMouseDown={(e) => {
          if (e.detail > 1) e.preventDefault();
        }}
        onDoubleClick={() => {
          if (!listedApart) {
            toggleFolder(folder.id);
            return;
          }
          // Its content is under its row of its own, which this goes to.
          selectItem(folder.id, "folder", null);
          scrollRowIntoView(folder.id, null);
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          selectItem(folder.id, "folder", resultOf);
          onContextMenu(e, folder.id, "folder");
        }}
        role="treeitem"
        aria-expanded={listedApart ? undefined : isExpanded ? "true" : "false"}
        tabIndex={-1}
      >
        {listedApart ? (
          <span className="tree-chevron" aria-hidden="true" />
        ) : (
          <span
            className="tree-chevron"
            onClick={(e) => {
              e.stopPropagation();
              toggleFolder(folder.id);
            }}
            onMouseDown={(e) => {
              e.stopPropagation();
            }}
            onPointerDown={(e) => {
              e.stopPropagation();
            }}
            role="button"
            aria-label={isExpanded ? "Collapse" : "Expand"}
          >
            {isExpanded ? "\u25BE" : "\u25B8"}
          </span>
        )}
        <span className={`tree-icon${folder.visibility === "shared" ? " tree-icon-shared" : ""}`}>
          {folder.visibility === "shared" ? <SharedFolderIcon /> : <FolderIcon />}
        </span>
        <span className="tree-label" title={folder.name}>
          {folder.name}
        </span>
      </div>
      {isExpanded && (
        <SessionTree
          parentId={folder.id}
          depth={depth + 1}
          index={index}
          onContextMenu={onContextMenu}
          onSessionDoubleClick={onSessionDoubleClick}
          result={result}
        />
      )}
    </div>
  );
});

const DraggableSession = memo(function DraggableSession({
  session,
  depth,
  onContextMenu,
  onSessionDoubleClick,
  result,
}: {
  session: Session;
  depth: number;
  onContextMenu: SessionTreeProps["onContextMenu"];
  onSessionDoubleClick: SessionTreeProps["onSessionDoubleClick"];
  result: SessionTreeProps["result"];
}): React.JSX.Element {
  const isSelected = useSessionStore((s) => isSelectedRow(s, "session", session.id, result));
  const selectItem = useSessionStore((s) => s.selectItem);
  const resultOf = result?.of ?? null;

  const { draggable, marked, isDragging } = useRowDrag("session", session.id, result);
  const { listeners, setNodeRef } = useDraggable({
    id: dndIdIn(result?.of, sessionDndId(session.id)),
    data: { type: "session" as const, id: session.id, folderId: session.folder_id },
    disabled: !draggable,
  });

  return (
    <div
      ref={setNodeRef}
      {...listeners}
      style={
        { opacity: isDragging ? 0.4 : undefined, "--tree-depth": depth } as React.CSSProperties
      }
      className={`tree-item tree-session${isSelected ? " tree-item-selected" : ""}${marked}`}
      data-item-id={session.id}
      data-item-type="session"
      data-result-of={result?.of}
      onClick={() => {
        selectItem(session.id, "session", resultOf);
      }}
      onMouseDown={(e) => {
        if (e.detail > 1) e.preventDefault();
      }}
      onDoubleClick={() => {
        onSessionDoubleClick(session.id);
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        selectItem(session.id, "session", resultOf);
        onContextMenu(e, session.id, "session");
      }}
      role="treeitem"
      tabIndex={-1}
    >
      <span className="tree-icon">
        <SessionIconComponent iconKey={session.icon} />
      </span>
      <span
        className={`tree-label${session.visibility === "shared" ? " tree-label-shared" : ""}`}
        title={`${session.name} (${session.hostname})`}
      >
        {session.name}
      </span>
      <span className="tree-meta">{session.hostname}</span>
    </div>
  );
});

/**
 * The folders and sessions in `parentId`. Kept from rendering again while its
 * props are the same, as when only the sidebar around it changes.
 */
export const SessionTree = memo(function SessionTree({
  parentId,
  depth,
  index,
  onContextMenu,
  onSessionDoubleClick,
  result,
}: SessionTreeProps): React.JSX.Element {
  const childFolders = index.folders.get(parentId) ?? NO_FOLDERS;
  const childSessions =
    parentId === null ? NO_SESSIONS : (index.sessions.get(parentId) ?? NO_SESSIONS);

  return (
    <div role="group">
      {childFolders.map((folder) => (
        <DraggableFolder
          key={folder.id}
          folder={folder}
          depth={depth}
          index={index}
          onContextMenu={onContextMenu}
          onSessionDoubleClick={onSessionDoubleClick}
          result={result}
        />
      ))}
      {childSessions.map((session) => (
        <DraggableSession
          key={session.id}
          session={session}
          depth={depth}
          onContextMenu={onContextMenu}
          onSessionDoubleClick={onSessionDoubleClick}
          result={result}
        />
      ))}
    </div>
  );
});
