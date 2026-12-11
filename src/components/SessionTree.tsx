import React, { createContext, memo, useContext, useMemo } from "react";
import { useDraggable } from "@dnd-kit/core";
import { createStore, useStore, type StoreApi } from "zustand";
import { hostAsWritten, listedName, nameAndHostAsWritten } from "../displayText";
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

/** A row of the tree: an item, and how many folders it is below the first rows. */
export type TreeRow = { depth: number } & (
  | { type: "folder"; item: Folder }
  | { type: "session"; item: Session }
);

/**
 * The rows that list what is in `parentId`, in the order they are shown:
 * each folder followed by what it lists where it is open, and then the
 * sessions. A folder of `listedApart` lists nothing here, open or not (see
 * `TreeResult`).
 *
 * Gone through without a function that calls itself, since folders can be
 * nested to any depth, and in PostgreSQL mode another user can share a
 * chain of their own as deep as they like. For the same reason the rows are
 * put on the page one after the other and not each folder's inside its own:
 * React calls itself for every level of what is nested.
 */
export function treeRows(
  parentId: string | null,
  index: TreeIndex,
  expandedFolderIds: ReadonlySet<string>,
  listedApart?: ReadonlySet<string>,
): TreeRow[] {
  const result: TreeRow[] = [];
  // The rows still to come, the next one last.
  const pending: TreeRow[] = [];
  const pushContent = (id: string | null, depth: number): void => {
    const sessions = id === null ? NO_SESSIONS : (index.sessions.get(id) ?? NO_SESSIONS);
    for (let i = sessions.length - 1; i >= 0; i--) {
      pending.push({ type: "session", item: sessions[i], depth });
    }
    const folders = index.folders.get(id) ?? NO_FOLDERS;
    for (let i = folders.length - 1; i >= 0; i--) {
      pending.push({ type: "folder", item: folders[i], depth });
    }
  };
  pushContent(parentId, 0);
  // The folders whose content is listed already. Each ID is one row of the
  // database's, so none comes twice; were it to, its content would come
  // again below itself without end.
  const opened = new Set<string>();
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    result.push(next);
    const { id } = next.item;
    if (
      next.type === "folder" &&
      expandedFolderIds.has(id) &&
      listedApart?.has(id) !== true &&
      !opened.has(id)
    ) {
      opened.add(id);
      pushContent(id, next.depth + 1);
    }
  }
  return result;
}

/** Item entry in the flattened visible tree, used for keyboard navigation. */
export interface FlatTreeItem {
  id: string;
  type: "folder" | "session";
}

/** The rows of the tree in the order they are shown, for the arrow keys. */
export function flattenVisibleItems(
  index: TreeIndex,
  expandedFolderIds: ReadonlySet<string>,
): FlatTreeItem[] {
  return treeRows(null, index, expandedFolderIds).map(({ type, item }) => ({ id: item.id, type }));
}

/**
 * The folders the tree shows: those whose folders above lead up to the top.
 * A folder whose parent is not among `folders`, as one in another user's
 * personal folder in PostgreSQL mode, is not shown, and so neither is
 * anything below it; nor is a loop of folders, which can be there from
 * before the database refused one.
 *
 * Each folder is looked at once, by a walk up that stops at a folder whose
 * answer is known and then gives the same answer to every folder on the
 * way, and not by a function that calls itself for each folder above: a
 * script engine gives up on one that calls itself too often, and a chain of
 * folders can be as deep as another user makes it.
 */
