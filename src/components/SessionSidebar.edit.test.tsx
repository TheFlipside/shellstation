/**
 * An edit of a session and a Bulk Edit, made in the sidebar's dialogs.
 *
 * The contract pinned here: where the highlight profile cannot be kept, in
 * PostgreSQL mode, the rest of the edit is done, a toast says what is not,
 * and the tree is read again. The session goes to the folder the edit gives
 * it, whatever becomes of the highlight profile or of reading the tree.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { invoke } from "@tauri-apps/api/core";
import { useAppStore } from "../stores/appStore";
import { useSessionStore, type Folder, type Session } from "../stores/sessionStore";
import { useToastStore } from "../stores/toastStore";
import { SessionSidebar } from "./SessionSidebar";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/plugin-clipboard-manager", () => ({
  readText: vi.fn(() => Promise.resolve("")),
  writeText: vi.fn(() => Promise.resolve()),
}));
// The key, then the values it would be given.
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, values?: object) => (values ? `${key} ${JSON.stringify(values)}` : key),
  }),
}));
vi.mock("../i18n", () => ({
  default: { t: (key: string) => key, changeLanguage: vi.fn() },
}));

function folder(id: string): Folder {
  return {
    id,
    name: id,
    parent_id: null,
    sort_order: 0,
    owner: "alice",
    visibility: "personal",
  };
}

const router: Session = {
  id: "router",
  folder_id: "lab",
  name: "router",
  hostname: "router.example",
  port: 22,
  protocol: "ssh",
  username: "admin",
  auth_method: "profile",
  jump_host_id: null,
  tags: "[]",
  icon: "desktop",
  sort_order: 0,
  highlight_profile_id: null,
  credential_profile_id: null,
  login_sequence_id: null,
  legacy_algorithms: false,
  owner: "alice",
  visibility: "personal",
};

const REASON = "database is locked";
/** Why the highlight profile is not kept, or nothing. */
let highlightError: string | null = null;
/** What each command named here fails with. */
let failing: Record<string, string> = {};

const sent = (command: string): unknown[] =>
  vi
    .mocked(invoke)
    .mock.calls.filter(([name]) => name === command)
    .map(([, args]) => args);
const toasts = (): string[] => useToastStore.getState().toasts.map((toast) => toast.message);

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  highlightError = null;
  failing = {};
  useToastStore.setState({ toasts: [] });
  useAppStore.setState({ dbBackend: "postgres", pgUser: "alice" });
  useSessionStore.setState({
    folders: [],
    sessions: [],
    expandedFolderIds: new Set<string>(["lab"]),
    selectedItemId: null,
    selectedItemType: null,
    selectedIn: null,
    searchQuery: "",
    searchResults: null,
  });
  vi.mocked(invoke).mockImplementation((command: string) => {
    if (command in failing) return Promise.reject(new Error(failing[command]));
    switch (command) {
      case "folder_list":
        return Promise.resolve([folder("lab"), folder("office")]);
      case "session_list_all":
        return Promise.resolve([router]);
      case "get_session_credential":
      case "get_session_login_sequence":
        return Promise.resolve(null);
      case "session_update":
        return Promise.resolve({ highlight_error: highlightError });
      case "folder_bulk_edit_sessions":
        return Promise.resolve({ sessions: 3, highlight_error: highlightError });
      default:
        return Promise.resolve([]);
    }
  });
});

async function choose(item: string, entry: string): Promise<void> {
  render(<SessionSidebar />);
  fireEvent.contextMenu(await screen.findByText(item));
  fireEvent.click(screen.getByText(entry));
}

function submit(): void {
  const form = document.querySelector("form");
  if (!form) throw new Error("no form");
  fireEvent.submit(form);
}

/** Open the session for an edit, once the dialog has read what is assigned. */
async function edit(): Promise<void> {
  await choose("router", "contextMenu.edit");
  await waitFor(() => {
    expect(document.querySelector<HTMLButtonElement>("form [type=submit]")?.disabled).toBe(false);
  });
}

