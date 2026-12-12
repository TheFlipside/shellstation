import i18n from "./i18n";
import { textForNotice } from "./sessionLogNotice";
import {
  ruleKey,
  useHighlightStore,
  type HighlightProfile,
  type HighlightRule,
} from "./stores/highlightStore";
import { useToastStore } from "./stores/toastStore";
import { NO_CODES, type CodeState } from "./terminalCodes";

/**
 * Highlights terminal output in workers, one for each profile in use, so that
 * a pattern that takes very long holds up the output it runs on and not the
 * window. A rule that takes longer than `RULE_LIMIT_MS` is switched off: its
 * worker is ended, and a new one goes on without the rule.
 */

/**
 * What the window sends a worker: first the rules, then a text at a time.
 * `unread` is the output right before it that no worker has seen, and `codes`
 * is where the session's output was before that. With `hold`, the worker
 * holds back the end of the line the text ends in (`HighlightEngine.process`).
 */
export type HighlightRequest =
  | { kind: "rules"; rules: HighlightRule[] }
  | { kind: "text"; text: string; unread: string; codes: CodeState; hold: boolean };

/**
 * What a worker answers: `rule` comes right before that rule runs, and `done`
 * says where the session's output is after the text, but for the `held` units
 * at its end, which the text it answers with leaves out.
 */
export type HighlightAnswer =
  | { kind: "ready" }
  | { kind: "rule"; index: number }
  | { kind: "done"; text: string; codes: CodeState; held: number };

/** How long one rule may take on one text. */
export const RULE_LIMIT_MS = 1_000;

/**
 * How many rules of a profile are switched off one by one, each after its
 * second. At the last of them the profile is given up: one with hundreds of
 * such rules would otherwise hold up its sessions for minutes.
 */
export const MAX_SLOW_RULES = 5;

/** How long a worker may take to start, which a busy machine can stretch. */
export const START_LIMIT_MS = 10_000;

/** How often a worker that is at work is looked after. */
const CHECK_MS = 250;

/**
 * How much output of one session may wait for its rules, in UTF-16 units.
 * Past it, what waits is shown without highlighting: a session that puts out
 * more than its rules keep up with is shown as fast as it comes, and what
 * waits takes no more memory than this.
 */
export const MAX_WAITING = 1_048_576;

/**
 * How much of the latest output that was shown without a worker is kept for
 * the next one to read, up to twice as much: it is for the codes in it, such
 * as the colour the host has set. The window does not read them itself, since
 * nothing would limit the time that takes.
 */
export const MAX_UNREAD = 16_384;

/**
 * How long an output may wait for its rules. Past it, it is shown without
 * highlighting, with what came after it: rules that each stay below their
 * limit can still take seconds on every text, and a remote host can send one
 * such text after the other.
 */
export const MAX_WAITING_MS = 5_000;

/**
 * How long the end of a line that an output ends in waits for the next output
 * before it is shown by itself. The parts of what a host sends at once come
 * right after each other; a prompt, or the echo of what is typed, is shown so
 * much later.
 */
export const MAX_HOLD_MS = 20;

/**
 * How long the end of one line is held at the most, over the outputs that add
 * to it. A host that sends a character at a time, each within `MAX_HOLD_MS`,
 * would otherwise keep it from being shown.
 */
export const MAX_HELD_FOR_MS = 1_000;

/**
 * How much of a session's output that waits goes to the worker as one text, in
 * UTF-16 units: all of it up to this, and at least one output, so that a host
 * that sends a character at a time costs no worker run for each.
 */
export const MAX_MERGED = 16_384;

/**
 * How many outputs of one session may wait for its rules. Past it, what waits
 * is shown without highlighting, as past `MAX_WAITING`: a host that sends a
 * character at a time would otherwise keep an object for each.
 */
export const MAX_WAITING_OUTPUTS = 4_096;

