import React, { useCallback, useRef, useState } from "react";
import { Trans, useTranslation } from "react-i18next";
import { hostAsWritten, hostTextAsWritten, typedAsWritten } from "../displayText";
import { useJustShown } from "../hooks/useJustShown";
import { DialogKeys } from "./DialogKeys";

export interface KbdInteractivePrompt {
  prompt: string;
  echo: boolean;
}

/** A host's request for answers (`KbdInteractivePayload` in Rust). */
export interface KbdInteractiveRequest {
  sessionId: string;
  /** The host that asks, the target or a jump host, as it was connected to. */
  host: string;
  port: number;
  /** The user the login is for. */
  username: string;
  // What follows is the host's own text.
  name: string;
  instructions: string;
  prompts: KbdInteractivePrompt[];
}

interface KbdInteractiveDialogProps {
  request: KbdInteractiveRequest;
  /** The answers, one for each question, or null where the user cancels. */
  onRespond: (sessionId: string, responses: string[] | null) => void;
}

/**
 * How much of the user name is shown, in characters. Another user can have
 * written it, in a shared session, and a long one would take the window.
 */
const MAX_USER_CHARS = 64;

/** How much of the host's texts is shown, in characters. */
const MAX_NAME_CHARS = 255;
const MAX_INSTRUCTIONS_CHARS = 4000;
const MAX_PROMPT_CHARS = 1000;

/**
 * Make a frame whose text does not fit a stop for Tab, so that it can be
 * scrolled with the keys. Where the text fits, which is nearly always, Tab
 * goes from field to field. Looked at once, as the prompt opens.
 */
function scrollableByKey(frame: HTMLElement | null): void {
  if (frame !== null && frame.scrollHeight > frame.clientHeight) frame.tabIndex = 0;
}

/**
 * Asks the user what a remote host asks in a keyboard-interactive login.
 *
 * The host writes the request's name, its instructions and its questions, and
 * could write them to read like the app's own text, or like another host's.
 * So the title and the first lines are the app's, with the host and the user
 * the login is for, which stay in sight while the questions scroll. All of
 * the host's is in a frame that it cannot draw out of, with the characters
 * that change how text displays written out.
 *
 * The answers are kept here. Each request needs a dialog of its own, by a
 * `key`: one that took another request over would hold what was typed for
 * the host before it.
 */
export function KbdInteractiveDialog({
  request,
  onRespond,
}: KbdInteractiveDialogProps): React.JSX.Element {
  const { t } = useTranslation();
  const [values, setValues] = useState<string[]>(() => request.prompts.map(() => ""));

  // A second click, Enter or Escape meant for the prompt before must neither
  // cancel this one nor answer it with nothing. What was entered here, as a
  // pasted code, is meant for it however soon it comes.
  const boxRef = useRef<HTMLDivElement>(null);
  const justShown = useJustShown(boxRef, request.sessionId);
  const handleCancel = useCallback(() => {
    if (justShown()) return;
    onRespond(request.sessionId, null);
  }, [justShown, onRespond, request.sessionId]);
  const handleSubmit = useCallback(
    (e: React.SyntheticEvent) => {
      e.preventDefault();
      if (justShown() && values.every((value) => value === "")) return;
      onRespond(request.sessionId, values);
    },
    [justShown, onRespond, request.sessionId, values],
  );

  const handleChange = useCallback((index: number, value: string) => {
    setValues((prev) => {
      const next = [...prev];
      next[index] = value;
      return next;
    });
  }, []);

  // A held Enter that answered the prompt before, another host's or a host
  // key's, must not answer this one with nothing typed.
  const handleKeyDown = useCallback((e: React.KeyboardEvent) => {
    if (e.key === "Enter" && e.repeat) e.preventDefault();
  }, []);

  const intro = [
    hostTextAsWritten(request.name, MAX_NAME_CHARS),
    hostTextAsWritten(request.instructions, MAX_INSTRUCTIONS_CHARS),
  ]
    .filter((text) => text !== "")
    .join("\n");

  return (
    <div className="dialog-overlay" role="presentation">
      <DialogKeys onEscape={handleCancel} />
      <div
        ref={boxRef}
        className="dialog dialog-fixed-ends"
        role="dialog"
        aria-modal="true"
        aria-labelledby="kbd-title"
        aria-describedby="kbd-host"
      >
        <h3 className="dialog-title" id="kbd-title">
          {t("kbdInteractive.title")}
        </h3>
        <div id="kbd-host">
          <p className="dialog-text dialog-quoted-value">
            {/* Escaped and unescaped as in the host key prompt: a host or
                user name cannot add markup. */}
            <Trans
              i18nKey="kbdInteractive.host"
              values={{ host: hostAsWritten(request.host), port: request.port }}
              components={{ 1: <strong /> }}
              tOptions={{ interpolation: { escapeValue: true } }}
              shouldUnescape
            />
          </p>
          {request.username !== "" && (
            <p className="dialog-text dialog-quoted-value">
              <Trans
                i18nKey="kbdInteractive.user"
                values={{ user: typedAsWritten(request.username, MAX_USER_CHARS) }}
                components={{ 1: <strong /> }}
                tOptions={{ interpolation: { escapeValue: true } }}
                shouldUnescape
              />
            </p>
          )}
          <p className="dialog-text">{t("kbdInteractive.fromHost")}</p>
        </div>
        <form onSubmit={handleSubmit} onKeyDown={handleKeyDown}>
          <div className="dialog-scrolled-middle">
            {intro !== "" && (
              <div
                className="dialog-given-value dialog-host-text"
                role="group"
                aria-label={t("kbdInteractive.hostText")}
                ref={scrollableByKey}
                dir="auto"
              >
                {intro}
              </div>
            )}
            {request.prompts.map((prompt, i) => {
              const id = `kbd-prompt-${String(i)}`;
              const question = hostTextAsWritten(prompt.prompt, MAX_PROMPT_CHARS);
              return (
                <div className="dialog-field" key={i}>
                  {question === "" ? (
                    <label htmlFor={id}>{t("kbdInteractive.answer", { number: i + 1 })}</label>
                  ) : (
                    <label
                      htmlFor={id}
                      className="dialog-given-value dialog-host-text dialog-host-question"
                      ref={scrollableByKey}
                      dir="auto"
                    >
                      {question}
                    </label>
                  )}
                  <input
                    id={id}
                    type={prompt.echo ? "text" : "password"}
                    value={values[i]}
                    onChange={(e) => {
                      handleChange(i, e.target.value);
                    }}
                    autoComplete="off"
                    autoFocus={i === 0}
                  />
                </div>
              );
            })}
          </div>
          <div className="dialog-actions">
            <button type="button" className="dialog-btn dialog-btn-cancel" onClick={handleCancel}>
              {t("kbdInteractive.cancel")}
            </button>
            <button type="submit" className="dialog-btn dialog-btn-primary">
              {t("kbdInteractive.submit")}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
