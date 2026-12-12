import { Terminal } from "@xterm/xterm";
import { describe, expect, it } from "vitest";
import { HighlightEngine } from "./highlightEngine";
import { NO_CODES, readCodes } from "./terminalCodes";

/** What is left of `text` without its codes. */
function shown(text: string): string {
  let rest = "";
  let at = 0;
  readCodes(text, NO_CODES, (start, end) => {
    rest += text.slice(at, start);
    at = end;
  });
  return rest + text.slice(at);
}

describe("readCodes", () => {
  it("finds where a code ends", () => {
    for (const code of [
      "\x1b[m",
      "\x1b[?1049h",
      "\x1b[1 q",
      "\x1b(B",
      "\x1b7",
      "\x1b]0;title\x07",
      "\x1b]0;title\x1b\\",
      "\x1bPq#0~\x07~\x1b\\",
      "\x1b_text\x9c",
      "\x9b31m",
      "\x85",
      // Cut short by another code, and by the character that cancels one.
      "\x1b[3\x1b[1m",
      "\x1b]0;ti\x18",
      // None by its parameters, and passed over up to its end.
      `\x1b[1.2${ACCENT}m`,
      "\x1b[1?2m",
      // A control character within a code is no end of it.
      "\x1b[3\n1m",
      // Nor is a character that cannot be in it one that is shown.
      `\x1b[3${String.fromCodePoint(0x1f600)}`,
    ]) {
      expect(shown(`a${code}b`), JSON.stringify(code)).toBe("ab");
    }
    // BEL ends a title, and no other string.
    expect(shown("\x1b^x\x07y\x1b\\b")).toBe("b");
  });

  it("goes on in the next text wherever a code was cut in two", () => {
    const text = "a\x1b[1;38;5;12mb\x1b]0;t\x1b\\c\x1bPx\x9cd\x1b(Be\x9b2mf";
    const whole = readCodes(text, NO_CODES);
    expect(whole.style).toEqual({ color: "38;5;12", bold: true, dim: true });
    expect(whole.saved).toEqual({ color: "", bold: false, dim: false });
    for (let cut = 0; cut <= text.length; cut++) {
      const state = readCodes(text.slice(0, cut), NO_CODES);
      expect(readCodes(text.slice(cut), state)).toEqual(whole);
    }
  });

  it("saves the style with the cursor and brings it back", () => {
    const styleAfter = (text: string): string => readCodes(text, NO_CODES).style.color;
    for (const [save, restore] of [
      ["\x1b7", "\x1b8"],
      ["\x1b[s", "\x1b[u"],
      ["\x1b[?1049h", "\x1b[?1049l"],
      ["\x1b[?25;1048h", "\x1b[?1048;25l"],
    ]) {
      expect(styleAfter(`\x1b[31m${save}\x1b[32m`)).toBe("32");
      expect(styleAfter(`\x1b[31m${save}\x1b[32m${restore}`)).toBe("31");
      expect(styleAfter(`\x1b[31m${restore}`)).toBe("");
    }
    // The keyboard protocol has codes that end alike.
    expect(styleAfter("\x1b[31m\x1b[?u\x1b[>1u")).toBe("31");
    expect(styleAfter("\x1b[31m\x1bc")).toBe("");
  });

  it("keeps a saved style for each screen, as the terminal does", () => {
    const styleAfter = (text: string): string => readCodes(text, NO_CODES).style.color;
    // What a full-screen program saves is not what the main screen gets back.
    expect(styleAfter("\x1b[31m\x1b[?1049h\x1b[32m\x1b7\x1b[33m\x1b[?1049l")).toBe("31");
    expect(styleAfter("\x1b[31m\x1b7\x1b[?1049h\x1b[32m\x1b7\x1b[?1049l\x1b8")).toBe("31");
    // And the alternate screen keeps its own from one time to the next.
    expect(styleAfter("\x1b[?47h\x1b[32m\x1b[s\x1b[?47l\x1b[31m\x1b[?1047h\x1b[u")).toBe("32");
    expect(styleAfter("\x1b[?1049h\x1b[32m\x1b7\x1bc\x1b[?1049h\x1b8")).toBe("");
    // A soft reset clears the one of the screen in use.
    expect(styleAfter("\x1b[31m\x1b7\x1b[?1047h\x1b[!p\x1b[?1047l\x1b8")).toBe("31");
    expect(styleAfter("\x1b[?1047h\x1b[32m\x1b7\x1b[!p\x1b[?1047l\x1b[?1047h\x1b8")).toBe("");
    // So many modes in one code as the terminal takes, and in order.
    expect(styleAfter(`\x1b[31m\x1b[?${"1;".repeat(32)}1049h\x1b[32m\x1b7\x1b8`)).toBe("32");
    expect(styleAfter("\x1b[31m\x1b[?1049;47l\x1b[32m\x1b[?47;1049l")).toBe("");
  });

  it("does not keep the parameters of a code that never ends", () => {
    const state = readCodes(`\x1b[${"1;".repeat(100_000)}`, NO_CODES);
    expect(state.params.length).toBeLessThanOrEqual(256);
    expect(readCodes("1m", state)).toEqual(NO_CODES);
  });
});

