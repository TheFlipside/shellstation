import type { TFunction } from "i18next";

/**
 * What the backend answers where another transaction kept a statement from a
 * lock in the shared database. The same sentence as `LOCK_HELD` in
 * `src-tauri/src/db/postgres.rs`, by which it is known here.
 */
export const LOCK_HELD =
  "Another change to the same data in the database is not finished yet. Please try again in a moment.";

/**
 * What the backend answers where the server ended a statement before it was
 * done, as one that took too long. The same sentence as `STATEMENT_STOPPED`
 * there.
 */
export const STATEMENT_STOPPED =
  "The database stopped this request, most often because it took too long. Please try again, and tell your database administrator if it keeps happening.";

/** The sentences the app has words for in its own language, each with its key. */
const KNOWN = [
  [LOCK_HELD, "common.databaseBusy"],
  [STATEMENT_STOPPED, "common.databaseStopped"],
] as const;

/** The backend's words for a step that failed, such as `Failed to rename folder: `. */
const STEP = "Failed to ";
const STEP_RE = /^Failed to [A-Za-z_ ]+: $/;

/**
 * `text` without the steps at its end, of which there can be several, as one
 * command can fail inside another. One that has a quotation mark names an
 * item, as a line of an import does, and stays.
 */
function withoutSteps(text: string): string {
  let rest = text;
  for (let at = rest.lastIndexOf(STEP); at >= 0; at = rest.lastIndexOf(STEP)) {
    if (!STEP_RE.test(rest.slice(at))) break;
    rest = rest.slice(0, at);
  }
  return rest;
}

/**
 * An error of the backend as it is shown: in the app's language where it is
 * one the app has words for, and as it is otherwise. The backend's errors
 * are in English and mostly say what a server, a host or a file system said.
 * These say what to do, so they are ones to be understood.
 *
 * The backend's words for the step that failed are left out, as the user
 * knows what they did. What else is around the sentence stays, such as the
 * name of the item that a line of an import is about.
 */
export function backendMessage(message: string, t: TFunction): string {
  return KNOWN.reduce((shown, [sentence, key]) => {
    // What is around the sentence, wherever it is. The steps are before it.
    const around = shown.split(sentence);
    return around
      .map((text, i) => (i < around.length - 1 ? withoutSteps(text) : text))
      .join(t(key));
  }, message);
}
