/**
 * Where an item of the session tree goes when it is dropped.
 *
 * A drag ends on a row of the tree or on the empty part below the rows.
 * `dropPointAt` says which, from where the pointer is, and `dropAt` says what
 * a drop there does, or `null` where it does nothing: into a folder, or
 * between two of its siblings. `stepDrop` is the same without a pointer: one
 * place up or down among its siblings. The rules are here and not in the sidebar so
 * that they can be tested without a layout.
 *
 * The backend decides in the end (`folder_move`, `session_move` and the two
 * reorder commands). What is refused here is what it would refuse, so that
 * the tree marks no place a drop cannot go to.
 */
import type { Folder, Session } from "./stores/sessionStore";
import type { TreeIndex } from "./components/SessionTree";
import { boxScale } from "./zoomBox";

export interface DragItem {
  type: "folder" | "session";
  id: string;
}

/** What the pointer is over: a row, and how far down it, or no row. */
export type DropPoint =
  | { at: "row"; type: "folder" | "session"; id: string; ratio: number }
  | { at: "empty" };

/** What the tree shows while a drop would do something. */
export type DropMark =
  /** The folder the item goes into. */
  | { kind: "into"; folderId: string }
  /** A line at the edge of the row the item goes before or after. */
  | { kind: "line"; rowId: string; edge: "top" | "bottom" }
  /** The end of the top level. */
  | { kind: "end" };

export interface Drop {
  mark: DropMark;
  item: DragItem;
  /**
   * The folder the item is in afterwards. `null` is the top level, where
   * only folders are.
   */
  parentId: string | null;
  /** Whether that is another folder than the one it is in. */
  moves: boolean;
  /**
   * The items of its kind there, with it among them, in their new order.
   * `null` leaves it where a move puts it, at the end. In PostgreSQL mode
   * other users' items can be among them: the backend numbers the user's own
   * by their place in the list, leaves the others' numbers as they are, and
   * keeps the list, by which the others are shown where it puts them.
   */
  order: string[] | null;
}

/** The tree as a drop is judged by. */
export interface DropTree {
  folders: ReadonlyMap<string, Folder>;
  sessions: ReadonlyMap<string, Session>;
  index: TreeIndex;
  /** The folders that are open. */
  expanded: ReadonlySet<string>;
  /** PostgreSQL mode, where a user moves only what is their own. */
  pgMode: boolean;
  /** The role the app connected as; `null` while it is not known. */
  pgUser: string | null;
}

export function dropTree(
  folders: readonly Folder[],
  sessions: readonly Session[],
  index: TreeIndex,
  expanded: ReadonlySet<string>,
  pgMode: boolean,
  pgUser: string | null,
): DropTree {
  return {
    folders: new Map(folders.map((f) => [f.id, f])),
    sessions: new Map(sessions.map((s) => [s.id, s])),
    index,
    expanded,
    pgMode,
    pgUser,
  };
}

/**
 * The upper and the lower part of a folder's row that put a dragged folder
 * before or after it. The part between puts it into the folder.
 */
const FOLDER_EDGE = 0.25;

/** While the role is not known, nothing is taken for the user's own. */
function owned(item: { owner: string }, tree: DropTree): boolean {
  return !tree.pgMode || item.owner === tree.pgUser;
}

/**
 * Whether something can be put into a folder: it is in the tree, up to the
 * top, and in PostgreSQL mode it and every folder above it are the user's
 * own, as the database asks (`shellstation_own_folder`). `dragged` is the
 * folder being dragged, which goes neither into itself nor below itself.
 * With `anyOwner`, only the first holds: the folder is in the tree.
 */
function takes(folderId: string, tree: DropTree, dragged?: string, anyOwner = false): boolean {
  const seen = new Set<string>();
  let current: string | null = folderId;
  while (current !== null) {
    // A ring of folders has no top.
    if (current === dragged || seen.has(current)) return false;
    seen.add(current);
    const folder = tree.folders.get(current);
    if (!folder || (!anyOwner && !owned(folder, tree))) return false;
    current = folder.parent_id;
  }
  return true;
}

/**
 * Whether an item can get a place among its siblings-to-be in `parentId`,
 * coming from `from`. The top level is everyone's. Another place in the
 * folder the item is in already is the user's to give, also where that
 * folder is another user's, as it can be for an item of the user's own from
 * before `shellstation_own_folder`: the backend numbers the user's own rows
 * there and keeps where the others are shown. Only nothing goes into it.
 */