export function reachableFolderIds(folders: readonly Folder[]): Set<string> {
  const byId = new Map(folders.map((f) => [f.id, f]));
  const known = new Map<string, boolean>();
  const path: string[] = [];
  const onPath = new Set<string>();
  for (const start of folders) {
    let id: string | null = start.id;
    let answer = false;
    for (;;) {
      if (id === null) {
        answer = true;
        break;
      }
      const knownAnswer = known.get(id);
      if (knownAnswer !== undefined) {
        answer = knownAnswer;
        break;
      }
      const folder = byId.get(id);
      // A folder that is not there, or one this walk has been through.
      if (folder === undefined || onPath.has(id)) break;
      path.push(id);
      onPath.add(id);
      id = folder.parent_id;
    }
    for (const passed of path) known.set(passed, answer);
    path.length = 0;
    onPath.clear();
  }
  const reachable = new Set<string>();
  for (const [id, shown] of known) if (shown) reachable.add(id);
  return reachable;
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
 * The `id` of an item's row: in the search results, the one in the content of
 * the folder `of` that was found, or the item's row of its own where `of` is
 * `null`. In the tree, where no row is in such content, every row is the
 * second kind. The tree names the selected row by it
 * (`aria-activedescendant`), as the focus stays on the tree. With the type, as
 * in PostgreSQL mode a folder and a session can have one ID.
 */
export function treeRowId(type: "folder" | "session", id: string, of: string | null): string {
  return `tree-row-${type}-${id}${of === null ? "" : `-in-${of}`}`;
}

/**
 * The `id` of the text that tells a screen reader of a folder listed by its
 * name in the content of another one that a search found, that its own
 * content is elsewhere. It is on the page once, in `SearchResults`.
 */
export const LISTED_APART_ID = "tree-listed-apart";

/** Scrolls an item's row into view, the one `treeRowId` names. */
export function scrollRowIntoView(type: "folder" | "session", id: string, of: string | null): void {
  document.getElementById(treeRowId(type, id, of))?.scrollIntoView({ block: "nearest" });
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

/**
 * Which rows are dimmed: the one being dragged (`dragged`, its DnD ID) and,
 * for a folder, what it lists, which is the rows after it that are deeper.
 */
function dimmedRows(rows: readonly TreeRow[], dragged: string | null): ReadonlySet<TreeRow> {
  const dimmed = new Set<TreeRow>();
  if (dragged === null) return dimmed;
  let at = rows.findIndex((row) => rowKey(row) === dragged);
  if (at < 0) return dimmed;
  const { depth } = rows[at];
  do {
    dimmed.add(rows[at]);
    at += 1;
  } while (at < rows.length && rows[at].depth > depth);
  return dimmed;
}

/** What tells a row from the others of its tree: the DnD ID of its item. */
function rowKey({ type, item }: TreeRow): string {
  return type === "folder" ? folderDndId(item.id) : sessionDndId(item.id);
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

/** What a row of the tree reads of the drag. Whether it is dimmed the tree tells it. */
function useRowDrag(
  type: DragItem["type"],
  id: string,
  result: TreeResult | undefined,
): { draggable: boolean; marked: string } {
  const drag = useContext(TreeDragContext);
  const inTree = result === undefined;
  const draggable = useStore(drag, (d) => inTree && d.canDrag({ type, id }));
  const marked = useStore(drag, (d) => (inTree ? markClasses(d.mark, id) : ""));
  return { draggable, marked };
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
  dimmed,
  onContextMenu,
  result,
}: {
  folder: Folder;
  depth: number;
  dimmed: boolean;
  onContextMenu: SessionTreeProps["onContextMenu"];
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

  // In PostgreSQL mode it can be one another user wrote.
  const name = listedName(folder.name);

  const { draggable, marked } = useRowDrag("folder", folder.id, result);
  // What the folder lists goes with its row, dimmed as well (`dimmedRows`).
  // The library's attributes for a draggable are left out: they call the row
  // a button to be picked up with the space bar, and it is a tree item that
  // is picked up with the pointer.
  const { listeners, setNodeRef } = useDraggable({
    id: dndIdIn(result?.of, folderDndId(folder.id)),
    data: { type: "folder" as const, id: folder.id, parentId: folder.parent_id },
    disabled: !draggable,
  });

  return (
    <div
      ref={setNodeRef}
      {...listeners}
      id={treeRowId("folder", folder.id, resultOf)}
      className={`tree-item tree-folder${isSelected ? " tree-item-selected" : ""}${marked}`}
      style={{ opacity: dimmed ? 0.4 : undefined, "--tree-depth": depth } as React.CSSProperties}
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
        scrollRowIntoView("folder", folder.id, null);
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        selectItem(folder.id, "folder", resultOf);
        onContextMenu(e, folder.id, "folder");
      }}
      role="treeitem"
      aria-level={depth + 1}
      aria-selected={isSelected}
      aria-expanded={listedApart ? undefined : isExpanded ? "true" : "false"}
      aria-describedby={listedApart ? LISTED_APART_ID : undefined}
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
          aria-hidden="true"
        >
          {isExpanded ? "\u25BE" : "\u25B8"}
        </span>
      )}
      <span className={`tree-icon${folder.visibility === "shared" ? " tree-icon-shared" : ""}`}>
        {folder.visibility === "shared" ? <SharedFolderIcon /> : <FolderIcon />}
      </span>
      <span className="tree-label" title={name}>
        {name}
      </span>
    </div>
  );
});

