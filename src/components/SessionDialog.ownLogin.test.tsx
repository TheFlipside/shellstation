/**
 * The session dialog in PostgreSQL mode, where a session's credential
 * profile and login sequence are each user's own and kept apart from its row.
 *
 * The contract pinned here: what is assigned is read before either can be
 * picked or anything saved; a save writes only what was changed, before the
 * row is handed over, and where it fails the dialog stays open and says so;
 * where what is assigned cannot be read, the rest can still be saved and the
 * row keeps what it names; what is picked for a new session is handed over,
 * to be assigned once the session is there.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { invoke } from "@tauri-apps/api/core";
import i18n from "../i18n";
import { useAppStore } from "../stores/appStore";
import { useCredentialProfilesStore } from "../stores/credentialProfilesStore";
import { useLoginSequenceStore } from "../stores/loginSequenceStore";
import type { Folder } from "../stores/sessionStore";
import { SessionDialog, type SessionFormData } from "./SessionDialog";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

const FOLDER: Folder = {
  id: "00000000-0000-4000-8000-0000000000f1",
  name: "Lab",
  parent_id: null,
  sort_order: 0,
  owner: "alice",
  visibility: "personal",
};
const SESSION = "00000000-0000-4000-8000-0000000000a1";
const PROFILE_A = "00000000-0000-4000-8000-0000000000b1";
const PROFILE_B = "00000000-0000-4000-8000-0000000000b2";
const SEQUENCE = "00000000-0000-4000-8000-0000000000c1";

/** What the backend has for the session, by the command that reads it. */
let profile: string | null = null;
let sequence: string | null = null;
/** The commands that fail, each with what it says. */
let failing: Record<string, string> = {};

function writes(): [string, unknown][] {
  return vi
    .mocked(invoke)
    .mock.calls.filter(([command]) => command.startsWith("set_"))
    .map(([command, args]) => [command, args]);
}

function backend(command: string): Promise<unknown> {
  if (command in failing) return Promise.reject(new Error(failing[command]));
  if (command === "get_session_credential") return Promise.resolve(profile);
  if (command === "get_session_login_sequence") return Promise.resolve(sequence);
  return Promise.resolve(null);
}

beforeEach(async () => {
  await i18n.changeLanguage("en");
  profile = null;
  sequence = null;
  failing = {};
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockImplementation((command: string) => backend(command));
  useAppStore.setState({ dbBackend: "postgres", pgUser: "alice" });
  const stamps = { created_at: "", updated_at: "" };
  useCredentialProfilesStore.setState({
    profiles: [
      { id: PROFILE_A, name: "Core", username: "alice", sort_order: 0, ...stamps },
      { id: PROFILE_B, name: "Edge", username: "", sort_order: 1, ...stamps },
    ] as unknown as ReturnType<typeof useCredentialProfilesStore.getState>["profiles"],
  });
  useLoginSequenceStore.setState({
    sequences: [
      { id: SEQUENCE, name: "Enable", steps: "[]", sort_order: 0 },
    ] as unknown as ReturnType<typeof useLoginSequenceStore.getState>["sequences"],
  });
});

interface Opened {
  onSubmit: ReturnType<typeof vi.fn<(data: SessionFormData) => void>>;
  onCancel: ReturnType<typeof vi.fn<() => void>>;
}

function open(sessionId?: string, initial: Partial<SessionFormData> = {}): Opened {
  const onSubmit = vi.fn<(data: SessionFormData) => void>();
  const onCancel = vi.fn<() => void>();
  render(
    <SessionDialog
      title="Edit Session"
      folders={[FOLDER]}
      sessions={[]}
      defaultFolderId={FOLDER.id}
      sessionId={sessionId}
      initial={{ name: "core", hostname: "core.example", username: "admin", ...initial }}
      onSubmit={onSubmit}
      onCancel={onCancel}
      onManageCredentials={vi.fn()}
      onManageLoginSequences={vi.fn()}
    />,
  );
  return { onSubmit, onCancel };
}

const select = (id: string): HTMLButtonElement => {
  const element = document.getElementById(id);
  if (!(element instanceof HTMLButtonElement)) throw new Error(`no select ${id}`);
  return element;
};
const button = (name: string): HTMLButtonElement =>
  screen.getByRole<HTMLButtonElement>("button", { name });
const form = (): HTMLFormElement => {
  const element = document.querySelector("form");
  if (!element) throw new Error("no form");
  return element;
};

function pick(id: string, label: string): void {
  fireEvent.click(select(id));
  const option = screen.getByRole("option", { name: label });
  fireEvent.mouseDown(option);
  fireEvent.click(option);
}

async function opened(): Promise<void> {
  await waitFor(() => {
    expect(button("Save")).toBeEnabled();
  });
}

