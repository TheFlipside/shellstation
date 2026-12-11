/**
 * Characters that change how a name displays rather than what it says:
 * control characters, the bidi embedding, override and isolate controls,
 * which can make the text around a name read as something else, the line
 * and paragraph separators, and the invisible characters that make a name
 * look blank or like another one (zero-width space, BOM, soft hyphen, word
 * joiner and invisible operators, interlinear annotation marks, the
 * standalone Hangul fillers).
 *
 * It is the set the import drops from a name for this reason, code point for
 * code point: `is_display_spoofing_char` in `src-tauri/src/import/mod.rs`,
 * and control characters. Keep the two in step; the test of the session log
 * notice lists them as well. Directional marks and joiners stay, as they do
 * there, since right-to-left names and emoji sequences need them.
 */
export const DISPLAY_CONTROL_RE =
  /[\p{Cc}\u202a-\u202e\u2066-\u2069\u2028\u2029\u200b\ufeff\u00ad\u2060-\u2064\ufff9-\ufffb\u3164\uffa0]/gu;

/** Everything but the printable characters of ASCII, space to tilde. */
const NOT_PLAIN_ASCII_RE = /[^ -~]/gu;

/** A character as its code point, such as `\u{202E}`. */
function codePointWritten(ch: string): string {
  const code = ch.codePointAt(0) ?? 0;
  return `\\u{${code.toString(16).toUpperCase().padStart(4, "0")}}`;
}

/**
 * The first `maxChars` characters of `text`, and whether that left any out.
 * By code point, so that a cut never splits a surrogate pair.
 *
 * Only the start of the text is gone through for it. A name can be megabytes
 * long in a row written past the app's own checks, and the search results
 * show the same name once for each folder below it: counting all of it each
 * time took as long as the name is, for a result of `maxChars` characters.
 * Twice as many UTF-16 units as characters wanted hold at least that many
 * characters, and half a pair at their end is past the cut.
 */
function cut(text: string, maxChars: number): [string, boolean] {
  const head = text.length > maxChars * 2 ? text.slice(0, maxChars * 2) : text;
  const chars = Array.from(head);
  if (chars.length <= maxChars) return [head, head.length < text.length];
  return [chars.slice(0, maxChars).join(""), true];
}

/**
 * A name or role as another user wrote it, for showing where the user
 * decides something by it: each of the characters above is written out as
 * its code point, such as `\u{202E}`, in place of taking effect, and the
 * text is cut after `maxChars` characters, with an ellipsis.
 *
 * Dropping the characters, as a notice that only quotes a name does, would
 * show a name that is not the one meant. Written out, the text can neither
 * reorder what stands around it nor look blank. The cut keeps a name of any
 * length, which a row written past the app's own checks can have, from
 * pushing what the user needs to read out of sight.
 *
 * A name can still be in any script, and so look like another name. For a
 * host there is [`hostAsWritten`].
 */
export function shownAsWritten(text: string, maxChars: number): string {
  const [shown, more] = cut(text, maxChars);
  return shown.replace(DISPLAY_CONTROL_RE, codePointWritten) + (more ? "…" : "");
}

/**
 * The longest name that is shown whole where names are listed, in
 * characters: as many as the app's own commands and imports take.
 */
const MAX_LISTED_NAME_CHARS = 255;

/**
 * The name of a folder or session where the app lists or titles one: in the
 * session tree and the search results, on a tab, in a select and in a
 * dialog about it. In PostgreSQL mode it can be one another user wrote, past
 * the app's own commands, which refuse the characters that
 * [`shownAsWritten`] writes out; a name from before they did can have them
 * as well. The user picks what to connect to by it, so it is shown as that
 * function shows a name, and whole but for one no command would save.
 */
export function listedName(name: string): string {
  return shownAsWritten(name, MAX_LISTED_NAME_CHARS);
}

/**
 * First strong isolate and pop directional isolate. A name between the two
 * keeps its own direction and gives none to what is around it.
 */
export const FSI = String.fromCodePoint(0x2068);
export const PDI = String.fromCodePoint(0x2069);

/** The character that stands between the names of a path of folders. */
export const PATH_SEPARATOR_CHAR = "\u203a";

