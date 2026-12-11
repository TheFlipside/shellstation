/**
 * KbdInteractiveDialog with real translations.
 *
 * Everything the prompt asks is written by the remote host, right where the
 * user types a password. The contract pinned here: the app says itself which
 * host asks, the host's text stays in its frame and is told from the app's,
 * what would change how text displays is written out, a cancel is no answer,
 * what is typed for one host is never in the prompt of another, and a second
 * click meant for one prompt neither answers nor cancels the next.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import i18next from "i18next";
import { I18nextProvider, initReactI18next } from "react-i18next";
import en from "../locales/en/translation.json";
import { KbdInteractiveDialog, type KbdInteractiveRequest } from "./KbdInteractiveDialog";
import { TerminalTabs } from "./TerminalTabs";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(() => Promise.resolve()) }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(() => Promise.resolve(vi.fn())),
}));
vi.mock("./Terminal", () => ({ Terminal: () => null }));
vi.mock("./CommandBar", () => ({ CommandBar: () => null }));

const RLO = String.fromCodePoint(0x202e);
const ESC = String.fromCodePoint(0x1b);

const request: KbdInteractiveRequest = {
  sessionId: "s1",
  host: "router.example",
  port: 2222,
  username: "jdoe",
  name: "",
  instructions: "",
  prompts: [{ prompt: "Password: ", echo: false }],
};

let i18n: typeof i18next;

/** What the clock shows. It goes on by a second each time it is read. */
let now: number;
let step: number;

beforeEach(async () => {
  now = 0;
  step = 1000;
  vi.spyOn(performance, "now").mockImplementation(() => (now += step));
  vi.mocked(invoke).mockClear();
  i18n = i18next.createInstance();
  // As in the app, which turns the escaping off.
  await i18n.use(initReactI18next).init({
    lng: "en",
    resources: { en: { translation: en } },
    interpolation: { escapeValue: false },
  });
});

function show(
  overrides: Partial<KbdInteractiveRequest>,
  onRespond: (id: string, responses: string[] | null) => void = vi.fn(),
): void {
  render(
    <I18nextProvider i18n={i18n}>
      <KbdInteractiveDialog request={{ ...request, ...overrides }} onRespond={onRespond} />
    </I18nextProvider>,
  );
}

/** What the app says before anything of the host's. */
function appText(): string {
  return document.querySelector("#kbd-host")?.textContent ?? "";
}

function submit(): void {
  const form = document.querySelector("form");
  if (!form) throw new Error("no form");
  fireEvent.submit(form);
}

