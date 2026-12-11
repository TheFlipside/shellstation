/**
 * The sidebar's search, from the field to the list.
 *
 * The search is made in the window, over what the store holds
 * (`src/search.ts`), and finds folders and sessions. The contract pinned
 * here: the sidebar lists a folder that was found with what
 * is in it and then the sessions, leaves out a folder that the tree does not
 * show, opens and closes a folder that was found on Enter in the results and
 * not in the tree, keeps it closed while the search is on, and starts the
 * next search after the field was cleared with every folder open again. The
 * field's changes that follow each other are one search, and a search asks
 * the backend for nothing. In the results the keys go by the rows listed
 * there, and act on the selected item only at the row it is selected at.
 * The pause and the calling off are pinned in
 * `src/stores/sessionStore.search.test.ts`, what is found in
 * `src/search.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { invoke } from "@tauri-apps/api/core";
import { useSessionStore, type Folder, type Session } from "../stores/sessionStore";
import { searchTree } from "../search";
import { useAppStore } from "../stores/appStore";
import { SessionSidebar } from "./SessionSidebar";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
// The window's own search, watched for the queries it is made for.
vi.mock("../search", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../search")>();
  return { ...actual, searchTree: vi.fn(actual.searchTree) };
});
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

function folder(id: string, name: string, parentId: string | null = null): Folder {
  return { id, name, parent_id: parentId, sort_order: 0, owner: "local", visibility: "personal" };
}

function session(id: string, name: string, folderId: string): Session {
  return {
    id,
    folder_id: folderId,
    name,
    hostname: `${name}.example`,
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

const customers = folder("f-customers", "Customers");
const production = folder("f-production", "Production", customers.id);
const lab = folder("f-lab", "Lab");
// A folder whose parent is not among those the user can see: the tree does
// not show it.
const adrift = folder("f-adrift", "Production spare", "f-not-visible");
const folders = [customers, production, lab, adrift];

const web = session("s-web", "web", production.id);
const labProd = session("s-lab-prod", "lab-prod", lab.id);
const spare = session("s-spare", "prod-spare", adrift.id);
const sessions = [web, labProd, spare];

/** What the backend has just now; a test can put something else there. */
let stored: { folders: Folder[]; sessions: Session[] } = { folders, sessions };

/** The queries the window has searched for, in order. */
function searches(): string[] {
  return vi.mocked(searchTree).mock.calls.map(([query]) => query);
}

function rows(): string[] {
  return screen.getAllByRole("treeitem").map((row) => {
    const depth = row.style.getPropertyValue("--tree-depth") || "0";
    const label = row.querySelector(".tree-label")?.textContent ?? "";
    return `${depth}:${label}`;
  });
}

function field(): HTMLInputElement {
  return screen.getByPlaceholderText<HTMLInputElement>("sidebar.searchPlaceholder");
}

async function search(query: string): Promise<void> {
  const before = searches().length;
  fireEvent.change(field(), { target: { value: query } });
  // The search is made once the text has stood for the store's pause. The
  // clock is the real one, so a machine that is held up gets more time.
  await waitFor(
    () => {
      expect(searches().length).toBeGreaterThan(before);
    },
    { timeout: 3000 },
  );
  // What it found, and the list made from it.
  await waitFor(() => {
    expect(useSessionStore.getState().searchResults).not.toBeNull();
  });
}

async function renderSidebar(): Promise<void> {
  render(<SessionSidebar />);
  await waitFor(() => {
    expect(useSessionStore.getState().folders).toHaveLength(stored.folders.length);
  });
}

function pressInTree(key: string): void {
  fireEvent.keyDown(screen.getByRole("tree"), { key });
}

/** The rows shown selected, as `rows` has them. */
function selectedRows(): string[] {
  return Array.from(document.querySelectorAll<HTMLElement>(".tree-item-selected")).map((row) => {
    const depth = row.style.getPropertyValue("--tree-depth") || "0";
    return `${depth}:${row.querySelector(".tree-label")?.textContent ?? ""}`;
  });
}

/** The rows of an item, in the order they are shown. */
function copies(id: string): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>(`[data-item-id="${id}"]`));
}

/** What a connect is asked for, in place of the store's own. */
const connectSession = vi.fn(() => Promise.resolve());
const realConnectSession = useSessionStore.getState().connectSession;

