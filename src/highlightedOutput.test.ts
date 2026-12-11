import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  HighlightedOutput,
  MAX_SLOW_RULES,
  MAX_UNREAD,
  MAX_WAITING,
  MAX_WAITING_MS,
  RULE_LIMIT_MS,
  START_LIMIT_MS,
  type HighlightAnswer,
  type HighlightRequest,
} from "./highlightedOutput";
import { useHighlightStore, type HighlightProfile } from "./stores/highlightStore";
import { useToastStore } from "./stores/toastStore";
import { NO_CODES, type CodeState } from "./terminalCodes";

vi.mock("./i18n", () => ({
  default: {
    t: (key: string, values: { name: string; pattern: string }) =>
      `${key}|${values.name}|${values.pattern}`,
  },
}));

/** Where a session's output is after `text`, told apart by its length. */
function after(text: string): CodeState {
  return { ...NO_CODES, params: String(text.length) };
}

/** A worker that answers when the test says so. */
class FakeWorker {
  static all: FakeWorker[] = [];
  onmessage: ((event: { data: HighlightAnswer }) => void) | null = null;
  onerror: ((event: { preventDefault: () => void }) => void) | null = null;
  requests: HighlightRequest[] = [];
  terminated = false;

  constructor() {
    FakeWorker.all.push(this);
  }

  postMessage(request: HighlightRequest): void {
    this.requests.push(request);
  }

  terminate(): void {
    this.terminated = true;
  }

  answer(...answers: HighlightAnswer[]): void {
    for (const data of answers) this.onmessage?.({ data });
  }

  /** The texts it was given. */
  get texts(): string[] {
    return this.requests.flatMap((r) => (r.kind === "text" ? [r.text] : []));
  }

  get patterns(): string[] {
    return this.requests.flatMap((r) => (r.kind === "rules" ? r.rules.map((x) => x.pattern) : []));
  }

  /** Answer the text it was given last, in capitals. */
  finish(): void {
    const text = this.texts[this.texts.length - 1];
    this.answer({ kind: "done", text: text.toUpperCase(), codes: after(text) });
  }
}

function worker(index = FakeWorker.all.length - 1): FakeWorker {
  return FakeWorker.all[index];
}

function profile(patterns: string[], name = "Cisco"): HighlightProfile {
  return {
    id: name,
    name,
    sort_order: 0,
    rules: patterns.map((pattern) => ({
      pattern,
      color: "#00ff00",
      case_sensitive: true,
      bold: false,
    })),
  };
}

const outputs: HighlightedOutput[] = [];

/** An output with `patterns` for its profile, and what it has shown. */
function shownWith(p: HighlightProfile | null): { output: HighlightedOutput; shown: string[] } {
  const shown: string[] = [];
  const output = new HighlightedOutput((text) => shown.push(text));
  outputs.push(output);
  output.setProfile(p);
  return { output, shown };
}

function toasts(): string[] {
  return useToastStore.getState().toasts.map((t) => t.message);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("Worker", FakeWorker);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  FakeWorker.all = [];
  useHighlightStore.setState({ slowRules: new Set() });
  useToastStore.setState({ toasts: [] });
});