describe("a session that is there already", () => {
  it("takes no pick and no save before what is assigned has been read", async () => {
    let answer: (id: string | null) => void = () => undefined;
    vi.mocked(invoke).mockImplementation((command: string) =>
      command === "get_session_credential"
        ? new Promise((resolve) => {
            answer = resolve;
          })
        : backend(command),
    );
    const { onSubmit } = open(SESSION);
    expect(select("sd-credprofile")).toBeDisabled();
    expect(select("sd-loginseq")).toBeDisabled();
    expect(button("Save")).toBeDisabled();
    expect(form()).toHaveAttribute("aria-busy", "true");
    // An event that gets past the button saves nothing either.
    fireEvent.submit(form());
    expect(onSubmit).not.toHaveBeenCalled();

    await act(async () => {
      answer(PROFILE_A);
      await Promise.resolve();
    });
    await opened();
    expect(form()).toHaveAttribute("aria-busy", "false");
    expect(select("sd-credprofile")).toBeEnabled();
    expect(select("sd-loginseq")).toBeEnabled();
    expect(select("sd-credprofile")).toHaveTextContent("Core (alice)");
  });

  it("writes what was changed and nothing else, and then hands over the rest", async () => {
    profile = PROFILE_A;
    sequence = SEQUENCE;
    const { onSubmit } = open(SESSION);
    await opened();
    pick("sd-credprofile", "Edge");
    let before: [string, unknown][] = [];
    onSubmit.mockImplementation(() => {
      before = writes();
    });
    fireEvent.submit(form());
    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledTimes(1);
    });
    expect(before).toEqual([
      ["set_session_credential", { sessionId: SESSION, credentialProfileId: PROFILE_B }],
    ]);
    expect(onSubmit.mock.calls[0][0]).toMatchObject({
      name: "core",
      credentialProfileId: null,
      loginSequenceId: null,
      ownLogin: null,
    });
  });

  it("writes nothing where neither was changed", async () => {
    profile = PROFILE_A;
    const { onSubmit } = open(SESSION);
    await opened();
    fireEvent.submit(form());
    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledTimes(1);
    });
    expect(writes()).toEqual([]);
  });

  it("assigns what its row names where the user has assigned nothing", async () => {
    const { onSubmit } = open(SESSION, { loginSequenceId: SEQUENCE });
    await opened();
    expect(select("sd-loginseq")).toHaveTextContent("Enable");
    fireEvent.submit(form());
    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledTimes(1);
    });
    expect(writes()).toEqual([
      ["set_session_login_sequence", { sessionId: SESSION, loginSequenceId: SEQUENCE }],
    ]);
    expect(onSubmit.mock.calls[0][0].loginSequenceId).toBeNull();
  });

  it("keeps the assigned profile of a session that is switched to Telnet", async () => {
    profile = PROFILE_A;
    const { onSubmit } = open(SESSION);
    await opened();
    pick("sd-credprofile", "Edge");
    pick("sd-protocol", "Telnet");
    fireEvent.submit(form());
    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledTimes(1);
    });
    expect(writes()).toEqual([]);
  });

  it("stays open and says so where a pick cannot be saved, and writes the rest again", async () => {
    failing = { set_session_login_sequence: "canceling statement due to lock timeout" };
    const { onSubmit } = open(SESSION);
    await opened();
    pick("sd-credprofile", "Edge");
    pick("sd-loginseq", "Enable");
    fireEvent.submit(form());
    expect(await screen.findByRole("alert")).toHaveTextContent("lock timeout");
    expect(onSubmit).not.toHaveBeenCalled();
    // What was typed and picked is still there, and can be saved again.
    expect(select("sd-loginseq")).toHaveTextContent("Enable");
    expect(button("Save")).toBeEnabled();
    expect(button("Save")).toHaveFocus();

    failing = {};
    vi.mocked(invoke).mockClear();
    fireEvent.submit(form());
    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledTimes(1);
    });
    expect(screen.queryByRole("alert")).toBeNull();
    // The profile was saved the first time.
    expect(writes()).toEqual([
      ["set_session_login_sequence", { sessionId: SESSION, loginSequenceId: SEQUENCE }],
    ]);
  });

  it("takes no input and does not close while it saves", async () => {
    let written: () => void = () => undefined;
    vi.mocked(invoke).mockImplementation((command: string) =>
      command === "set_session_credential"
        ? new Promise((resolve) => {
            written = () => {
              resolve(null);
            };
          })
        : backend(command),
    );
    const { onSubmit, onCancel } = open(SESSION);
    await opened();
    pick("sd-credprofile", "Edge");
    fireEvent.submit(form());
    expect(button("Save")).toBeDisabled();
    expect(button("Cancel")).toBeDisabled();
    expect(document.getElementById("sd-name")).toBeDisabled();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(onCancel).not.toHaveBeenCalled();
    fireEvent.submit(form());
    expect(writes()).toHaveLength(1);

    await act(async () => {
      written();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledTimes(1);
    });
  });

  it("saves once where two submits come before it has rendered", async () => {
    const { onSubmit } = open(SESSION);
    await opened();
    pick("sd-credprofile", "Edge");
    // One batch: nothing is rendered between the two.
    act(() => {
      const submit = (): boolean =>
        form().dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      submit();
      submit();
    });
    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalled();
    });
    expect(writes()).toHaveLength(1);
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it("saves the rest where what is assigned cannot be read, and leaves that alone", async () => {
    failing = { get_session_credential: "User identity is not configured." };
    const { onSubmit } = open(SESSION, {
      credentialProfileId: PROFILE_A,
      loginSequenceId: SEQUENCE,
    });
    expect(await screen.findByRole("alert")).toHaveTextContent("User identity is not configured.");
    expect(select("sd-credprofile")).toBeDisabled();
    expect(select("sd-loginseq")).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "core-2" } });
    fireEvent.submit(form());
    expect(writes()).toEqual([]);
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit.mock.calls[0][0]).toMatchObject({
      name: "core-2",
      username: "admin",
      credentialProfileId: PROFILE_A,
      loginSequenceId: SEQUENCE,
    });
  });
});

