/**
 * Finds the control codes in terminal output: what the terminal acts on and
 * does not show. It ends a code where xterm.js does (the transitions of its
 * `EscapeSequenceParser`), so that what is left is what the terminal shows.
 */

/** The text attributes of the host's that a highlight changes and puts back. */
export interface TextStyle {
  /** The parameters that set the host's text colour, or "" for the default. */
  readonly color: string;
  readonly bold: boolean;
  readonly dim: boolean;
}

/**
 * The code that the output is in, by what can end it. `ignored` is a CSI code
 * that is none by its parameters and is passed over up to its end.
 */
type OpenCode = "escape" | "intermediate" | "csi" | "ignored" | "osc" | "dcs" | "string";

/** Where a session's output is: between two outputs, also within a code. */
export interface CodeState {
  readonly open: OpenCode | null;
  /** What came of an open CSI code's parameters. */
  readonly params: string;
  readonly style: TextStyle;
  /**
   * The style that was saved with the cursor and comes back with it, on the
   * main screen and on the alternate one: the terminal keeps one for each.
   */
  readonly saved: TextStyle;
  readonly savedAlt: TextStyle;
  /** The alternate screen is the one in use. */
  readonly alt: boolean;
}

const PLAIN: TextStyle = { color: "", bold: false, dim: false };

export const NO_CODES: CodeState = {
  open: null,
  params: "",
  style: PLAIN,
  saved: PLAIN,
  savedAlt: PLAIN,
  alt: false,
};

/**
 * What a code does to the text around it. After one that `moves`, text is not
 * shown right after what came before. One that `repeats` shows the character
 * right before it again, and only if no other code is between them.
 */
export type CodeEffect = "none" | "moves" | "repeats";

/**
 * Told of each code, in order, or of the part of it that is in this text.
 * `style` is the host's as the code leaves it.
 */
export type OnCode = (start: number, end: number, effect: CodeEffect, style: TextStyle) => void;

/** Past it, the parameters of a code are not read. */
const MAX_PARAMS = 256;
/** What xterm.js takes: so many parameters, and no larger number. */
const MAX_SGR_PARAMS = 32;
const MAX_VALUE = 0x7fffffff;

// eslint-disable-next-line no-control-regex -- ESC and the C1 controls start the codes
const CODE_START_RE = /[\x1b\x80-\x9f]/g;

/** The final characters of the CSI codes after which the cursor, or what it stands on, is another. */
const CSI_MOVES = "@ABCDEFGHIJLMPSTZ`adefhlrsu";
const ESCAPE_MOVES = "78DEHMc";
/** IND, NEL and RI. */
const C1_MOVES = [0x84, 0x85, 0x8d];

/** The code that `c` starts wherever it stands, or null if it starts none. */
function startedBy(c: number): OpenCode | null {
  switch (c) {
    case 0x1b:
      return "escape";
    case 0x9b:
      return "csi";
    case 0x9d:
      return "osc";
    case 0x90:
      return "dcs";
    case 0x98:
    case 0x9e:
    case 0x9f:
      return "string";
    default:
      return null;
  }
}

/** The code that an escape goes on as with `c`; null if `c` is its last. */
function escapeGoesOn(c: number): OpenCode | null {
  switch (c) {
    case 0x5b: // [
      return "csi";
    case 0x5d: // ]
      return "osc";
    case 0x50: // P
      return "dcs";
    case 0x58: // X
    case 0x5e: // ^
    case 0x5f: // _
      return "string";
    default:
      return c >= 0x20 && c < 0x30 ? "intermediate" : null;
  }
}

/** Whether `c` ends the code `open`. ESC and the C1 controls are not asked. */
function endedBy(open: OpenCode, c: number): boolean {
  if (c === 0x18 || c === 0x1a) return true;
  // A control character within a code is acted on, or ignored, and DEL too.
  if (c < 0x20) return open === "osc" && c === 0x07;
  if (c === 0x7f) return false;
  switch (open) {
    case "escape":
      return true;
    case "intermediate":
      return c >= 0x30;
    case "csi":
      return c >= 0x40;
    case "ignored":
      return c >= 0x40 && c < 0x7f;
    case "string":
      return c > 0x7f;
    default:
      return false;
  }
}

/** A parameter of an SGR code, with those that come after it and a colon. */
interface Param {
  value: number;
  subs: number[];
}

function readParams(params: string): Param[] {
  return params
    .split(";", MAX_SGR_PARAMS)
    .map((param) => param.split(":").map((value) => Math.min(Number(value || -1), MAX_VALUE)))
    .map(([value, ...subs]) => ({ value: Math.max(value, 0), subs }));
}

/**
 * The colour that the parameters from `at` on name, where 38, 48 or 58 stands,
 * after semicolons (`5;n`, `2;r;g;b`) or colons (`5:n`, `2::r:g:b`), and how
 * many parameters after it belong to it. It goes as `_extractColor` of
 * xterm.js, incomplete colours included. The colour is written anew, so that
 * it is short whatever the host made of it.
 */
