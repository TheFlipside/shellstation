/**
 * What is selected in the sidebar after a delete.
 *
 * The contract pinned here: the nearest row above the deleted one that is
 * still there is selected and scrolled to, so that the list stays where the
 * user was, whether the delete was asked for with the key or from the context
 * menu; nothing is selected where no row is above; and the tree has the focus
 * afterwards, so that the keys go on from there. A delete is sent once, one
 * that fails is told, and another user's item is not deleted.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { invoke } from "@tauri-apps/api/core";
import { useSessionStore, type Folder, type Session } from "../stores/sessionStore";
import { useAppStore } from "../stores/appStore";
import { useToastStore } from "../stores/toastStore";
import { SessionSidebar } from "./SessionSidebar";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/plugin-clipboard-manager", () => ({
  readText: vi.fn(() => Promise.resolve("")),
  writeText: vi.fn(() => Promise.resolve()),
}));
// Translations resolve to their keys, so assertions can match on key names.
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("../i18n", () => ({
  default: { t: (key: string) => key, changeLanguage: vi.fn() },
}));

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

/** What the backend has just now: a delete takes from it, as the database does. */
let stored: { folders: Folder[]; sessions: Session[] };

function deleteStored(id: string): void {
  const gone = new Set([id]);
  // Until a round finds no more, so that the folders can be in any order.
  for (let before = 0; before !== gone.size; ) {
    before = gone.size;
    for (const f of stored.folders) {
      if (f.parent_id !== null && gone.has(f.parent_id)) gone.add(f.id);
    }
  }
  stored = {
    folders: stored.folders.filter((f) => !gone.has(f.id)),
    sessions: stored.sessions.filter((s) => !gone.has(s.id) && !gone.has(s.folder_id)),
  };
}

/** The labels of the rows listed, in order. */
function rows(): string[] {
  return screen
    .getAllByRole("treeitem")
    .map((row) => row.querySelector(".tree-label")?.textContent ?? "");
}

function selected(): (string | undefined)[] {
  return Array.from(document.querySelectorAll<HTMLElement>(".tree-item-selected")).map(
    (row) => row.dataset.itemId,
  );
}

/** An item's rows, in the order they are shown. */
function copies(id: string): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>(`[data-item-id="${id}"]`));
}

async function renderSidebar(expanded: string[]): Promise<void> {
  useSessionStore.setState({ expandedFolderIds: new Set(expanded) });
  render(<SessionSidebar />);
  await waitFor(() => {
    expect(useSessionStore.getState().folders).toHaveLength(stored.folders.length);
  });
}

/**
 * Waits for the dialog to close, and for what follows from it: the scroll
 * and the focus come after the page without the dialog does.
 */
async function dialogClosed(): Promise<void> {
  await waitFor(
    () => {
      expect(document.querySelector(".dialog")).toBeNull();
    },
    { timeout: 5000 },
  );
  await act(() => Promise.resolve());
}

async function confirmDelete(): Promise<void> {
  fireEvent.click(await screen.findByText("contextMenu.delete", { selector: ".dialog-btn" }));
  await dialogClosed();
}

/** Selects a row as a click does, which gives it the focus, and deletes its item. */
async function deleteWithKey(row: HTMLElement): Promise<void> {
  row.focus();
  fireEvent.click(row);
  fireEvent.keyDown(row, { key: "Delete" });
  await confirmDelete();
}

