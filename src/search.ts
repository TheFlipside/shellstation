/**
 * The session search, made in the window over the folders and sessions it
 * holds already (`folders` and `sessions` of the session store), which are
 * what the tree shows.
 *
 * It asks the database for nothing, so it neither waits nor fails: a search
 * used to be statements against the database, in PostgreSQL mode against
 * the shared one, which went through every row the user can see for every
 * search, could be held up by another user's lock or by how much other
 * users share, and could not be called off once sent. Here a search that a
 * later text replaces is called off between two rows (`searchTree`).
 *
 * What is found is as before: the query is looked for anywhere in a
 * folder's name, and in a session's name, host, user name or one of its
 * tags, whatever the case, in any script, and taken as written.
 */

import type { Folder, Session } from "./stores/sessionStore";

/** What a search found, in the order the tree lists them. */
export interface SearchResults {
  folders: Folder[];
  sessions: Session[];
}

/**
 * How far a search looks into a name, a host or a user name, in characters
 * (code points). The app's commands take 255 bytes of each; a longer text is
 * another user's, or a file's, and need not be gone through to its end for
 * every search.
 */
export const TEXT_LOOKED_AT = 4096;

/**
 * The longest text of a session's tags that a search reads as a JSON list,
 * in UTF-8 bytes, as the backend stores it. The app's commands take 1024
 * characters of tags.
 */
export const TAGS_READ_AS_A_LIST = 65_536;

/**
 * How far a search looks into tags that it does not read as a list, in
 * characters: one more than can be read as one.
 */
export const TAGS_LOOKED_AT = TAGS_READ_AS_A_LIST + 1;

/**
 * How many rows a search compares before the window's other work has its
 * turn. A turn is a timer, which the browser holds back some 4 ms once
 * timers follow one another, so the rows between turns are many: short
 * ones take a few milliseconds this way.
 */
export const ROWS_COMPARED_AT_A_TIME = 4096;

/** How much text, in UTF-16 units, a search compares before that. */
const TEXT_COMPARED_AT_A_TIME = 1 << 20;

const FINAL_SIGMA = String.fromCodePoint(0x3c2);
const SIGMA = String.fromCodePoint(0x3c3);

/**
 * Characters beyond ASCII as `foldedChar` has them, once each is asked for,
 * up to `FOLDED_KEPT_AT_MOST` of them. In PostgreSQL mode other users write
 * the texts a search goes through, which could hold every character there
 * is; past the limit a character is folded each time.
 */
const foldedBeyondAscii = new Map<number, string>();
const FOLDED_KEPT_AT_MOST = 65_536;

/**
 * How far into the query a search looks, in characters. The search field
 * takes 200 UTF-16 units (`MAX_QUERY_LENGTH` in `SearchField.tsx`), which
 * are no more characters; this holds whatever else calls the store.
 */
export const QUERY_LOOKED_AT = 200;

/**
 * `ch`, one code point, as a search compares it: its lower case, so that a
 * search ignores case.
 *
 * By the character, and not by the text as a whole, so that what a letter
 * becomes does not go by its neighbours, and a text is as many characters
 * folded as it was before. A character whose lower case is more than one
 * character is its first: that is `İ` (U+0130) alone, which is then found by
 * `i`. The sigma that Greek writes at the end of a word is a sigma, which is
 * the lower case of the one capital the two have.
 *
 * Nothing else is made alike. `ß` is not `ss`, and a letter with an accent
 * is not the letter and a combining accent. `toLowerCase` goes by no locale.
 */
export function foldedChar(ch: string): string {
  const code = ch.codePointAt(0) ?? 0;
  if (code < 0x80) {
    return code >= 0x41 && code <= 0x5a ? String.fromCharCode(code + 0x20) : ch;
  }
  let folded = foldedBeyondAscii.get(code);
  if (folded === undefined) {
    const lower = ch.toLowerCase();
    const first = String.fromCodePoint(lower.codePointAt(0) ?? code);
    folded = first === FINAL_SIGMA ? SIGMA : first;
    if (foldedBeyondAscii.size < FOLDED_KEPT_AT_MOST) foldedBeyondAscii.set(code, folded);
  }
  return folded;
}

// eslint-disable-next-line no-control-regex
const ASCII_ONLY = /^[\u0000-\u007f]*$/;

/** The first `limit` characters of `text`, each as `foldedChar` has it. */
export function foldedPrefix(text: string, limit = Infinity): string {
  // Text of ASCII alone has a character for each UTF-16 unit, and its
  // `toLowerCase` is that of each character.
  const head = text.length > limit ? text.slice(0, limit) : text;
  if (ASCII_ONLY.test(head)) return head.toLowerCase();
  let folded = "";
  let count = 0;
  for (const ch of text) {
    if (count >= limit) break;
    folded += foldedChar(ch);
    count += 1;
  }
  return folded;
}

