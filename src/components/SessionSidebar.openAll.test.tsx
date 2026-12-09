/**
 * Open All Sessions in a folder's context menu.
 *
 * The contract pinned here: the entry opens the sessions of the folder and
 * of the folders below it, greyed out where there are none. Up to the number
 * the warning is set to start above it opens them without asking; beyond it
 * it asks first, opens nothing on Cancel, and with the box checked switches
 * the warning off on Open, and only then. With the warning switched off it
 * never asks. Enter does not open them, and Escape cancels. The folder's
 * name is quoted without the characters that change how text displays. A
 * session that fails is told in a toast that names it, the first five each
 * by itself and the rest in one. Which sessions and in which order is pinned
 * in `src/openAll.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { invoke } from "@tauri-apps/api/core";
import { useSessionStore, type Folder, type Session } from "../stores/sessionStore";
import { useSettingsStore } from "../stores/settingsStore";
import { useToastStore } from "../stores/toastStore";
import { SessionSidebar } from "./SessionSidebar";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/plugin-clipboard-manager", () => ({
  readText: vi.fn(() => Promise.resolve("")),
  writeText: vi.fn(() => Promise.resolve()),
}));
// Translations resolve to their keys, with what they are given after them.
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, string>) =>
      values ? `${key} ${JSON.stringify(values)}` : key,
  }),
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

const routers = folder("routers");
const core = folder("core", routers.id);
const empty = folder("empty");
/** A folder whose name reverses what follows it, as another user can write one. */
const turned = { ...folder("turned"), name: `lab${String.fromCodePoint(0x202e)}evil` };
const folders = [routers, core, empty, turned];

/** Eight routers, four core routers below them: twelve in all. */
const edge = Array.from({ length: 8 }, (_, i) => session(`edge-${String(i + 1)}`, routers.id));
const coreRouters = Array.from({ length: 4 }, (_, i) => session(`core-${String(i + 1)}`, core.id));
const sessions = [...edge, ...coreRouters, session("turned-1", turned.id)];
/** What the backend lists; a test can list more. */
let listed: Session[] = sessions;

type ConnectSessions = ReturnType<typeof useSessionStore.getState>["connectSessions"];
/** What the batch is asked to open, in place of the store's own. */
const connectSessions = vi.fn<ConnectSessions>();
const realConnectSessions = useSessionStore.getState().connectSessions;

beforeEach(() => {
  vi.clearAllMocks();
  // An implementation a test set is not left for the next one.
  connectSessions.mockReset();
  connectSessions.mockImplementation(() => Promise.resolve());
  localStorage.clear();
  listed = sessions;
  useSettingsStore.setState({ confirmOpenAll: true, openAllThreshold: 10 });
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
    connectSessions,
  });
  vi.mocked(invoke).mockImplementation((command: string) => {
    switch (command) {
      case "folder_list":
        return Promise.resolve(folders);
      case "session_list_all":
        return Promise.resolve(listed);
      default:
        return Promise.resolve([]);
    }
  });
});

afterEach(() => {
  useSessionStore.setState({ connectSessions: realConnectSessions });
});

async function renderSidebar(): Promise<void> {
  render(<SessionSidebar />);
  await waitFor(() => {
    expect(useSessionStore.getState().folders).toHaveLength(folders.length);
  });
}

function row(id: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(`.sidebar-tree [data-item-id="${id}"]`);
}

function openMenu(id: string): void {
  const found = row(id);
  if (!found) throw new Error(`no row ${id}`);
  fireEvent.contextMenu(found, { clientX: 40, clientY: 40 });
}

function menuItem(label: string): HTMLButtonElement {
  const found = screen.getByText(label).closest("button");
  if (!found) throw new Error(`no menu item ${label}`);
  return found;
}

function openAll(id: string): void {
  openMenu(id);
  fireEvent.click(menuItem("contextMenu.openAll"));
}

function toastMessages(): string[] {
  return useToastStore.getState().toasts.map((toast) => toast.message);
}

/** What the folder "routers" opens: the core routers below it first. */
const ALL_IDS = [...coreRouters, ...edge].map((s) => s.id);

