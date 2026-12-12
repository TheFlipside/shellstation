import { afterEach, describe, expect, it, vi } from "vitest";
import { HighlightEngine, isValidPattern, MAX_HELD } from "./highlightEngine";
import type { HighlightRule } from "./stores/highlightStore";
import { NO_CODES, readCodes } from "./terminalCodes";
import cisco from "../tools/highlight_profiles/cisco.ini?raw";
import linux from "../tools/highlight_profiles/linux.ini?raw";

function rule(pattern: string, more: Partial<HighlightRule> = {}): HighlightRule {
  return { pattern, color: "#00ff00", case_sensitive: true, bold: false, ...more };
}

class Highlighter extends HighlightEngine {
  highlight(...args: Parameters<HighlightEngine["process"]>): string {
    return this.process(...args).text;
  }
}

const GREEN = "\x1b[38;2;0;255;0m";
const RED = "\x1b[38;2;255;0;0m";
const END = "\x1b[39m";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("HighlightEngine", () => {
  it("puts a rule's colour around each match", () => {
    const engine = new Highlighter([rule("up|down")]);
    expect(engine.highlight("is up, was down")).toBe(`is ${GREEN}up${END}, was ${GREEN}down${END}`);
  });

  it("goes by the case, the line and bold as the rule says", () => {
    expect(new Highlighter([rule("UP")]).highlight("up")).toBe("up");
    expect(new Highlighter([rule("UP", { case_sensitive: false })]).highlight("up")).toBe(
      `${GREEN}up${END}`,
    );
    expect(new Highlighter([rule("^a$")]).highlight("b\na\nb")).toBe(`b\n${GREEN}a${END}\nb`);
    expect(new Highlighter([rule("up", { bold: true })]).highlight("up")).toBe(
      "\x1b[1;38;2;0;255;0mup\x1b[22;39m",
    );
  });

  // The check this replaced went by a pattern's shape and refused these too.
  it("applies a rule whatever its pattern looks like", () => {
    const engine = new Highlighter([rule("((Forty|Ten)*Gigabit|Fast)*Ethernet\\d+")]);
    expect(engine.highlight("TenGigabitEthernet1 up")).toBe(`${GREEN}TenGigabitEthernet1${END} up`);
  });

  it("leaves out a rule that is no pattern or has no colour, and tells the others by their place", () => {
    const told: number[] = [];
    const engine = new Highlighter([rule("(up"), rule("up", { color: "green" }), rule("up")]);
    expect(engine.highlight("up", NO_CODES, (index) => told.push(index))).toBe(`${GREEN}up${END}`);
    expect(told).toEqual([2]);
  });

  it("adds nothing at an empty match", () => {
    expect(new Highlighter([rule("x*")]).highlight("abxc")).toBe(`ab${GREEN}x${END}c`);
  });

  it("does not see the codes in the output, its own and the host's", () => {
    const digits = rule("\\d+", { color: "#ff0000" });
    const engine = new Highlighter([rule("up"), digits]);
    expect(engine.highlight("up 7")).toBe(`${GREEN}up${END} ${RED}7${END}`);
    expect(engine.highlight("\x1b[31mred\x1b[0m")).toBe("\x1b[31mred\x1b[0m");
    // A title, a link and a code that the C1 control starts.
    const title = "\x1b]0;host 7\x07\x1b]8;;http://h/7\x1b\\a\x9b1mb";
    expect(engine.highlight(title)).toBe(title);
  });

  it("finds a word that a code stands before, or in", () => {
    const engine = new Highlighter([rule("\\bred\\b")]);
    expect(engine.highlight("\x1b[1mred\x1b[0m")).toBe(`\x1b[1m${GREEN}red${END}\x1b[0m`);
    expect(engine.highlight("r\x1b[4med")).toBe(`${GREEN}r${END}\x1b[4m${GREEN}ed${END}`);
  });

  it("takes text on both sides of a move of the cursor for apart", () => {
    const engine = new Highlighter([rule("\\bup\\b")]);
    expect(engine.highlight("up\x1b[5;1Hdown")).toBe(`${GREEN}up${END}\x1b[5;1Hdown`);
    // What grep puts behind its colours clears the line and moves nothing.
    expect(engine.highlight("up\x1b[Kdown")).toBe("up\x1b[Kdown");
  });

  it("leaves a code that repeats a character right behind it, and no other code", () => {
    const engine = new Highlighter([rule("=")]);
    expect(engine.highlight("=\x1b[9b>")).toBe(`${GREEN}=\x1b[9b${END}>`);
    // The start of a title, which goes on in the next output: nothing may come into it.
    expect(engine.highlight("=\x1b]0;web")).toBe(`${GREEN}=${END}\x1b]0;web`);
  });

  it("goes back to the host's colour and weight after a match", () => {
    const engine = new Highlighter([rule("up", { bold: true })]);
    const after = (codes: string): string =>
      engine.highlight(`${codes}is up now`).slice(`${codes}is \x1b[1;38;2;0;255;0mup`.length);
    expect(after("\x1b[31m")).toBe("\x1b[22;31m now");
    expect(after("\x1b[1;2;38;5;208m")).toBe("\x1b[22;1;2;38;5;208m now");
    expect(after("\x1b[1m\x1b[38;2;1;2;3m\x1b[22m")).toBe("\x1b[22;38;2;1;2;3m now");
    expect(after("\x1b[38:2::1:2:3m")).toBe("\x1b[22;38;2;1;2;3m now");
    expect(after("\x1b[31;48;5;32m")).toBe("\x1b[22;31m now");
    expect(after("\x1b[95m\x1b[m")).toBe("\x1b[22;39m now");
    // The host's style can be from an output before this one.
    const before = readCodes("\x1b[32mold ", NO_CODES);
    expect(new Highlighter([rule("up")]).highlight("up now", before)).toBe(
      `${GREEN}up\x1b[32m now`,
    );
  });

  it("knows the rest of a code that began in the output before", () => {
    const engine = new Highlighter([rule("\\d+")]);
    const first = "a 1 \x1b[38;5";
    expect(engine.highlight(first)).toBe(`a ${GREEN}1${END} \x1b[38;5`);
    expect(engine.highlight(";12m2 b", readCodes(first, NO_CODES))).toBe(
      `;12m${GREEN}2\x1b[38;5;12m b`,
    );
  });

  it("holds back the end of the line a text ends in, and finds a word it cut in two", () => {
    const engine = new HighlightEngine([rule("Gigabit\\S+")]);
    const first = engine.process("up\r\nGigabitEth", NO_CODES, undefined, true);
    expect(first).toEqual({ text: "up\r\n", codes: readCodes("up\r\n", NO_CODES), held: 10 });
    const second = engine.process("GigabitEthernet0/1\r\n", first.codes, undefined, true);
    expect(second.text).toBe(`${GREEN}GigabitEthernet0/1${END}\r\n`);
    expect(second.held).toBe(0);
    // Without a line break, all of it; after a code that moves the cursor, what follows.
    expect(engine.process("\x1b[1mGig", NO_CODES, undefined, true)).toMatchObject({
      text: "",
      held: 7,
    });
    expect(engine.process("a\x1b[2;3HGig", NO_CODES, undefined, true)).toMatchObject({
      text: "a\x1b[2;3H",
      held: 3,
    });
    // A code cut in two goes with the line, also one with a line break in it.
    expect(engine.process("a\nb\x1b[3", NO_CODES, undefined, true).held).toBe(4);
    expect(engine.process("a\nb\x1b]0;t\nx", NO_CODES, undefined, true).held).toBe(8);
    // As does the rest of one from the text before, where it has no line break.
    const open = readCodes("\x1b]0;t", NO_CODES);
    expect(engine.process("itle\x07Gig", open, undefined, true)).toEqual({
      text: "",
      codes: open,
      held: 8,
    });
    const closed = engine.process("itle\x07\nGig", open, undefined, true);
    expect(closed).toEqual({ text: "itle\x07\n", codes: readCodes("itle\x07\n", open), held: 3 });
    // Not without being asked to, and not a line that is too long.
    expect(engine.process("up\r\nGig", NO_CODES).held).toBe(0);
    const long = `up\r\n${"G".repeat(MAX_HELD + 1)}`;
    expect(engine.process(long, NO_CODES, undefined, true).held).toBe(0);
    expect(engine.process(long.slice(0, -1), NO_CODES, undefined, true).held).toBe(MAX_HELD);
  });

  it("runs no rule on a text that is all held", () => {
    const onRule = vi.fn();
    new HighlightEngine([rule("a")]).process("abc", NO_CODES, onRule, true);
    expect(onRule).not.toHaveBeenCalled();
  });

  describe("where rules overlap", () => {
    const red = (pattern: string): HighlightRule => rule(pattern, { color: "#ff0000" });

    it("gives a later rule what it matches within an earlier one's colour", () => {
      const engine = new Highlighter([rule("is up now"), red("up")]);
      expect(engine.highlight("is up now")).toBe(`${GREEN}is ${RED}up${GREEN} now${END}`);
      expect(new Highlighter([rule("up"), red("up")]).highlight("up")).toBe(`${RED}up${END}`);
    });

    it("leaves out a match that reaches over an earlier one's border, and goes on there", () => {
      const engine = new Highlighter([rule("LO"), red("LOWER_UP|UP")]);
      expect(engine.highlight("LOWER_UP")).toBe(`${GREEN}LO${END}WER_${RED}UP${END}`);
    });

    it("ends bold where the next colour is not bold", () => {
      const engine = new Highlighter([rule("a", { bold: true }), red("b")]);
      expect(engine.highlight("ab")).toBe("\x1b[1;38;2;0;255;0ma\x1b[22;38;2;255;0;0mb\x1b[39m");
    });
  });

  it("never puts a code between the two halves of a character", () => {
    const half = new Highlighter([rule("^.")]);
    const smile = String.fromCodePoint(0x1f600);
    expect(half.highlight(`${smile}a`)).toBe(`${GREEN}${smile}${END}a`);
  });

  it("makes a text no longer for every rule that matches all of it", () => {
    const text = "a".repeat(32_768);
    const engine = new Highlighter(Array.from({ length: 500 }, () => rule(".")));
    expect(engine.highlight(text)).toBe(`${GREEN}${text}${END}`);
  });

  it("shows an output without colours if their codes would multiply it", () => {
    const engine = new Highlighter([rule("a", { bold: true }), rule("-", { color: "#ffffff" })]);
    const text = "a-".repeat(100_000);
    expect(engine.highlight(text)).toBe(text);
    // A short one may get longer than that, for each of its characters.
    expect(engine.highlight("a-a-")).toContain(GREEN.slice(2));
    // The host cannot make the code for its colour long, only its own.
    const long = `\x1b[38:2::${"0".repeat(200)}1:2:3m`;
    expect(engine.highlight(`${long}a`)).toBe(`${long}\x1b[1;38;2;0;255;0ma\x1b[22;38;2;1;2;3m`);
  });

  it("goes over a line of many borders a limited number of times", () => {
    // Without a limit, this takes minutes.
    const start = performance.now();
    const engine = new Highlighter([rule("a"), rule("\\S+", { color: "#ff0000" })]);
    const text = "ab".repeat(250_000);
    expect(engine.highlight("abab b")).toBe(`${GREEN}a${END}b${GREEN}a${RED}b${END} ${RED}b${END}`);
    engine.highlight(text);
    expect(performance.now() - start).toBeLessThan(5_000);
  });

  it("applies no more rules to a text once they have taken too long together", () => {
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const told: number[] = [];
    const engine = new Highlighter([rule("a"), rule("b"), rule("c"), rule("d")]);
    engine.highlight("abcd", NO_CODES, (index) => {
      told.push(index);
      now += 900;
    });
    expect(told).toEqual([0, 1, 2]);
    // That was this text's time. The next has its own.
    told.length = 0;
    engine.highlight("abcd", NO_CODES, (index) => told.push(index));
    expect(told).toEqual([0, 1, 2, 3]);
  });

  it("applies the profiles that come with the repository, but for a pattern that is none", () => {
    for (const [file, invalid] of [
      [cisco, 2],
      [linux, 0],
    ] as const) {
      const patterns = file
        .split(/\r?\n/)
        .filter((line) => line.startsWith(' "'))
        .map((line) => line.slice(2, line.lastIndexOf('"')));
      expect(patterns.length).toBeGreaterThan(30);
      expect(patterns.filter((p) => !isValidPattern(p))).toHaveLength(invalid);
      const told: number[] = [];
      const engine = new Highlighter(patterns.map((p) => rule(p)));
      engine.highlight("eth0 is up\r\n", NO_CODES, (index) => told.push(index));
      expect(told).toHaveLength(patterns.length - invalid);
    }
  });
});
