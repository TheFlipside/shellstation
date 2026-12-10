import { afterEach, describe, expect, it, vi } from "vitest";
import { HighlightEngine, isValidPattern } from "./highlightEngine";
import type { HighlightRule } from "./stores/highlightStore";
import cisco from "../tools/highlight_profiles/cisco.ini?raw";
import linux from "../tools/highlight_profiles/linux.ini?raw";

function rule(pattern: string, more: Partial<HighlightRule> = {}): HighlightRule {
  return { pattern, color: "#00ff00", case_sensitive: true, bold: false, ...more };
}

const GREEN = "\x1b[38;2;0;255;0m";
const END = "\x1b[39m";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("HighlightEngine", () => {
  it("puts a rule's colour around each match", () => {
    const engine = new HighlightEngine([rule("up|down")]);
    expect(engine.process("is up, was down")).toBe(`is ${GREEN}up${END}, was ${GREEN}down${END}`);
  });

  it("goes by the case, the line and bold as the rule says", () => {
    expect(new HighlightEngine([rule("UP")]).process("up")).toBe("up");
    expect(new HighlightEngine([rule("UP", { case_sensitive: false })]).process("up")).toBe(
      `${GREEN}up${END}`,
    );
    expect(new HighlightEngine([rule("^a$")]).process("b\na\nb")).toBe(`b\n${GREEN}a${END}\nb`);
    expect(new HighlightEngine([rule("up", { bold: true })]).process("up")).toBe(
      "\x1b[1;38;2;0;255;0mup\x1b[22;39m",
    );
  });

  // The check this replaced went by a pattern's shape and refused these too.
  it("applies a rule whatever its pattern looks like", () => {
    const engine = new HighlightEngine([rule("((Forty|Ten)*Gigabit|Fast)*Ethernet\\d+")]);
    expect(engine.process("TenGigabitEthernet1 up")).toBe(`${GREEN}TenGigabitEthernet1${END} up`);
  });

  it("leaves out a rule that is no pattern or has no colour, and tells the others by their place", () => {
    const told: number[] = [];
    const engine = new HighlightEngine([rule("(up"), rule("up", { color: "green" }), rule("up")]);
    expect(engine.process("up", (index) => told.push(index))).toBe(`${GREEN}up${END}`);
    expect(told).toEqual([2]);
  });

  it("adds nothing at an empty match", () => {
    expect(new HighlightEngine([rule("x*")]).process("abxc")).toBe(`ab${GREEN}x${END}c`);
  });

  it("keeps rules that match every character from multiplying a text", () => {
    const text = "a".repeat(32_768);
    const engine = new HighlightEngine(Array.from({ length: 20 }, () => rule("....")));
    const result = engine.process(text);
    expect(result.length).toBeGreaterThan(text.length);
    expect(result.length).toBeLessThanOrEqual(text.length * 17 + 4_096);
    // Nor a short one, of which a host can send any number.
    const dots = new HighlightEngine(Array.from({ length: 20 }, () => rule(".")));
    expect(dots.process("a").length).toBeLessThanOrEqual(17 + 4_096);
    // One that would go past it by itself is left out, and the next is not.
    const both = new HighlightEngine([rule("."), rule("a{100}")]).process(text);
    expect(both.startsWith(`${GREEN}${"a".repeat(100)}${END}`)).toBe(true);
  });

  it("applies no more rules to a text once they have taken too long together", () => {
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const told: number[] = [];
    const engine = new HighlightEngine([rule("a"), rule("b"), rule("c"), rule("d")]);
    engine.process("abcd", (index) => {
      told.push(index);
      now += 900;
    });
    expect(told).toEqual([0, 1, 2]);
    // That was this text's time. The next has its own.
    told.length = 0;
    engine.process("abcd", (index) => told.push(index));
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
      const engine = new HighlightEngine(patterns.map((p) => rule(p)));
      engine.process("eth0 is up\r\n", (index) => told.push(index));
      expect(told).toHaveLength(patterns.length - invalid);
    }
  });
});
