/**
 * Prompts the backend no longer waits for, with real translations.
 *
 * The backend gives a host key prompt and a login prompt a minute each, from
 * when it sends them, and the prompts are shown one after the other. The
 * contract pinned here: nothing can be entered into a prompt whose time is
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

it("ends only the prompt of its own session where both kinds are open", () => {
  emit(KINDS.hostKey.event, KINDS.hostKey.request("first"));
  emit(KINDS.login.event, KINDS.login.request("second"));
  emit(ENDED, "id-first");
  const dialogs = [...document.querySelectorAll('[role="dialog"]')].map((d) => d.textContent);
  expect(dialogs).toHaveLength(2);
  expect(dialogs[0]).toContain(ENDED_TITLE);
  expect(dialogs[1]).toContain(KINDS.login.asks);
});
