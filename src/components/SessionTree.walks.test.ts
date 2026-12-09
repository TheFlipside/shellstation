/**
 * The two walks over the folders that the sidebar makes for the tree: which
 * folders it shows, and its rows in order for the arrow keys.
 *
 * The contract pinned here: a folder is shown if the folders above it lead
 * up to the top, and not if one of them is not there or they go round in a
 * loop; the rows are each folder followed by what it lists where it is open,
 * its folders before its sessions. Both hold for a chain of folders of any
 * depth, in whatever order the folders come: in PostgreSQL mode another user
 * can share a chain as deep as they like, and a walk that called itself for
 * each folder made a script engine give up, and the sidebar with it.
 */
import { describe, expect, it } from "vitest";
import type { Folder, Session } from "../stores/sessionStore";
import { flattenVisibleItems, indexTree, reachableFolderIds } from "./SessionTree";

function folder(id: string, parentId: string | null = null): Folder {
  return {
    id,
    name: id,
    parent_id: parentId,
    sort_order: 0,
    owner: "local",
    visibility: "personal",
  };
}

function session(id: string, folderId: string): Session {
  return {
    id,
    folder_id: folderId,
    name: id,
    hostname: `${id}.example`,
    port: 22,
    protocol: "ssh",
    username: "",
    auth_method: "profile",
    jump_host_id: null,
    tags: "[]",
    icon: "desktop",
    sort_order: 0,
    highlight_profile_id: null,
    credential_profile_id: null,
    login_sequence_id: null,
    legacy_algorithms: false,
    owner: "local",
    visibility: "personal",
  };
}

/** Folders one in the other, the top one first; its top in `parentId`. */
function chain(length: number, parentId: string | null = null): Folder[] {
  const links: Folder[] = [];
  for (let n = 0; n < length; n++) {
    links.push(folder(`c${String(n)}`, n === 0 ? parentId : links[n - 1].id));
  }
  return links;
}

/**
 * The walks as they were, calling themselves for each folder, to hold the
 * loops to on trees small enough for them.
 */
function reachableBefore(folders: readonly Folder[]): Set<string> {
  const folderMap = new Map(folders.map((f) => [f.id, f]));
  const reachable = new Set<string>();
  const memo = new Map<string, boolean>();
  const isReachable = (id: string): boolean => {
    const cached = memo.get(id);
    if (cached !== undefined) return cached;
    const folder = folderMap.get(id);
    if (!folder) {
      memo.set(id, false);
      return false;
    }
    if (folder.parent_id === null) {
      memo.set(id, true);
      return true;
    }
    if (!folderMap.has(folder.parent_id)) {
      memo.set(id, false);
      return false;
    }
    memo.set(id, false);
    const result = isReachable(folder.parent_id);
    memo.set(id, result);
    return result;
  };
  for (const f of folders) {
    if (isReachable(f.id)) reachable.add(f.id);
  }
  return reachable;
}

function flattenBefore(
  folders: Folder[],
  sessions: Session[],
  expanded: Set<string>,
  parentId: string | null = null,
): { id: string; type: "folder" | "session" }[] {
  const result: { id: string; type: "folder" | "session" }[] = [];
  for (const f of folders.filter((x) => x.parent_id === parentId)) {
    result.push({ id: f.id, type: "folder" });
    if (expanded.has(f.id)) result.push(...flattenBefore(folders, sessions, expanded, f.id));
  }
  for (const s of sessions.filter((x) => x.folder_id === parentId)) {
    result.push({ id: s.id, type: "session" });
  }
  return result;
}

/** A small random tree with loops, folders adrift and a missing parent, from a seed. */
function randomTree(seed: number): { folders: Folder[]; sessions: Session[]; open: Set<string> } {
  let state = seed;
  const next = (n: number): number => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state % n;
  };
  const count = 1 + next(12);
  const ids = Array.from({ length: count }, (_, i) => `r${String(i)}`);
  const parentOf = (): string | null => {
    const pick = next(count + 2);
    return pick === count ? null : pick === count + 1 ? "gone" : ids[pick];
  };
  const folders = ids.map((id) => folder(id, parentOf()));
  const sessions = Array.from({ length: next(10) }, (_, i) =>
    session(`s${String(i)}`, ids[next(count)]),
  );
  const open = new Set(ids.filter(() => next(2) === 0));
  return { folders, sessions, open };
}

