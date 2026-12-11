import React, { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { invoke } from "@tauri-apps/api/core";
import { DialogKeys } from "./DialogKeys";
import {
  jumpHostChain,
  type Folder,
  type JumpHostChain,
  type Session,
} from "../stores/sessionStore";
import { useCredentialProfilesStore } from "../stores/credentialProfilesStore";
import { useLoginSequenceStore } from "../stores/loginSequenceStore";
import { backendMessage } from "../backendMessage";
import { hostAsWritten, shownAsWritten, typedAsWritten } from "../displayText";
import { CustomSelect } from "./CustomSelect";
import { changedSince, type Before, type Shown } from "./SessionLoginDialog";

/** How much of a name, and of an owner's role name, is shown, as in **My Login**. */
const MAX_NAME_CHARS = 64;

/** The most sessions the dialog lists; a folder further down has the rest. */
export const MAX_FOLDER_LOGIN_SESSIONS = 200;

/** As many IDs as the backend answers for at a time (`MAX_SHOWN`). */
const MAX_ASKED = 11;

/** The pick that leaves what is assigned to each session as it is. */
const KEEP = "keep";

const NOTHING_CHANGED: ReadonlySet<Shown> = new Set<Shown>();

interface FolderLoginDialogProps {
  /** Another user's shared folder. */
  folder: Folder;
  folders: Folder[];
  sessions: Session[];
  /** The role the app connected as: its own sessions are not listed. */
  pgUser: string;
  onClose: () => void;
  onManageCredentials: () => void;
  onManageLoginSequences: () => void;
}

interface Listed {
  session: Session;
  chain: JumpHostChain;
}

/** What is assigned to a session: a credential profile and a login sequence, `""` for none. */
interface Mapping {
  profile: string;
  sequence: string;
}

type ById = Record<string, Before | undefined>;

/** What the user confirmed before, of each session as the one connected to and as a jump host. */
interface Confirmed {
  asTarget: ById;
  asHop: ById;
  /** What the user confirmed of a jump host that a session went on to then, and does not now. */
  wentOnTo: ById;
}

/**
 * The sessions of other users in `folder` and the folders below it, in the
 * order the window's tree lists them, a folder's folders before its
 * sessions, up to `max`, and whether there were more. The user's own
 * sessions there have the session dialog.
 */
export function sessionsBelow(
  folder: Folder,
  folders: Folder[],
  sessions: Session[],
  pgUser: string,
  max: number,
): { listed: Session[]; more: boolean } {
  const byOrder = <T extends { sort_order: number; name: string }>(a: T, b: T): number =>
    a.sort_order - b.sort_order || a.name.localeCompare(b.name);
  const subfolders = new Map<string, Folder[]>();
  for (const f of folders) {
    if (f.parent_id === null) continue;
    const list = subfolders.get(f.parent_id) ?? [];
    list.push(f);
    subfolders.set(f.parent_id, list);
  }
  const inFolder = new Map<string, Session[]>();
  for (const s of sessions) {
    const list = inFolder.get(s.folder_id) ?? [];
    list.push(s);
    inFolder.set(s.folder_id, list);
  }
  const listed: Session[] = [];
  // A loop of folders, which can be there from before a folder took only
  // its owner's items, is gone through once. A folder's sessions come after
  // its folders, so they are put on the stack first.
  const seen = new Set<string>();
  const stack: { id: string; sessions: boolean }[] = [{ id: folder.id, sessions: false }];
  for (let next = stack.pop(); next; next = stack.pop()) {
    if (next.sessions) {
      for (const s of (inFolder.get(next.id) ?? []).sort(byOrder)) {
        if (s.owner === pgUser) continue;
        if (listed.length === max) return { listed, more: true };
        listed.push(s);
      }
      continue;
    }
    if (seen.has(next.id)) continue;
    seen.add(next.id);
    stack.push({ id: next.id, sessions: true });
    const below = (subfolders.get(next.id) ?? []).sort(byOrder);
    for (let i = below.length - 1; i >= 0; i--) stack.push({ id: below[i].id, sessions: false });
  }
  return { listed, more: false };
}

/**
 * What the backend will hold a session to once it is confirmed: as
 * `beforeOf` in **My Login**, with what is assigned to it.
 */
function beforeOf(s: Session, asJumpHost: boolean, assigned: Mapping): Before {
  return {
    protocol: asJumpHost ? null : s.protocol,
    hostname: s.hostname,
    port: s.port,
    username: asJumpHost ? null : s.username,
    legacy_algorithms: asJumpHost ? null : s.legacy_algorithms,
    jump_host_id: s.jump_host_id,
    credential_profile_id: assigned.profile || null,
    login_sequence_id: asJumpHost ? null : assigned.sequence || null,
  };
}

/**
 * Whether a session or one of its jump hosts was never confirmed, and
 * whether one names something else now, or has something else assigned,
 * than the user confirmed: as `SessionPin::changes` and
 * `JumpHostPin::changes` hold them in the backend (`login_pins.rs`). A
 * profile counts for an SSH session, and for every jump host.
 */
function rowState(
  { session: s, chain }: Listed,
  saved: Record<string, Mapping>,
  confirmed: Confirmed,
): { never: boolean; changed: boolean; assignedChanged: boolean } {
  const before = confirmed.asTarget[s.id];
  const mapping = saved[s.id];
  const assignedChanged =
    before !== undefined &&
    ((s.protocol !== "telnet" && before.credential_profile_id !== (mapping.profile || null)) ||
      before.login_sequence_id !== (mapping.sequence || null));
  const hopsChanged = chain.hops.some((h) => {
    const b = confirmed.asHop[h.id];
    return (
      b !== undefined &&
      (changedSince(b, h, true).size > 0 ||
        b.credential_profile_id !== (saved[h.id].profile || null))
    );
  });
  const never = before === undefined || chain.hops.some((h) => !confirmed.asHop[h.id]);
  const changed =
    (before !== undefined && changedSince(before, s, false).size > 0) ||
    assignedChanged ||
    hopsChanged;
  return { never, changed, assignedChanged };
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// Nothing to do: Escape is taken, and leaves the dialog as it is.
// eslint-disable-next-line @typescript-eslint/no-empty-function
const stay = (): void => {};

/**
 * The user's own login for the sessions of another user's shared folder, in
 * PostgreSQL mode: **My Login** (`SessionLoginDialog.tsx`) for many sessions
 * at once.
 *
 * The folder's owner decides what is in it, so the dialog does not assign
 * to the folder: it lists each session it covers, other users' sessions in
 * the folder and below it as the window's tree has them, with everything the
 * backend holds a confirmed session to, and assigns to exactly those that
 * are checked. Each session's jump hosts are shown in its row with their
 * hosts and ports, and listed again below, each with a profile: a jump host
 * is not connected to without one, and it is connected to over SSH whatever
 * its own protocol. That pick is the profile of a jump host also where it is
 * listed as a session, and it is written only where a session that is
 * checked goes through it, or it is checked itself.
 *
 * As in **My Login**, what has changed since the user confirmed it is
 * marked, with what was confirmed crossed out, and a session that was never
 * confirmed says so. A box starts checked only where the session and its
 * jump hosts were confirmed, nothing has changed since and the chain is
 * whole: checking any other is the user's look at it. Each session shows
 * what is assigned to it now, and a pick leaves it as it is unless one is
 * made.
 *
 * Saving writes what was picked and then confirms each session, with its
 * jump hosts, as the dialog showed it and with what is assigned to it, as
 * **My Login** does (`login_pins.rs`). Each session is confirmed by itself:
 * one that has been changed since the dialog opened, or that cannot be
 * confirmed, is named with the reason, and the others are confirmed. Nothing
 * is confirmed where nothing is assigned. What another user wrote is shown
 * as **My Login** shows it.
 */
export function FolderLoginDialog({
  folder,
  folders,
  sessions,
  pgUser,
  onClose,
  onManageCredentials,
  onManageLoginSequences,
}: FolderLoginDialogProps): React.JSX.Element {
  const { t } = useTranslation();
  // The sessions and their chains are taken as they are when the dialog
  // opens: what is confirmed is what was shown.
  const [{ rows, more, hops, hopIds }] = useState(() => {
    const below = sessionsBelow(folder, folders, sessions, pgUser, MAX_FOLDER_LOGIN_SESSIONS);
    const listed = below.listed.map(
      (s): Listed => ({ session: s, chain: jumpHostChain(s, sessions) }),
    );
    // Every jump host of a session listed, once, also where it is listed
    // as a session itself.
    const found = new Map<string, Session>();
    for (const r of listed) for (const hop of r.chain.hops) found.set(hop.id, hop);
    return {
      rows: listed,
      more: below.more,
      hops: [...found.values()],
      hopIds: new Set(found.keys()),
    };
  });

  const credentialProfiles = useCredentialProfilesStore((s) => s.profiles);
  const loginSequences = useLoginSequenceStore((s) => s.sequences);

  // What is assigned to each session listed and each jump host, by ID, as
  // read when the dialog opened and as written since.
  const [saved, setSaved] = useState<Record<string, Mapping> | null>(null);
  const [confirmed, setConfirmed] = useState<Confirmed>({ asTarget: {}, asHop: {}, wentOnTo: {} });
  const [included, setIncluded] = useState<Record<string, boolean>>({});
  const [profilePick, setProfilePick] = useState(KEEP);
  const [sequencePick, setSequencePick] = useState(KEEP);
  const [hopPicks, setHopPicks] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [failures, setFailures] = useState<{ name: string; why: string }[]>([]);
  const locked = saved === null || saving;
  const saveButton = useRef<HTMLButtonElement>(null);
  const checkAll = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!saving && (error || failures.length > 0) && saved) saveButton.current?.focus();
  }, [saving, error, failures, saved]);

  const checkedCount = rows.filter((r) => included[r.session.id]).length;
  // **All** shows as partly checked where some sessions are and some not.
  useEffect(() => {
    if (checkAll.current) {
      checkAll.current.indeterminate = checkedCount > 0 && checkedCount < rows.length;
    }
  }, [checkedCount, rows.length]);

  useEffect(() => {
    let cancelled = false;
    const rowIds = new Set(rows.map((r) => r.session.id));
    const load = async (): Promise<[Record<string, Mapping>, Confirmed]> => {
      const read = async (s: Session): Promise<[string, Mapping]> => {
        // A jump host is connected to over SSH, with a profile, whatever its
        // own protocol; a Telnet session by itself uses none.
        const profile =
          s.protocol !== "telnet" || hopIds.has(s.id)
            ? await invoke<string | null>("get_session_credential", { sessionId: s.id })
            : null;
        const sequence = rowIds.has(s.id)
          ? await invoke<string | null>("get_session_login_sequence", { sessionId: s.id })
          : null;
        return [s.id, { profile: profile ?? "", sequence: sequence ?? "" }];
      };
      const all = [...rows.map((r) => r.session), ...hops.filter((h) => !rowIds.has(h.id))];
      const mappings = Object.fromEntries(await Promise.all(all.map(read)));
      // The backend answers for the first ID as the session connected to,
      // and for the others as jump hosts.
      const asTarget: ById = {};
      const asHop: ById = {};
      await Promise.all(
        rows.map(async ({ session: s, chain }) => {
          const before = await invoke<(Before | null)[]>("session_login_confirmed", {
            sessionIds: [s.id, ...chain.hops.map((h) => h.id)],
          });
          asTarget[s.id] = before[0] ?? undefined;
          chain.hops.forEach((h, i) => {
            asHop[h.id] = before[i + 1] ?? undefined;
          });
        }),
      );
      // Where a session went on to another jump host when it was confirmed,
      // that one is shown by what the user confirmed of it, which its row
      // need not name any more.
      const now = new Map<string, string | null>(
        [...rows.map((r) => r.session), ...hops].map((s) => [s.id, s.jump_host_id]),
      );
      const earlier = new Set<string>();
      for (const [id, before] of [...Object.entries(asTarget), ...Object.entries(asHop)]) {
        const was = before?.jump_host_id;
        if (was && was !== now.get(id)) earlier.add(was);
      }
      const wentOnTo: ById = {};
      const ids = [...earlier];
      const first = rows.length > 0 ? rows[0].session.id : null;
      for (let i = 0; first !== null && i < ids.length; i += MAX_ASKED - 1) {
        const part = ids.slice(i, i + MAX_ASKED - 1);
        const answers = await invoke<(Before | null)[]>("session_login_confirmed", {
          sessionIds: [first, ...part],
        });
        part.forEach((id, j) => {
          wentOnTo[id] = answers[j + 1] ?? undefined;
        });
      }
      return [mappings, { asTarget, asHop, wentOnTo }];
    };
    load().then(
      ([mappings, before]) => {
        if (cancelled) return;
        setSaved(mappings);
        setConfirmed(before);
        setHopPicks(Object.fromEntries(hops.map((hop) => [hop.id, mappings[hop.id].profile])));
        // Checked from the start only where there is nothing to look at:
        // confirmed, unchanged and whole.
        setIncluded(
          Object.fromEntries(
            rows.map((r) => {
              const state = rowState(r, mappings, before);
              return [r.session.id, r.chain.complete && !state.never && !state.changed];
            }),
          ),
        );
      },
      (err: unknown) => {
        if (!cancelled) setError(errorText(err));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [rows, hops, hopIds]);

  const profileName = (id: string | null): string => {
    if (!id) return t("folderLogin.none");
    return credentialProfiles.find((x) => x.id === id)?.name ?? t("folderLogin.unknown");
  };
  const sequenceName = (id: string | null): string => {
    if (!id) return t("folderLogin.none");
    return loginSequences.find((x) => x.id === id)?.name ?? t("folderLogin.unknown");
  };

  // A jump host's pick counts where a session that is checked, and is saved,
  // goes through it, or it is checked itself. A session whose chain is not
  // whole is not saved.
  const hopInUse = (id: string): boolean =>
    included[id] ||
    rows.some(
      (r) => included[r.session.id] && r.chain.complete && r.chain.hops.some((h) => h.id === id),
    );

  const handleSubmit = (e: React.SyntheticEvent): void => {
    e.preventDefault();
    if (!saved || saving) return;
    setError("");
    setFailures([]);
    setSaving(true);
    // What has been written so far, so that trying again writes only the rest.
    const done: Record<string, Mapping> = Object.fromEntries(
      Object.entries(saved).map(([id, a]) => [id, { ...a }]),
    );
    const nowConfirmed: Confirmed = {
      asTarget: { ...confirmed.asTarget },
      asHop: { ...confirmed.asHop },
      wentOnTo: confirmed.wentOnTo,
    };
    const failed: { name: string; why: string }[] = [];
    const save = async (): Promise<void> => {
      // The jump hosts first: the sessions through them are confirmed with
      // what they have.
      for (const hop of hops) {
        const pick = hopPicks[hop.id] ?? "";
        if (!hopInUse(hop.id) || pick === done[hop.id].profile) continue;
        await invoke("set_session_credential", {
          sessionId: hop.id,
          credentialProfileId: pick || null,
        });
        done[hop.id].profile = pick;
      }
      // A session whose chain goes on to a jump host that is not shown here
      // cannot be connected to, so nothing is assigned to it or confirmed.
      const chosen = rows.filter((r) => {
        if (!included[r.session.id]) return false;
        if (r.chain.complete) return true;
        failed.push({ name: r.session.name, why: t("sessionLogin.jumpHostUnavailable") });
        return false;
      });
      const writeFailed = new Set<string>();
      for (const { session: s } of chosen) {
        try {
          const now = done[s.id];
          // A jump host's profile is the one picked for it as a jump host.
          const takesProfile = s.protocol !== "telnet" && !hopIds.has(s.id);
          if (takesProfile && profilePick !== KEEP && profilePick !== now.profile) {
            await invoke("set_session_credential", {
              sessionId: s.id,
              credentialProfileId: profilePick || null,
            });
            now.profile = profilePick;
          }
          if (sequencePick !== KEEP && sequencePick !== now.sequence) {
            await invoke("set_session_login_sequence", {
              sessionId: s.id,
              loginSequenceId: sequencePick || null,
            });
            now.sequence = sequencePick;
          }
        } catch (err) {
          writeFailed.add(s.id);
          failed.push({ name: s.name, why: errorText(err) });
        }
      }
      for (const { session: s, chain } of chosen) {
        if (writeFailed.has(s.id)) continue;
        const shown = [s, ...chain.hops];
        const assigned = shown.map((x, i) => ({
          // No profile for a Telnet session by itself; a jump host has one.
          profile: i === 0 && s.protocol === "telnet" ? "" : done[x.id].profile,
          sequence: i === 0 ? done[x.id].sequence : "",
        }));
        try {
          // Nothing is confirmed where nothing is assigned, and what was
          // confirmed of the session is forgotten, as in My Login.
          if (!assigned.some((a) => a.profile || a.sequence)) {
            await invoke("session_login_forget", { sessionId: s.id });
            nowConfirmed.asTarget[s.id] = undefined;
            continue;
          }
          await invoke("session_login_confirm", {
            sessions: shown.map((x, i) => ({
              id: x.id,
              protocol: x.protocol,
              hostname: x.hostname,
              port: x.port,
              username: x.username,
              legacy_algorithms: x.legacy_algorithms,
              jump_host_id: x.jump_host_id,
              assigned_profile_id: assigned[i].profile || null,
              assigned_login_sequence_id: assigned[i].sequence || null,
            })),
          });
          shown.forEach((x, i) => {
            const before = beforeOf(x, i > 0, assigned[i]);
            if (i === 0) nowConfirmed.asTarget[x.id] = before;
            else nowConfirmed.asHop[x.id] = before;
          });
        } catch (err) {
          failed.push({ name: s.name, why: errorText(err) });
        }
      }
    };
    save().then(
      () => {
        if (failed.length === 0) {
          onClose();
          return;
        }
        setSaved(done);
        setConfirmed(nowConfirmed);
        setFailures(failed);
        setSaving(false);
      },
      (err: unknown) => {
        setSaved(done);
        setConfirmed(nowConfirmed);
        setSaving(false);
        setError(errorText(err));
      },
    );
  };

  const profileOptions = [
    { value: "", label: t("session.credentialProfileNone") },
    ...credentialProfiles.map((p) => ({
      value: p.id,
      label: p.username ? `${p.name} (${p.username})` : p.name,
    })),
  ];
  const keep = { value: KEEP, label: t("folderLogin.keep") };

  const given = (isChanged: boolean, grow = false): string =>
    `dialog-given-value${isChanged ? " dialog-given-changed" : ""}${grow ? " dialog-field-grow" : ""}`;
  // What was confirmed before, crossed out, under a value that is another now.
  const was = (isChanged: boolean, value: string, id?: string): React.JSX.Element | null =>
    isChanged ? (
      <del className="dialog-given-was" dir="ltr" id={id}>
        {value || "—"}
      </del>
    ) : null;
  // The jump host a session went on to when it was confirmed, where it goes
  // on to another now: by the host and port the user confirmed of it, or by
  // its ID where they confirmed nothing of it.
  const wasJumpHost = (
    before: Before | undefined,
    changes: ReadonlySet<Shown>,
  ): React.JSX.Element | null => {
    const id = before?.jump_host_id;
    if (!id || !changes.has("jumpHost")) return null;
    const old = confirmed.wentOnTo[id];
    return was(
      true,
      old ? `${hostAsWritten(old.hostname)}  ${String(old.port)}` : hostAsWritten(id),
    );
  };
  // Of the sessions checked and saved, how many a save confirms that the user has not
  // confirmed as they are now: the one place that says what checking them,
  // and **All**, does to those that were never confirmed or have changed.
  const checkedStates = saved
    ? rows
        .filter((r) => included[r.session.id] && r.chain.complete)
        .map((r) => rowState(r, saved, confirmed))
    : [];
  const unseen = {
    changed: checkedStates.filter((x) => !x.never && x.changed).length,
    never: checkedStates.filter((x) => x.never).length,
  };

  return (
    <div className="dialog-overlay" role="presentation">
      <DialogKeys onEscape={saving ? stay : onClose} />
      <div
        className="dialog dialog-wide"
        role="dialog"
        aria-modal="true"
        aria-labelledby="fld-title"
      >
        <h3 className="dialog-title dialog-quoted-text" id="fld-title">
          {t("folderLogin.title", { name: shownAsWritten(folder.name, MAX_NAME_CHARS) })}
        </h3>
        <p className="dialog-info dialog-quoted-text">
          {t("folderLogin.info", { owner: shownAsWritten(folder.owner, MAX_NAME_CHARS) })}
        </p>
        <p className="dialog-info">{t("folderLogin.checkedNote")}</p>
        <form onSubmit={handleSubmit}>
          {rows.length === 0 ? (
            <p className="dialog-info">{t("folderLogin.noSessions")}</p>
          ) : (
            <>
              <label className="dialog-checkbox-label">
                <input
                  type="checkbox"
                  id="fld-check-all"
                  ref={checkAll}
                  checked={checkedCount === rows.length}
                  disabled={locked}
                  onChange={(e) => {
                    const on = e.target.checked;
                    setIncluded(Object.fromEntries(rows.map((r) => [r.session.id, on])));
                  }}
                />
                {t("folderLogin.checkAll")}
              </label>
              <ul className="folder-login-list" aria-label={t("folderLogin.sessionsHeading")}>
                {rows.map((row, i) => {
                  const { session: s, chain } = row;
                  const ssh = s.protocol !== "telnet";
                  const now = saved?.[s.id];
                  const before = confirmed.asTarget[s.id];
                  const changed = before ? changedSince(before, s, false) : NOTHING_CHANGED;
                  const state = saved ? rowState(row, saved, confirmed) : null;
                  const n = String(i);
                  return (
                    <li className="folder-login-session" key={s.id}>
                      <label className="dialog-checkbox-label dialog-quoted-text">
                        <input
                          type="checkbox"
                          id={`fld-include-${n}`}
                          checked={included[s.id] ?? false}
                          disabled={locked}
                          onChange={(e) => {
                            const on = e.target.checked;
                            setIncluded((x) => ({ ...x, [s.id]: on }));
                          }}
                        />
                        {shownAsWritten(s.name, MAX_NAME_CHARS)}
                        {s.owner !== folder.owner &&
                          ` (${t("folderLogin.owner", { owner: shownAsWritten(s.owner, MAX_NAME_CHARS) })})`}
                      </label>
                      {state?.never && (
                        <p className="dialog-field-note dialog-warning" id={`fld-state-${n}`}>
                          {t("folderLogin.notConfirmed")}
                        </p>
                      )}
                      {state && !state.never && state.changed && (
                        <p className="dialog-field-note dialog-warning" id={`fld-state-${n}`}>
                          {t("folderLogin.changed")}
                        </p>
                      )}
                      <div className="dialog-row">
                        <output
                          className={given(changed.has("protocol"))}
                          dir="ltr"
                          aria-label={t("session.protocolLabel")}
                        >
                          {hostAsWritten(s.protocol, 16)}
                        </output>
                        <output
                          id={`fld-host-${n}`}
                          className={given(changed.has("hostname"), true)}
                          dir="ltr"
                          aria-label={t("session.hostnameLabel")}
                        >
                          {hostAsWritten(s.hostname)}
                        </output>
                        <output
                          className={given(changed.has("port"))}
                          dir="ltr"
                          aria-label={t("session.portLabel")}
                        >
                          {String(s.port)}
                        </output>
                      </div>
                      {was(changed.has("protocol"), hostAsWritten(before?.protocol ?? "", 16))}
                      {was(
                        changed.has("hostname"),
                        hostAsWritten(before?.hostname ?? ""),
                        `fld-host-was-${n}`,
                      )}
                      {was(changed.has("port"), String(before?.port ?? ""))}
                      <output
                        className={given(changed.has("username"))}
                        dir="ltr"
                        aria-label={t("session.usernameLabel")}
                      >
                        {typedAsWritten(s.username)}
                      </output>
                      {was(changed.has("username"), typedAsWritten(before?.username ?? ""))}
                      {ssh && (s.legacy_algorithms || changed.has("legacy")) && (
                        <p
                          className={`dialog-field-note dialog-warning${changed.has("legacy") ? " dialog-given-changed" : ""}`}
                        >
                          {s.legacy_algorithms
                            ? t("session.legacyAlgorithmsLabel")
                            : t("folderLogin.legacyOffNow")}
                        </p>
                      )}
                      {wasJumpHost(before, changed)}
                      {chain.hops.map((hop, j) => {
                        const hopBefore = confirmed.asHop[hop.id];
                        const hopChanged = hopBefore
                          ? changedSince(hopBefore, hop, true)
                          : NOTHING_CHANGED;
                        return (
                          <div className="dialog-field-note dialog-quoted-text" key={hop.id}>
                            {t("folderLogin.through", {
                              name: shownAsWritten(hop.name, MAX_NAME_CHARS),
                            })}{" "}
                            <output
                              id={`fld-through-${n}-${String(j)}`}
                              className={given(hopChanged.has("hostname"))}
                              dir="ltr"
                              aria-label={t("session.hostnameLabel")}
                            >
                              {hostAsWritten(hop.hostname)}
                            </output>{" "}
                            <output
                              className={given(hopChanged.has("port"))}
                              dir="ltr"
                              aria-label={t("session.portLabel")}
                            >
                              {String(hop.port)}
                            </output>
                            {was(
                              hopChanged.has("hostname"),
                              hostAsWritten(hopBefore?.hostname ?? ""),
                            )}
                            {was(hopChanged.has("port"), String(hopBefore?.port ?? ""))}
                            {wasJumpHost(hopBefore, hopChanged)}
                          </div>
                        );
                      })}
                      {ssh && !chain.complete && (
                        <p className="dialog-field-note dialog-warning">
                          {t("sessionLogin.jumpHostUnavailable")}
                        </p>
                      )}
                      {now && (
                        <p className="dialog-field-note" id={`fld-now-${n}`}>
                          {ssh
                            ? t("folderLogin.assignedNow", {
                                profile: profileName(now.profile),
                                sequence: sequenceName(now.sequence),
                              })
                            : t("folderLogin.assignedNowTelnet", {
                                sequence: sequenceName(now.sequence),
                              })}
                        </p>
                      )}
                      {before && state?.assignedChanged && (
                        <del className="dialog-given-was" id={`fld-then-${n}`}>
                          {ssh
                            ? t("folderLogin.assignedThen", {
                                profile: profileName(before.credential_profile_id),
                                sequence: sequenceName(before.login_sequence_id),
                              })
                            : t("folderLogin.assignedThenTelnet", {
                                sequence: sequenceName(before.login_sequence_id),
                              })}
                        </del>
                      )}
                      {hopIds.has(s.id) && (
                        <p className="dialog-field-note">{t("folderLogin.profileAsJumpHost")}</p>
                      )}
                    </li>
                  );
                })}
              </ul>
            </>
          )}
          {more && (
            <p className="dialog-info dialog-warning">
              {t("folderLogin.more", { count: MAX_FOLDER_LOGIN_SESSIONS })}
            </p>
          )}
          {hops.map((hop, i) => {
            const n = String(i);
            const hopBefore = confirmed.asHop[hop.id];
            const hopChanged = hopBefore ? changedSince(hopBefore, hop, true) : NOTHING_CHANGED;
            const inUse = hopInUse(hop.id);
            const pick = hopPicks[hop.id] ?? "";
            const savedProfile = saved?.[hop.id]?.profile;
            const profileThen = hopBefore?.credential_profile_id ?? null;
            return (
              <div className="dialog-field" key={hop.id}>
                <label htmlFor={`fld-hop-${n}`} className="dialog-quoted-text">
                  {t("sessionLogin.jumpHostProfileLabel", {
                    name: shownAsWritten(hop.name, MAX_NAME_CHARS),
                  })}
                </label>
                <div className="dialog-row">
                  <output
                    id={`fld-hop-host-${n}`}
                    className={given(hopChanged.has("hostname"), true)}
                    dir="ltr"
                    aria-label={t("session.hostnameLabel")}
                  >
                    {hostAsWritten(hop.hostname)}
                  </output>
                  <output
                    className={given(hopChanged.has("port"))}
                    dir="ltr"
                    aria-label={t("session.portLabel")}
                  >
                    {String(hop.port)}
                  </output>
                </div>
                {was(hopChanged.has("hostname"), hostAsWritten(hopBefore?.hostname ?? ""))}
                {was(hopChanged.has("port"), String(hopBefore?.port ?? ""))}
                <CustomSelect
                  id={`fld-hop-${n}`}
                  value={pick}
                  onChange={(v) => {
                    setHopPicks((p) => ({ ...p, [hop.id]: v }));
                  }}
                  options={profileOptions}
                  disabled={locked || !inUse}
                />
                {hopBefore &&
                  savedProfile !== undefined &&
                  profileThen !== (savedProfile || null) && (
                    <del className="dialog-given-was">
                      {t("folderLogin.hopAssignedThen", { profile: profileName(profileThen) })}
                    </del>
                  )}
                {saved && inUse && !pick && (
                  <p className="dialog-field-note">{t("sessionLogin.jumpHostNeedsProfile")}</p>
                )}
                {saved && inUse && pick !== savedProfile && (
                  <p className="dialog-field-note dialog-warning" id={`fld-hop-note-${n}`}>
                    {t("folderLogin.hopNote")}
                  </p>
                )}
              </div>
            );
          })}
          {rows.some((r) => r.session.protocol !== "telnet" && !hopIds.has(r.session.id)) && (
            <div className="dialog-field">
              <label htmlFor="fld-profile">{t("session.credentialProfileLabel")}</label>
              <div className="dialog-row">
                <div className="dialog-field-grow">
                  <CustomSelect
                    id="fld-profile"
                    value={profilePick}
                    onChange={setProfilePick}
                    options={[keep, ...profileOptions]}
                    disabled={locked}
                  />
                </div>
                <button type="button" className="dialog-btn" onClick={onManageCredentials}>
                  {t("credentialProfiles.manageLink")}
                </button>
              </div>
            </div>
          )}
          <div className="dialog-field">
            <label htmlFor="fld-loginseq">{t("session.loginSequenceLabel")}</label>
            <div className="dialog-row">
              <div className="dialog-field-grow">
                <CustomSelect
                  id="fld-loginseq"
                  value={sequencePick}
                  onChange={setSequencePick}
                  options={[
                    keep,
                    { value: "", label: t("session.loginSequenceNone") },
                    ...loginSequences.map((s) => ({ value: s.id, label: s.name })),
                  ]}
                  disabled={locked}
                />
              </div>
              <button type="button" className="dialog-btn" onClick={onManageLoginSequences}>
                {t("loginSequences.manageLink")}
              </button>
            </div>
          </div>
          {error && (
            <p className="dialog-error" role="alert">
              {backendMessage(error, t)}
            </p>
          )}
          {failures.length > 0 && (
            <div className="dialog-error dialog-quoted-text" role="alert">
              <p>{t("folderLogin.failed", { count: failures.length })}</p>
              <ul>
                {failures.map((f, i) => (
                  <li key={String(i)}>
                    {shownAsWritten(f.name, MAX_NAME_CHARS)}: {backendMessage(f.why, t)}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {unseen.changed + unseen.never > 0 && (
            <p className="dialog-info dialog-warning" role="status" id="fld-unseen">
              {t("folderLogin.unseen", { changed: unseen.changed, never: unseen.never })}
            </p>
          )}
          <div className="dialog-actions">
            <button
              type="button"
              className="dialog-btn dialog-btn-cancel"
              onClick={onClose}
              disabled={saving}
            >
              {t("dialog.cancel")}
            </button>
            <button
              type="submit"
              className="dialog-btn dialog-btn-primary"
              disabled={locked || rows.length === 0}
              ref={saveButton}
            >
              {t("dialog.save")}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