/**
 * How much output a held end of a line waits for before it goes to the worker
 * with it, unless its `MAX_HOLD_MS` are over first: the held end is gone
 * through again with what follows it, and so with no less than about as much.
 */
export const MIN_AFTER_HELD = 1_024;

/** How much of a name and of a pattern the notice quotes, in characters. */
const MAX_NOTICE_CHARS = 64;

/** The workers in use, by the rules they were given. */
const runners = new Map<string, RulesRunner>();

/** The rules that are given up until the app is started again. */
const givenUp = new Set<string>();

/**
 * Rules as a key: by what they are, since the profiles are read again after an
 * import or when the settings open, which gives each a new object. Kept, since
 * every terminal with the profile asks for it and a profile can be 1 MiB.
 */
const keys = new WeakMap<HighlightRule[], string>();

function keyOf(rules: HighlightRule[]): string {
  let key = keys.get(rules);
  if (key === undefined) {
    key = JSON.stringify(rules);
    keys.set(rules, key);
  }
  return key;
}

/** One worker and the sessions whose output it highlights, in turn. */
class RulesRunner {
  private readonly outputs = new Set<HighlightedOutput>();
  /** Those with a text for the worker, the one whose turn is next first. */
  private readonly turns = new Set<HighlightedOutput>();
  private worker: Worker | null = null;
  private ready = false;
  /** No worker could be started, or too many rules were slow: no rule runs. */
  private failed: boolean;
  private slowRules = 0;
  /** The store's slow rules as the worker's rules were chosen. */
  private knownSlow: ReadonlySet<string> = new Set();
  /** The profile's name for a notice: that of the session served last. */
  private name = "";
  /** The rules the worker was given: those that are not switched off. */
  private rules: HighlightRule[] = [];
  private rule: number | null = null;
  /** The worker has a text. */
  private busy = false;
  /** Whose text it is; null once that session has shown it without it. */
  private current: HighlightedOutput | null = null;
  private timer: number | undefined;
  private silent = 0;
  private lastCheck = 0;
  /** How long the worker has been at work, in milliseconds (`watch`). */
  clock = 0;

  constructor(
    private readonly key: string,
    private readonly allRules: HighlightRule[],
  ) {
    this.failed = givenUp.has(key);
  }

  attach(output: HighlightedOutput): void {
    this.outputs.add(output);
    if (this.outputs.size > 1) return;
    this.name = output.profileName;
    this.start();
  }

  detach(output: HighlightedOutput): void {
    this.withdraw(output);
    this.outputs.delete(output);
    if (this.outputs.size > 0) return;
    this.stop();
    runners.delete(this.key);
  }

  /** `output` has a text for the worker. */
  request(output: HighlightedOutput): void {
    if (this.failed || this.rules.length === 0) {
      output.showAsIs();
      return;
    }
    if (this.current !== output) this.turns.add(output);
    this.next();
  }

  /** `output` has shown what it had without waiting for the worker. */
  withdraw(output: HighlightedOutput): void {
    this.turns.delete(output);
    if (this.current === output) this.current = null;
  }

  private start(): void {
    if (this.failed) return;
    const { slowRules } = useHighlightStore.getState();
    this.knownSlow = slowRules;
    this.rules = this.allRules.filter((rule) => !slowRules.has(ruleKey(rule)));
    this.ready = false;
    this.rule = null;
    if (this.rules.length === 0) {
      for (const output of [...this.turns]) output.showAsIs();
      return;
    }
    try {
      const worker = new Worker(new URL("./highlight.worker.ts", import.meta.url), {
        type: "module",
      });
      this.worker = worker;
      // An ended worker can still have messages on their way.
      worker.onmessage = ({ data }: MessageEvent<HighlightAnswer>) => {
        if (this.worker === worker) this.onAnswer(data);
      };
      worker.onerror = (event) => {
        event.preventDefault();
        if (this.worker === worker) this.onSilence();
      };
      this.send({ kind: "rules", rules: this.rules });
      this.watch();
    } catch {
      this.failToRun();
    }
  }