describe("KbdInteractiveDialog", () => {
  it("says which host asks and for which user, whatever the host calls itself", () => {
    show({ name: "Login to bank.example:22", instructions: "Enter your password" });

    expect(screen.getByRole("dialog")).toHaveAccessibleName("Keyboard-Interactive Authentication");
    expect(appText()).toContain("Login to router.example:2222");
    expect(appText()).toContain("Username: jdoe");
    expect(appText()).not.toContain("bank.example");
    expect(screen.getByRole("group", { name: "Text from the host" })).toHaveTextContent(
      "Login to bank.example:22 Enter your password",
    );
  });

  it("shows a host and a user name as text, with every look-alike written out", () => {
    show({
      // A Cyrillic letter for the Latin a.
      host: `b${String.fromCodePoint(0x430)}nk</1><i>x</i>`,
      username: `</1><b>root</b>${RLO}`,
    });

    expect(appText()).toContain("Login to b\\u{0430}nk</1><i>x</i>:2222");
    expect(appText()).toContain("Username: </1><b>root</b>\\u{202E}");
    expect(document.querySelectorAll("#kbd-host i, #kbd-host b")).toHaveLength(0);
  });

  it("cuts a user name that would take the window", () => {
    show({ username: "u".repeat(255) });
    expect(appText()).toContain(`Username: ${"u".repeat(64)}…`);
    expect(appText()).not.toContain("u".repeat(65));
  });

  it("makes a text that does not fit its frame a stop for Tab, and no other", () => {
    const height = vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(function (
      this: Element,
    ) {
      return this.textContent.startsWith("Long") ? 500 : 0;
    });
    show({
      instructions: "Long notice",
      prompts: [
        { prompt: "Long question", echo: false },
        { prompt: "Code:", echo: false },
      ],
    });
    height.mockRestore();
    expect(screen.getByText("Long notice")).toHaveAttribute("tabindex", "0");
    expect(screen.getByText("Long question")).toHaveAttribute("tabindex", "0");
    expect(screen.getByText("Code:")).not.toHaveAttribute("tabindex");
  });

  it("leaves the user out where the login has none", () => {
    show({ username: "" });
    expect(appText()).not.toContain("Username");
  });

  it("frames the host's question and writes out what would change its look", () => {
    show({ prompts: [{ prompt: `Pass${RLO}word${ESC}[1m:`, echo: false }] });

    const question = screen.getByText("Pass\\u{202E}word\\u{001B}[1m:");
    expect(question).toHaveClass("dialog-host-text");
    expect(screen.getByLabelText(question.textContent)).toHaveAttribute("type", "password");
  });

  it("names the field of a question that shows nothing itself", () => {
    show({
      prompts: [
        { prompt: "", echo: false },
        { prompt: " \n", echo: true },
      ],
    });

    expect(screen.getByLabelText("Answer 1")).toHaveAttribute("type", "password");
    expect(screen.getByLabelText("Answer 2")).toHaveAttribute("type", "text");
    expect(document.querySelector(".dialog-host-text")).toBeNull();
  });

  it("sends one answer for each question", () => {
    const onRespond = vi.fn();
    show(
      {
        prompts: [
          { prompt: "Password:", echo: false },
          { prompt: "Code:", echo: true },
        ],
      },
      onRespond,
    );
    fireEvent.change(screen.getByLabelText("Code:"), { target: { value: "123" } });
    submit();
    expect(onRespond).toHaveBeenCalledExactlyOnceWith("s1", ["", "123"]);
  });

  it("tells a cancel from the answer to a request without a question", () => {
    const onRespond = vi.fn();
    show({ instructions: "Maintenance at noon", prompts: [] }, onRespond);

    fireEvent.click(screen.getByText("Cancel"));
    expect(onRespond).toHaveBeenLastCalledWith("s1", null);
    submit();
    expect(onRespond).toHaveBeenLastCalledWith("s1", []);
  });

  it("takes no repeat of a held Enter for an answer", () => {
    show({});
    const field = screen.getByLabelText("Password:");
    // fireEvent returns false where the default, the submit, was prevented.
    expect(fireEvent.keyDown(field, { key: "Enter", repeat: true })).toBe(false);
    expect(fireEvent.keyDown(field, { key: "Enter" })).toBe(true);
    expect(fireEvent.keyDown(field, { key: "a", repeat: true })).toBe(true);
  });
});

