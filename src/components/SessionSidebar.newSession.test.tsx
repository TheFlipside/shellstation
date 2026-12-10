/**
 * A session made in the sidebar's dialog, in PostgreSQL mode.
 *
 * The contract pinned here: what the user picked for the new session is
 * assigned to it once it is there, and where that or keeping its highlight
 * profile fails a toast says so, the other is kept, and the tree is read all
 * the same.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { invoke } from "@tauri-apps/api/core";
import { useAppStore } from "../stores/appStore";
import { useLoginSequenceStore } from "../stores/loginSequenceStore";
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

const lab: Folder = {
  id: "lab",
  name: "lab",
  parent_id: null,
  sort_order: 0,
  owner: "alice",
  visibility: "shared",
};
const SEQUENCE = "seq-1";

function session(id: string): Session {
  return {
    id,
    folder_id: lab.id,
    name: id,
    hostname: `${id}.example`,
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
    login_sequence_id: SEQUENCE,
    legacy_algorithms: false,
    owner: "alice",
    visibility: "shared",
  };
}

const mine = session("mine");
/** What assigning a login sequence fails with, or nothing. */
let refusal: string | null = null;
/** Why the highlight profile of a new session is not kept, or nothing. */
let highlightError: string | null = null;

const sent = (command: string): unknown[] =>
  vi
    .mocked(invoke)
    .mock.calls.filter(([name]) => name === command)
    .map(([, args]) => args);

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  refusal = null;
  highlightError = null;
  useToastStore.setState({ toasts: [] });
  useAppStore.setState({ dbBackend: "postgres", pgUser: "alice" });
  useLoginSequenceStore.setState({
    sequences: [{ id: SEQUENCE, name: "Enable" }] as unknown as ReturnType<
      typeof useLoginSequenceStore.getState
    >["sequences"],
  });
  useSessionStore.setState({
    folders: [],
    sessions: [],
    expandedFolderIds: new Set<string>([lab.id]),
    selectedItemId: null,
    selectedItemType: null,
    selectedIn: null,
    searchQuery: "",
    searchResults: null,
  });
  vi.mocked(invoke).mockImplementation((command: string) => {
    switch (command) {
      case "folder_list":
        return Promise.resolve([lab]);
      case "session_list_all":
        return Promise.resolve([mine]);
      case "session_create":
        return Promise.resolve({ ...session("created"), highlight_error: highlightError });
      case "set_session_login_sequence":
        return refusal === null ? Promise.resolve() : Promise.reject(new Error(refusal));
      default:
        return Promise.resolve([]);
    }
  });
});

/** Open the dialog for a copy of the session, from its context menu. */
async function copy(id: string): Promise<void> {
  render(<SessionSidebar />);
  fireEvent.contextMenu(await screen.findByText(id));
  fireEvent.click(screen.getByText("contextMenu.clone"));
}

function save(): void {
  const form = document.querySelector("form");
  if (!form) throw new Error("no form");
  fireEvent.submit(form);
}

describe("a new session in PostgreSQL mode", () => {
  it("is assigned what was picked for it once it is there", async () => {
    await copy(mine.id);
    save();
    await waitFor(() => {
      expect(sent("set_session_login_sequence")).toEqual([
        { sessionId: "created", loginSequenceId: SEQUENCE },
      ]);
    });
    expect(sent("session_create")).toEqual([
      expect.objectContaining({ credentialProfileId: null, loginSequenceId: null }),
    ]);
    expect(sent("set_session_credential")).toEqual([]);
    expect(useToastStore.getState().toasts).toEqual([]);
  });

  it("says so where that fails, and is listed all the same", async () => {
    refusal = "User identity is not configured.";
    await copy(mine.id);
    const listed = sent("session_list_all").length;
    save();
    await waitFor(() => {
      expect(useToastStore.getState().toasts.map((toast) => toast.message)).toEqual([
        `session.createdWithoutLogin ${JSON.stringify({ error: refusal })}`,
      ]);
    });
    await waitFor(() => {
      expect(sent("session_list_all").length).toBeGreaterThan(listed);
    });
  });

  it("gets its login where its highlight profile could not be kept, and is listed", async () => {
    highlightError = "database is locked";
    await copy(mine.id);
    const listed = sent("session_list_all").length;
    save();
    await waitFor(() => {
      expect(sent("session_list_all").length).toBeGreaterThan(listed);
    });
    expect(sent("set_session_login_sequence")).toEqual([
      { sessionId: "created", loginSequenceId: SEQUENCE },
    ]);
    expect(useToastStore.getState().toasts.map((toast) => toast.message)).toEqual([
      `session.createdWithoutHighlight ${JSON.stringify({ error: highlightError })}`,
    ]);
  });

  it("says both where neither could be kept", async () => {
    highlightError = "database is locked";
    refusal = "User identity is not configured.";
    await copy(mine.id);
    save();
    await waitFor(() => {
      expect(useToastStore.getState().toasts.map((toast) => toast.message)).toEqual([
        `session.createdWithoutHighlight ${JSON.stringify({ error: highlightError })}`,
        `session.createdWithoutLogin ${JSON.stringify({ error: refusal })}`,
      ]);
    });
  });
});