/** Put the session into the other folder, in the dialog. */
function pickOffice(): void {
  const field = document.getElementById("sd-folder");
  if (!field) throw new Error("no folder field");
  fireEvent.click(field);
  fireEvent.click(screen.getByRole("option", { name: "office" }));
}

const moved = [{ id: "router", newFolderId: "office" }];
const notKept = `session.savedWithoutHighlight ${JSON.stringify({ error: REASON })}`;

describe("an edit of a session", () => {
  it("moves it only where the edit gives it another folder", async () => {
    await edit();
    const read = sent("session_list_all").length;
    submit();
    await waitFor(() => {
      expect(sent("session_list_all")).toHaveLength(read + 1);
    });
    expect(sent("session_update")).toEqual([
      expect.objectContaining({ id: "router", name: "router", hostname: "router.example" }),
    ]);
    expect(sent("session_move")).toEqual([]);
    expect(toasts()).toEqual([]);
  });

  it("is done but for a highlight profile that cannot be kept, which it says", async () => {
    highlightError = REASON;
    await edit();
    pickOffice();
    const read = sent("session_list_all").length;
    submit();
    await waitFor(() => {
      expect(sent("session_list_all")).toHaveLength(read + 1);
    });
    expect(sent("session_move")).toEqual(moved);
    expect(toasts()).toEqual([notKept]);
  });

  it("moves the session also where the tree cannot be read again", async () => {
    await edit();
    pickOffice();
    failing = { folder_list: "connection lost" };
    submit();
    await waitFor(() => {
      expect(toasts()).toEqual(["connection lost"]);
    });
    expect(sent("session_move")).toEqual(moved);
  });

  it("shows what was saved where the move is refused, and says why", async () => {
    failing = { session_move: "not yours" };
    await edit();
    pickOffice();
    const read = sent("session_list_all").length;
    submit();
    await waitFor(() => {
      expect(toasts()).toEqual(["not yours"]);
    });
    expect(sent("session_list_all")).toHaveLength(read + 1);
  });

  it("says both where the highlight profile is not kept and the move is refused", async () => {
    highlightError = REASON;
    failing = { session_move: "not yours" };
    await edit();
    pickOffice();
    const read = sent("session_list_all").length;
    submit();
    await waitFor(() => {
      expect(toasts()).toEqual([notKept, "not yours"]);
    });
    expect(sent("session_list_all")).toHaveLength(read + 1);
  });

  it("tells the refused move where the tree cannot be read again either", async () => {
    await edit();
    pickOffice();
    const read = sent("folder_list").length;
    failing = { session_move: "not yours", folder_list: "connection lost" };
    submit();
    await waitFor(() => {
      expect(toasts()).toEqual(["not yours"]);
    });
    expect(sent("folder_list")).toHaveLength(read + 1);
  });

  it("that is refused moves nothing", async () => {
    failing = { session_update: "refused" };
    await edit();
    pickOffice();
    submit();
    await waitFor(() => {
      expect(toasts()).toEqual(["refused"]);
    });
    expect(sent("session_move")).toEqual([]);
  });
});

describe("a Bulk Edit", () => {
  it.each([
    { what: "says how many it changed", error: null, told: [] },
    {
      what: "also says where the highlight profile could not be kept",
      error: REASON,
      told: [`bulkEdit.withoutHighlight ${JSON.stringify({ error: REASON })}`],
    },
  ])("$what, and reads the tree again", async ({ error, told }) => {
    highlightError = error;
    await choose("lab", "contextMenu.bulkEdit");
    fireEvent.click(screen.getByLabelText("bulkEdit.setHighlightProfile"));
    const read = sent("session_list_all").length;
    submit();
    await waitFor(() => {
      expect(toasts()).toEqual([...told, `bulkEdit.success ${JSON.stringify({ count: "3" })}`]);
    });
    expect(sent("session_list_all")).toHaveLength(read + 1);
  });
});