function placeTakes(
  parentId: string | null,
  from: string | null,
  tree: DropTree,
  dragged?: string,
): boolean {
  if (parentId === null) return true;
  return takes(parentId, tree, dragged, parentId === from);
}

function ids(items: readonly { id: string }[] | undefined): string[] {
  return items ? items.map((item) => item.id) : [];
}

/** Whether an open folder lists anything under its row. */
function listsContent(folderId: string, tree: DropTree): boolean {
  if (!tree.expanded.has(folderId)) return false;
  return (
    (tree.index.folders.get(folderId)?.length ?? 0) > 0 ||
    (tree.index.sessions.get(folderId)?.length ?? 0) > 0
  );
}

/** A drop into a folder, at the end of what is in it. */
function into(
  item: DragItem,
  from: string | null,
  folderId: string,
  tree: DropTree,
  dragged?: string,
): Drop | null {
  // It is there already.
  if (from === folderId) return null;
  if (!takes(folderId, tree, dragged)) return null;
  return { mark: { kind: "into", folderId }, item, parentId: folderId, moves: true, order: null };
}

/**
 * A drop before or after `row`, a sibling-to-be of the item's own kind in
 * `parentId`. `siblings` are the items of that kind there, as listed. The
 * row can be another user's, where `parentId` is a place the user may put
 * things in (the callers see to that): where it is shown among the user's
 * own is the user's, kept by the backend with the order.
 */
function beside(
  item: DragItem,
  from: string | null,
  parentId: string | null,
  siblings: string[],
  row: string,
  after: boolean,
): Drop | null {
  const others = siblings.filter((id) => id !== item.id);
  const at = others.indexOf(row);
  if (at === -1) return null;
  const place = after ? at + 1 : at;
  const moves = from !== parentId;
  // Where it is already.
  if (!moves && siblings.indexOf(item.id) === place) return null;
  const order = [...others.slice(0, place), item.id, ...others.slice(place)];
  return {
    mark: { kind: "line", rowId: row, edge: after ? "bottom" : "top" },
    item,
    parentId,
    moves,
    order,
  };
}

function dropFolder(dragged: Folder, point: DropPoint, tree: DropTree): Drop | null {
  const item: DragItem = { type: "folder", id: dragged.id };
  const from = dragged.parent_id;

  if (point.at === "empty") {
    // Below the rows: the end of the top level, which is everyone's.
    const siblings = ids(tree.index.folders.get(null));
    if (from !== null) {
      return { mark: { kind: "end" }, item, parentId: null, moves: true, order: null };
    }
    if (siblings[siblings.length - 1] === dragged.id) return null;
    const order = [...siblings.filter((id) => id !== dragged.id), dragged.id];
    return { mark: { kind: "end" }, item, parentId: null, moves: false, order };
  }

  if (point.type === "session") {
    // A session's row is part of what its folder lists.
    const session = tree.sessions.get(point.id);
    return session ? into(item, from, session.folder_id, tree, dragged.id) : null;
  }

  const row = tree.folders.get(point.id);
  if (!row || row.id === dragged.id) return null;
  const before = point.ratio < FOLDER_EDGE;
  // Under the row of an open folder is what it lists, not what follows it.
  const after = point.ratio > 1 - FOLDER_EDGE && !listsContent(row.id, tree);
  if (!before && !after) return into(item, from, row.id, tree, dragged.id);

  const parentId = row.parent_id;
  if (!placeTakes(parentId, from, tree, dragged.id)) return null;
  return beside(item, from, parentId, ids(tree.index.folders.get(parentId)), row.id, after);
}

function dropSession(dragged: Session, point: DropPoint, tree: DropTree): Drop | null {
  const item: DragItem = { type: "session", id: dragged.id };
  const from = dragged.folder_id;
  // A session is in a folder: the top level takes none.
  if (point.at === "empty") return null;

  if (point.type === "folder") return into(item, from, point.id, tree);

  const row = tree.sessions.get(point.id);
  if (!row || row.id === dragged.id) return null;
  const folderId = row.folder_id;
  if (!placeTakes(folderId, from, tree)) return null;
  const siblings = ids(tree.index.sessions.get(folderId));
  return beside(item, from, folderId, siblings, row.id, point.ratio >= 0.5);
}

/**
 * Whether an item of the tree can be dragged: it is there, and in PostgreSQL
 * mode it is the user's own.
 */