/** A backslash, the separator of a path, or an ellipsis. */
const PATH_OWN_RE = /[\\\u203a\u2026]/g;

/**
 * Whether the character `code` is invisible and seldom needed in a name,
 * beyond the characters of `DISPLAY_CONTROL_RE`: the combining
 * grapheme joiner (U+034F), the Hangul choseong and jungseong fillers
 * (U+115F, U+1160), the Khmer inherent vowels (U+17B4, U+17B5), the
 * Mongolian vowel separator (U+180E), the unassigned U+2065 and the
 * deprecated format characters (U+206A to U+206F) beside the isolates, the
 * shorthand format controls (U+1BCA0 to U+1BCA3), the musical format
 * characters (U+1D173 to U+1D17A), and the tag characters (U+E0000 to
 * U+E007F), which the import keeps.
 *
 * Seldom is not never: the grapheme joiner has a use in Hebrew and some
 * other scripts, the fillers in archaic Hangul, and the Khmer vowels turn up
 * in text from old input methods. Directional marks, joiners and variation
 * selectors are invisible too, and not among them: scripts and emoji need
 * them all the time.
 */
export function isInvisibleSeldomNeeded(code: number): boolean {
  return (
    code === 0x034f ||
    code === 0x115f ||
    code === 0x1160 ||
    code === 0x17b4 ||
    code === 0x17b5 ||
    code === 0x180e ||
    code === 0x2065 ||
    (code >= 0x206a && code <= 0x206f) ||
    (code >= 0x1bca0 && code <= 0x1bca3) ||
    (code >= 0x1d173 && code <= 0x1d17a) ||
    (code >= 0xe0000 && code <= 0xe007f)
  );
}

/** One space of the category Zs, the space of ASCII among them. */
const SPACE_SEPARATOR_RE = /^\p{Zs}$/u;

/**
 * Whether `ch`, one character beyond ASCII, shows as nothing or as a gap in
 * a path, beyond the characters of `DISPLAY_CONTROL_RE`: those of
 * [`isInvisibleSeldomNeeded`], every space but the one of ASCII (a no-break
 * space, the ideographic space and the other separators of the category
 * Zs), and the blank Braille pattern (U+2800). A name made of them is a part
 * of a path that looks empty, and one with them inside looks like two words
 * where it may be one.
 */
function isBlankInPath(ch: string): boolean {
  const code = ch.codePointAt(0) ?? 0;
  return isInvisibleSeldomNeeded(code) || code === 0x2800 || SPACE_SEPARATOR_RE.test(ch);
}

/**
 * Something that shows: a letter, a digit, a punctuation mark or a symbol.
 * A name with none of them, of marks, joiners, variation selectors and the
 * space of ASCII alone, looks empty.
 */
const SHOWS_RE = /[\p{L}\p{N}\p{P}\p{S}]/u;

/**
 * What sits on the character before it: a combining mark, such as an accent
 * or a variation selector, or the skin tone of an emoji, which is no mark
 * but is drawn with what comes before it all the same.
 */
const MARK_RE = /^[\p{M}\p{Emoji_Modifier}]$/u;

/** What a combining mark of a name belongs on: a letter, a digit or a symbol. */
const MARK_BASE_RE = /^[\p{L}\p{N}\p{S}]$/u;

/**
 * A format character, such as a joiner or a directional mark, which can
 * stand between a letter and its mark in a name: Persian puts a zero-width
 * non-joiner there. It neither is a base nor takes one away.
 */
const FORMAT_RE = /^\p{Cf}$/u;

/**
 * Whether `code` is one of the signs that stand before a number and are
 * drawn over what follows them: the Arabic number signs (U+0600 to U+0605,
 * U+0890, U+0891), the end of ayah (U+06DD), the Syriac abbreviation mark
 * (U+070F), the Arabic pound mark above (U+08E2) and the Kaithi number signs
 * (U+110BD, U+110CD).
 */
function isPrependedSign(code: number): boolean {
  return (
    (code >= 0x0600 && code <= 0x0605) ||
    code === 0x06dd ||
    code === 0x070f ||
    code === 0x0890 ||
    code === 0x0891 ||
    code === 0x08e2 ||
    code === 0x110bd ||
    code === 0x110cd
  );
}

