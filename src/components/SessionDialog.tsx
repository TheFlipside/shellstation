import React, { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { flushSync } from "react-dom";
import { useTranslation } from "react-i18next";
import { DialogKeys } from "./DialogKeys";
import { backendMessage } from "../backendMessage";
import { hostAsWritten, listedName, messageAsWritten } from "../displayText";
import { readOwnLogin, writeOwnLogin, type OwnLogin } from "../ownLogin";
import type { Folder, Session } from "../stores/sessionStore";
import { jumpHostChoices } from "../stores/sessionStore";
import { useAppStore } from "../stores/appStore";
import { useHighlightStore } from "../stores/highlightStore";
import { useCredentialProfilesStore } from "../stores/credentialProfilesStore";
import { useLoginSequenceStore } from "../stores/loginSequenceStore";
import { SESSION_ICON_KEYS, SessionIconComponent } from "./SessionIcons";
import { CustomSelect } from "./CustomSelect";

export interface SessionFormData {
  folderId: string;
  name: string;
  hostname: string;
  port: number;
  protocol: string;
  username: string;
  tags: string;
  icon: string;
  jumpHostId: string | null;
  highlightProfileId: string | null;
  credentialProfileId: string | null;
  loginSequenceId: string | null;
  legacyAlgorithms: boolean;
  /**
   * For a new session in PostgreSQL mode, what the user picked for it: its
   * row names neither, and they are assigned once it is there. `null`
   * otherwise.
   */
  ownLogin: OwnLogin | null;
}

interface SessionDialogProps {
  title: string;
  folders: Folder[];
  sessions: Session[];
  defaultFolderId: string;
  sessionId?: string;
  initial?: Partial<SessionFormData>;
  onSubmit: (data: SessionFormData) => void;
  onCancel: () => void;
  onManageCredentials: () => void;
  onManageLoginSequences: () => void;
}

function errorText(err: unknown): string {
  return messageAsWritten(err instanceof Error ? err.message : String(err));
}

// Nothing to do: Escape is taken, and leaves the dialog as it is.
// eslint-disable-next-line @typescript-eslint/no-empty-function
const stay = (): void => {};

/**
 * The form of a session, for a new one and for one of the user's own.
 *
 * In PostgreSQL mode the credential profile and the login sequence are saved
 * by the dialog itself, for a session that is there already, before it hands
 * over the rest. It stays open while it does, takes no input and does not
 * close, and says so where it cannot. Where what is assigned cannot be read,
 * as without a user identity, the two cannot be changed and the rest can.
 */
export function SessionDialog({
  title,
  folders,
  sessions,
  defaultFolderId,
  sessionId,
  initial,
  onSubmit,
  onCancel,
  onManageCredentials,
  onManageLoginSequences,
}: SessionDialogProps): React.JSX.Element {
  const { t } = useTranslation();
  const isPg = useAppStore((s) => s.dbBackend) === "postgres";
  const pgUser = useAppStore((s) => s.pgUser);
  const [folderId, setFolderId] = useState(() => {
    const preferred = initial?.folderId ?? defaultFolderId;
    if (folders.some((f) => f.id === preferred)) return preferred;
    return folders[0]?.id ?? "";
  });
  const [name, setName] = useState(initial?.name ?? "");
  const [hostname, setHostname] = useState(initial?.hostname ?? "");
  const [protocol, setProtocol] = useState(initial?.protocol ?? "ssh");
  const [port, setPort] = useState(
    String(initial?.port ?? (initial?.protocol === "telnet" ? 23 : 22)),
  );
  const [tags, setTags] = useState(initial?.tags ?? "");
  const [icon, setIcon] = useState(initial?.icon ?? "desktop");
  const [jumpHostId, setJumpHostId] = useState(initial?.jumpHostId ?? "");
  const [highlightProfileId, setHighlightProfileId] = useState(initial?.highlightProfileId ?? "");
  const [username, setUsername] = useState(initial?.username ?? "");
  const [credentialProfileId, setCredentialProfileId] = useState(
    initial?.credentialProfileId ?? "",
  );
  const [loginSequenceId, setLoginSequenceId] = useState(initial?.loginSequenceId ?? "");
  const [legacyAlgorithms, setLegacyAlgorithms] = useState(initial?.legacyAlgorithms ?? false);

  // In PostgreSQL mode the profile and the sequence are the user's own choice
  // and are kept by session (`src/ownLogin.ts`). What is assigned to a session
  // that is there already is read first, and neither can be picked before:
  // the answer would replace the pick. `assigned` is what was read, and
  // `notRead` says why it could not be.
  const [assigned, setAssigned] = useState<OwnLogin | null>(null);
  const [notRead, setNotRead] = useState("");
  const hasOwnLogin = isPg && sessionId !== undefined;
  const reading = hasOwnLogin && assigned === null && notRead === "";
  const loginLocked = hasOwnLogin && assigned === null;

  useEffect(() => {
    if (!isPg || sessionId === undefined) return;
    let cancelled = false;
    readOwnLogin(sessionId).then(
      (own) => {
        if (cancelled) return;
        setAssigned(own);
        // Where the user has assigned none, the one the row names stands:
        // a connect goes by it as well.
        if (own.credentialProfileId) setCredentialProfileId(own.credentialProfileId);
        if (own.loginSequenceId) setLoginSequenceId(own.loginSequenceId);
      },
      (err: unknown) => {
        if (!cancelled) setNotRead(errorText(err));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [isPg, sessionId]);

  // In PostgreSQL mode, whether the session went through another user's jump
  // host that has been deleted since: it is not connected to until a jump
  // host, or none, is saved for it here (`jump_host_watch.rs`).
  const [jumpHostLost, setJumpHostLost] = useState(false);
  const namesNoJumpHost = !initial?.jumpHostId;
  useEffect(() => {
    if (!isPg || sessionId === undefined || !namesNoJumpHost) return;
    let cancelled = false;
    invoke<boolean>("session_jump_host_lost", { id: sessionId }).then(
      (lost) => {
        if (!cancelled) setJumpHostLost(lost);
      },
      () => {
        // The connect says so as well.
      },
    );
    return () => {
      cancelled = true;
    };
  }, [isPg, sessionId, namesNoJumpHost]);

  const highlightProfiles = useHighlightStore((s) => s.profiles);
  const credentialProfiles = useCredentialProfilesStore((s) => s.profiles);
  const loginSequences = useLoginSequenceStore((s) => s.sequences);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  // The same, for a second submit that comes before the dialog has rendered.
  const savingRef = useRef(false);
  // Why the last save of the user's own login failed.
  const [notSaved, setNotSaved] = useState("");
  const saveButton = useRef<HTMLButtonElement>(null);

  // Saving disables what had the focus. After a save that failed it is given
  // to the button, next to the message that says so.
  useEffect(() => {
    if (!saving && notSaved) saveButton.current?.focus();
  }, [saving, notSaved]);

  const handleSubmit = (e: React.SyntheticEvent): void => {
    e.preventDefault();
    if (reading || savingRef.current) return;
    setError("");
    setNotSaved("");
    // The name and the host are required fields, and the webview does not
    // send a form with one of them empty: it says so at the field. One with
    // spaces alone is as empty, so it is emptied and the webview asked to
    // say the same of it.
    const noName = !name.trim();
    const noHost = !hostname.trim();
    if (noName || noHost) {
      flushSync(() => {
        if (noName) setName("");
        if (noHost) setHostname("");
      });
      if (e.currentTarget instanceof HTMLFormElement) e.currentTarget.reportValidity();
      return;
    }
    if (!folderId) {
      setError(t("session.noFolder"));
      return;
    }
    const portNum = Number(port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      setError(t("session.portRange"));
      return;
    }

    const isTelnet = protocol === "telnet";
    // In PostgreSQL mode a save leaves the row naming no profile and no
    // sequence, except where the user's own could not be read: what the row
    // names stays then, since nothing is assigned in its place.
    const inRow = !isPg
      ? { profile: credentialProfileId || null, sequence: loginSequenceId || null }
      : notRead
        ? {
            profile: initial?.credentialProfileId ?? null,
            sequence: initial?.loginSequenceId ?? null,
          }
        : { profile: null, sequence: null };
    // A session with a profile keeps no user name of its own. Where the
    // user's own profile could not be read, the name stays as the field has
    // it; a connect with a profile does not go by it.
    const keepsUsername = protocol === "ssh" && (!credentialProfileId || notRead !== "");
    const data: SessionFormData = {
      folderId,
      name: name.trim(),
      hostname: hostname.trim(),
      port: portNum,
      protocol,
      username: keepsUsername ? username.trim() : "",
      tags,
      icon,
      jumpHostId: isTelnet ? null : jumpHostId || null,
      highlightProfileId: highlightProfileId || null,
      credentialProfileId: isTelnet ? null : inRow.profile,
      loginSequenceId: inRow.sequence,
      legacyAlgorithms: protocol === "ssh" ? legacyAlgorithms : false,
      ownLogin:
        isPg && !hasOwnLogin
          ? { credentialProfileId: isTelnet ? "" : credentialProfileId, loginSequenceId }
          : null,
    };
    if (!hasOwnLogin || assigned === null) {
      onSubmit(data);
      return;
    }

    // What the user picked comes before the session's row, which from then
    // on names neither: a pick that cannot be saved leaves the row as it is,
    // and the dialog open with the reason. A Telnet session has no profile,
    // and what was assigned to it stays.
    const done: OwnLogin = { ...assigned };
    savingRef.current = true;
    setSaving(true);
    writeOwnLogin(
      sessionId,
      {
        credentialProfileId: isTelnet ? assigned.credentialProfileId : credentialProfileId,
        loginSequenceId,
      },
      done,
    ).then(
      () => {
        onSubmit(data);
      },
      (err: unknown) => {
        setAssigned(done);
        savingRef.current = false;
        setSaving(false);
        setNotSaved(errorText(err));
      },
    );
  };

  return (
    <div className="dialog-overlay" role="presentation">
      <DialogKeys onEscape={saving ? stay : onCancel} />
      <div
        className="dialog dialog-wide"
        role="dialog"
        aria-modal="true"
        aria-labelledby="sd-title"
      >
        <h3 className="dialog-title" id="sd-title">
          {title}
        </h3>
        <form onSubmit={handleSubmit} aria-busy={reading || saving}>
          {/* While its save is under way the form takes nothing: what was
              typed then would be no part of the save. */}
          <fieldset className="dialog-fieldset" disabled={saving}>
            <div className="dialog-field">
              <label htmlFor="sd-folder">{t("session.folderLabel")}</label>
              <CustomSelect
                id="sd-folder"
                value={folderId}
                onChange={setFolderId}
                options={folders.map((f) => ({ value: f.id, label: listedName(f.name) }))}
              />
            </div>
            <div className="dialog-field">
              <label htmlFor="sd-name">{t("session.nameLabel")}</label>
              <input
                id="sd-name"
                type="text"
                value={name}
                onChange={(e) => {
                  setName(e.target.value);
                }}
                placeholder={t("session.namePlaceholder")}
                required
                autoFocus
              />
            </div>
            <div className="dialog-field">
              <label>{t("session.iconLabel")}</label>
              <div className="icon-picker">
                {SESSION_ICON_KEYS.map((key) => (
                  <button
                    key={key}
                    type="button"
                    className={`icon-picker-btn${icon === key ? " icon-picker-btn-active" : ""}`}
                    onClick={() => {
                      setIcon(key);
                    }}
                    title={t(`session.icon_${key}`)}
                  >
                    <SessionIconComponent iconKey={key} />
                  </button>
                ))}
              </div>
            </div>
            <div className="dialog-field">
              <label htmlFor="sd-protocol">{t("session.protocolLabel")}</label>
              <CustomSelect
                id="sd-protocol"
                value={protocol}
                onChange={(v) => {
                  setProtocol(v);
                  if (v === "telnet") {
                    setPort((prev) => (prev === "22" ? "23" : prev));
                  } else {
                    setPort((prev) => (prev === "23" ? "22" : prev));
                  }
                }}
                options={[
                  { value: "ssh", label: "SSH" },
                  { value: "telnet", label: "Telnet" },
                ]}
              />
            </div>
            <div className="dialog-row">
              <div className="dialog-field dialog-field-grow">
                <label htmlFor="sd-host">{t("session.hostnameLabel")}</label>
                <input
                  id="sd-host"
                  type="text"
                  value={hostname}
                  onChange={(e) => {
                    setHostname(e.target.value);
                  }}
                  placeholder={t("session.hostnamePlaceholder")}
                  required
                />
              </div>
              <div className="dialog-field dialog-field-small">
                <label htmlFor="sd-port">{t("session.portLabel")}</label>
                <input
                  id="sd-port"
                  type="number"
                  value={port}
                  onChange={(e) => {
                    setPort(e.target.value);
                    setError("");
                  }}
                />
              </div>
            </div>
            {protocol === "ssh" && (
              <>
                <div className="dialog-field">
                  <label htmlFor="sd-credprofile">{t("session.credentialProfileLabel")}</label>
                  <div className="dialog-row">
                    <div className="dialog-field-grow">
                      <CustomSelect
                        id="sd-credprofile"
                        value={credentialProfileId}
                        onChange={setCredentialProfileId}
                        disabled={loginLocked}
                        options={[
                          { value: "", label: t("session.credentialProfileNone") },
                          ...credentialProfiles.map((p) => ({
                            value: p.id,
                            label: p.username ? `${p.name} (${p.username})` : p.name,
                          })),
                        ]}
                      />
                    </div>
                    <button type="button" className="dialog-btn" onClick={onManageCredentials}>
                      {t("credentialProfiles.manageLink")}
                    </button>
                  </div>
                </div>
                {(!credentialProfileId || notRead) && (
                  <div className="dialog-field">
                    <label htmlFor="sd-username">{t("session.usernameLabel")}</label>
                    <input
                      id="sd-username"
                      type="text"
                      value={username}
                      onChange={(e) => {
                        setUsername(e.target.value);
                      }}
                      placeholder={t("session.usernamePlaceholder")}
                    />
                    <span className="dialog-hint">{t("session.usernameHintKbd")}</span>
                  </div>
                )}
                <div className="dialog-field">
                  <label htmlFor="sd-jump">{t("session.jumpHostLabel")}</label>
                  <CustomSelect
                    id="sd-jump"
                    value={jumpHostId}
                    onChange={setJumpHostId}
                    options={[
                      { value: "", label: t("session.jumpHostNone") },
                      ...jumpHostChoices(sessions, sessionId, jumpHostId, isPg, pgUser).map(
                        (s) => ({
                          value: s.id,
                          label: `${listedName(s.name)} (${hostAsWritten(s.hostname)})`,
                        }),
                      ),
                    ]}
                  />
                  {jumpHostLost && (
                    <span className="dialog-hint dialog-warning" role="note">
                      {t("session.jumpHostLostHint")}
                    </span>
                  )}
                </div>
                <div className="dialog-field">
                  <label
                    htmlFor="sd-legacy-algos"
                    className="dialog-checkbox-label"
                    title={t("session.legacyAlgorithmsHint")}
                  >
                    <input
                      id="sd-legacy-algos"
                      type="checkbox"
                      checked={legacyAlgorithms}
                      onChange={(e) => {
                        setLegacyAlgorithms(e.target.checked);
                      }}
                    />
                    {t("session.legacyAlgorithmsLabel")}
                  </label>
                </div>
              </>
            )}
            <div className="dialog-field">
              <label htmlFor="sd-highlight">{t("session.highlightProfileLabel")}</label>
              <CustomSelect
                id="sd-highlight"
                value={highlightProfileId}
                onChange={setHighlightProfileId}
                options={[
                  { value: "", label: t("session.highlightProfileNone") },
                  ...highlightProfiles.map((p) => ({
                    value: p.id,
                    label: p.name,
                  })),
                ]}
              />
            </div>
            <div className="dialog-field">
              <label htmlFor="sd-loginseq">{t("session.loginSequenceLabel")}</label>
              <div className="dialog-row">
                <div className="dialog-field-grow">
                  <CustomSelect
                    id="sd-loginseq"
                    value={loginSequenceId}
                    onChange={setLoginSequenceId}
                    disabled={loginLocked}
                    options={[
                      { value: "", label: t("session.loginSequenceNone") },
                      ...loginSequences.map((s) => ({
                        value: s.id,
                        label: s.name,
                      })),
                    ]}
                  />
                </div>
                <button type="button" className="dialog-btn" onClick={onManageLoginSequences}>
                  {t("loginSequences.manageLink")}
                </button>
              </div>
            </div>
            <div className="dialog-field">
              <label htmlFor="sd-tags">{t("session.tagsLabel")}</label>
              <input
                id="sd-tags"
                type="text"
                value={tags}
                onChange={(e) => {
                  setTags(e.target.value);
                }}
                placeholder={t("session.tagsPlaceholder")}
              />
              <p className="dialog-field-note">{t("session.tagsJumpHostNote")}</p>
            </div>
          </fieldset>
          {notRead && (
            <p className="dialog-error" role="alert">
              {t("session.loginNotRead", { error: backendMessage(notRead, t) })}
            </p>
          )}
          {(error || notSaved) && (
            <p className="dialog-error" role="alert">
              {error || backendMessage(notSaved, t)}
            </p>
          )}
          <div className="dialog-actions">
            <button
              type="button"
              className="dialog-btn dialog-btn-cancel"
              onClick={onCancel}
              disabled={saving}
            >
              {t("dialog.cancel")}
            </button>
            <button
              type="submit"
              className="dialog-btn dialog-btn-primary"
              disabled={reading || saving}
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
