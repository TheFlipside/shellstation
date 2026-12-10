import type { HighlightRule } from "./stores/highlightStore";

/**
 * Applies a highlight profile's rules to terminal output.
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
  open: string;
  close: string;
}

/**
 * How long the rules of a profile may take together on one text. Once it is
 * over, the rules that are left are not applied to that text. One rule that
 * takes long by itself is the window's to stop.
 */
const TEXT_LIMIT_MS = 2_000;

/**
 * How much longer the colour codes may make a text: each match adds about 30
 * characters, and a later rule goes over what an earlier one added, so a few
 * rules that match every character would otherwise multiply a text until
 * memory runs out. A rule that would go past it is left out for that text.
 * The profiles in `tools/highlight_profiles` make output up to 6 times as long.
 */
const GROWTH_PER_CHAR = 16;
const GROWTH_FREE = 4_096;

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
  const boldPrefix = rule.bold ? "1;" : "";
  const boldSuffix = rule.bold ? "22;" : "";
  return {
    regex,
    open: `\x1b[${boldPrefix}38;2;${rgb}m`,
    close: `\x1b[${boldSuffix}39m`,
  };
}

export class HighlightEngine {
  /** By the rule's place in the profile; null for one that cannot be applied. */
  private readonly rules: (CompiledRule | null)[];

  constructor(rules: HighlightRule[]) {
    this.rules = rules.map(compileRule);
  }

  /**
   * `text` with the colour codes of every rule, in their order. `onRule` is
   * told of each rule right before it runs, by its place in the profile, so
   * that whoever waits for this knows which one it waits for.
   */
  process(text: string, onRule?: (index: number) => void): string {
    const start = performance.now();
    const longest = text.length * (1 + GROWTH_PER_CHAR) + GROWTH_FREE;
    let result = text;
    for (const [index, rule] of this.rules.entries()) {
      if (rule === null) continue;
      if (performance.now() - start > TEXT_LIMIT_MS) break;
      onRule?.(index);
      const added = rule.open.length + rule.close.length;
      let length = result.length;
      try {
        result = result.replace(rule.regex, (match) => {
          // Nothing to colour, as where `x*` matches between two characters.
          if (match === "") return match;
          length += added;
          if (length > longest) throw new RangeError("too many matches");
          return `${rule.open}${match}${rule.close}`;
        });
      } catch {
        // The rule is left out for this text: it adds too much (above), or
        // the engine gave up on it, as on a pattern too large to compile.
      }
    }
    return result;
  }
}