/**
 * `text` with what would be drawn on the path around it written out: each
 * combining mark or skin tone that has no letter, digit or symbol under it,
 * with nothing or only other marks and format characters between, and a sign that stands before a
 * number ([`isPrependedSign`]) at the end of the name, with nothing of the
 * name for it to stand before. A mark without a base would sit on the
 * separator or isolate before the name, or after a character written out on
 * the `}` that ends it; the sign at the end would be drawn over the isolate
 * or separator after the name.
 */
function marksWithoutBaseWritten(text: string): string {
  const chars = Array.from(text);
  let out = "";
  let onBase = false;
  chars.forEach((ch, index) => {
    if (MARK_RE.test(ch)) {
      out += onBase ? ch : codePointWritten(ch);
      return;
    }
    if (!FORMAT_RE.test(ch)) onBase = MARK_BASE_RE.test(ch);
    const last = index === chars.length - 1;
    out += last && isPrependedSign(ch.codePointAt(0) ?? 0) ? codePointWritten(ch) : ch;
  });
  return out;
}

/** Everything but the printable characters of ASCII other than the space. */
const NOT_VISIBLE_ASCII_RE = /[^!-~]/gu;

/**
 * A folder's name as one part of a path, as another user wrote it: shown as
 * [`shownAsWritten`] shows a name, and with more written out than there.
 *
 * - The separator and the ellipsis, which stands for the folders a path
 *   leaves out, are written out as their code points, so that one folder
 *   cannot read as two, one in the other, or as more folders than are shown.
 *   A backslash is doubled, as [`typedAsWritten`] does it, so that a name
 *   with the text `\u{203A}` in it does not read as one with the separator
 *   written out.
 * - The characters that show as nothing or as a gap ([`isBlankInPath`]) are
 *   written out, so that no part of a path looks empty or like two words.
 * - A name with nothing in it that shows is written out whole, its spaces
 *   included, and a combining mark without a letter, digit or symbol under
 *   it is written out ([`marksWithoutBaseWritten`]), since it would sit on
 *   the separator before the name or on a character written out.
 *
 * An empty name stays empty.
 */
export function pathNameAsWritten(text: string, maxChars: number): string {
  const [shown, more] = cut(text, maxChars);
  // The path's own characters first: writing one out puts a backslash
  // there, which is not to be doubled in its turn.
  const own = shown.replace(PATH_OWN_RE, (ch) => (ch === "\\" ? "\\\\" : codePointWritten(ch)));
  let written = own
    .replace(DISPLAY_CONTROL_RE, codePointWritten)
    .replace(NOT_PLAIN_ASCII_RE, (ch) => (isBlankInPath(ch) ? codePointWritten(ch) : ch));
  written = SHOWS_RE.test(written)
    ? marksWithoutBaseWritten(written)
    : written.replace(NOT_VISIBLE_ASCII_RE, codePointWritten);
  return written + (more ? "…" : "");
}

/** A line feed and a tab, the two control characters a text of lines keeps. */
const LINES_AND_TABS = new Set(["\n", "\t"]);

/**
 * A text of several lines as a remote host sent it, for showing in a frame
 * of its own, such as the question of a login prompt: each of the characters
 * of `DISPLAY_CONTROL_RE`, and the invisible ones that text seldom needs
 * ([`isInvisibleSeldomNeeded`]), is written out as its code point, and the
 * text is cut after `maxChars` characters, with an ellipsis.
 *
 * The line breaks stay, since a host writes lists and paragraphs with them,
 * but no more than one empty line in a row, and none at the start or the
 * end: a run of them would push what follows out of sight. A text with
 * nothing in it that shows comes back empty.
 *
 * The text can still say anything, also what the app would say. It is the
 * frame, and what the app writes beside it, that tells the two apart.
 */