const realConnectSession = useSessionStore.getState().connectSession;

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  stored = {
    folders: [folder("alpha"), folder("beta"), folder("inner", "beta"), folder("gamma")],
    sessions: [
      session("a1", "alpha"),
      session("a2", "alpha"),
      session("a3", "alpha"),
      session("i1", "inner"),
      session("b1", "beta"),
    ],
  };
  useAppStore.setState({ dbBackend: "sqlite", pgUser: null });
  useSessionStore.setState({
    folders: [],
    sessions: [],
    expandedFolderIds: new Set<string>(),
    selectedItemId: null,
    selectedItemType: null,
    selectedIn: null,
    searchQuery: "",
    searchResults: null,
    connectSession: realConnectSession,
  });
  vi.mocked(invoke).mockImplementation((command: string, args?: unknown) => {
    switch (command) {
      case "folder_list":
        return Promise.resolve(stored.folders);
      case "session_list_all":
        return Promise.resolve(stored.sessions);
      case "folder_delete":
      case "session_delete":
        deleteStored((args as { id: string }).id);
        return Promise.resolve();
      default:
        return Promise.resolve([]);
    }
  });
});

afterEach(() => {
  // The spies, on what the tests share; a test that fails leaves none either.
  vi.restoreAllMocks();
  // Lets go of every key: the module that holds the focus back for them is
  // shared by the tests, and one that fails leaves none down for the next.
  fireEvent.blur(window);
  useSessionStore.getState().clearSearch();
});

describe("after a delete in the tree", () => {
  it("the session above is selected and scrolled to, not the folder", async () => {
    await renderSidebar(["alpha"]);
    const scrollIntoView = vi.spyOn(Element.prototype, "scrollIntoView");
    await deleteWithKey(copies("a3")[0]);
    expect(rows()).toEqual(["alpha", "a1", "a2", "beta", "gamma"]);
    expect(selected()).toEqual(["a2"]);
    expect(scrollIntoView).toHaveBeenCalledExactlyOnceWith({ block: "nearest" });
    expect(scrollIntoView.mock.contexts[0]).toBe(copies("a2")[0]);
  });

  it("the row scrolled to is the session's, not that of a folder with its ID", async () => {
    // The folder's row comes first, as one of another user's can.
    stored = { ...stored, folders: [folder("a2"), ...stored.folders] };
    await renderSidebar(["alpha"]);
    const scrollIntoView = vi.spyOn(Element.prototype, "scrollIntoView");
    await deleteWithKey(copies("a3")[0]);
    const scrolledTo = scrollIntoView.mock.contexts[0] as HTMLElement;
    expect([scrolledTo.dataset.itemType, scrolledTo.dataset.itemId]).toEqual(["session", "a2"]);
  });

  it("it is so from the context menu as well", async () => {
    await renderSidebar(["alpha"]);
    fireEvent.contextMenu(copies("a2")[0]);
    fireEvent.click(screen.getByText("contextMenu.delete"));
    await confirmDelete();
    expect(selected()).toEqual(["a1"]);

    fireEvent.contextMenu(copies("gamma")[0]);
    fireEvent.click(screen.getByText("contextMenu.delete"));
    await confirmDelete();
    expect(selected()).toEqual(["beta"]);
  });

  it("the folder is selected for the first item in it", async () => {
    await renderSidebar(["alpha"]);
    await deleteWithKey(copies("a1")[0]);
    expect(selected()).toEqual(["alpha"]);
  });

  it("the last row of an open folder above is selected, as it is shown", async () => {
    await renderSidebar(["beta", "inner"]);
    expect(rows()).toEqual(["alpha", "beta", "inner", "i1", "b1", "gamma"]);
    await deleteWithKey(copies("b1")[0]);
    expect(selected()).toEqual(["i1"]);
    await deleteWithKey(copies("gamma")[0]);
    expect(selected()).toEqual(["i1"]);
    // A folder goes with what is in it, which is listed below it.
    await deleteWithKey(copies("beta")[0]);
    expect(rows()).toEqual(["alpha"]);
    expect(selected()).toEqual(["alpha"]);
  });

  it("nothing is selected where no row is above", async () => {
    await renderSidebar([]);
    await deleteWithKey(copies("alpha")[0]);
    expect(rows()).toEqual(["beta", "gamma"]);
    expect(useSessionStore.getState().selectedItemId).toBeNull();
  });

  it("the tree has the focus, so that the keys go on from the row selected", async () => {
    await renderSidebar(["alpha"]);
    await deleteWithKey(copies("a3")[0]);
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByRole("tree"));
    });
    fireEvent.keyDown(screen.getByRole("tree"), { key: "ArrowUp" });
    expect(selected()).toEqual(["a1"]);
  });

  it("the row above is the one there when the delete is confirmed", async () => {
    await renderSidebar(["alpha"]);
    fireEvent.click(copies("a3")[0]);
    fireEvent.keyDown(screen.getByRole("tree"), { key: "Delete" });
    // Another client adds a session while the user is asked.
    const [a1, a2, ...rest] = stored.sessions;
    stored = { ...stored, sessions: [a1, a2, session("new", "alpha"), ...rest] };
    await useSessionStore.getState().loadAll();
    await waitFor(() => {
      expect(rows()).toEqual(["alpha", "a1", "a2", "new", "a3", "beta", "gamma"]);
    });
    await confirmDelete();
    expect(selected()).toEqual(["new"]);
  });
});