const ACCENT = String.fromCodePoint(0x301);
const REPEAT = "\x1b[3b";

/**
 * The places where `text` is not to be cut into outputs: where an output
 * ends, so do its colours, and what is there goes with the character before.
 */
function uncuttable(text: string): Set<number> {
  const places = new Set<number>();
  for (let at = 1; at < text.length; at++) {
    // The decoder never hands on half a character.
    if (text.startsWith(ACCENT, at) || /[\udc00-\udfff]/.test(text[at])) places.add(at);
  }
  readCodes(text, NO_CODES, (start, end) => {
    if (!text.slice(start, end).endsWith("b")) return;
    for (let at = start; at < end; at++) places.add(at);
  });
  return places;
}

/** A source of numbers that gives the same ones in every run. */
function random(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    return (state >>> 8) % below;
  };
}

interface Cell {
  chars: string;
  color: number;
  weight: number;
}

/** The cells of a terminal that was given `texts`. */
async function screen(texts: string[]): Promise<Cell[]> {
  const term = new Terminal({
    cols: 30,
    rows: 10,
    allowProposedApi: true,
    logLevel: "off",
  });
  for (const text of texts) term.write(text);
  await new Promise<void>((resolve) => {
    term.write("", resolve);
  });
  const cells: Cell[] = [];
  const buffer = term.buffer.active;
  for (let y = 0; y < buffer.length; y++) {
    for (let x = 0; x < term.cols; x++) {
      const cell = buffer.getLine(y)?.getCell(x);
      if (!cell) continue;
      cells.push({
        chars: cell.getChars(),
        color: cell.getFgColorMode() + cell.getFgColor(),
        weight: cell.isBold() + cell.isDim(),
      });
    }
  }
  term.dispose();
  return cells;
}