function readColor(params: Param[], at: number): { color: string | null; taken: number } {
  // What it is for, 2 or 5, the colour space, and the values.
  const found = [0, 0, 0, 0, 0, 0];
  let space = 0;
  let taken = 0;
  do {
    const { value, subs } = params[at + taken];
    found[taken + space] = value;
    if (subs.length > 0) {
      for (let i = 0; i < subs.length; i++) {
        if (found[1] === 5) space = 1;
        const place = taken + i + 1 + space;
        if (place >= found.length) break;
        found[place] = Math.max(subs[i], 0);
      }
      break;
    }
    if (found[1] === 5 && taken + space >= 2) break;
    if (found[1] === 2 && taken + space >= 5) break;
    if (found[1] !== 0) space = 1;
    taken++;
  } while (at + taken < params.length && taken + space < found.length);
  const [r, g, b] = found.slice(3).map((value) => String(value & 0xff));
  if (found[1] === 5) return { color: `38;5;${r}`, taken };
  return { color: found[1] === 2 ? `38;2;${r};${g};${b}` : null, taken };
}

/** The style after the SGR code (`CSI … m`) with these parameters. */
function styleAfter(style: TextStyle, params: string): TextStyle {
  let { color, bold, dim } = style;
  const list = readParams(params);
  for (let i = 0; i < list.length; i++) {
    const code = list[i].value;
    if (code === 38 || code === 48 || code === 58) {
      const read = readColor(list, i);
      if (code === 38 && read.color !== null) color = read.color;
      i += read.taken;
    } else if (code === 0) {
      ({ color, bold, dim } = PLAIN);
    } else if (code === 1) {
      bold = true;
    } else if (code === 2) {
      dim = true;
    } else if (code === 22) {
      bold = false;
      dim = false;
    } else if (code === 39) {
      color = "";
    } else if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) {
      color = String(code);
    }
  }
  return { color, bold, dim };
}

/** Whether a CSI code with `params` so far is none once `c` is added to them. */
function isMisplaced(params: string, c: number): boolean {
  if (c >= 0x3c) return params !== "";
  return c >= 0x30 && params !== "" && params.charCodeAt(params.length - 1) < 0x30;
}

/** Read `text`, which comes after what `state` is the end of. */
export function readCodes(text: string, state: CodeState, onCode?: OnCode): CodeState {
  let { open, params, style, saved, savedAlt, alt } = state;
  let start = 0;
  let at = 0;
  // As xterm.js does: on the screen in use.
  const save = (): void => {
    if (alt) savedAlt = style;
    else saved = style;
  };
  const restore = (): void => {
    style = alt ? savedAlt : saved;
  };
  /** A private mode set (`CSI ? … h`) or reset (`l`). */
  const setMode = (mode: number, set: boolean): void => {
    if (mode === 1048) {
      if (set) save();
      else restore();
    } else if (mode === 1049) {
      // Full-screen programs save the cursor this way and bring it back.
      if (set) save();
      alt = set;
      if (!set) restore();
    } else if (mode === 47 || mode === 1047) {
      alt = set;
    }
  };
  const end = (effect: CodeEffect): void => {
    open = null;
    params = "";
    onCode?.(start, at, effect, style);
  };
  while (at < text.length) {
    if (open === null) {
      CODE_START_RE.lastIndex = at;
      const found = CODE_START_RE.exec(text);
      if (found === null) break;
      start = found.index;
      at = start;
    }
    const c = text.charCodeAt(at);
    at++;
    const started = startedBy(c);
    if (started !== null) {
      // Also within another code, which it cuts short.
      open = started;
      params = "";
    } else if (c >= 0x80 && c < 0xa0) {
      end(C1_MOVES.includes(c) ? "moves" : "none");
    } else if (open === "escape" && escapeGoesOn(c) !== null) {
      open = escapeGoesOn(c);
    } else if (open !== null && endedBy(open, c)) {
      const final = text[at - 1];
      // A character beyond ASCII ends a code that cannot have it, as a whole.
      if (c >= 0xd800 && c < 0xdc00 && at < text.length) at++;
      let effect: CodeEffect = "none";
      if (open === "escape") {
        if (ESCAPE_MOVES.includes(final)) effect = "moves";
        if (final === "7") save();
        if (final === "8") restore();
        if (final === "c") {
          style = saved = savedAlt = PLAIN;
          alt = false;
        }
      } else if (open === "csi") {
        if (final === "b") effect = "repeats";
        else if (CSI_MOVES.includes(final)) effect = "moves";
        if (/^[\d:;]*$/.test(params)) {
          if (final === "m") style = styleAfter(style, params);
          if (final === "s") save();
          if (final === "u") restore();
        } else if (/^\?[\d;]*$/.test(params) && (final === "h" || final === "l")) {
          // As many as xterm.js takes.
          for (const mode of params.slice(1).split(";", MAX_SGR_PARAMS)) {
            setMode(Number(mode), final === "h");
          }
        } else if (params === "!" && final === "p") {
          style = PLAIN;
          save();
        }
      }
      end(effect);
    } else if (open === "csi" && c >= 0x20 && c < 0x7f) {
      if (isMisplaced(params, c)) open = "ignored";
      // A private mark makes it none whose parameters count.
      else params = params.length < MAX_PARAMS ? params + text[at - 1] : "?";
    }
  }
  if (open !== null && text.length > 0) onCode?.(start, text.length, "none", style);
  return { open, params, style, saved, savedAlt, alt };
}