/** The deletes the backend was asked for. */
function deletes(): unknown[] {
  return vi
    .mocked(invoke)
    .mock.calls.filter(([command]) => command.endsWith("_delete"))
    .map(([command, args]) => [command, (args as { id: string }).id]);
}

describe("a delete", () => {
  it("that is cancelled leaves the selection, and the tree the focus", async () => {
    await renderSidebar(["alpha"]);
    copies("a3")[0].focus();
    fireEvent.contextMenu(copies("a3")[0]);
    fireEvent.click(screen.getByText("contextMenu.delete"));
    fireEvent.click(screen.getByText("dialog.cancel"));
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByRole("tree"));
    });
    expect(deletes()).toEqual([]);
    expect(selected()).toEqual(["a3"]);
  });

  it("is sent once, however often it is confirmed", async () => {
    await renderSidebar(["alpha"]);
    fireEvent.click(copies("a3")[0]);
    fireEvent.keyDown(screen.getByRole("tree"), { key: "Delete" });
    const button = screen.getByText("contextMenu.delete");
    fireEvent.click(button);
    fireEvent.click(button);
    await dialogClosed();
    expect(deletes()).toEqual([["session_delete", "a3"]]);
    expect(selected()).toEqual(["a2"]);
  });

  it("that fails is told, and the item stays selected", async () => {
    const addToast = vi.spyOn(useToastStore.getState(), "addToast");
    await renderSidebar(["alpha"]);
    const backend = vi.mocked(invoke).getMockImplementation();
    vi.mocked(invoke).mockImplementation((command, args) =>
      command === "session_delete"
        ? Promise.reject(new Error("held by a lock"))
        : (backend?.(command, args) ?? Promise.resolve()),
    );
    await deleteWithKey(copies("a3")[0]);
    expect(addToast).toHaveBeenCalledExactlyOnceWith("held by a lock");
    expect(selected()).toEqual(["a3"]);
  });

  it("after which the tree cannot be read is not told as a failed one", async () => {
    const addToast = vi.spyOn(useToastStore.getState(), "addToast");
    await renderSidebar(["alpha"]);
    const backend = vi.mocked(invoke).getMockImplementation();
    vi.mocked(invoke).mockImplementation((command, args) =>
      command === "session_list_all"
        ? Promise.reject(new Error("connection lost"))
        : (backend?.(command, args) ?? Promise.resolve()),
    );
    await deleteWithKey(copies("a3")[0]);
    expect(deletes()).toEqual([["session_delete", "a3"]]);
    expect(addToast).toHaveBeenCalledExactlyOnceWith("sidebar.deletedNotShown");
  });

  it("confirmed with a held Enter does nothing to the row selected then", async () => {
    const connectSession = vi.fn(() => Promise.resolve());
    useSessionStore.setState({ connectSession });
    await renderSidebar(["alpha"]);
    fireEvent.click(copies("a3")[0]);
    fireEvent.keyDown(screen.getByRole("tree"), { key: "Delete", code: "Delete" });
    fireEvent.keyUp(document.activeElement ?? document.body, { key: "Delete", code: "Delete" });
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Enter", code: "Enter" });
    await dialogClosed();
    expect(selected()).toEqual(["a2"]);
    const held = { key: "Enter", code: "Enter", repeat: true };
    fireEvent.keyDown(document.activeElement ?? document.body, held);
    expect(document.activeElement).not.toBe(screen.getByRole("tree"));
    fireEvent.keyUp(document.body, { key: "Enter", code: "Enter" });
    expect(document.activeElement).toBe(screen.getByRole("tree"));
    expect(connectSession).not.toHaveBeenCalled();
  });

  it("is not asked for another user's item in PostgreSQL mode", async () => {
    useAppStore.setState({ dbBackend: "postgres", pgUser: "local" });
    const theirs = { owner: "other", visibility: "shared" } as const;
    stored = {
      folders: [folder("alpha"), { ...folder("theirs"), ...theirs }],
      sessions: [session("a1", "alpha"), { ...session("t1", "theirs"), ...theirs }],
    };
    await renderSidebar(["alpha", "theirs"]);
    for (const id of ["theirs", "t1"]) {
      fireEvent.click(copies(id)[0]);
      fireEvent.keyDown(screen.getByRole("tree"), { key: "Delete" });
      expect(document.querySelector(".dialog")).toBeNull();
      fireEvent.contextMenu(copies(id)[0]);
      expect(screen.queryByText("contextMenu.delete")).toBeNull();
      fireEvent.keyDown(document, { key: "Escape" });
    }
    // One of the user's own is.
    await deleteWithKey(copies("a1")[0]);
    expect(deletes()).toEqual([["session_delete", "a1"]]);
  });

  it("of a session under Shared leaves nothing selected", async () => {
    useAppStore.setState({ dbBackend: "postgres", pgUser: "local" });
    stored = {
      folders: [folder("alpha")],
      sessions: [{ ...session("own", "not-visible"), visibility: "shared" }],
    };
    await renderSidebar([]);
    const heading = screen.getByText("sidebar.sharedFolder");
    fireEvent.doubleClick(heading);
    await deleteWithKey(copies("own")[0]);
    expect(deletes()).toEqual([["session_delete", "own"]]);
    expect(useSessionStore.getState().selectedItemId).toBeNull();
  });
});