afterEach(() => {
  for (const output of outputs.splice(0)) output.dispose();
  expect(FakeWorker.all.every((w) => w.terminated)).toBe(true);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("HighlightedOutput", () => {
  it("shows output at once, and starts no worker, without a profile or with one that has no rules", () => {
    for (const p of [null, profile([])]) {
      const { output, shown } = shownWith(p);
      output.push("up");
      expect(shown).toEqual(["up"]);
    }
    expect(FakeWorker.all).toHaveLength(0);
  });

  it("gives the worker a text at a time, and shows them in order", () => {
    const { output, shown } = shownWith(profile(["up"]));
    output.push("one");
    output.push("two");
    expect(worker().texts).toEqual([]);
    worker().answer({ kind: "ready" });
    expect(worker().texts).toEqual(["one"]);
    worker().finish();
    expect(worker().texts).toEqual(["one", "two"]);
    expect(shown).toEqual(["ONE"]);
    worker().finish();
    expect(shown).toEqual(["ONE", "TWO"]);
  });

  it("shows the app's own text as it is, after the output before it", () => {
    const { output, shown } = shownWith(profile(["up"]));
    worker().answer({ kind: "ready" });
    output.push("last");
    output.push("ended", true);
    output.push("reconnect?", true);
    expect(shown).toEqual([]);
    worker().finish();
    expect(shown).toEqual(["LAST", "ended", "reconnect?"]);
    output.push("again", true);
    expect(shown).toHaveLength(4);
    expect(worker().texts).toEqual(["last"]);
  });

  it("has one worker for the sessions of a profile, which take turns", () => {
    const a = shownWith(profile(["up"]));
    const b = shownWith(profile(["up"]));
    const other = shownWith(profile(["down"], "Linux"));
    expect(FakeWorker.all).toHaveLength(2);
    worker(0).answer({ kind: "ready" });
    for (const text of ["a1", "a2", "a3"]) a.output.push(text);
    b.output.push("b1");
    for (let i = 0; i < 4; i++) worker(0).finish();
    expect(worker(0).texts).toEqual(["a1", "b1", "a2", "a3"]);
    expect(b.shown).toEqual(["B1"]);
    expect(other.shown).toEqual([]);
    // The worker ends with the last of its sessions.
    a.output.dispose();
    expect(worker(0).terminated).toBe(false);
    b.output.dispose();
    expect(worker(0).terminated).toBe(true);
  });

  it("switches off a rule that takes too long, says so, and goes on without it", () => {
    const { output, shown } = shownWith(profile(["up", "(a+)+$", "down"]));
    const next = shownWith(profile(["up", "(a+)+$", "down"]));
    worker().answer({ kind: "ready" });
    output.push("aaaa!");
    next.output.push("later");
    worker().answer({ kind: "rule", index: 0 }, { kind: "rule", index: 1 });
    vi.advanceTimersByTime(RULE_LIMIT_MS - 250);
    expect(worker(0).terminated).toBe(false);
    vi.advanceTimersByTime(250);
    expect(worker(0).terminated).toBe(true);
    expect(toasts()).toEqual(["highlighting.ruleSwitchedOff|Cisco|(a+)+$"]);
    expect(useToastStore.getState().toasts[0].sticky).toBe(true);
    // What the ended worker still had to say is not heard.
    worker(0).finish();
    expect(shown).toEqual([]);

    expect(worker(1).patterns).toEqual(["up", "down"]);
    worker(1).answer({ kind: "ready" });
    expect(worker(1).texts).toEqual(["aaaa!"]);
    worker(1).finish();
    worker(1).finish();
    expect(shown).toEqual(["AAAA!"]);
    expect(next.shown).toEqual(["LATER"]);
  });

  it("names the rule by its place among those the worker was given", () => {
    const { output } = shownWith(profile(["one", "two", "three"]));
    for (const index of [0, 1]) {
      worker().answer({ kind: "ready" });
      if (index === 0) output.push("text");
      worker().answer({ kind: "rule", index });
      vi.advanceTimersByTime(RULE_LIMIT_MS);
    }
    expect(toasts().map((t) => t.split("|")[2])).toEqual(["one", "three"]);
  });

  it("keeps a slow rule off for a session that comes later, until its pattern is changed", () => {
    const first = shownWith(profile(["slow"]));
    worker().answer({ kind: "ready" });
    first.output.push("text");
    worker().answer({ kind: "rule", index: 0 });
    vi.advanceTimersByTime(RULE_LIMIT_MS);
    // No rule is left, so no worker either.
    expect(FakeWorker.all).toHaveLength(1);
    expect(first.shown).toEqual(["text"]);
    first.output.push("more");
    expect(first.shown).toEqual(["text", "more"]);

    shownWith(profile(["slow", "fine"], "Linux"));
    expect(worker().patterns).toEqual(["fine"]);
    first.output.setProfile(profile(["slow?"]));
    expect(worker().patterns).toEqual(["slow?"]);
  });

  it("gives a profile up once too many of its rules were slow", () => {
    const { output, shown } = shownWith(
      profile(Array.from({ length: 50 }, (_, i) => `r${String(i)}`)),
    );
    output.push("text");
    for (let i = 0; i < MAX_SLOW_RULES; i++) {
      expect(shown).toEqual([]);
      worker().answer({ kind: "ready" }, { kind: "rule", index: 0 });
      vi.advanceTimersByTime(RULE_LIMIT_MS);
    }
    expect(shown).toEqual(["text"]);
    expect(FakeWorker.all).toHaveLength(MAX_SLOW_RULES);
    expect(toasts()).toHaveLength(MAX_SLOW_RULES);
    expect(toasts()[MAX_SLOW_RULES - 1]).toBe("highlighting.profileSwitchedOff|Cisco|");
    output.push("more");
    expect(shown).toEqual(["text", "more"]);

    // Also for a session that is opened later, until the profile is changed.
    output.dispose();
    const later = shownWith(profile(Array.from({ length: 50 }, (_, i) => `r${String(i)}`)));
    later.output.push("text");
    expect(later.shown).toEqual(["text"]);
    expect(FakeWorker.all).toHaveLength(MAX_SLOW_RULES);
    later.output.setProfile(profile(["r49"]));
    expect(worker().patterns).toEqual(["r49"]);
  });

  it("takes a rule that was switched off from the other profiles in use as well", () => {
    const a = shownWith(profile(["slow"]));
    const b = shownWith(profile(["slow", "fine"], "Linux"));
    const c = shownWith(profile(["slow", "slow"], "Both"));
    for (const w of FakeWorker.all) w.answer({ kind: "ready" });
    a.output.push("text");
    worker(0).answer({ kind: "rule", index: 0 });
    vi.advanceTimersByTime(RULE_LIMIT_MS);

    b.output.push("text");
    expect(worker(1).terminated).toBe(true);
    expect(worker().patterns).toEqual(["fine"]);
    worker().answer({ kind: "ready" });
    worker().finish();
    expect(b.shown).toEqual(["TEXT"]);
    c.output.push("text");
    expect(c.shown).toEqual(["text"]);
    expect(toasts()).toEqual(["highlighting.ruleSwitchedOff|Cisco|slow"]);
  });

  it("shows output as it is that has waited too long, though every rule answers in time", () => {
    const { output, shown } = shownWith(profile(["a"]));
    worker().answer({ kind: "ready" });
    output.push("one");
    output.push("two");
    const step = RULE_LIMIT_MS - 250;
    for (let waited = 0; waited <= MAX_WAITING_MS; waited += step) {
      expect(shown).toEqual([]);
      worker().answer({ kind: "rule", index: 0 });
      vi.advanceTimersByTime(step);
    }
    expect(shown).toEqual(["one", "two"]);
    expect(toasts()).toEqual([]);
    worker().finish();
    output.push("three");
    worker().finish();
    expect(shown).toEqual(["one", "two", "THREE"]);
  });

  it("goes on after a text that the terminal refuses", () => {
    const shown: string[] = [];
    const output = new HighlightedOutput((text) => {
      if (text === "ONE") throw new Error("write data discarded");
      shown.push(text);
    });
    outputs.push(output);
    output.setProfile(profile(["a"]));
    worker().answer({ kind: "ready" });
    output.push("one");
    output.push("two");
    worker().finish();
    worker().finish();
    expect(shown).toEqual(["TWO"]);
  });

  it("blames no rule for a worker that is slow to begin with a text", () => {
    const { output, shown } = shownWith(profile(["a"]));
    worker().answer({ kind: "ready" });
    output.push("text");
    vi.advanceTimersByTime(3 * RULE_LIMIT_MS);
    worker().finish();
    expect(shown).toEqual(["TEXT"]);
    expect(toasts()).toEqual([]);
  });

  it("takes a worker that ends by itself for one stopped at its rule", () => {
    const { output, shown } = shownWith(profile(["a", "b"]));
    worker().answer({ kind: "ready" });
    output.push("text");
    worker().answer({ kind: "rule", index: 1 });
    worker().onerror?.({ preventDefault: vi.fn() });
    expect(worker().patterns).toEqual(["a"]);
    worker().answer({ kind: "ready" });
    worker().finish();
    expect(shown).toEqual(["TEXT"]);
  });

  it("lets the rules of a profile take as long as they need while each one answers", () => {
    const { output, shown } = shownWith(profile(["a", "b", "c", "d"]));
    worker().answer({ kind: "ready" });
    output.push("text");
    for (let index = 0; index < 4; index++) {
      worker().answer({ kind: "rule", index });
      vi.advanceTimersByTime(RULE_LIMIT_MS - 250);
    }
    worker().finish();
    expect(shown).toEqual(["TEXT"]);
    expect(toasts()).toEqual([]);
  });

  // The computer slept, or the window was busy: what the worker answered
  // meanwhile is only read after the timer has run.
  it("does not take time in which the window did not run for the rule's", () => {
    const { output, shown } = shownWith(profile(["a"]));
    worker().answer({ kind: "ready" });
    output.push("text");
    worker().answer({ kind: "rule", index: 0 });
    const start = performance.now();
    vi.spyOn(performance, "now").mockImplementation(() => start + 60_000);
    vi.advanceTimersByTime(250);
    expect(worker().terminated).toBe(false);
    worker().finish();
    expect(shown).toEqual(["TEXT"]);
  });

  it("shows output that its rules do not keep up with as it is", () => {
    const { output, shown } = shownWith(profile(["a"]));
    worker().answer({ kind: "ready" });
    output.push("first");
    output.push("x".repeat(MAX_WAITING));
    expect(shown).toEqual(["first", "x".repeat(MAX_WAITING)]);
    // The answer to what is shown by now is not shown again.
    output.push("next");
    worker().finish();
    expect(shown).toHaveLength(2);
    expect(worker().texts).toEqual(["first", "next"]);
    worker().finish();
    expect(shown[2]).toBe("NEXT");
  });

  it("shows what waits when the profile changes, and keeps its worker when nothing in it did", () => {
    const { output, shown } = shownWith(profile(["a"]));
    worker().answer({ kind: "ready" });
    output.push("one");
    output.setProfile(profile(["a"]));
    expect(FakeWorker.all).toHaveLength(1);
    expect(shown).toEqual([]);
    output.setProfile(profile(["b"]));
    expect(shown).toEqual(["one"]);
    expect(FakeWorker.all.map((w) => w.terminated)).toEqual([true, false]);
    output.setProfile(null);
    output.push("two");
    expect(shown).toEqual(["one", "two"]);
  });

  it("gives the worker what was shown without one since the last text, and where that was", () => {
    const { output } = shownWith(null);
    output.push("before");
    output.push("ended", true);
    output.setProfile(profile(["a"]));
    worker().answer({ kind: "ready" });
    output.push("one");
    output.push("two");
    worker().finish();
    // What the profile before did not get to.
    output.setProfile(profile(["b"]));
    output.push("three");
    worker().answer({ kind: "ready" });
    const sent = FakeWorker.all
      .flatMap((w) => w.requests)
      .flatMap((r) => (r.kind === "text" ? [[r.unread, r.text, r.codes]] : []));
    expect(sent).toEqual([
      ["before", "one", NO_CODES],
      ["", "two", after("one")],
      ["two", "three", after("one")],
    ]);
  });

  it("keeps only the end of what no worker has read", () => {
    const { output } = shownWith(profile(["a"]));
    for (let i = 0; i < 40; i++) output.push("x".repeat(MAX_WAITING / 8));
    output.push("end");
    output.showAsIs();
    const kept = (): number => output.nextText()?.unread.length ?? -1;
    output.push("y");
    expect(kept()).toBeGreaterThanOrEqual(MAX_UNREAD);
    expect(kept()).toBeLessThanOrEqual(2 * MAX_UNREAD);
    expect(output.nextText()?.unread.endsWith("end")).toBe(true);
    expect(output.nextText()?.codes).toEqual(NO_CODES);
  });

  it("drops what waits once the terminal is gone", () => {
    const { output, shown } = shownWith(profile(["a"]));
    worker().answer({ kind: "ready" });
    output.push("one");
    output.dispose();
    worker().finish();
    expect(shown).toEqual([]);
  });

  it("goes on without highlighting where no worker runs", () => {
    const failures: ((output: HighlightedOutput) => void)[] = [
      // It answers nothing.
      () => vi.advanceTimersByTime(2 * START_LIMIT_MS),
      // Its script cannot be loaded.
      () => worker().onerror?.({ preventDefault: vi.fn() }),
    ];
    for (const fail of failures) {
      useToastStore.setState({ toasts: [] });
      const { output, shown } = shownWith(profile(["a"]));
      output.push("one");
      fail(output);
      output.push("two");
      expect(shown).toEqual(["one", "two"]);
      expect(toasts()).toEqual(["highlighting.unavailable|Cisco|"]);
      output.dispose();
    }
    vi.stubGlobal(
      "Worker",
      vi.fn(() => {
        throw new Error("no workers here");
      }),
    );
    useToastStore.setState({ toasts: [] });
    const { output, shown } = shownWith(profile(["a"]));
    output.push("one");
    expect(shown).toEqual(["one"]);
    expect(toasts()).toEqual(["highlighting.unavailable|Cisco|"]);
  });

  it("quotes a name and a pattern without what changes how text displays, and cut short", () => {
    const rtl = String.fromCodePoint(0x202e);
    const { output } = shownWith(profile([`a${rtl}${"b".repeat(100)}`], `N${rtl}ame`));
    worker().answer({ kind: "ready" });
    output.push("text");
    worker().answer({ kind: "rule", index: 0 });
    vi.advanceTimersByTime(RULE_LIMIT_MS);
    expect(toasts()).toEqual([`highlighting.ruleSwitchedOff|Name|a${"b".repeat(63)}…`]);
  });
});
