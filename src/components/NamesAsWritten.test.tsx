/**
 * How the app shows the name and the host of a folder or session.
 *
 * In PostgreSQL mode another user can have written them, past the commands
 * that refuse a character which reorders or hides text. Shown as they were,
 * a name or host could read as another one wherever the user picks what to
 * connect to. The contract pinned here: each place that lists or titles a
 * folder or session writes such a character out, and a host is in printable
 * ASCII, while ordinary names and hosts are shown as they are.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { DndContext } from "@dnd-kit/core";
import { invoke } from "@tauri-apps/api/core";
import { useAppStore } from "../stores/appStore";
import { useSessionStore, type Folder, type Session } from "../stores/sessionStore";
import { useTerminalStore } from "../stores/terminalStore";
import { useToastStore } from "../stores/toastStore";
import { BulkEditDialog } from "./BulkEditDialog";
import { FolderCredentialDialog } from "./FolderCredentialDialog";
import { FolderLoginSequenceDialog } from "./FolderLoginSequenceDialog";
import { MoveDialog } from "./MoveDialog";
import { SearchResults } from "./SearchResults";
import { SessionDialog } from "./SessionDialog";
import { SessionTree, indexTree } from "./SessionTree";
import { TerminalTabs } from "./TerminalTabs";
import { ToastContainer } from "./ToastContainer";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(() => Promise.resolve()) }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(() => Promise.resolve(vi.fn())),
}));
vi.mock("./Terminal", () => ({ Terminal: () => null }));
vi.mock("./CommandBar", () => ({ CommandBar: () => null }));
vi.mock("react-i18next", () => ({
  // The key, then the values it would be given.
  useTranslation: () => ({
    t: (key: string, values?: object) => (values ? `${key} ${JSON.stringify(values)}` : key),
  }),
  Trans: () => null,
}));
vi.mock("../i18n", () => ({
  default: { t: (key: string) => key, changeLanguage: vi.fn() },
}));

/** Right-to-left override, zero-width space and a Cyrillic letter a. */
const RLO = String.fromCodePoint(0x202e);
const ZWSP = String.fromCodePoint(0x200b);
const CYRILLIC_A = String.fromCodePoint(0x430);

const FOLDER_NAME = `lab${RLO}dorp`;
const FOLDER_SHOWN = "lab\\u{202E}dorp";
const SESSION_NAME = `db${ZWSP}${RLO}1`;
const SESSION_SHOWN = "db\\u{200B}\\u{202E}1";
const HOST = `b${CYRILLIC_A}stion.example`;
const HOST_SHOWN = "b\\u{0430}stion.example";
/** The tooltip of the session's row: the name between isolates, then the host. */
const TOOLTIP = `${String.fromCodePoint(0x2068)}${SESSION_SHOWN}${String.fromCodePoint(0x2069)} (${HOST_SHOWN})`;

const folder: Folder = {
  id: "f1",
  name: FOLDER_NAME,
  parent_id: null,
  sort_order: 0,
  owner: "bob",
  visibility: "shared",
};
const session: Session = {
  id: "s1",
  folder_id: folder.id,
  name: SESSION_NAME,
  hostname: HOST,
  port: 22,
  protocol: "ssh",
  username: "",
  auth_method: "profile",
  jump_host_id: null,
  // Offered as a jump host by its tag.
  tags: '["jumphost"]',
  icon: "desktop",
  sort_order: 0,
  highlight_profile_id: null,
  credential_profile_id: null,
  login_sequence_id: null,
  legacy_algorithms: false,
  owner: "bob",
  visibility: "shared",
};
const index = indexTree([folder], [session]);
const noop = (): void => undefined;

function row(id: string): Element {
  const found = document.querySelector(`[data-item-id="${id}"]`);
  if (!found) throw new Error(`no row ${id}`);
  return found;
}

/** What the row of `id` shows as its name, its tooltip and beside the name. */
function shown(id: string): (string | null | undefined)[] {
  const label = row(id).querySelector(".tree-label");
  return [
    label?.textContent,
    label?.getAttribute("title"),
    row(id).querySelector(".tree-meta")?.textContent,
  ];
}

/** The options of a select, opened by its label. */
function optionsOf(label: string): (string | null)[] {
  fireEvent.click(screen.getByLabelText(label));
  const options = screen.getAllByRole("option").map((option) => option.textContent);
  fireEvent.click(screen.getByLabelText(label));
  return options;
}

beforeEach(() => {
  useAppStore.setState(useAppStore.getInitialState(), true);
  useTerminalStore.setState(useTerminalStore.getInitialState(), true);
  useToastStore.setState(useToastStore.getInitialState(), true);
  useSessionStore.setState({
    folders: [folder],
    sessions: [session],
    expandedFolderIds: new Set([folder.id]),
  });
  vi.mocked(invoke).mockImplementation(() => Promise.resolve(undefined as never));
});