describe("after a delete in the search results", () => {
  async function search(query: string): Promise<void> {
    fireEvent.change(screen.getByPlaceholderText("sidebar.searchPlaceholder"), {
      target: { value: query },
    });
    await waitFor(
      () => {
        expect(useSessionStore.getState().searchResults).not.toBeNull();
      },
      { timeout: 3000 },
    );
  }

  it("the row above in the same content is selected", async () => {
    await renderSidebar([]);
    await search("alpha");
    expect(rows()).toEqual(["alpha", "a1", "a2", "a3"]);
    await deleteWithKey(copies("a3")[0]);
    expect(selected()).toEqual(["a2"]);
    expect(useSessionStore.getState().selectedIn).toBe("alpha");
  });

  it("a row above that is the deleted item's other one is passed over", async () => {
    stored = {
      folders: [folder("lab")],
      sessions: [session("sw", "lab"), session("lab-1", "lab")],
    };
    await renderSidebar([]);
    await search("lab");
    expect(rows()).toEqual(["lab", "sw", "lab-1", "lab-1"]);
    await deleteWithKey(copies("lab-1")[1]);
    await waitFor(() => {
      expect(rows()).toEqual(["lab", "sw"]);
    });
    expect(selected()).toEqual(["sw"]);
    expect(useSessionStore.getState().selectedIn).toBe("lab");
  });
});
