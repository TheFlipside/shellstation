import i18n from "./i18n";
import { DISPLAY_CONTROL_RE } from "./displayText";
import { useTerminalStore } from "./stores/terminalStore";
import { useToastStore } from "./stores/toastStore";

/**
 * The event the backend sends to a session's tab when session logging is on
 * but this session has no log: its file or its directory could not be
 * created, too many logs are still being written, or the log was given up
 * later, because its file stopped taking writes. The backend sends it once
 * and without a payload: with the session's first output for a log that
 * could not be created, and later for one that was given up. The reason is
 * in the application log.
 */
export function sessionNotLoggedEvent(sessionId: string): string {
  return `terminal-log-failed-${sessionId}`;
}

/** How much of a session name the notice quotes, in characters. */
const MAX_NAME_CHARS = 64;

/**
 * A tab title as the notice quotes it. A title is a session name, which can
 * come from a shared database or be typed with anything in it, and can be
 * 255 characters long: the notice quotes it without the characters that
 * change how a name displays (`DISPLAY_CONTROL_RE`),
 * and cut short, so that a name can neither reorder the warning nor bury
 * it. A name can still hold a quotation mark and words of its own, as it
 * can in its tab; the warning itself always follows it.
 */
export function nameForNotice(title: string): string {
  return textForNotice(title, MAX_NAME_CHARS);
}

/**
 * Any text a notice quotes that someone else can have a say in, such as a
 * backend's error, which can quote a host or user name another user wrote:
 * without the characters that change how text displays, and cut at
 * `maxChars` characters, with an ellipsis where it was cut.
 */
export function textForNotice(text: string, maxChars: number): string {
  // By code point, so that a cut never splits a surrogate pair.
  const chars = Array.from(text.replace(DISPLAY_CONTROL_RE, ""));
  if (chars.length <= maxChars) return chars.join("");
  return `${chars.slice(0, maxChars).join("")}…`;
}

/**
 * Say that a session goes on without a log, naming its tab. The session
 * works as usual, so nothing else would tell: the user would only find out
 * when looking for the log. The notice stays until it is dismissed, so that
 * it is not missed while the user is typing, or with toasts set to close
 * after a second. A tab that is gone by now gets none.
 *
 * The toast store shows the same sticky toast once, so while a notice is up,
 * another session with the same name gets none of its own: a reconnect, but
 * also a second tab of the same session.
 */
export function showSessionNotLoggedNotice(sessionId: string): void {
  const tab = useTerminalStore.getState().tabs.find((t) => t.id === sessionId);
  if (!tab) return;
  useToastStore
    .getState()
    .addToast(i18n.t("terminal.notLogged", { name: nameForNotice(tab.title) }), "warning", {
      sticky: true,
    });
}