export function canDrag(item: DragItem, tree: DropTree): boolean {
  const found = item.type === "folder" ? tree.folders.get(item.id) : tree.sessions.get(item.id);
  return found !== undefined && owned(found, tree);
}

/** What dropping `item` at `point` does, or `null` where it does nothing. */
export function dropAt(item: DragItem, point: DropPoint, tree: DropTree): Drop | null {
  if (!canDrag(item, tree)) return null;
  if (item.type === "folder") {
    const folder = tree.folders.get(item.id);
    return folder ? dropFolder(folder, point, tree) : null;
  }
  const session = tree.sessions.get(item.id);
  return session ? dropSession(session, point, tree) : null;
}

/**
 * What moving `item` one place up or down among its siblings does, or `null`
 * where it cannot go that way: the way to put an item in another place
 * without a pointer. It is a drop beside the next sibling of its kind in
 * that direction, whoever's it is, as the pointer would make it, under the
 * same rules, and so also in another user's folder that the item is in.
 * Folders and sessions are listed apart, so a session goes no higher than
 * the first session of its folder.
 */
export function stepDrop(item: DragItem, step: "up" | "down", tree: DropTree): Drop | null {
  if (!canDrag(item, tree)) return null;
  let parentId: string | null;
  let siblings: string[];
  if (item.type === "folder") {
    const folder = tree.folders.get(item.id);
    if (!folder) return null;
    parentId = folder.parent_id;
    if (!placeTakes(parentId, parentId, tree, item.id)) return null;
    siblings = ids(tree.index.folders.get(parentId));
  } else {
    const session = tree.sessions.get(item.id);
    if (!session) return null;
    parentId = session.folder_id;
    if (!placeTakes(parentId, parentId, tree)) return null;
    siblings = ids(tree.index.sessions.get(parentId));
  }
  const at = siblings.indexOf(item.id);
  if (at === -1) return null;
  const up = step === "up";
  const next = up ? at - 1 : at + 1;
  if (next < 0 || next >= siblings.length) return null;
  return beside(item, parentId, parentId, siblings, siblings[next], !up);
}

/** Whether two drops are the same, in what they show and in what they do. */
export function sameDrop(a: Drop | null, b: Drop | null): boolean {
  if (a === null || b === null) return a === b;
  if (a.item.id !== b.item.id || a.item.type !== b.item.type) return false;
  if (a.parentId !== b.parentId || a.moves !== b.moves) return false;
  if (a.mark.kind !== b.mark.kind) return false;
  if (a.mark.kind === "into" && b.mark.kind === "into" && a.mark.folderId !== b.mark.folderId) {
    return false;
  }
  if (
    a.mark.kind === "line" &&
    b.mark.kind === "line" &&
    (a.mark.rowId !== b.mark.rowId || a.mark.edge !== b.mark.edge)
  ) {
    return false;
  }
  const orderA = a.order;
  const orderB = b.order;
  if (orderA === null || orderB === null) return orderA === orderB;
  return orderA.length === orderB.length && orderA.every((id, i) => id === orderB[i]);
}

/**
 * How far down a row the pointer is, from 0 at its top to 1 at its bottom.
 * The sidebar is scaled with CSS `zoom`, which engines report differently
 * (`boxScale`).
 */
function ratioIn(row: HTMLElement, y: number, zoom: number): number {
  const rect = row.getBoundingClientRect();
  if (rect.height <= 0) return 0.5;
  const scale = boxScale(row, rect, zoom);
  const ratio = (y - rect.top * scale) / (rect.height * scale);
  return Math.min(1, Math.max(0, ratio));
}

/**
 * What of the tree is at a point of the window, or `null` where that is not
 * the tree. The row is the one a click there would hit, so nothing that lies
 * over the tree, such as a dialog, lets a drop through. `zoom` is the
 * sidebar's.
 */
export function dropPointAt(
  x: number,
  y: number,
  tree: HTMLElement,
  zoom: number,
): DropPoint | null {
  const under = document.elementFromPoint(x, y);
  const row = under?.closest<HTMLElement>("[data-item-id]");
  // No row of the tree: only the tree's own box counts as its empty part.
  if (!row || !tree.contains(row)) return under === tree ? { at: "empty" } : null;
  const { itemId, itemType } = row.dataset;
  if (itemId === undefined || (itemType !== "folder" && itemType !== "session")) return null;
  return { at: "row", type: itemType, id: itemId, ratio: ratioIn(row, y, zoom) };
}