/** Whether `text` takes no more than `max` bytes in UTF-8. */
function fitsInUtf8(text: string, max: number): boolean {
  // A UTF-16 unit is one to three bytes; a pair of them is four.
  if (text.length > max) return false;
  if (text.length * 3 <= max) return true;
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    bytes += unit < 0x80 ? 1 : unit < 0x800 ? 2 : unit >= 0xd800 && unit <= 0xdfff ? 2 : 3;
    if (bytes > max) return false;
  }
  return true;
}

/**
 * The query as a search looks for it, folded, as far as `QUERY_LOOKED_AT`;
 * `null` for a query with a NUL in it, which finds nothing, since no name,
 * host, user name or tag has one.
 */
export function searchNeedle(query: string): string | null {
  return query.includes("\0") ? null : foldedPrefix(query, QUERY_LOOKED_AT);
}

/** Whether a folder named `name` is found: by its own name, as far as `TEXT_LOOKED_AT`. */
export function findsFolderNamed(needle: string, name: string): boolean {
  return foldedPrefix(name, TEXT_LOOKED_AT).includes(needle);
}

/**
 * Whether one of a session's tags has the query in it. `tags` is the text
 * the session holds them as: a JSON list of texts, each of which is looked
 * at by itself, so that the query is found neither in the list's own
 * brackets, quotation marks and commas nor across two tags. An element that
 * is no text is not looked at. Text that is no JSON list, as an import's
 * empty text, is looked at as it is, which is how the session dialog shows
 * it; so is text longer than `TAGS_READ_AS_A_LIST`, as far as
 * `TAGS_LOOKED_AT`.
 */
export function findsInATag(needle: string, tags: string): boolean {
  if (fitsInUtf8(tags, TAGS_READ_AS_A_LIST)) {
    let list: unknown;
    try {
      list = JSON.parse(tags);
    } catch {
      list = undefined;
    }
    if (Array.isArray(list)) {
      return list.some((tag) => typeof tag === "string" && foldedPrefix(tag).includes(needle));
    }
  }
  return foldedPrefix(tags, TAGS_LOOKED_AT).includes(needle);
}

/**
 * Whether a session is found: by its name, host or user name, each as far
 * as `TEXT_LOOKED_AT`, or by one of its tags, and not by the name of its
 * folder.
 */
export function findsSession(needle: string, session: Session): boolean {
  return (
    foldedPrefix(session.name, TEXT_LOOKED_AT).includes(needle) ||
    foldedPrefix(session.hostname, TEXT_LOOKED_AT).includes(needle) ||
    foldedPrefix(session.username, TEXT_LOOKED_AT).includes(needle) ||
    findsInATag(needle, session.tags)
  );
}

/** Lets the window's other work run, such as typing into the search field. */
function otherWorksTurn(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * What a search for `query` finds among `folders` and `sessions`, in their
 * order; `null` where `wanted` says, at one of the pauses, that it is no
 * longer wanted.
 *
 * The rows are compared a number of them at a time
 * (`ROWS_COMPARED_AT_A_TIME`, or less where they are long), and between
 * those the window's other work has its turn: in PostgreSQL mode other
 * users decide how many rows there are, and the field takes what is typed
 * meanwhile. A row is compared in one piece, and how long that takes goes
 * by how far a search looks into its texts, not by how long they are.
 */
export async function searchTree(
  query: string,
  folders: readonly Folder[],
  sessions: readonly Session[],
  wanted: () => boolean,
): Promise<SearchResults | null> {
  const needle = searchNeedle(query);
  if (needle === null) return { folders: [], sessions: [] };
  let rows = 0;
  let text = 0;
  /** After a row with `compared` units of text; false once the search is not wanted. */
  const took = async (compared: number): Promise<boolean> => {
    rows += 1;
    text += compared;
    if (rows < ROWS_COMPARED_AT_A_TIME && text < TEXT_COMPARED_AT_A_TIME) return true;
    rows = 0;
    text = 0;
    await otherWorksTurn();
    return wanted();
  };
  const lookedAt = (value: string, limit: number) => Math.min(value.length, 2 * limit);

  const foundFolders: Folder[] = [];
  for (const folder of folders) {
    if (findsFolderNamed(needle, folder.name)) foundFolders.push(folder);
    if (!(await took(lookedAt(folder.name, TEXT_LOOKED_AT)))) return null;
  }
  const foundSessions: Session[] = [];
  for (const session of sessions) {
    if (findsSession(needle, session)) foundSessions.push(session);
    const compared =
      lookedAt(session.name, TEXT_LOOKED_AT) +
      lookedAt(session.hostname, TEXT_LOOKED_AT) +
      lookedAt(session.username, TEXT_LOOKED_AT) +
      lookedAt(session.tags, TAGS_LOOKED_AT);
    if (!(await took(compared))) return null;
  }
  return { folders: foundFolders, sessions: foundSessions };
}
