/**
 * The prompts of the backend and their time, with real translations.
 *
 * The backend gives a host key prompt and a login prompt a minute each, from
 * when the window says that it shows them, which it does one after the
 * other. The contract pinned here: the window says so when a prompt's turn
 * has come and no sooner, nothing can be entered into a prompt whose time is
 * up, the user is told so, one that was never shown goes unseen, and the
 * next prompt comes up only once the user has closed the one before, not
 * under a click or a password that was meant for that one.
 */
import { StrictMode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import i18next from "i18next";
import { I18nextProvider, initReactI18next } from "react-i18next";
import en from "../locales/en/translation.json";
import type { HostVerifyRequest } from "./HostVerifyDialog";
import type { KbdInteractiveRequest } from "./KbdInteractiveDialog";
import { TerminalTabs } from "./TerminalTabs";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(() => Promise.resolve()) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));
vi.mock("./Terminal", () => ({ Terminal: () => null }));
vi.mock("./CommandBar", () => ({ CommandBar: () => null }));

type Handler = (event: { payload: unknown }) => void;

/** The listeners that are there, as the backend's events reach them. */
let listeners: { event: string; handler: Handler }[] = [];

function emit(event: string, ...payloads: unknown[]): void {
  act(() => {
    for (const payload of payloads) {
      for (const l of listeners.filter((l) => l.event === event)) l.handler({ payload });
    }
  });
}

/** A login prompt and a host key prompt: how each is sent and answered. */
const KINDS = {
  login: {
    event: "ssh-kbd-interactive",
    response: "ssh_kbd_interactive_response",
    request: (name: string): KbdInteractiveRequest => ({
      sessionId: `id-${name}`,
      host: `${name}.example`,
      port: 22,
      username: "jdoe",
      name: "",
      instructions: "",
      prompts: [{ prompt: "Password: ", echo: false }],
    }),
    asks: "Login to",
    answer: "Submit",
    ended: "Nothing you entered here was sent",
  },
  hostKey: {
    event: "ssh-host-verify",
    response: "ssh_host_verify_response",
    request: (name: string): HostVerifyRequest => ({
      sessionId: `id-${name}`,
      host: `${name}.example`,
      port: 22,
      fingerprint: "SHA256:abc",
      keyType: "ssh-ed25519",
      status: "new",
      knownKeys: [],
    }),
    asks: "The authenticity of host",
    answer: "Accept",
    ended: "The host key was not accepted",
  },
} as const;

const ENDED = "ssh-prompt-ended";
const ENDED_TITLE = "Time to Answer Is Up";

function dialogText(): string {
  return screen.queryByRole("dialog")?.textContent ?? "";
}

/** The sessions an answer was sent for. */
function answered(command: string): unknown[] {
  return vi
    .mocked(invoke)
    .mock.calls.filter(([cmd]) => cmd === command)
    .map(([, args]) => (args as { id: string }).id);
}

beforeEach(async () => {
  vi.mocked(invoke).mockClear();
  // A host key prompt is not accepted in the first moment it is shown: the
  // clock goes on by a second each time it is read.
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => (now += 1000));
  listeners = [];
  vi.mocked(listen).mockImplementation((event, handler) => {
    const listener = { event, handler: handler as Handler };
    listeners.push(listener);
    return Promise.resolve(() => {
      listeners = listeners.filter((l) => l !== listener);
    });
  });
  const i18n = i18next.createInstance();
  // As in the app, which turns the escaping off.
  await i18n.use(initReactI18next).init({
    lng: "en",
    resources: { en: { translation: en } },
    interpolation: { escapeValue: false },
  });
  // Strict mode runs effects and state updates twice, as a development
  // build does: a prompt must not come twice for it.
  render(
    <StrictMode>
      <I18nextProvider i18n={i18n}>
        <TerminalTabs uiScale={1} />
      </I18nextProvider>
    </StrictMode>,
  );
  // The listeners of the first of the two runs are gone again by then.
  await act(async () => {
    await Promise.resolve();
  });
});