describe("a name and a host that would show as others", () => {
  it("are written out in the session tree", () => {
    render(
      <DndContext>
        <SessionTree
          parentId={null}
          depth={0}
          index={index}
          onContextMenu={noop}
          onSessionDoubleClick={noop}
        />
      </DndContext>,
    );
    expect(shown(folder.id)).toEqual([FOLDER_SHOWN, FOLDER_SHOWN, undefined]);
    expect(shown(session.id)).toEqual([SESSION_SHOWN, TOOLTIP, HOST_SHOWN]);
  });

  it("are written out in the search results", () => {
    render(
      <DndContext>
        <SearchResults
          foundFolders={[{ ...folder, id: "f2" }]}
          foundSessions={[session]}
          folders={[folder]}
          index={index}
          closedFolderIds={new Set()}
          onToggleFolder={noop}
          onContextMenu={noop}
          onSessionDoubleClick={noop}
        />
      </DndContext>,
    );
    expect(shown("f2")[0]).toBe(FOLDER_SHOWN);
    expect(shown(session.id)).toEqual([SESSION_SHOWN, null, HOST_SHOWN]);
  });

  it("are written out on a tab", () => {
    render(<TerminalTabs uiScale={100} />);
    act(() => {
      useTerminalStore.getState().addTab("c1", SESSION_NAME, "ssh");
    });
    expect(within(screen.getByTitle(SESSION_SHOWN)).getByText(SESSION_SHOWN)).toBeInTheDocument();
  });

  it("are written out in the toast of a tab's reconnect or clone", async () => {
    vi.mocked(invoke).mockImplementation((cmd: string) =>
      cmd === "session_connect"
        ? Promise.reject(new Error(`no ${SESSION_NAME} here`))
        : Promise.resolve(undefined as never),
    );
    const { container } = render(
      <>
        <ToastContainer />
        <TerminalTabs uiScale={100} />
      </>,
    );
    act(() => {
      useTerminalStore.getState().addTab("c1", "web", "ssh", undefined, session.id);
    });
    fireEvent.contextMenu(screen.getByTitle("web"));
    await act(async () => {
      fireEvent.click(screen.getByText("terminal.tabContextClone"));
      await Promise.resolve();
    });
    await vi.waitFor(() => {
      expect(useToastStore.getState().toasts).toHaveLength(1);
    });
    const message = container.querySelector(".toast-message")?.textContent;
    expect(message).toContain("terminal.connectionFailed");
    expect(message).toContain(SESSION_SHOWN);
    expect(message).not.toContain(RLO);
  });

  it("are written out in the choices and titles of the dialogs", () => {
    const move = render(
      <MoveDialog
        folders={[folder]}
        excludeId=""
        showRoot={false}
        onSubmit={noop}
        onCancel={noop}
      />,
    );
    expect(optionsOf("dialog.targetFolder")).toEqual([FOLDER_SHOWN]);
    move.unmount();

    const edit = render(
      <SessionDialog
        title="New Session"
        folders={[folder]}
        sessions={[session]}
        defaultFolderId={folder.id}
        onSubmit={noop}
        onCancel={noop}
        onManageCredentials={noop}
        onManageLoginSequences={noop}
      />,
    );
    expect(optionsOf("session.folderLabel")).toEqual([FOLDER_SHOWN]);
    expect(optionsOf("session.jumpHostLabel")).toEqual([
      "session.jumpHostNone",
      `${SESSION_SHOWN} (${HOST_SHOWN})`,
    ]);
    edit.unmount();

    const named = (key: string): string => `${key} ${JSON.stringify({ name: FOLDER_SHOWN })}`;
    for (const [dialog, title] of [
      [
        <BulkEditDialog
          key="bulk"
          folderName={FOLDER_NAME}
          jumpHostCandidates={[session]}
          onSubmit={noop}
          onCancel={noop}
        />,
        "bulkEdit.title",
      ],
      [
        <FolderCredentialDialog
          key="credential"
          folderName={FOLDER_NAME}
          onSubmit={noop}
          onCancel={noop}
          onManageCredentials={noop}
        />,
        "folderCredential.title",
      ],
      [
        <FolderLoginSequenceDialog
          key="sequence"
          folderName={FOLDER_NAME}
          onSubmit={noop}
          onCancel={noop}
          onManageSequences={noop}
        />,
        "folderLoginSequence.title",
      ],
    ] as const) {
      const { unmount } = render(dialog);
      expect(screen.getByRole("dialog", { name: named(title) })).toBeInTheDocument();
      unmount();
    }
  });
});