export function hostTextAsWritten(text: string, maxChars: number): string {
  const [shown, more] = cut(text, maxChars);
  const lines: string[] = [];
  for (const line of shown.split(/\r\n|\r|\n/)) {
    const ended = line.trimEnd();
    if (ended !== "" || (lines.length > 0 && lines[lines.length - 1] !== "")) lines.push(ended);
  }
  if (lines[lines.length - 1] === "") lines.pop();
  const kept = lines.join("\n");
  const written = kept
    .replace(DISPLAY_CONTROL_RE, (ch) => (LINES_AND_TABS.has(ch) ? ch : codePointWritten(ch)))
    .replace(NOT_PLAIN_ASCII_RE, (ch) =>
      isInvisibleSeldomNeeded(ch.codePointAt(0) ?? 0) ? codePointWritten(ch) : ch,
    );
  // The blank Braille pattern is a symbol, but shows as nothing.
  const shows = SHOWS_RE.test(written.replace(/\u2800/g, ""));
  return (shows ? written : "") + (more ? "…" : "");
}

/** The longest host the app's own commands take, in characters at the most. */
const MAX_HOST_CHARS = 255;

/**
 * A host as another user wrote it, for showing where the user decides to
 * send something there: in printable ASCII, with every other character
 * written out as its code point, and cut after `maxChars` characters, with
 * an ellipsis.
 *
 * This is stricter than [`shownAsWritten`], since a host is where a
 * credential goes. A host name in another script can look like one the user
 * trusts, letter for letter (a Cyrillic `а` for a Latin `a`), and marks,
 * selectors and right-to-left letters, which a name needs, can make two
 * hosts look alike or change the order a host reads in. Written out, such a
 * host reads as what it is. A host that is in another script in earnest is
 * shown the same way: the price of telling the two apart nowhere else.
 */
export function hostAsWritten(text: string, maxChars: number = MAX_HOST_CHARS): string {
  const [shown, more] = cut(text, maxChars);
  return shown.replace(NOT_PLAIN_ASCII_RE, codePointWritten) + (more ? "…" : "");
}

/**
 * A session's name with its host, for the tooltip of its row: the name as
 * [`listedName`] has it, between isolates, so that one in a right-to-left
 * script does not take the host into its own direction, and the host as
 * [`hostAsWritten`] has it.
 */
export function nameAndHostAsWritten(name: string, host: string): string {
  return `${FSI}${listedName(name)}${PDI} (${hostAsWritten(host)})`;
}

/**
 * How much of a toast's message is shown, in characters. More than any of
 * the backend's own errors: the longest says what has changed in a session
 * since it was confirmed, with hosts and user names of 255 characters,
 * before and after, and what to do about it.
 */
const MAX_MESSAGE_CHARS = 8000;

/** A run of line breaks and tabs, which a message of one line has no use for. */
const LINE_BREAKS_RE = /[\t\n\r]+/g;

/**
 * The message of a toast, or a line of the results of a data import or export,
 * as it is shown. It can quote what someone else wrote: the name or host of
 * another user's session in the error of a failed connect, a database
 * server's own message, or a line of an imported file.
 * The backend writes out what it quotes of another user's session; this
 * holds the rest to the same: a character that would change how the message
 * displays is written out, and one of any length is cut.
 */
export function messageAsWritten(message: string): string {
  return shownAsWritten(message.replace(LINE_BREAKS_RE, " "), MAX_MESSAGE_CHARS);
}

/** A backslash, or a character outside printable ASCII. */
const BACKSLASH_OR_NOT_PLAIN_ASCII_RE = /[^ -[\]-~]/gu;

/**
 * A user name as another user wrote it, which a connection types at a host:
 * shown as [`hostAsWritten`] shows a host, and with a backslash doubled.
 *
 * A user name can hold a backslash in earnest, as one of a Windows domain
 * does (`CORP\admin`), where a host cannot. Doubled, a backslash that was
 * written cannot be taken for the start of a character written out: the
 * text `\u{0430}` as someone typed it shows as `\\u{0430}`.
 */
export function typedAsWritten(text: string, maxChars: number = MAX_HOST_CHARS): string {
  const [shown, more] = cut(text, maxChars);
  return (
    shown.replace(BACKSLASH_OR_NOT_PLAIN_ASCII_RE, (ch) =>
      ch === "\\" ? "\\\\" : codePointWritten(ch),
    ) + (more ? "…" : "")
  );
}