  private stop(): void {
    this.worker?.terminate();
    this.worker = null;
    this.busy = false;
    this.current = null;
    window.clearInterval(this.timer);
    this.timer = undefined;
  }

  private send(request: HighlightRequest): void {
    this.worker?.postMessage(request);
  }

  private next(): void {
    if (!this.ready || this.busy) return;
    // A rule can have been switched off in another profile meanwhile.
    const { slowRules } = useHighlightStore.getState();
    if (slowRules !== this.knownSlow) {
      this.knownSlow = slowRules;
      if (this.rules.some((rule) => slowRules.has(ruleKey(rule)))) {
        this.stop();
        this.start();
        return;
      }
    }
    for (const output of this.turns) {
      this.turns.delete(output);
      const next = output.nextText();
      if (next === null) continue;
      this.busy = true;
      this.current = output;
      this.name = output.profileName;
      this.rule = null;
      this.send({ kind: "text", ...next });
      this.watch();
      return;
    }
    window.clearInterval(this.timer);
    this.timer = undefined;
  }

  private onAnswer(answer: HighlightAnswer): void {
    this.silent = 0;
    switch (answer.kind) {
      case "ready":
        this.ready = true;
        break;
      case "rule":
        this.rule = answer.index;
        return;
      case "done": {
        const output = this.current;
        this.busy = false;
        this.current = null;
        // Behind the others: a session that puts out a lot does not keep
        // them waiting.
        if (output?.show(answer.text, answer.codes, answer.held)) this.turns.add(output);
        break;
      }
    }
    this.next();
  }

  /**
   * Looks after the worker until it has nothing to do. What counts is the
   * time without an answer, and of the time between two looks at most half a
   * rule's: after the window itself was held up, or the computer slept, the
   * answers that came meanwhile are still to be read. Before its first rule a
   * worker has the time it has to start: no rule is to blame yet.
   */
  private watch(): void {
    this.silent = 0;
    this.lastCheck = performance.now();
    this.timer ??= window.setInterval(() => {
      const now = performance.now();
      const elapsed = Math.min(now - this.lastCheck, RULE_LIMIT_MS / 2);
      this.lastCheck = now;
      this.silent += elapsed;
      this.clock += elapsed;
      for (const output of this.outputs) output.showOverdue(this.clock);
      if (this.silent >= (this.rule === null ? START_LIMIT_MS : RULE_LIMIT_MS)) this.onSilence();
    }, CHECK_MS);
  }

  /** The worker does not answer, or has ended by itself. */
  private onSilence(): void {
    const rule = this.rule === null ? undefined : this.rules[this.rule];
    if (!this.ready || !this.busy || rule === undefined) {
      this.failToRun();
      return;
    }
    useHighlightStore.getState().markSlow(rule);
    this.slowRules += 1;
    if (this.slowRules >= MAX_SLOW_RULES) {
      givenUp.add(this.key);
      this.giveUp("highlighting.profileSwitchedOff");
      return;
    }
    // The text is still the first its session waits for. It is the next one
    // again, for the rules that are left.
    const waiting = [...this.turns];
    if (this.current !== null) waiting.unshift(this.current);
    this.turns.clear();
    for (const output of waiting) this.turns.add(output);
    this.notify("highlighting.ruleSwitchedOff", rule);
    this.stop();
    this.start();
  }

  private failToRun(): void {
    // eslint-disable-next-line no-console -- diagnostic detail goes to devtools, not the UI
    console.warn("the highlight worker could not be started or ended by itself");
    this.giveUp("highlighting.unavailable");
  }

  private giveUp(notice: string): void {
    this.stop();
    this.failed = true;
    this.notify(notice);
    this.turns.clear();
    for (const output of this.outputs) output.showAsIs();
  }

