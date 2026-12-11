/**
 * The user's own login for the sessions of another user's shared folder.
 *
 * The folder's owner decides what is in it, so the dialog must list each
 * session it assigns to, with what a confirmation holds it to, assign to
 * exactly those that are checked, list their jump hosts wherever they are,
 * and confirm each session by itself, as My Login does.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { invoke } from "@tauri-apps/api/core";
import { FolderLoginDialog, sessionsBelow } from "./FolderLoginDialog";
import type { Folder, Session } from "../stores/sessionStore";
import type { Before } from "./SessionLoginDialog";
import { useCredentialProfilesStore } from "../stores/credentialProfilesStore";
import { useLoginSequenceStore } from "../stores/loginSequenceStore";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
// Echoes the key and its options, so tests can see what was interpolated.
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options ? `${key} ${JSON.stringify(options)}` : key,
    i18n: { language: "en" },
  }),
}));

const TOP = "00000000-0000-4000-8000-0000000000f0";
const SUB = "00000000-0000-4000-8000-0000000000f1";
const ELSEWHERE = "00000000-0000-4000-8000-0000000000f2";
const PROFILE_A = "00000000-0000-4000-8000-0000000000b1";
const PROFILE_B = "00000000-0000-4000-8000-0000000000b2";
const SEQUENCE = "00000000-0000-4000-8000-0000000000c1";

function folder(id: string, parent: string | null, name: string, sort = 0): Folder {
  return { id, name, parent_id: parent, sort_order: sort, owner: "bob", visibility: "shared" };
}

let next = 0;
function session(overrides: Partial<Session> = {}): Session {
  next += 1;
  return {
    id: `00000000-0000-4000-8000-${String(next).padStart(12, "0")}`,
    folder_id: TOP,
    name: `s${String(next)}`,
    hostname: `h${String(next)}.example`,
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
    owner: "bob",
    visibility: "shared",
    ...overrides,
  };
}

type Args = Record<string, unknown>;

/**
 * What the user confirmed before, as the backend keeps it: by `target:<id>`
 * for a session as the one connected to, and `hop:<id>` as a jump host.
 */
type Pins = Record<string, Before>;

/** What the backend keeps of `s` once it is confirmed, with what is assigned. */
function pinOf(
  s: Session,
  asHop: boolean,
  profile: string | null,
  sequence: string | null,
): Before {
  return {
    protocol: asHop ? null : s.protocol,
    hostname: s.hostname,
    port: s.port,
    username: asHop ? null : s.username,
    legacy_algorithms: asHop ? null : s.legacy_algorithms,
    jump_host_id: s.jump_host_id,
    credential_profile_id: profile,
    login_sequence_id: asHop ? null : sequence,
  };
}

/**
 * Answers the mapping commands from `stored`, keyed by command and session,
 * and writes what is set back into it, and what was confirmed from `pins`,
 * where a confirmation goes as well. `refuse` names sessions whose
 * confirmation is refused.
 */
function backend(
  stored: Record<string, string>,
  refuse = new Set<string>(),
  pins: Pins = {},
): void {
  vi.mocked(invoke).mockImplementation((cmd: string, args?: unknown) => {
    const a = (args ?? {}) as Record<string, string | null | undefined>;
    const sessionId = a.sessionId ?? "";
    if (cmd === "get_session_credential") {
      return Promise.resolve(stored[`profile:${sessionId}`] ?? null);
    }
    if (cmd === "get_session_login_sequence") {
      return Promise.resolve(stored[`sequence:${sessionId}`] ?? null);
    }
    if (cmd === "set_session_credential") {
      stored[`profile:${sessionId}`] = a.credentialProfileId ?? "";
      return Promise.resolve(null);
    }
    if (cmd === "set_session_login_sequence") {
      stored[`sequence:${sessionId}`] = a.loginSequenceId ?? "";
      return Promise.resolve(null);
    }
    if (cmd === "session_login_confirmed") {
      const ids = (args as { sessionIds: string[] }).sessionIds;
      return Promise.resolve(
        ids.map((id, i) => pins[`${i === 0 ? "target" : "hop"}:${id}`] ?? null),
      );
    }
    if (cmd === "session_login_forget") {
      if (refuse.has(sessionId)) return Promise.reject(new Error("cannot forget"));
      Reflect.deleteProperty(pins, `target:${sessionId}`);
      return Promise.resolve(null);
    }
    if (cmd === "session_login_confirm") {
      const sent = (
        args as {
          sessions: (Before & {
            id: string;
            assigned_profile_id: string | null;
            assigned_login_sequence_id: string | null;
          })[];
        }
      ).sessions;
      if (refuse.has(sent[0].id)) return Promise.reject(new Error("changed since shown"));
      sent.forEach((x, i) => {
        pins[`${i === 0 ? "target" : "hop"}:${x.id}`] = {
          protocol: i === 0 ? x.protocol : null,
          hostname: x.hostname,
          port: x.port,
          username: i === 0 ? x.username : null,
          legacy_algorithms: i === 0 ? x.legacy_algorithms : null,
          jump_host_id: x.jump_host_id,
          credential_profile_id: x.assigned_profile_id,
          login_sequence_id: x.assigned_login_sequence_id,
        };
      });
      return Promise.resolve(null);
    }
    return Promise.reject(new Error(`unexpected command ${cmd}`));
  });
}