describe("Open All Sessions", () => {
  it("is greyed out for a folder with no session in it or below it", async () => {
    await renderSidebar();
    openMenu(empty.id);
    expect(menuItem("contextMenu.openAll")).toBeDisabled();
  });

  // Twelve sessions with the number at twelve: the warning starts above it.
  it("opens the sessions of the folder and below it at once, up to the number", async () => {
    await renderSidebar();
    useSettingsStore.setState({ openAllThreshold: 12 });
    openAll(routers.id);

    expect(screen.queryByText("openAll.title")).toBeNull();
    expect(connectSessions).toHaveBeenCalledOnce();
    expect(connectSessions.mock.calls[0][0]).toEqual(ALL_IDS);
  });

  it("opens only what is below a folder inside another", async () => {
    await renderSidebar();
    useSessionStore.setState({ expandedFolderIds: new Set([routers.id]) });
    await waitFor(() => {
      expect(row(core.id)).not.toBeNull();
    });
    openAll(core.id);
    expect(connectSessions.mock.calls[0][0]).toEqual(coreRouters.map((s) => s.id));
  });

  it("asks beyond the number, with Cancel focused, and opens nothing on Cancel", async () => {
    await renderSidebar();
    openAll(routers.id);

    expect(screen.getByText("openAll.title")).toBeInTheDocument();
    expect(screen.getByText('openAll.message {"name":"routers"}')).toBeInTheDocument();
    expect(screen.getByText('openAll.count {"count":"12"}')).toBeInTheDocument();
    expect(screen.getByText("dialog.cancel")).toHaveFocus();
    fireEvent.click(screen.getByRole("checkbox", { name: "openAll.dontWarnAgain" }));
    fireEvent.click(screen.getByText("dialog.cancel"));

    expect(screen.queryByText("openAll.title")).toBeNull();
    expect(connectSessions).not.toHaveBeenCalled();
    // The box counts only with Open.
    expect(useSettingsStore.getState().confirmOpenAll).toBe(true);
  });

  it("opens nothing on Enter, and closes on Escape", async () => {
    await renderSidebar();
    openAll(routers.id);
    const box = screen.getByRole("dialog");

    fireEvent.keyDown(box, { key: "Enter" });
    expect(connectSessions).not.toHaveBeenCalled();
    expect(screen.getByText("openAll.title")).toBeInTheDocument();

    fireEvent.keyDown(box, { key: "Escape" });
    expect(screen.queryByText("openAll.title")).toBeNull();
    expect(connectSessions).not.toHaveBeenCalled();
  });

  it("quotes the folder's name without what reverses the text", async () => {
    useSettingsStore.setState({ openAllThreshold: 1 });
    listed = [...sessions, session("turned-2", turned.id)];
    await renderSidebar();
    openAll(turned.id);
    expect(screen.getByText('openAll.message {"name":"labevil"}')).toBeInTheDocument();
  });

  it("opens them on Open, and keeps the warning on unless the box is checked", async () => {
    await renderSidebar();
    openAll(routers.id);
    fireEvent.click(screen.getByText("openAll.confirm"));

    expect(connectSessions).toHaveBeenCalledOnce();
    expect(connectSessions.mock.calls[0][0]).toEqual(ALL_IDS);
    expect(useSettingsStore.getState().confirmOpenAll).toBe(true);
  });

  it("switches the warning off when the box is checked, and asks no more", async () => {
    await renderSidebar();
    openAll(routers.id);
    fireEvent.click(screen.getByRole("checkbox", { name: "openAll.dontWarnAgain" }));
    fireEvent.click(screen.getByText("openAll.confirm"));
    expect(useSettingsStore.getState().confirmOpenAll).toBe(false);

    openAll(routers.id);
    expect(screen.queryByText("openAll.title")).toBeNull();
    expect(connectSessions).toHaveBeenCalledTimes(2);
  });

  it("names the session that failed in a toast, quoting the error as a name is", async () => {
    connectSessions.mockImplementation((_ids, onFailure) => {
      onFailure(coreRouters[0], new Error(`refused\nby ${String.fromCodePoint(0x202e)}host`));
      return Promise.resolve();
    });
    useSettingsStore.setState({ openAllThreshold: 12 });
    await renderSidebar();
    openAll(routers.id);

    expect(toastMessages()).toEqual([
      'terminal.connectionFailedFor {"name":"core-1","message":"refusedby host"}',
    ]);
  });

  it("names the first five failures, and counts the rest in one toast", async () => {
    connectSessions.mockImplementation((ids, onFailure) => {
      const byId = new Map(sessions.map((s) => [s.id, s]));
      for (const id of ids) {
        const failed = byId.get(id);
        if (failed) onFailure(failed, new Error("refused"));
      }
      return Promise.resolve();
    });
    useSettingsStore.setState({ openAllThreshold: 12 });
    await renderSidebar();
    openAll(routers.id);

    await waitFor(() => {
      expect(toastMessages()).toHaveLength(6);
    });
    expect(toastMessages()).toEqual([
      ...ALL_IDS.slice(0, 5).map(
        (id) => `terminal.connectionFailedFor {"name":"${id}","message":"refused"}`,
      ),
      'terminal.connectionFailedMore {"count":"7"}',
    ]);
  });
});