/** A folder in Production, found by "prod" as well, with a session in it. */
const eu = folder("f-eu", "EU prod", production.id);
const euGw = session("s-eu-gw", "eu-gw", eu.id);

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  stored = { folders, sessions };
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
  vi.mocked(invoke).mockImplementation((command: string) => {
    switch (command) {
      case "folder_list":
        return Promise.resolve(stored.folders);
      case "session_list_all":
        return Promise.resolve(stored.sessions);
      default:
        // The lists of profiles and sequences, and whatever else is asked.
        return Promise.resolve([]);
    }
  });
});

afterEach(() => {
  // The pause of a search is the store module's, which the tests share: a
  // test that fails within one does not leave it running into the next.
  useSessionStore.getState().clearSearch();
});

describe("the sidebar's search", () => {
  it("lists a folder that was found with what is in it, and then the sessions", async () => {
    await renderSidebar();
    // The tree, with every folder closed.
    expect(rows()).toEqual(["0:Customers", "0:Lab"]);

    await search("prod");
    expect(searches()).toEqual(["prod"]);
    // Of the backend nothing but the tree was asked.
    expect(new Set(vi.mocked(invoke).mock.calls.map(([command]) => command))).not.toContain(
      "session_search",
    );
    // The folder that was found, open though it is closed in the tree, and
    // the session that was found by its own name. Neither the folder the
    // tree does not show nor the session in it.
    expect(rows()).toEqual(["0:Production", "1:web", "0:lab-prod"]);
    expect(document.querySelector(".tree-path")?.textContent).toContain("Customers");
    expect(useSessionStore.getState().expandedFolderIds.size).toBe(0);
  });

  it("opens and closes a folder that was found on Enter, in the results", async () => {
    await renderSidebar();
    await search("prod");

    fireEvent.click(screen.getByText("Production"));
    expect(useSessionStore.getState().selectedItemId).toBe(production.id);
    pressInTree("Enter");
    expect(rows()).toEqual(["0:Production", "0:lab-prod"]);
    pressInTree("Enter");
    expect(rows()).toEqual(["0:Production", "1:web", "0:lab-prod"]);
    // The tree's own open folders are as they were.
    expect(useSessionStore.getState().expandedFolderIds.size).toBe(0);
    expect(localStorage.getItem("shellstation:expandedFolders")).toBeNull();
  });

  it("keeps a folder closed while the search is on, and not into the next one", async () => {
    await renderSidebar();
    await search("prod");
    fireEvent.click(screen.getByText("Production"));
    pressInTree("Enter");
    expect(rows()).toEqual(["0:Production", "0:lab-prod"]);

    // Another query that finds it: still closed.
    await search("produ");
    expect(rows()).toEqual(["0:Production"]);

    // The field cleared: the tree again, as it was.
    fireEvent.change(field(), { target: { value: "" } });
    expect(useSessionStore.getState().searchResults).toBeNull();
    expect(rows()).toEqual(["0:Customers", "0:Lab"]);

    // And the next search starts with the folder open.
    await search("prod");
    expect(rows()).toEqual(["0:Production", "1:web", "0:lab-prod"]);
  });

  it("opens a folder of the tree in the tree on Enter, as before", async () => {
    await renderSidebar();

    fireEvent.click(screen.getByText("Lab"));
    pressInTree("Enter");
    expect(useSessionStore.getState().expandedFolderIds.has(lab.id)).toBe(true);
    expect(rows()).toEqual(["0:Customers", "0:Lab", "1:lab-prod"]);
  });

  it("shows a chain of folders of any depth, the deepest listed first", async () => {
    // Tens of thousands of folders one in the other, as another user can
    // share in PostgreSQL mode, in an order the backend's sort by name allows.
    const links: Folder[] = [];
    for (let n = 0; n < 30_000; n++) {
      links.push(
        folder(`f-link-${String(n)}`, `link ${String(n)}`, n === 0 ? null : links[n - 1].id),
      );
    }
    stored = { folders: [...links].reverse(), sessions: [] };
    await renderSidebar();
    expect(rows()).toEqual(["0:link 0"]);

    // And a search finds the deepest one, with the folders above it.
    await search("link 29999");
    expect(rows()).toEqual(["0:link 29999"]);
    expect(document.querySelector(".tree-path")?.textContent).toContain("link 29998");
  });

  it("searches once for changes that follow each other, for the last text", async () => {
    await renderSidebar();
    // Each change comes before the pause of the one before is over.
    fireEvent.change(field(), { target: { value: "p" } });
    fireEvent.change(field(), { target: { value: "pr" } });
    fireEvent.change(field(), { target: { value: "pro" } });
    // The field has each text at once; the list waits for the search, of
    // which none is sent yet.
    expect(field().value).toBe("pro");
    expect(rows()).toEqual(["0:Customers", "0:Lab"]);
    expect(searches()).toEqual([]);
    await search("prod");
    expect(searches()).toEqual(["prod"]);
    expect(rows()).toEqual(["0:Production", "1:web", "0:lab-prod"]);
  });

  it("searches again after a change, and lists what is found then", async () => {
    await renderSidebar();
    await search("lab");
    expect(rows()).toEqual(["0:Lab", "1:lab-prod", "0:lab-prod"]);

    // Someone renames the folder and adds a session to it. A refresh reads
    // everything and runs the search once more.
    const renamed = { ...lab, name: "Laboratory" };
    const added = session("s-lab-two", "lab-two", lab.id);
    stored = {
      folders: [customers, production, renamed, adrift],
      sessions: [...sessions, added],
    };
    await act(async () => {
      await useSessionStore.getState().loadAll();
    });
    // The search is made again with the refresh, in what it read.
    expect(searches()).toEqual(["lab", "lab"]);
    await waitFor(() => {
      expect(useSessionStore.getState().searchResults).toEqual({
        folders: [renamed],
        sessions: [labProd, added],
      });
    });
    expect(rows()).toEqual(["0:Laboratory", "1:lab-prod", "1:lab-two", "0:lab-prod", "0:lab-two"]);
  });
});