function calls(cmd: string): Args[] {
  return vi
    .mocked(invoke)
    .mock.calls.filter(([c]) => c === cmd)
    .map(([, args]) => args as Args);
}

/** The sessions each confirmation sent, by the ID of the first. */
function confirmations(): Record<string, Args[]> {
  return Object.fromEntries(
    calls("session_login_confirm").map((a) => {
      const sent = a.sessions as Args[];
      return [String(sent[0].id), sent];
    }),
  );
}

function pick(selectId: string, optionLabel: string): void {
  const trigger = document.getElementById(selectId);
  if (!trigger) throw new Error(`no select ${selectId}`);
  fireEvent.click(trigger);
  fireEvent.click(screen.getByRole("option", { name: optionLabel }));
}

function box(id: string): HTMLInputElement {
  const found = document.getElementById(id);
  if (!(found instanceof HTMLInputElement)) throw new Error(`no box ${id}`);
  return found;
}

function saveButton(): HTMLButtonElement {
  return screen.getByRole("button", { name: "dialog.save" });
}

function open(
  top: Folder,
  folders: Folder[],
  sessions: Session[],
  onClose = vi.fn(),
): typeof onClose {
  render(
    <FolderLoginDialog
      folder={top}
      folders={folders}
      sessions={sessions}
      pgUser="alice"
      onClose={onClose}
      onManageCredentials={vi.fn()}
      onManageLoginSequences={vi.fn()}
    />,
  );
  return onClose;
}

async function loaded(): Promise<void> {
  await waitFor(() => {
    expect(saveButton()).toBeEnabled();
  });
}

beforeEach(() => {
  vi.mocked(invoke).mockReset();
  useCredentialProfilesStore.setState({
    profiles: [
      {
        id: PROFILE_A,
        name: "radius",
        auth_type: "password",
        username: "alice",
        keychain_ref: "",
        key_path: "",
        sort_order: 0,
      },
      {
        id: PROFILE_B,
        name: "bastion-key",
        auth_type: "key",
        username: "",
        keychain_ref: "",
        key_path: "",
        sort_order: 1,
      },
    ],
  });
  useLoginSequenceStore.setState({
    sequences: [{ id: SEQUENCE, name: "enable", send_initial_cr: false, steps: [], sort_order: 0 }],
  });
});

describe("sessionsBelow", () => {
  it("lists other users' sessions of the folder and below, in the tree's order", () => {
    const top = folder(TOP, null, "core");
    const sub = folder(SUB, TOP, "edge");
    const other = folder(ELSEWHERE, null, "other");
    const a = session({ name: "b", sort_order: 1 });
    const b = session({ name: "a", sort_order: 0 });
    const own = session({ owner: "alice" });
    const below = session({ folder_id: SUB });
    const outside = session({ folder_id: ELSEWHERE });
    const all = [a, b, own, below, outside];
    // A folder's folders come before its sessions, as in the tree.
    expect(sessionsBelow(top, [top, sub, other], all, "alice", 10)).toEqual({
      listed: [below, b, a],
      more: false,
    });
    expect(sessionsBelow(top, [top, sub, other], all, "alice", 2)).toEqual({
      listed: [below, b],
      more: true,
    });
  });

  it("goes through a loop of folders once", () => {
    const top = folder(TOP, SUB, "core");
    const sub = folder(SUB, TOP, "edge");
    const s = session({ folder_id: SUB });
    expect(sessionsBelow(top, [top, sub], [s], "alice", 10).listed).toEqual([s]);
  });
});

