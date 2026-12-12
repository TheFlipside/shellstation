import type { HighlightRule } from "./stores/highlightStore";
import {
  NO_CODES,
  readCodes,
  type CodeEffect,
  type CodeState,
  type TextStyle,
} from "./terminalCodes";

/**
 * Applies a highlight profile's rules to terminal output.
 *
 * The rules are for what the terminal shows, so they do not see the control
 * codes in the output, the host's or the engine's own: what each rule
 * matches is noted first, and the colours are put in at the end.
 *
 * The rules run in the JavaScript engine's regular expressions, which
 * backtrack: what a pattern costs depends on the text, and some never finish
 * in practice on 40 characters. No look at a pattern tells which, short of
 * refusing patterns people use. So this runs in a worker
 * (`highlight.worker.ts`), and the window stops the worker at a rule that
 * takes too long (`highlightedOutput.ts`). Do not call `process` in the
 * window.
 */

interface CompiledRule {
  regex: RegExp;
  /** The parameters of the code that switches its colour on. */
  params: string;
  bold: boolean;
}

/** A part of the output: visible text, or a code with the host's style after it. */
type Part =
  | { kind: "text"; at: number; length: number }
  | { kind: "code"; code: string; effect: CodeEffect; style: TextStyle };

/**
 * How long the rules of a profile may take together on one text. Once it is
 * over, the rules that are left are not applied to that text. One rule that
 * takes long by itself is the window's to stop.
 */
const TEXT_LIMIT_MS = 2_000;

/**
 * How much longer the colour codes may make an output: by so many characters
 * for each of its own, and some more for a short one. An output past it, in
 * which nearly every character has a colour of its own, is shown without.
 */
const GROWTH_PER_CHAR = 16;
const GROWTH_FREE = 4_096;

/**
 * How many characters a rule may look at a second time, for each of the
 * text, because its matches reached over borders (`paint`).
 */
const AGAIN_PER_CHAR = 64;

/**
 * How much of a line that an output ends in may be held back for the next
 * output, in UTF-16 units. A longer one is not: it would be gone through again
 * with each output that adds to it.
 */
export const MAX_HELD = 1_024;