describe("another user's shared session whose folder the user cannot see", () => {
  /** Shared by bob out of a personal folder of his. */
  const bobDb: Session = {
    ...session("s-bob-db", "prod-db", "f-bob-personal"),
    owner: "bob",
    visibility: "shared",
  };
  /** Of a folder that is not there, but not shared: the tree does not show it. */
  const unshared = session("s-unshared", "prod-hidden", "f-bob-personal");

  beforeEach(() => {
    stored = { folders, sessions: [...sessions, bobDb, unshared] };
    useSessionStore.setState({ connectSession });
  });

  afterEach(() => {
    useSessionStore.setState({ connectSession: realConnectSession });
  });

  it("is found, as the tree lists it under Shared, and connected to from the results", async () => {
    await renderSidebar();
    expect(rows()).toEqual(["0:Customers", "0:Lab", "0:sidebar.sharedFolder"]);

    await search("prod");
    // After the folder that was found and its content, as a session found by
    // its own name; not the session the tree does not show either.
    expect(rows()).toEqual(["0:Production", "1:web", "0:lab-prod", "0:prod-db"]);

    pressInTree("ArrowUp");
    expect(useSessionStore.getState().selectedItemId).toBe(bobDb.id);
    expect(useSessionStore.getState().selectedIn).toBeNull();
    // Left has no folder's row to go to.
    pressInTree("ArrowLeft");
    expect(useSessionStore.getState().selectedItemId).toBe(bobDb.id);
    pressInTree("Enter");
    expect(connectSession).toHaveBeenCalledExactlyOnceWith(bobDb.id);

    // Cleared, the tree opens Shared to show the selection there.
    fireEvent.change(field(), { target: { value: "" } });
    await waitFor(() => {
      expect(rows()).toEqual(["0:Customers", "0:Lab", "0:sidebar.sharedFolder", "1:prod-db"]);
    });
    expect(useSessionStore.getState().selectedItemId).toBe(bobDb.id);
  });

  it("is listed under Shared with what would show as something else written out", async () => {
    // A right-to-left override in the name, a Cyrillic letter in the host.
    const odd: Session = {
      ...bobDb,
      name: `db${String.fromCodePoint(0x202e)}1`,
      hostname: `b${String.fromCodePoint(0x430)}stion.example`,
    };
    stored = { folders, sessions: [odd] };
    await renderSidebar();
    fireEvent.doubleClick(screen.getByText("sidebar.sharedFolder"));
    expect(rows()).toContain("1:db\\u{202E}1");
    const row = document.querySelector(`[data-item-id="${odd.id}"]`);
    expect(row?.querySelector(".tree-meta")?.textContent).toBe("b\\u{0430}stion.example");
    const title = row?.querySelector(".tree-label")?.getAttribute("title");
    expect(title).toContain("db\\u{202E}1");
    expect(title).toContain("(b\\u{0430}stion.example)");
  });

  it("is not deleted or copied from the results in PostgreSQL mode", async () => {
    await renderSidebar();
    await search("prod-db");
    expect(rows()).toEqual(["0:prod-db"]);
    pressInTree("ArrowDown");
    expect(useSessionStore.getState().selectedItemId).toBe(bobDb.id);
    // In SQLite mode, where every session is the user's, the keys act on
    // the row: what holds them back below is that it is another user's.
    for (const press of [
      () => {
        pressInTree("Delete");
      },
      () => {
        fireEvent.keyDown(document, { key: "d", ctrlKey: true });
      },
    ]) {
      press();
      expect(document.querySelector(".dialog-overlay")).not.toBeNull();
      fireEvent.click(screen.getByText("dialog.cancel"));
      expect(document.querySelector(".dialog-overlay")).toBeNull();
    }

    act(() => {
      useAppStore.setState({ dbBackend: "postgres", pgUser: "alice" });
    });
    try {
      pressInTree("Delete");
      fireEvent.keyDown(document, { key: "d", ctrlKey: true });
      expect(document.querySelector(".dialog-overlay")).toBeNull();
    } finally {
      useAppStore.setState({ dbBackend: "sqlite", pgUser: null });
    }
  });
});