describe("login prompts that wait for each other", () => {
  function ask(...requests: Partial<KbdInteractiveRequest>[]): void {
    const call = vi.mocked(listen).mock.calls.find(([event]) => event === "ssh-kbd-interactive");
    const handler = call?.[1] as (event: { payload: KbdInteractiveRequest }) => void;
    act(() => {
      for (const overrides of requests) handler({ payload: { ...request, ...overrides } });
    });
  }

  beforeEach(() => {
    vi.mocked(listen).mockClear();
    render(
      <I18nextProvider i18n={i18n}>
        <TerminalTabs uiScale={1} />
      </I18nextProvider>,
    );
  });

  function field(): HTMLInputElement {
    return screen.getByLabelText("Password:");
  }

  /** What was sent to the backend for each prompt that was answered. */
  function answers(): unknown[] {
    return vi
      .mocked(invoke)
      .mock.calls.filter(([cmd]) => cmd === "ssh_kbd_interactive_response")
      .map(([, args]) => args);
  }

  it.each([
    ["another host's prompt", "s2"],
    ["the next prompt of the same session", "s1"],
  ])("does not carry what was typed into %s", (_, sessionId) => {
    ask({ host: "first.example" }, { sessionId, host: "second.example" });
    expect(appText()).toContain("first.example");
    fireEvent.change(field(), { target: { value: "secret of the first" } });
    submit();

    expect(appText()).toContain("second.example");
    expect(field().value).toBe("");
    submit();

    expect(answers()).toEqual([
      { id: "s1", responses: ["secret of the first"] },
      { id: sessionId, responses: [""] },
    ]);
  });

  it.each(["click", "Enter"])("does not answer the next one on a second %s", (how) => {
    step = 0;
    // As the webview does, which clicks the form's button at an Enter in it.
    const answer = (): void => {
      if (how === "click" || fireEvent.keyDown(field(), { key: "Enter" }))
        fireEvent.click(screen.getByText("Submit"));
    };
    ask({ host: "first.example" }, { sessionId: "s2", host: "second.example" });
    fireEvent.change(field(), { target: { value: "secret" } });
    answer();
    expect(appText()).toContain("second.example");
    now += 499;
    answer();
    expect(appText()).toContain("second.example");
    expect(answers()).toEqual([{ id: "s1", responses: ["secret"] }]);
    // An empty answer can be meant, once the prompt has been seen.
    now += 1;
    answer();
    expect(answers().slice(1)).toEqual([{ id: "s2", responses: [""] }]);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it.each(["click", "Escape"])("does not cancel the next one on a second %s", (how) => {
    step = 0;
    const cancel = (): void => {
      if (how === "click") fireEvent.click(screen.getByText("Cancel"));
      else fireEvent.keyDown(field(), { key: "Escape" });
    };
    ask({ host: "first.example" }, { sessionId: "s2", host: "second.example" });
    now += 500;
    cancel();
    expect(appText()).toContain("second.example");
    now += 499;
    cancel();
    expect(appText()).toContain("second.example");
    expect(answers()).toEqual([{ id: "s1", responses: null }]);
    now += 1;
    cancel();
    expect(answers().slice(1)).toEqual([{ id: "s2", responses: null }]);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("leaves the focus in the next one's field on a second click", () => {
    step = 0;
    ask({ host: "first.example" }, { sessionId: "s2", host: "second.example" });
    fireEvent.change(field(), { target: { value: "secret" } });
    fireEvent.click(screen.getByText("Submit"));
    expect(appText()).toContain("second.example");
    expect(field()).toHaveFocus();
    now += 499;
    // Refused, the press does not move the focus: on the button, on the
    // text, and beside a box that is smaller than the one before.
    const overlay = document.querySelector(".dialog-overlay") ?? document.body;
    const places = [screen.getByText("Submit"), screen.getByText("Password:"), overlay];
    for (const place of places) expect(fireEvent.mouseDown(place)).toBe(false);
    // Not what is no part of the prompt.
    expect(fireEvent.mouseDown(document.body)).toBe(true);
    now += 1;
    for (const place of places) expect(fireEvent.mouseDown(place)).toBe(true);
  });

  it("takes what was entered at once", () => {
    step = 0;
    const notice = { prompts: [] };
    ask({}, { sessionId: "s2" }, { sessionId: "s3", ...notice }, { sessionId: "s4", ...notice });
    for (const id of ["s1", "s2"]) {
      fireEvent.change(field(), { target: { value: `code for ${id}` } });
      fireEvent.click(screen.getByText("Submit"));
      expect(answers().slice(-1)).toEqual([{ id, responses: [`code for ${id}`] }]);
    }
    // A notice without a question counts as nothing entered.
    fireEvent.click(screen.getByText("Submit"));
    expect(answers()).toHaveLength(2);
    now += 500;
    fireEvent.click(screen.getByText("Cancel"));
    expect(answers().slice(2)).toEqual([{ id: "s3", responses: null }]);
    now += 500;
    fireEvent.click(screen.getByText("Submit"));
    expect(answers().slice(3)).toEqual([{ id: "s4", responses: [] }]);
  });

  it("sends a cancel as no answers at all", () => {
    ask({});
    fireEvent.click(screen.getByText("Cancel"));
    expect(invoke).toHaveBeenCalledWith("ssh_kbd_interactive_response", {
      id: "s1",
      responses: null,
    });
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