describe("a session whose jump host of another user was deleted", () => {
  const HINT =
    "This session went through a jump host of another user and names none any more, as when that session is deleted. It is not connected to directly until you save it with a jump host of your own, or none.";

  function lost(answer: boolean): void {
    vi.mocked(invoke).mockImplementation((command: string, args?: unknown) =>
      command === "session_jump_host_lost"
        ? Promise.resolve(answer && (args as { id: string }).id === SESSION)
        : backend(command),
    );
  }

  it("says that it is not connected to until a jump host, or none, is saved", async () => {
    lost(true);
    open(SESSION, { jumpHostId: null });
    expect(await screen.findByText(HINT)).toBeInTheDocument();
  });

  it("says nothing of a session that has not lost one", async () => {
    lost(false);
    open(SESSION, { jumpHostId: null });
    await opened();
    expect(vi.mocked(invoke)).toHaveBeenCalledWith("session_jump_host_lost", { id: SESSION });
    expect(screen.queryByText(HINT)).not.toBeInTheDocument();
  });

  it("does not ask for a session that names a jump host, or a new one", async () => {
    lost(true);
    open(SESSION, { jumpHostId: "00000000-0000-4000-8000-0000000000d1" });
    await opened();
    open();
    expect(vi.mocked(invoke)).not.toHaveBeenCalledWith("session_jump_host_lost", expect.anything());
    expect(screen.queryByText(HINT)).not.toBeInTheDocument();
  });

  it("does not ask in SQLite mode", async () => {
    useAppStore.setState({ dbBackend: "sqlite", pgUser: null });
    lost(true);
    open(SESSION, { jumpHostId: null });
    await opened();
    expect(vi.mocked(invoke)).not.toHaveBeenCalledWith("session_jump_host_lost", expect.anything());
  });
});

describe("a new session", () => {
  it("is handed over with what was picked for it, apart from its row", () => {
    const { onSubmit } = open();
    // There is nothing to read for a session that is not there yet.
    expect(button("Save")).toBeEnabled();
    pick("sd-credprofile", "Edge");
    pick("sd-loginseq", "Enable");
    fireEvent.submit(form());
    expect(invoke).not.toHaveBeenCalled();
    expect(onSubmit.mock.calls[0][0]).toMatchObject({
      credentialProfileId: null,
      loginSequenceId: null,
      ownLogin: { credentialProfileId: PROFILE_B, loginSequenceId: SEQUENCE },
    });
  });

  it("has no profile over Telnet", () => {
    const { onSubmit } = open();
    pick("sd-credprofile", "Edge");
    pick("sd-protocol", "Telnet");
    fireEvent.submit(form());
    expect(onSubmit.mock.calls[0][0].ownLogin).toEqual({
      credentialProfileId: "",
      loginSequenceId: "",
    });
  });
});

describe("in SQLite mode", () => {
  it.each([SESSION, undefined])("the row names both, and nothing else is asked: %s", (id) => {
    useAppStore.setState({ dbBackend: "sqlite", pgUser: null });
    const { onSubmit } = open(id, { credentialProfileId: PROFILE_A });
    pick("sd-loginseq", "Enable");
    fireEvent.submit(form());
    expect(invoke).not.toHaveBeenCalled();
    expect(onSubmit.mock.calls[0][0]).toMatchObject({
      credentialProfileId: PROFILE_A,
      loginSequenceId: SEQUENCE,
      ownLogin: null,
    });
  });
});