  /** Sticky: the output goes on without the colours, and nothing else tells. */
  private notify(key: string, rule?: HighlightRule): void {
    useToastStore.getState().addToast(
      i18n.t(key, {
        // Both can be from a file that someone else made.
        name: textForNotice(this.name, MAX_NOTICE_CHARS),
        pattern: textForNotice(rule?.pattern ?? "", MAX_NOTICE_CHARS),
      }),
      "warning",
      { sticky: true },
    );
  }
}

interface Waiting {
  text: string;
  /** The app's own text, which no rule is for. */
  asIs: boolean;
  /** The runner's clock when it came. */
  since: number;
  /**
   * The end of a line that the worker held back, which goes in front of the
   * next output. Only the first can be one.
   */
  held?: boolean;
}

/**
 * The way of one terminal's output to the screen: through the rules of its
 * session's highlight profile, if it has one, and always in order.
 */
export class HighlightedOutput {
  private runner: RulesRunner | null = null;
  private runnerKey: string | null = null;
  /** What is not shown yet, the oldest first. */
  private waiting: Waiting[] = [];
  private waitingLength = 0;
  private name = "";
  /** What was shown since the last text that a worker read, or the end of it. */
  private unread = "";
  /** Where the session's output was before `unread`. */
  private codes = NO_CODES;
  /** How many of `waiting` the text given out last is made of. */
  private given = 0;
  /** Ends the wait of a held end of a line for the next output. */
  private holdTimer: number | undefined;
  /** A held end of a line has waited long enough and is to be shown by itself. */
  private holdOver = false;
  /** When the line that is held was first held, or null. */
  private holdingSince: number | null = null;

  constructor(private readonly writeToTerminal: (text: string) => void) {}

  get profileName(): string {
    return this.name;
  }

  /**
   * Highlight from now on by `profile`, or not at all. What waits for the
   * rules of the one before is shown without them.
   */
  setProfile(profile: HighlightProfile | null): void {
    this.name = profile?.name ?? "";
    const key = profile && profile.rules.length > 0 ? keyOf(profile.rules) : null;
    if (key === this.runnerKey) return;
    this.showAsIs();
    this.runner?.detach(this);
    this.runnerKey = key;
    this.runner = null;
    if (key === null || profile === null) return;
    let runner = runners.get(key);
    if (!runner) {
      runner = new RulesRunner(key, profile.rules);
      runners.set(key, runner);
    }
    runner.attach(this);
    this.runner = runner;
  }

  /** Output of the session, or with `asIs` a text of the app's own. */
  push(text: string, asIs = false): void {
    if (this.waiting.length === 0 && (asIs || this.runner === null)) {
      if (!asIs) this.keepUnread(text);
      this.write(text);
      return;
    }
    // The end of a character that a read cut in two can be all there is.
    if (text === "") return;
    this.waiting.push({ text, asIs, since: this.runner?.clock ?? 0 });
    this.waitingLength += text.length;
    if (this.waitingLength > MAX_WAITING || this.waiting.length > MAX_WAITING_OUTPUTS) {
      this.showAsIs();
    } else {
      this.runner?.request(this);
    }
  }

  /**
   * The text the rules are for next, or null if nothing is for them now: the
   * session's output that waits, up to `MAX_MERGED`. A held end of a line
   * goes with what follows it once that is `MIN_AFTER_HELD`, before a text of
   * the app's own, or once it has waited `MAX_HOLD_MS`, and by itself only in
   * the last two cases.
   */
  nextText(): { text: string; unread: string; codes: CodeState; hold: boolean } | null {
    this.given = 0;
    if (this.waiting.length === 0) return null;
    const first = this.waiting[0];
    let text = "";
    let given = 0;
    const least = first.held ? 2 : 1;
    while (given < this.waiting.length) {
      const next = this.waiting[given];
      if (next.asIs || (given >= least && text.length + next.text.length > MAX_MERGED)) break;
      text += next.text;
      given++;
    }
    // The app's own text comes when the session's output has ended.
    const beforeOwn = given < this.waiting.length && this.waiting[given].asIs;
    const all = given === this.waiting.length;
    if (first.held && !this.holdOver && all && text.length - first.text.length < MIN_AFTER_HELD) {
      return null;
    }
    this.given = given;
    const hold =
      !beforeOwn &&
      (given > 1 || !first.held) &&
      (this.holdingSince === null || performance.now() - this.holdingSince < MAX_HELD_FOR_MS);
    return { text, unread: this.unread, codes: this.codes, hold };
  }