const DraggableSession = memo(function DraggableSession({
  session,
  depth,
  dimmed,
  onContextMenu,
  onSessionDoubleClick,
  result,
}: {
  session: Session;
  depth: number;
  dimmed: boolean;
  onContextMenu: SessionTreeProps["onContextMenu"];
  onSessionDoubleClick: SessionTreeProps["onSessionDoubleClick"];
  result: SessionTreeProps["result"];
}): React.JSX.Element {
  const isSelected = useSessionStore((s) => isSelectedRow(s, "session", session.id, result));
  const selectItem = useSessionStore((s) => s.selectItem);
  const resultOf = result?.of ?? null;

  const { draggable, marked } = useRowDrag("session", session.id, result);
  const { listeners, setNodeRef } = useDraggable({
    id: dndIdIn(result?.of, sessionDndId(session.id)),
    data: { type: "session" as const, id: session.id, folderId: session.folder_id },
    disabled: !draggable,
  });

  return (
    <div
      ref={setNodeRef}
      {...listeners}
      id={treeRowId("session", session.id, resultOf)}
      style={{ opacity: dimmed ? 0.4 : undefined, "--tree-depth": depth } as React.CSSProperties}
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
      aria-level={depth + 1}
      aria-selected={isSelected}
      tabIndex={-1}
    >
      <span className="tree-icon">
        <SessionIconComponent iconKey={session.icon} />
      </span>
      <span
        className={`tree-label${session.visibility === "shared" ? " tree-label-shared" : ""}`}
        title={nameAndHostAsWritten(session.name, session.hostname)}
      >
        {listedName(session.name)}
      </span>
      <span className="tree-meta">{hostAsWritten(session.hostname)}</span>
    </div>
  );
});

/**
 * The rows that list what is in `parentId` (`treeRows`), one after the other:
 * how deep a row is shows in its indent and is said by its `aria-level`.
 *
 * Kept from rendering again while its props are the same, as when only the
 * sidebar around it changes. It goes through the rows when a folder opens or
 * closes and when a drag begins or ends, and each row is rendered again only
 * if something of its own has changed.
 */
export const SessionTree = memo(function SessionTree({
  parentId,
  depth,
  index,
  onContextMenu,
  onSessionDoubleClick,
  result,
}: SessionTreeProps): React.JSX.Element {
  const expandedFolderIds = useSessionStore((s) => s.expandedFolderIds);
  const found = result?.found;
  const rows = useMemo(
    () => treeRows(parentId, index, expandedFolderIds, found),
    [parentId, index, expandedFolderIds, found],
  );
  // Nothing in what a search lists is dragged.
  const inTree = result === undefined;
  const dragged = useStore(useContext(TreeDragContext), ({ dragged: item }) => {
    if (!inTree || item === null) return null;
    return item.type === "folder" ? folderDndId(item.id) : sessionDndId(item.id);
  });
  const dimmed = useMemo(() => dimmedRows(rows, dragged), [rows, dragged]);

  return (
    <>
      {rows.map((row) =>
        row.type === "folder" ? (
          <DraggableFolder
            key={rowKey(row)}
            folder={row.item}
            depth={depth + row.depth}
            dimmed={dimmed.has(row)}
            onContextMenu={onContextMenu}
            result={result}
          />
        ) : (
          <DraggableSession
            key={rowKey(row)}
            session={row.item}
            depth={depth + row.depth}
            dimmed={dimmed.has(row)}
            onContextMenu={onContextMenu}
            onSessionDoubleClick={onSessionDoubleClick}
            result={result}
          />
        ),
      )}
    </>
  );
});