function hexToRgb(hex: string): string | null {
  if (!/^#[0-9a-fA-F]{6}$/.test(hex)) return null;
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  return `${String(r)};${String(g)};${String(b)}`;
}

function compilePattern(pattern: string, caseSensitive: boolean): RegExp | null {
  try {
    // eslint-disable-next-line security/detect-non-literal-regexp -- the user's own pattern, which is only run in a worker that the window stops when it takes too long
    return new RegExp(pattern, caseSensitive ? "gm" : "gim");
  } catch {
    return null;
  }
}

/** Whether `pattern` is a regular expression. Reads it and runs nothing. */
export function isValidPattern(pattern: string): boolean {
  return compilePattern(pattern, true) !== null;
}

function compileRule(rule: HighlightRule): CompiledRule | null {
  const rgb = hexToRgb(rule.color);
  const regex = compilePattern(rule.pattern, rule.case_sensitive);
  if (rgb === null || regex === null) return null;
  return { regex, params: `${rule.bold ? "1;" : ""}38;2;${rgb}`, bold: rule.bold };
}

export class HighlightEngine {
  /** By the rule's place in the profile; null for one that cannot be applied. */
  private readonly rules: (CompiledRule | null)[];

  constructor(rules: HighlightRule[]) {
    this.rules = rules.map(compileRule);
  }

  /**
   * `text` with the colours of every rule, and where the session's output is
   * after it. `codes` is where it was before (`readCodes`). `onRule` is told of each rule right
   * before it runs, by its place in the profile, so that whoever waits for
   * this knows which one it waits for.
   *
   * With `hold`, the end of the line that `text` ends in is not coloured but
   * `held`: so many units at its end are left out of the answer, and `codes`
   * is where the output is before them. They are for the next text, which
   * they go in front of, so that a word that the end of an output cuts in two
   * is found, and a code, an accent or a joiner there goes with what came
   * before it. A line longer than `MAX_HELD` is not held.
   */
  process(
    text: string,
    codes: CodeState = NO_CODES,
    onRule?: (index: number) => void,
    hold = false,
  ): { text: string; codes: CodeState; held: number } {
    const start = performance.now();
    const whole = split(text, codes);
    const lastLine = text.length - whole.lineStart;
    const held = hold && lastLine <= MAX_HELD ? lastLine : 0;
    const shown = held > 0 ? text.slice(0, whole.lineStart) : text;
    const { visible, parts, after } = held > 0 ? split(shown, codes) : whole;
    /** For each character of `visible`, the rule that colours it, or -1. */
    const owners = new Int32Array(visible.length).fill(-1);
    for (const [index, rule] of this.rules.entries()) {
      if (visible === "") break;
      if (rule === null) continue;
      if (performance.now() - start > TEXT_LIMIT_MS) break;
      onRule?.(index);
      try {
        paint(rule.regex, index, visible, owners);
      } catch {
        // The engine gave up on the rule, as on a pattern too large to
        // compile. It is left out for this text.
      }
    }
    const limit = shown.length * (1 + GROWTH_PER_CHAR) + GROWTH_FREE;
    const result = this.compose(visible, parts, owners, codes.style, limit);
    return { text: result ?? shown, codes: after, held };
  }

  /** The output with its colours, or null if it gets longer than `limit`. */
  private compose(
    visible: string,
    parts: Part[],
    owners: Int32Array,
    before: TextStyle,
    limit: number,
  ): string | null {
    let result = "";
    let style = before;
    let previous: CompiledRule | null = null;
    for (const part of parts) {
      if (part.kind === "code") {
        // Right after a character, a code that repeats it needs to stay there.
        const repeats = part.effect === "repeats";
        if (repeats) result += part.code;
        result += switchCode(previous, null, style);
        previous = null;
        if (!repeats) result += part.code;
        style = part.style;
        continue;
      }
      const end = part.at + part.length;
      for (let at = part.at; at < end; ) {
        const owner = owners[at];
        let next = at + 1;
        while (next < end && (owners[next] === owner || joinsTheOneBefore(visible[next]))) next++;
        const rule = owner < 0 ? null : this.rules[owner];
        result += switchCode(previous, rule, style) + visible.slice(at, next);
        if (result.length > limit) return null;
        previous = rule;
        at = next;
      }
    }
    return result + switchCode(previous, null, style);
  }
}

/**
 * Whether `unit` is shown as one with what is before it, so that no code may
 * come between them, whatever a pattern matches: the second half of a
 * character that takes two units, a combining mark, or a joiner.
 */
function joinsTheOneBefore(unit: string): boolean {
  return unit >= "\u0300" && /[\p{M}\u200d]|^[\udc00-\udfff]/u.test(unit);
}

/** The code between text that `from` colours and text that `to` colours. */
function switchCode(from: CompiledRule | null, to: CompiledRule | null, host: TextStyle): string {
  if (from === to) return "";
  const params: string[] = [];
  // 22 ends both bold and dim, so what the host has set of them comes back.
  if (from?.bold && !to?.bold) {
    params.push("22");
    if (host.bold) params.push("1");
    if (host.dim) params.push("2");
  }
  params.push(to === null ? host.color || "39" : to.params);
  return `\x1b[${params.join(";")}m`;
}

/**
 * What the terminal shows of `text`, the parts it is made of, and where the
 * session's output is after it. Where a
 * code moves the cursor, `visible` has a line feed that is in no part: what
 * comes after it does not stand beside what came before. `lineStart` is where
 * in `text` the last line begins: after the last line break that is shown, or
 * the last code that moves the cursor or repeats a character.
 */
function split(
  text: string,
  codes: CodeState,
): { visible: string; parts: Part[]; after: CodeState; lineStart: number } {
  const parts: Part[] = [];
  let visible = "";
  let shown = 0;
  let lineStart = 0;
  const addText = (end: number): void => {
    if (end <= shown) return;
    parts.push({ kind: "text", at: visible.length, length: end - shown });
    const part = text.slice(shown, end);
    visible += part;
    for (let i = part.length - 1; i >= 0; i--) {
      if ("\n\v\f\r".includes(part[i])) {
        lineStart = shown + i + 1;
        break;
      }
    }
  };
  const after = readCodes(text, codes, (start, end, effect, style) => {
    addText(start);
    shown = end;
    parts.push({ kind: "code", code: text.slice(start, end), effect, style });
    if (effect !== "none") {
      visible += "\n";
      lineStart = end;
    }
  });
  addText(text.length);
  return { visible, parts, after, lineStart };
}

/**
 * Note `index` as the owner of what `regex` matches. A match within what one
 * earlier rule coloured takes that piece over. One that reaches over the
 * border of an earlier rule's colour is left out, and the search goes on at
 * that border. On a long line with many borders that could go over the line
 * once for each, so past `AGAIN_PER_CHAR` it goes on after the match instead.
 */
function paint(regex: RegExp, index: number, visible: string, owners: Int32Array): void {
  let again = visible.length * AGAIN_PER_CHAR;
  regex.lastIndex = 0;
  for (let match = regex.exec(visible); match !== null; match = regex.exec(visible)) {
    const start = match.index;
    const end = start + match[0].length;
    if (end === start) {
      // Nothing to colour, as where `x*` matches between two characters.
      regex.lastIndex++;
      continue;
    }
    let border = start + 1;
    while (border < end && owners[border] === owners[start]) border++;
    if (border === end) {
      owners.fill(index, start, end);
    } else if (again > 0) {
      again -= end - border;
      regex.lastIndex = border;
    }
  }
}