  /**
   * Show the text given out last as the rules made it, but for the `held`
   * units at its end, which wait for the next output, and what of the app's
   * own came right after it. `codes` is where the session's output is before
   * what is held. Returns whether another text is for the rules now.
   */
  show(highlighted: string, codes: CodeState, held: number): boolean {
    this.stopHolding();
    const given = this.waiting.splice(0, this.given);
    this.given = 0;
    const text = given.map((waiting) => waiting.text).join("");
    this.waitingLength -= text.length;
    this.holdOver = false;
    this.unread = "";
    this.codes = codes;
    // All of it can be held.
    if (highlighted !== "") this.write(highlighted);
    if (held > 0) {
      // It waits since the oldest output it is from.
      let since = 0;
      for (let i = given.length - 1, left = held; i >= 0 && left > 0; i--) {
        since = given[i].since;
        left -= given[i].text.length;
      }
      // The same line goes on where what was held before is still in it.
      const before = given.length > 0 && given[0].held ? given[0].text.length : 0;
      if (this.holdingSince === null || held <= text.length - before) {
        this.holdingSince = performance.now();
      }
      this.waiting.unshift({ text: text.slice(-held), asIs: false, since, held: true });
      this.waitingLength += held;
    } else {
      this.holdingSince = null;
    }
    while (this.waiting[0]?.asIs) this.write(this.shift());
    if (this.waiting[0]?.held) {
      this.holdTimer = window.setTimeout(() => {
        this.holdTimer = undefined;
        this.holdOver = true;
        this.runner?.request(this);
      }, MAX_HOLD_MS);
    }
    return this.waiting.length > 0;
  }

  /** Show everything that waits, without the rules. */
  showAsIs(): void {
    this.stopHolding();
    this.holdOver = false;
    this.holdingSince = null;
    this.runner?.withdraw(this);
    while (this.waiting.length > 0) {
      const { asIs } = this.waiting[0];
      const text = this.shift();
      if (!asIs) this.keepUnread(text);
      this.write(text);
    }
  }

  /** Show everything that waits if the first of it has waited too long. */
  showOverdue(clock: number): void {
    if (this.waiting.length > 0 && clock - this.waiting[0].since > MAX_WAITING_MS) this.showAsIs();
  }

  /** The terminal is gone: what waits is dropped. */
  dispose(): void {
    this.stopHolding();
    this.waiting = [];
    this.waitingLength = 0;
    this.runner?.detach(this);
    this.runner = null;
    this.runnerKey = null;
  }

  private stopHolding(): void {
    window.clearTimeout(this.holdTimer);
    this.holdTimer = undefined;
  }

  private keepUnread(text: string): void {
    this.unread += text;
    if (this.unread.length <= 2 * MAX_UNREAD) return;
    this.unread = this.unread.slice(-MAX_UNREAD);
    this.codes = NO_CODES;
  }

  /**
   * xterm.js refuses a text, by throwing, while it has 50 MB still to parse.
   * That text is lost, as it was before; what comes after it must not be.
   */
  private write(text: string): void {
    try {
      this.writeToTerminal(text);
    } catch {
      // eslint-disable-next-line no-console -- diagnostic detail goes to devtools, not the UI
      console.warn("the terminal refused an output; dropped it");
    }
  }

  private shift(): string {
    const text = this.waiting.shift()?.text ?? "";
    this.waitingLength -= text.length;
    return text;
  }
}