describe("the keys in the search results", () => {
  beforeEach(() => {
    useSessionStore.setState({ connectSession });
  });

  afterEach(() => {
    useSessionStore.setState({ connectSession: realConnectSession });
  });

  /** No dialog is open. */
  function noDialog(): void {
    expect(document.querySelector(".dialog-overlay")).toBeNull();
  }

  /** Enter, F2, Delete and Ctrl+D leave the selected item alone, each. */
  function expectInert(): void {
    pressInTree("Enter");
    expect(connectSession).not.toHaveBeenCalled();
    pressInTree("F2");
    noDialog();
    pressInTree("Delete");
    noDialog();
    fireEvent.keyDown(document, { key: "d", ctrlKey: true });
    noDialog();
  }

  /** Each of them acts on it, a dialog closed before the next. */
  function expectActive(): void {
    pressInTree("Enter");
    expect(connectSession).toHaveBeenCalledOnce();
    for (const press of [
      () => {
        pressInTree("F2");
      },
      () => {
        pressInTree("Delete");
      },
      () => {
        fireEvent.keyDown(document, { key: "d", ctrlKey: true });
      },
    ]) {
      press();
      expect(document.querySelector(".dialog-overlay")).not.toBeNull();
      fireEvent.click(screen.getByText("dialog.cancel"));
      noDialog();
    }
  }

  it("go up and down by the rows listed, an item listed twice at each of its rows", async () => {
    await renderSidebar();
    await search("lab");
    expect(rows()).toEqual(["0:Lab", "1:lab-prod", "0:lab-prod"]);

    pressInTree("ArrowDown");
    expect(selectedRows()).toEqual(["0:Lab"]);
    pressInTree("ArrowDown");
    expect(selectedRows()).toEqual(["1:lab-prod"]);
    pressInTree("ArrowDown");
    expect(selectedRows()).toEqual(["0:lab-prod"]);
    expect(useSessionStore.getState().selectedIn).toBeNull();
    // Around to the first row, and back.
    pressInTree("ArrowDown");
    expect(selectedRows()).toEqual(["0:Lab"]);
    pressInTree("ArrowUp");
    expect(selectedRows()).toEqual(["0:lab-prod"]);
    pressInTree("ArrowUp");
    expect(selectedRows()).toEqual(["1:lab-prod"]);
    expect(useSessionStore.getState().selectedIn).toBe(lab.id);
    // The tree's own folders are as they were: Lab is closed there.
    expect(useSessionStore.getState().expandedFolderIds.size).toBe(0);
  });

  it("have the tree say which row is selected, in the results and after them", async () => {
    await renderSidebar();
    await search("lab");
    const tree = screen.getByRole("tree", { name: "sidebar.title" });
    expect(tree.hasAttribute("aria-activedescendant")).toBe(false);
    /** The row the tree names, which is the one shown as selected. */
    const named = (): Element | null => {
      const row = document.getElementById(tree.getAttribute("aria-activedescendant") ?? "");
      expect(row?.getAttribute("aria-selected")).toBe("true");
      expect(document.querySelectorAll('[aria-selected="true"]')).toHaveLength(1);
      return row;
    };

    // A click leaves the focus on its row; with the first key the tree has it.
    const [underLab, apart] = copies(labProd.id);
    underLab.focus();
    fireEvent.click(underLab);
    expect(named()).toBe(underLab);
    fireEvent.keyDown(underLab, { key: "ArrowDown" });
    expect(tree).toHaveFocus();
    expect(named()).toBe(apart);
    pressInTree("ArrowUp");
    expect(named()).toBe(underLab);

    // In the tree the item has one row, whichever was selected here.
    act(() => {
      useSessionStore.setState({ expandedFolderIds: new Set([lab.id]) });
    });
    fireEvent.change(field(), { target: { value: "" } });
    await waitFor(() => {
      expect(useSessionStore.getState().searchResults).toBeNull();
    });
    expect(named()).toBe(copies(labProd.id)[0]);
    expect(copies(labProd.id)).toHaveLength(1);
  });

  it("open and close a folder as the results show it, and go to the folder's row", async () => {
    await renderSidebar();
    await search("prod");
    expect(rows()).toEqual(["0:Production", "1:web", "0:lab-prod"]);

    pressInTree("ArrowDown");
    expect(selectedRows()).toEqual(["0:Production"]);
    pressInTree("ArrowLeft");
    expect(rows()).toEqual(["0:Production", "0:lab-prod"]);
    pressInTree("ArrowLeft");
    expect(rows()).toEqual(["0:Production", "0:lab-prod"]);
    pressInTree("ArrowRight");
    expect(rows()).toEqual(["0:Production", "1:web", "0:lab-prod"]);
    expect(useSessionStore.getState().expandedFolderIds.size).toBe(0);

    pressInTree("ArrowDown");
    expect(selectedRows()).toEqual(["1:web"]);
    pressInTree("ArrowLeft");
    expect(selectedRows()).toEqual(["0:Production"]);
    expect(useSessionStore.getState().selectedIn).toBeNull();

    // A session at its row of its own has no folder's row above it.
    pressInTree("ArrowUp");
    expect(selectedRows()).toEqual(["0:lab-prod"]);
    pressInTree("ArrowLeft");
    expect(selectedRows()).toEqual(["0:lab-prod"]);
  });

  it("open a folder in a folder's content in the tree, as a click there does", async () => {
    stored = { folders: [...folders, eu], sessions: [...sessions, euGw] };
    await renderSidebar();
    await search("customers");
    expect(rows()).toEqual(["0:Customers", "1:Production"]);

    pressInTree("ArrowDown");
    pressInTree("ArrowDown");
    expect(selectedRows()).toEqual(["1:Production"]);
    pressInTree("ArrowRight");
    expect(useSessionStore.getState().expandedFolderIds.has(production.id)).toBe(true);
    expect(rows()).toEqual(["0:Customers", "1:Production", "2:EU prod", "2:web"]);
    pressInTree("ArrowDown");
    pressInTree("ArrowDown");
    expect(selectedRows()).toEqual(["2:web"]);
    // Left goes to the folder's row in the same content.
    pressInTree("ArrowLeft");
    expect(selectedRows()).toEqual(["1:Production"]);
    expect(useSessionStore.getState().selectedIn).toBe(customers.id);
    pressInTree("ArrowLeft");
    expect(useSessionStore.getState().expandedFolderIds.has(production.id)).toBe(false);
    expect(rows()).toEqual(["0:Customers", "1:Production"]);
  });

  it("go from a folder listed by its name to its row of its own on Enter", async () => {
    stored = { folders: [...folders, eu], sessions: [...sessions, euGw] };
    await renderSidebar();
    await search("prod");
    expect(rows()).toEqual([
      "0:Production",
      "1:EU prod",
      "1:web",
      "0:EU prod",
      "1:eu-gw",
      "0:lab-prod",
    ]);

    fireEvent.click(copies(eu.id)[0]);
    expect(selectedRows()).toEqual(["1:EU prod"]);
    // Neither opened nor closed where it lists nothing.
    pressInTree("ArrowRight");
    expect(rows()).toHaveLength(6);
    expect(selectedRows()).toEqual(["1:EU prod"]);
    pressInTree("ArrowLeft");
    expect(selectedRows()).toEqual(["0:Production"]);
    fireEvent.click(copies(eu.id)[0]);
    expect(useSessionStore.getState().expandedFolderIds.size).toBe(0);

    pressInTree("Enter");
    expect(selectedRows()).toEqual(["0:EU prod"]);
    expect(useSessionStore.getState().selectedIn).toBeNull();
    expect(rows()).toHaveLength(6);
  });

  it("do nothing to a selected item that is not listed", async () => {
    await renderSidebar();
    await search("lab");
    fireEvent.click(copies(labProd.id)[1]);
    expect(selectedRows()).toEqual(["0:lab-prod"]);

    // Another query, which does not list it.
    await search("web");
    expect(rows()).toEqual(["0:web"]);
    expect(selectedRows()).toEqual([]);
    expect(useSessionStore.getState().selectedItemId).toBe(labProd.id);

    expectInert();

    // The keys go on from the rows listed, and act there.
    pressInTree("ArrowDown");
    expect(selectedRows()).toEqual(["0:web"]);
    expectActive();
    expect(connectSession).toHaveBeenCalledExactlyOnceWith(web.id);
  });

  it("do nothing to an item at another of its rows than the one selected", async () => {
    await renderSidebar();
    await search("lab");
    // Selected under Lab; Lab is then closed here, which hides that row.
    fireEvent.click(copies(labProd.id)[0]);
    fireEvent.click(copies(lab.id)[0].querySelector(".tree-chevron") ?? document.body);
    expect(rows()).toEqual(["0:Lab", "0:lab-prod"]);
    expect(selectedRows()).toEqual([]);

    expectInert();
  });

  it("go on in the tree from a session whose ID a folder has", async () => {
    const twin = folder(labProd.id, "Twin lab");
    stored = { folders: [lab, twin], sessions: [labProd] };
    await renderSidebar();
    act(() => {
      useSessionStore.setState({ expandedFolderIds: new Set([lab.id]) });
    });
    expect(rows()).toEqual(["0:Lab", "1:lab-prod", "0:Twin lab"]);
    pressInTree("ArrowUp");
    expect(selectedRows()).toEqual(["0:Twin lab"]);
    pressInTree("ArrowUp");
    expect(selectedRows()).toEqual(["1:lab-prod"]);
    pressInTree("ArrowUp");
    expect(selectedRows()).toEqual(["0:Lab"]);
  });

  it("do nothing to a session whose ID a listed folder has", async () => {
    // In PostgreSQL mode another user can give a folder of theirs the ID of
    // a session of the user's: two tables, two rows.
    const twin = folder(labProd.id, "Twin lab");
    stored = { folders: [...folders, twin], sessions };
    await renderSidebar();
    await search("prod");
    const [sessionRow] = copies(labProd.id).filter((r) => r.classList.contains("tree-session"));
    fireEvent.click(sessionRow);
    expect(selectedRows()).toEqual(["0:lab-prod"]);

    // A query that lists the folder of that ID and not the session.
    await search("twin");
    expect(rows()).toEqual(["0:Twin lab"]);
    expect(selectedRows()).toEqual([]);
    expectInert();
  });

  it("select the row above in the same content after a delete", async () => {
    await renderSidebar();
    useSessionStore.setState({ expandedFolderIds: new Set([production.id]) });
    await search("customers");
    expect(rows()).toEqual(["0:Customers", "1:Production", "2:web"]);
    fireEvent.click(screen.getByText("web"));

    pressInTree("Delete");
    stored = { folders, sessions: sessions.filter((s) => s.id !== web.id) };
    fireEvent.click(screen.getByText("contextMenu.delete"));
    await waitFor(() => {
      expect(rows()).toEqual(["0:Customers", "1:Production"]);
    });
    expect(vi.mocked(invoke)).toHaveBeenCalledWith("session_delete", { id: web.id });
    await waitFor(() => {
      expect(selectedRows()).toEqual(["1:Production"]);
    });
    expect(useSessionStore.getState().selectedIn).toBe(customers.id);
  });
});
