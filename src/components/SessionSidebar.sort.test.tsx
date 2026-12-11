/**
 * The sorts of the sidebar: by name at the top level and in a folder with
 * what is below it, and by host in a folder.
 *
 * The contract pinned here: each sends its command and reads the tree again.
 * One that fails says so in a toast, and the tree is read again then as
 * well, since the user's own items can be in their new order by then. And a
 * tree that cannot be read, at the start or at Refresh, says so too: it looks
 * like one with nothing in it.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { invoke } from "@tauri-apps/api/core";
import { useSessionStore, type Folder } from "../stores/sessionStore";
import { useToastStore } from "../stores/toastStore";
import { SessionSidebar } from "./SessionSidebar";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/plugin-clipboard-manager", () => ({
  readText: vi.fn(() => Promise.resolve("")),
  writeText: vi.fn(() => Promise.resolve()),
}));
// Translations resolve to their keys.
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("../i18n", () => ({
  default: { t: (key: string) => key, changeLanguage: vi.fn() },
}));

const lab: Folder = {
  id: "lab",
  name: "lab",
  parent_id: null,
  sort_order: 0,
  owner: "local",
  visibility: "personal",
};

/** What the sorts fail with, or nothing. */
let sortFailure: string | null = null;
/** What reading the folders fails with, or nothing. */
let listFailure: string | null = null;

const sent = (command: string): unknown[] =>
  vi
    .mocked(invoke)
    .mock.calls.filter(([name]) => name === command)
    .map(([, args]) => args);
const toasts = (): string[] => useToastStore.getState().toasts.map((toast) => toast.message);

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  sortFailure = null;
  listFailure = null;
  useToastStore.setState({ toasts: [] });
  useSessionStore.setState({
    folders: [],
    sessions: [],
    expandedFolderIds: new Set<string>(),
    selectedItemId: null,
    selectedItemType: null,
    selectedIn: null,
    searchQuery: "",
    searchResults: null,
  });
  vi.mocked(invoke).mockImplementation((command: string) => {
    if (command.includes("_sort_")) {
      return sortFailure === null ? Promise.resolve() : Promise.reject(new Error(sortFailure));
    }
    if (command === "folder_list") {
      return listFailure === null ? Promise.resolve([lab]) : Promise.reject(new Error(listFailure));
    }
    return Promise.resolve([]);
  });
});

/** The sidebar with its tree shown, and how often the tree was read for that. */
async function sidebar(): Promise<number> {
  render(<SessionSidebar />);
  await screen.findByText("lab");
  return sent("folder_list").length;
}

const inMenu = (entry: string) => (): void => {
  fireEvent.contextMenu(screen.getByText("lab"));
  fireEvent.click(screen.getByText(entry));
};

const sorts = [
  {
    what: "the top level by name",
    start: () => {
      fireEvent.click(screen.getByTitle("sidebar.sortAlphabetically"));
    },
    command: "folder_sort_alphabetically",
    args: { parentId: null, recursive: false },
  },
  {
    what: "a folder by name, with the folders below it",
    start: inMenu("contextMenu.sortAlphabetically"),
    command: "folder_sort_alphabetically",
    args: { parentId: "lab", recursive: true },
  },
  {
    what: "a folder by host",
    start: inMenu("contextMenu.sortByHostname"),
    command: "session_sort_by_hostname",
    args: { folderId: "lab" },
  },
];

describe.each(sorts)("sorting $what", ({ start, command, args }) => {
  it("sends the command and reads the tree again", async () => {
    const read = await sidebar();
    start();
    await waitFor(() => {
      expect(sent("folder_list")).toHaveLength(read + 1);
    });
    expect(sent(command)).toEqual([args]);
    expect(toasts()).toEqual([]);
  });

  it("says that it failed, and reads the tree again all the same", async () => {
    const read = await sidebar();
    sortFailure = "Failed to lock sessions to sort: lock timeout";
    start();
    await waitFor(() => {
      expect(toasts()).toEqual([sortFailure]);
    });
    expect(sent("folder_list")).toHaveLength(read + 1);
  });

  it("tells the sort's failure where reading the tree fails as well", async () => {
    await sidebar();
    sortFailure = "the sort's";
    listFailure = "the list's";
    start();
    await waitFor(() => {
      expect(toasts()).toEqual(["the sort's"]);
    });
  });

  it("says that the tree could not be read again after a sort", async () => {
    await sidebar();
    listFailure = "the list's";
    start();
    await waitFor(() => {
      expect(toasts()).toEqual(["the list's"]);
    });
  });
});

describe("a tree that cannot be read", () => {
  it("is told at the start, and again at Refresh, which shows it once it can be", async () => {
    listFailure = "the table is locked";
    render(<SessionSidebar />);
    await waitFor(() => {
      expect(toasts()).toEqual(["the table is locked"]);
    });
    fireEvent.click(screen.getByTitle("sidebar.refresh"));
    await waitFor(() => {
      expect(toasts()).toHaveLength(2);
    });
    listFailure = null;
    fireEvent.click(screen.getByTitle("sidebar.refresh"));
    expect(await screen.findByText("lab")).toBeInTheDocument();
    expect(toasts()).toHaveLength(2);
  });
});