describe.each(Object.entries(KINDS))("a %s prompt whose time is up", (_, kind) => {
  it("takes no answer any more, and says so", () => {
    emit(kind.event, kind.request("first"));
    expect(dialogText()).toContain(kind.asks);

    emit(ENDED, "id-first");
    expect(dialogText()).toContain(ENDED_TITLE);
    expect(dialogText()).toContain("first.example:22");
    expect(dialogText()).toContain(kind.ended);
    expect(dialogText()).not.toContain(kind.asks);
    expect(screen.queryByText(kind.answer)).toBeNull();
    expect(document.querySelector("input")).toBeNull();

    fireEvent.click(screen.getByText("Close"));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(answered(kind.response)).toEqual([]);
  });

  it("does not make way for the next one by itself", () => {
    emit(kind.event, kind.request("first"), kind.request("second"));
    emit(ENDED, "id-first");
    expect(dialogText()).toContain(ENDED_TITLE);

    // The end of a password typed for the first, with its Enter.
    const focused = document.activeElement ?? document.body;
    fireEvent.keyDown(focused, { key: "x" });
    fireEvent.keyDown(focused, { key: "Enter" });
    expect(dialogText()).toContain(ENDED_TITLE);
    expect(answered(kind.response)).toEqual([]);

    fireEvent.keyDown(focused, { key: "Escape" });
    expect(dialogText()).toContain(kind.asks);
    expect(dialogText()).toContain("second.example");
    fireEvent.click(screen.getByText(kind.answer));
    expect(answered(kind.response)).toEqual(["id-second"]);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("goes unseen where it was not shown yet", () => {
    emit(kind.event, kind.request("first"), kind.request("second"), kind.request("third"));
    emit(ENDED, "id-second");
    expect(dialogText()).toContain("first.example");
    expect(dialogText()).toContain(kind.asks);

    fireEvent.click(screen.getByText(kind.answer));
    expect(dialogText()).toContain("third.example");
    expect(dialogText()).toContain(kind.asks);
    fireEvent.click(screen.getByText(kind.answer));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(answered(kind.response)).toEqual(["id-first", "id-third"]);
  });

  it("is not missed where it was answered already", () => {
    emit(kind.event, kind.request("first"), kind.request("second"));
    fireEvent.click(screen.getByText(kind.answer));
    emit(ENDED, "id-first");
    expect(dialogText()).toContain("second.example");
    expect(dialogText()).toContain(kind.asks);
  });
});

describe("the prompts' turns", () => {
  it.each([
    ["hostKey", "login"],
    ["login", "hostKey"],
  ] as const)("shows a %s prompt and then a %s prompt, one at a time", (a, b) => {
    const [first, second] = [KINDS[a], KINDS[b]];
    emit(first.event, first.request("first"));
    emit(second.event, second.request("second"));
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(dialogText()).toContain(first.asks);

    // Ended, it stays until it is closed, and the other is as it was.
    emit(ENDED, "id-first");
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(dialogText()).toContain(first.ended);
    fireEvent.click(screen.getByText("Close"));
    expect(dialogText()).toContain(second.asks);
    fireEvent.click(screen.getByText(second.answer));
    expect(answered(second.response)).toEqual(["id-second"]);
  });

  // Strict mode says it twice, which the backend takes as once.
  const told = (): unknown[] => [...new Set(answered("ssh_prompt_shown"))];

  it("tells the backend of each prompt once it is shown, and no sooner", () => {
    const { hostKey, login } = KINDS;
    emit(hostKey.event, hostKey.request("first"));
    emit(login.event, login.request("second"), login.request("third"));
    emit(hostKey.event, hostKey.request("fourth"));
    expect(told()).toEqual(["id-first"]);

    fireEvent.click(screen.getByText("Accept"));
    expect(told()).toEqual(["id-first", "id-second"]);

    // The third's turn never comes, and the second's notice holds the next.
    emit(ENDED, "id-third", "id-second");
    expect(told()).toEqual(["id-first", "id-second"]);
    fireEvent.click(screen.getByText("Close"));
    expect(told()).toEqual(["id-first", "id-second", "id-fourth"]);
  });

  it("tells it of the next prompt of one session as well", () => {
    const { login } = KINDS;
    emit(login.event, login.request("first"), login.request("first"));
    const before = answered("ssh_prompt_shown").length;
    fireEvent.click(screen.getByText("Submit"));
    expect(answered("ssh_prompt_shown").length).toBeGreaterThan(before);
  });
});