/** Deep enough that a walk calling itself for each folder gives up. */
const DEEP = 100_000;

describe("reachableFolderIds", () => {
  it("shows a folder whose folders above lead to the top", () => {
    const top = folder("top");
    const mid = folder("mid", top.id);
    const low = folder("low", mid.id);
    expect(reachableFolderIds([low, mid, top])).toEqual(new Set(["top", "mid", "low"]));
  });

  it("does not show a folder whose parent is not there, nor what is below it", () => {
    const adrift = folder("adrift", "not-visible");
    const below = folder("below", adrift.id);
    const top = folder("top");
    expect(reachableFolderIds([below, adrift, top])).toEqual(new Set(["top"]));
  });

  it("does not show a loop of folders, nor what is below it", () => {
    const a = folder("a", "b");
    const b = folder("b", "a");
    const below = folder("below", a.id);
    const self = folder("self", "self");
    const top = folder("top");
    expect(reachableFolderIds([below, a, b, self, top])).toEqual(new Set(["top"]));
    // A loop is answered the same, whichever of its folders comes first.
    expect(reachableFolderIds([b, a, below])).toEqual(new Set());
  });

  it("goes through a chain of any depth, the deepest folder first or last", () => {
    const links = chain(DEEP);
    expect(reachableFolderIds(links).size).toBe(DEEP);
    expect(reachableFolderIds([...links].reverse()).size).toBe(DEEP);
    // Below a folder that is not there, none of it.
    const adrift = chain(DEEP, "not-visible");
    expect(reachableFolderIds([...adrift].reverse()).size).toBe(0);
  });
});

describe("the walks as loops", () => {
  it("give what the walks that called themselves gave, on many small trees", () => {
    for (let seed = 1; seed <= 2000; seed++) {
      const { folders, sessions, open } = randomTree(seed);
      expect(reachableFolderIds(folders), `seed ${String(seed)}`).toEqual(reachableBefore(folders));
      // A loop of open folders went on without end before; none is reached
      // from the top, where both begin.
      expect(
        flattenVisibleItems(indexTree(folders, sessions), open),
        `seed ${String(seed)}`,
      ).toEqual(flattenBefore(folders, sessions, open));
    }
  });
});

describe("flattenVisibleItems", () => {
  it("lists nothing below a folder that is not there or in a loop", () => {
    const top = folder("top");
    const adrift = folder("adrift", "gone");
    const a = folder("a", "b");
    const b = folder("b", "a");
    const index = indexTree(
      [top, adrift, a, b],
      [session("s-adrift", adrift.id), session("s-a", a.id)],
    );
    const rows = flattenVisibleItems(index, new Set(["top", "adrift", "a", "b"]));
    expect(rows.map((r) => r.id)).toEqual(["top"]);
  });

  it("lists a folder's content once, should two folders have one ID", () => {
    // The database keeps an ID to one row; this is what a walk without that
    // would not end on.
    const twin = folder("x");
    const below = folder("x", "x");
    const rows = flattenVisibleItems(indexTree([twin, below], []), new Set(["x"]));
    expect(rows.map((r) => r.id)).toEqual(["x", "x"]);
  });

  it("lists each folder and, where it is open, its folders and then its sessions", () => {
    const a = folder("a");
    const a1 = folder("a1", a.id);
    const a2 = folder("a2", a.id);
    const b = folder("b");
    const index = indexTree(
      [a, a1, a2, b],
      [session("s-a", a.id), session("s-a1", a1.id), session("s-b", b.id)],
    );
    expect(flattenVisibleItems(index, new Set([a.id, a1.id])).map((r) => r.id)).toEqual([
      "a",
      "a1",
      "s-a1",
      "a2",
      "s-a",
      "b",
    ]);
    expect(flattenVisibleItems(index, new Set()).map((r) => r.id)).toEqual(["a", "b"]);
  });

  it("goes through a chain of any depth, every folder open", () => {
    const links = chain(DEEP);
    const deepest = links[DEEP - 1];
    const index = indexTree(links, [session("s-deep", deepest.id)]);
    const rows = flattenVisibleItems(index, new Set(links.map((f) => f.id)));
    expect(rows).toHaveLength(DEEP + 1);
    expect(rows[DEEP]).toEqual({ id: "s-deep", type: "session" });
  });
});