describe("highlighted output in xterm.js", () => {
  const PIECES = [
    "a",
    "b",
    "1",
    " ",
    "up",
    "down 12",
    "10.1.2.3",
    "\r\n",
    "\t",
    String.fromCodePoint(0x1f600),
    String.fromCodePoint(0xe4),
    "\x1b[31m",
    "\x1b[1;94m",
    "\x1b[2m",
    "\x1b[22m",
    "\x1b[0m",
    "\x1b[m",
    "\x1b[39m",
    "\x1b[38;5;208m",
    "\x1b[48;5;31m",
    "\x1b[38;2;10;20;30;1m",
    "\x1b[38:2::9:8:7m",
    // As few and as odd parameters as a code can have.
    "\x1b[38:2:9:8:7m",
    "\x1b[38:5:99m",
    "\x1b[38;5m",
    "\x1b[38;5;300;1m",
    "\x1b[38;2;1;2m",
    "\x1b[38;2:1:2:3:4;1m",
    "\x1b[38;;1m",
    "\x1b[38;9;1;1;1;1m",
    "\x1b[38;2;99999999999;;7m",
    "\x1b[31:7;1:3m",
    `\x1b[${"7;".repeat(40)}31m`,
    "\x1b[58;5;1m",
    "\x1b[4:3m",
    "\x1b[3;4H",
    "\x1b[C",
    "\x1b[2K",
    "\x1b[?25l",
    "\x1b[1 q",
    "\x1b]0;title 12\x07",
    "\x1b]8;;http://up/1\x1b\\",
    "\x1bP1$r12\x1b\\",
    "\x1b_up 12\x1b\\",
    "\x1b(B",
    "\x1bM",
    "\x1b[!p",
    "\x1b7",
    "\x1b8",
    "\x1b[s",
    "\x1b[u",
    "\x1b[?1049h",
    "\x1b[?1049l",
    "\x1b[?47;1048h",
    "\x1b[?1047l",
    "\x1b[?1049;1048h",
    "\x1b[?47;1049l",
    // It repeats the character before it.
    REPEAT,
    // An accent that goes onto the character before it.
    ACCENT,
    "\x9b32m",
    "\x85",
    "\x1b[3",
    "\x1b[",
    "\x1b",
    "\x1b]0;up",
    "\x18",
  ];
  const PATTERNS = ["up", "\\d+", "\\w+", "\\bdown\\b", ".", "[^1]", "p d", "\\s+", "1.*"];
  const COLORS = ["#010203", "#040506", "#070809"];
  const RUNS = 100;
  const own = new Set<number>();

  // Whatever the host sends and however it is cut into outputs: the colours
  // change no character, and nothing else of what they are not for.
  it("shows the same text, and leaves what no rule matches as the host has it", async () => {
    for (const color of COLORS) {
      const [cell] = await screen([
        `\x1b[38;2;${[1, 3, 5].map((i) => String(parseInt(color.slice(i, i + 2), 16))).join(";")}mx`,
      ]);
      own.add(cell.color);
    }
    const next = random(7);
    let colored = 0;
    for (let run = 0; run < RUNS; run++) {
      const text = Array.from({ length: 1 + next(25) }, () => PIECES[next(PIECES.length)]).join("");
      const places = uncuttable(text);
      const texts: string[] = [];
      for (let at = 0; at < text.length; ) {
        let to = Math.min(text.length, at + 1 + next(40));
        while (places.has(to)) to++;
        texts.push(text.slice(at, to));
        at = to;
      }
      const engine = new HighlightEngine(
        Array.from({ length: 1 + next(4) }, () => ({
          pattern: PATTERNS[next(PATTERNS.length)],
          color: COLORS[next(COLORS.length)],
          case_sensitive: true,
          bold: next(3) === 0,
        })),
      );
      let codes = NO_CODES;
      const highlighted = texts.map((part) => {
        const before = codes;
        const result = engine.process(part, before);
        codes = result.codes;
        return result.text;
      });
      const plain = await screen(texts);
      const result = await screen(highlighted);
      const label = `run ${String(run)}: ${JSON.stringify(texts)}`;
      expect(result.map((c) => c.chars).join("|"), label).toBe(plain.map((c) => c.chars).join("|"));
      result.forEach((cell, i) => {
        if (own.has(cell.color)) colored++;
        else expect(cell, label).toEqual(plain[i]);
      });
    }
    expect(colored).toBeGreaterThan(RUNS);
  });

  // With the end of each line held for the next output, where the outputs
  // are cut makes no difference, for rules that do not reach over a line.
  it("colours text cut into outputs anywhere as it colours the text in one", async () => {
    const LINE_PATTERNS = ["up", "\\d+", "\\w+", "\\bdown\\b", ".", "[^1\\r\\n]", "p d", "1.*"];
    const next = random(11);
    let differs = 0;
    for (let run = 0; run < RUNS; run++) {
      const text = Array.from({ length: 1 + next(25) }, () => PIECES[next(PIECES.length)]).join("");
      const texts: string[] = [];
      for (let at = 0; at < text.length; ) {
        let to = Math.min(text.length, at + 1 + next(12));
        // The decoder never hands on half a character.
        while (to < text.length && /[\udc00-\udfff]/.test(text[to])) to++;
        texts.push(text.slice(at, to));
        at = to;
      }
      const engine = new HighlightEngine(
        Array.from({ length: 1 + next(4) }, () => ({
          pattern: LINE_PATTERNS[next(LINE_PATTERNS.length)],
          color: COLORS[next(COLORS.length)],
          case_sensitive: true,
          bold: next(3) === 0,
        })),
      );
      let codes = NO_CODES;
      let held = "";
      const highlighted: string[] = [];
      const unheld: string[] = [];
      let unheldCodes = NO_CODES;
      texts.forEach((part, i) => {
        const whole = held + part;
        const result = engine.process(whole, codes, undefined, i < texts.length - 1);
        highlighted.push(result.text);
        codes = result.codes;
        held = whole.slice(whole.length - result.held);
        const alone = engine.process(part, unheldCodes);
        unheld.push(alone.text);
        unheldCodes = alone.codes;
      });
      const once = await screen([engine.process(text, NO_CODES).text]);
      const label = `run ${String(run)}: ${JSON.stringify(texts)}`;
      expect(await screen(highlighted), label).toEqual(once);
      if (JSON.stringify(await screen(unheld)) !== JSON.stringify(once)) differs++;
    }
    // Without holding, some of them differ.
    expect(differs).toBeGreaterThan(0);
  });
});
