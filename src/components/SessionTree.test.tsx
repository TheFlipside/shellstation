/**
 * How often the rows of the session tree are rendered.
 *
 * The contract pinned here: a change of where a drop would go renders the
 * rows the mark leaves and comes to and no others, and so does a change of
 * the selection; a row is rendered again when its own folder opens, and the
 * rows of a tree whose props are the same are not rendered with the sidebar
 * around them. Each row is counted by its call of `useDraggable`, which it
 * makes once for each render.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render } from "@testing-library/react";
import { DndContext } from "@dnd-kit/core";
import * as dndKit from "@dnd-kit/core";
import { useSessionStore, type Folder, type Session } from "../stores/sessionStore";
import type { DropMark } from "../treeDrop";
import {
  SessionTree,
  TreeDragContext,
  createTreeDragStore,
  indexTree,
  type TreeDragStore,
} from "./SessionTree";

/** The rows rendered since the count was last cleared, by their DnD IDs. */
const rendered: string[] = [];

vi.mock("@dnd-kit/core", async (importOriginal) => {
  const actual = await importOriginal<typeof dndKit>();
  return {
    ...actual,
    useDraggable: (args: Parameters<typeof actual.useDraggable>[0]) => {
      rendered.push(String(args.id));
      return actual.useDraggable(args);
    },
  };
});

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

// A, B and C, each with ten sessions, and A/Sub inside A.
const folders = [folder("A"), folder("Sub", "A"), folder("B"), folder("C")];
const sessions = ["A", "B", "C"].flatMap((f) =>
  Array.from({ length: 10 }, (_, i) => session(`${f}-${String(i)}`, f)),
);
const index = indexTree(folders, sessions);
const noop = (): void => undefined;

function Tree({ drag, label }: { drag: TreeDragStore; label: string }): React.JSX.Element {
  return (
    <DndContext>
      <span>{label}</span>
      <TreeDragContext.Provider value={drag}>
        <SessionTree
          parentId={null}
          depth={0}
          index={index}
          onContextMenu={noop}
          onSessionDoubleClick={noop}
        />
      </TreeDragContext.Provider>
    </DndContext>
  );
}

function setMark(drag: TreeDragStore, mark: DropMark | null): void {
  act(() => {
    drag.setState({ mark });
  });
}

/** The rows rendered since the last call, sorted. */
function takeRendered(): string[] {
  const taken = [...new Set(rendered)].sort();
  rendered.length = 0;
  return taken;
}

let drag: TreeDragStore;
let rerender: (ui: React.JSX.Element) => void;

beforeEach(() => {
  drag = createTreeDragStore();
  useSessionStore.setState({
    folders,
    sessions,
    expandedFolderIds: new Set(["A", "B", "C"]),
    selectedItemId: null,
    selectedItemType: null,
    selectedIn: null,
  });
  ({ rerender } = render(<Tree drag={drag} label="first" />));
  // All 34 rows, once.
  expect(takeRendered()).toHaveLength(34);
});

afterEach(() => {
  rendered.length = 0;
});

describe("the rows of the session tree", () => {
  it("renders only the rows that a new mark leaves and comes to", () => {
    setMark(drag, { kind: "into", folderId: "B" });
    expect(takeRendered()).toEqual(["folder-B"]);
    setMark(drag, { kind: "line", rowId: "C-3", edge: "top" });
    expect(takeRendered()).toEqual(["folder-B", "session-C-3"]);
    setMark(drag, { kind: "line", rowId: "C-3", edge: "bottom" });
    expect(takeRendered()).toEqual(["session-C-3"]);
    setMark(drag, { kind: "end" });
    expect(takeRendered()).toEqual(["session-C-3"]);
    setMark(drag, null);
    expect(takeRendered()).toEqual([]);
  });

  it("renders only the rows the selection leaves and comes to", () => {
    act(() => {
      useSessionStore.getState().selectItem("A-1", "session");
    });
    expect(takeRendered()).toEqual(["session-A-1"]);
    act(() => {
      useSessionStore.getState().selectItem("B", "folder");
    });
    expect(takeRendered()).toEqual(["folder-B", "session-A-1"]);
  });

  it("renders the row of a folder that opens, and what it lists then", () => {
    act(() => {
      useSessionStore.getState().expandFolder("Sub");
    });
    // Sub lists nothing, so only its own row.
    expect(takeRendered()).toEqual(["folder-Sub"]);
    act(() => {
      useSessionStore.getState().collapseFolder("B");
    });
    expect(takeRendered()).toEqual(["folder-B"]);
  });

  it("renders the dragged row, and none of the others, when an item is picked up", () => {
    act(() => {
      drag.setState({ dragged: { type: "session", id: "A-4" } });
    });
    expect(takeRendered()).toEqual(["session-A-4"]);
  });

  it("renders no row when only what is around the tree changes", () => {
    rerender(<Tree drag={drag} label="second" />);
    expect(takeRendered()).toEqual([]);
  });
});