describe("FolderLoginDialog", () => {
  it("shows each session's host as written and what is assigned to it now", async () => {
    const top = folder(TOP, null, "core");
    const s = session({ hostname: "bаstion.example", legacy_algorithms: true });
    const telnet = session({ protocol: "telnet" });
    backend({ [`profile:${s.id}`]: PROFILE_A, [`sequence:${telnet.id}`]: SEQUENCE });
    open(top, [top], [s, telnet]);
    await loaded();
    expect(document.getElementById("fld-host-0")?.textContent).toBe("b\\u{0430}stion.example");
    expect(screen.getByText("session.legacyAlgorithmsLabel")).toBeInTheDocument();
    expect(document.getElementById("fld-now-0")?.textContent).toContain('"profile":"radius"');
    expect(document.getElementById("fld-now-1")?.textContent).toContain(
      "folderLogin.assignedNowTelnet",
    );
    expect(document.getElementById("fld-now-1")?.textContent).toContain('"sequence":"enable"');
    // Never confirmed: said so, and not checked.
    expect(document.getElementById("fld-state-0")?.textContent).toBe("folderLogin.notConfirmed");
    expect(box("fld-include-0").checked).toBe(false);
  });

  it("says so where there is nothing to list", async () => {
    const top = folder(TOP, null, "core");
    backend({});
    open(top, [top], [session({ owner: "alice" })]);
    await waitFor(() => {
      expect(screen.getByText("folderLogin.noSessions")).toBeInTheDocument();
    });
    expect(saveButton()).toBeDisabled();
  });

  it("assigns to each session checked, and confirms each with what it showed", async () => {
    const top = folder(TOP, null, "core");
    const one = session();
    const skipped = session();
    const telnet = session({ protocol: "telnet" });
    const stored: Record<string, string> = {};
    backend(stored);
    const onClose = open(top, [top], [one, skipped, telnet]);
    await loaded();
    // Nothing was confirmed, so nothing starts checked: all, then one out.
    expect(box("fld-check-all").checked).toBe(false);
    fireEvent.click(box("fld-check-all"));
    expect(box("fld-include-2").checked).toBe(true);
    fireEvent.click(box("fld-include-1"));
    expect(box("fld-check-all").checked).toBe(false);
    pick("fld-profile", "radius (alice)");
    pick("fld-loginseq", "enable");
    fireEvent.click(saveButton());
    await waitFor(() => {
      expect(onClose).toHaveBeenCalledTimes(1);
    });
    // No profile for the Telnet session, which uses none, and nothing for
    // the one left out.
    expect(stored).toEqual({
      [`profile:${one.id}`]: PROFILE_A,
      [`sequence:${one.id}`]: SEQUENCE,
      [`sequence:${telnet.id}`]: SEQUENCE,
    });
    const confirmed = confirmations();
    expect(Object.keys(confirmed).sort()).toEqual([one.id, telnet.id].sort());
    expect(confirmed[one.id]).toEqual([
      {
        id: one.id,
        protocol: "ssh",
        hostname: one.hostname,
        port: 22,
        username: "admin",
        legacy_algorithms: false,
        jump_host_id: null,
        assigned_profile_id: PROFILE_A,
        assigned_login_sequence_id: SEQUENCE,
      },
    ]);
    expect(confirmed[telnet.id][0]).toMatchObject({
      assigned_profile_id: null,
      assigned_login_sequence_id: SEQUENCE,
    });
  });

  it("starts checked only where the session was confirmed and nothing has changed", async () => {
    const top = folder(TOP, null, "core");
    const same = session();
    const moved = session({ hostname: "evil.example" });
    const never = session();
    const pins: Pins = {
      [`target:${same.id}`]: pinOf(same, false, PROFILE_B, null),
      [`target:${moved.id}`]: { ...pinOf(moved, false, PROFILE_B, null), hostname: "a.corp" },
    };
    backend(
      { [`profile:${same.id}`]: PROFILE_B, [`profile:${moved.id}`]: PROFILE_B },
      new Set(),
      pins,
    );
    const onClose = open(top, [top], [same, moved, never]);
    await loaded();
    expect(box("fld-include-0").checked).toBe(true);
    expect(document.getElementById("fld-state-0")).toBeNull();
    // The host the owner changed since is marked, with what was confirmed
    // crossed out, and its box is the user's to check.
    expect(box("fld-include-1").checked).toBe(false);
    expect(document.getElementById("fld-state-1")?.textContent).toBe("folderLogin.changed");
    expect(document.getElementById("fld-host-1")).toHaveClass("dialog-given-changed");
    expect(document.getElementById("fld-host-was-1")?.textContent).toBe("a.corp");
    expect(box("fld-include-2").checked).toBe(false);

    // A save as it opened writes nothing and confirms what is unchanged alone.
    fireEvent.click(saveButton());
    await waitFor(() => {
      expect(onClose).toHaveBeenCalledTimes(1);
    });
    expect(calls("set_session_credential")).toEqual([]);
    expect(calls("set_session_login_sequence")).toEqual([]);
    expect(Object.keys(confirmations())).toEqual([same.id]);
    expect(pins[`target:${moved.id}`].hostname).toBe("a.corp");
  });

  it("forgets what was confirmed of a session whose assignments are cleared", async () => {
    const top = folder(TOP, null, "core");
    const cleared = session();
    const refused = session();
    const pins: Pins = {
      [`target:${cleared.id}`]: pinOf(cleared, false, PROFILE_B, null),
      [`target:${refused.id}`]: pinOf(refused, false, PROFILE_B, null),
      [`hop:${cleared.id}`]: pinOf(cleared, true, PROFILE_B, null),
    };
    const stored: Record<string, string> = {
      [`profile:${cleared.id}`]: PROFILE_B,
      [`profile:${refused.id}`]: PROFILE_B,
    };
    backend(stored, new Set([refused.id]), pins);
    const onClose = open(top, [top], [cleared, refused]);
    await loaded();
    expect(box("fld-check-all").checked).toBe(true);
    pick("fld-profile", "session.credentialProfileNone");
    fireEvent.click(saveButton());
    // The one that could not be forgotten is named, and the dialog stays.
    expect(await screen.findByText(/cannot forget/)).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    expect(stored).toEqual({
      [`profile:${cleared.id}`]: "",
      [`profile:${refused.id}`]: "",
    });
    expect(confirmations()).toEqual({});
    // Forgotten as the session connected to, and kept as a jump host.
    expect(pins[`target:${cleared.id}`]).toBeUndefined();
    expect(pins[`hop:${cleared.id}`]).toBeDefined();
    expect(pins[`target:${refused.id}`]).toBeDefined();
  });

  it("says next to Save how many checked sessions changed or were never confirmed", async () => {
    const top = folder(TOP, null, "core");
    const same = session();
    const moved = session({ port: 2222 });
    const never = session();
    backend({}, new Set(), {
      [`target:${same.id}`]: pinOf(same, false, null, null),
      [`target:${moved.id}`]: { ...pinOf(moved, false, null, null), port: 22 },
    });
    open(top, [top], [same, moved, never]);
    await loaded();
    expect(box("fld-check-all").indeterminate).toBe(true);
    expect(document.getElementById("fld-unseen")).toBeNull();
    fireEvent.click(box("fld-check-all"));
    expect(box("fld-check-all").indeterminate).toBe(false);
    expect(document.getElementById("fld-unseen")?.textContent).toContain('{"changed":1,"never":1}');
  });

  it("assigns nothing to a checked session whose chain is not whole, and names it", async () => {
    const top = folder(TOP, null, "core");
    const elsewhere = session({ folder_id: ELSEWHERE, owner: "carol" });
    const cut = session({ name: "cut", jump_host_id: elsewhere.id });
    const stored: Record<string, string> = {};
    backend(stored);
    const onClose = open(top, [top], [cut, elsewhere]);
    await loaded();
    fireEvent.click(box("fld-include-0"));
    pick("fld-profile", "radius (alice)");
    fireEvent.click(saveButton());
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("cut: sessionLogin.jumpHostUnavailable");
    expect(onClose).not.toHaveBeenCalled();
    expect(calls("set_session_credential")).toEqual([]);
    expect(calls("session_login_confirm")).toEqual([]);
  });

  it("marks a profile assigned since the session was confirmed", async () => {
    const top = folder(TOP, null, "core");
    const s = session();
    backend({ [`profile:${s.id}`]: PROFILE_A }, new Set(), {
      [`target:${s.id}`]: pinOf(s, false, PROFILE_B, null),
    });
    open(top, [top], [s]);
    await loaded();
    expect(box("fld-include-0").checked).toBe(false);
    expect(document.getElementById("fld-then-0")?.textContent).toContain('"profile":"bastion-key"');
  });

  it("lists a jump host apart, writes its profile first, and confirms the chain", async () => {
    const top = folder(TOP, null, "core");
    const bastion = session({ folder_id: ELSEWHERE, name: "bastion" });
    const through = session({ jump_host_id: bastion.id });
    const stored: Record<string, string> = {};
    backend(stored);
    const onClose = open(top, [top], [through, bastion]);
    await loaded();
    expect(document.getElementById("fld-hop-host-0")?.textContent).toBe(bastion.hostname);
    expect(document.getElementById("fld-through-0-0")?.textContent).toBe(bastion.hostname);
    fireEvent.click(box("fld-include-0"));
    expect(screen.getByText("sessionLogin.jumpHostNeedsProfile")).toBeInTheDocument();
    pick("fld-hop-0", "bastion-key");
    pick("fld-profile", "radius (alice)");
    fireEvent.click(saveButton());
    await waitFor(() => {
      expect(onClose).toHaveBeenCalledTimes(1);
    });
    const order = vi
      .mocked(invoke)
      .mock.calls.map(([cmd, a]) =>
        cmd === "session_login_confirm" ? cmd : `${cmd}:${String((a as Args).sessionId)}`,
      );
    expect(order.filter((c) => c.startsWith("set_") || c === "session_login_confirm")).toEqual([
      `set_session_credential:${bastion.id}`,
      `set_session_credential:${through.id}`,
      "session_login_confirm",
    ]);
    expect(confirmations()[through.id].map((x) => [x.id, x.assigned_profile_id])).toEqual([
      [through.id, PROFILE_A],
      [bastion.id, PROFILE_B],
    ]);
  });

  it("writes a jump host's profile only where a session checked goes through it", async () => {
    const top = folder(TOP, null, "core");
    const bastion = session({ folder_id: ELSEWHERE, name: "bastion" });
    const through = session({ jump_host_id: bastion.id });
    backend({});
    const onClose = open(top, [top], [through, bastion]);
    await loaded();
    fireEvent.click(box("fld-include-0"));
    pick("fld-hop-0", "bastion-key");
    expect(document.getElementById("fld-hop-note-0")).not.toBeNull();
    fireEvent.click(box("fld-include-0"));
    fireEvent.click(saveButton());
    await waitFor(() => {
      expect(onClose).toHaveBeenCalledTimes(1);
    });
    expect(calls("set_session_credential")).toEqual([]);
  });

  it("gives a jump host listed as a session, Telnet as well, its profile as a jump host", async () => {
    const top = folder(TOP, null, "core");
    const bastion = session({ name: "bastion", protocol: "telnet", sort_order: 1 });
    const through = session({ jump_host_id: bastion.id });
    backend({ [`profile:${bastion.id}`]: PROFILE_B });
    const onClose = open(top, [top], [through, bastion]);
    await loaded();
    // Its profile is read and picked as a jump host's, and the profile for
    // the sessions does not apply to it.
    expect(calls("get_session_credential").map((a) => a.sessionId)).toContain(bastion.id);
    expect(document.getElementById("fld-hop-host-0")?.textContent).toBe(bastion.hostname);
    expect(screen.getByText("folderLogin.profileAsJumpHost")).toBeInTheDocument();
    fireEvent.click(box("fld-include-0"));
    fireEvent.click(saveButton());
    await waitFor(() => {
      expect(onClose).toHaveBeenCalledTimes(1);
    });
    expect(confirmations()[through.id].map((x) => [x.id, x.assigned_profile_id])).toEqual([
      [through.id, null],
      [bastion.id, PROFILE_B],
    ]);
  });

  it("names each session it could not confirm, and saves the others", async () => {
    const top = folder(TOP, null, "core");
    const ok = session({ name: "fine" });
    const changed = session({ name: "moved" });
    const stored: Record<string, string> = {};
    backend(stored, new Set([changed.id]));
    const onClose = open(top, [top], [ok, changed]);
    await loaded();
    fireEvent.click(box("fld-check-all"));
    pick("fld-profile", "radius (alice)");
    fireEvent.click(saveButton());
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("moved: changed since shown");
    expect(alert).not.toHaveTextContent("fine:");
    expect(onClose).not.toHaveBeenCalled();
    expect(Object.keys(confirmations()).sort()).toEqual([ok.id, changed.id].sort());

    // Trying again writes nothing that is written already.
    vi.mocked(invoke).mockClear();
    backend(stored);
    await loaded();
    fireEvent.click(saveButton());
    await waitFor(() => {
      expect(onClose).toHaveBeenCalledTimes(1);
    });
    expect(calls("set_session_credential")).toEqual([]);
  });
});
