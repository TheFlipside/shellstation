/**
 * The sidebar's search field and its menu.
 *
 * The webview's context menu is suppressed for the whole window, so a
 * right-click on the field pasted nothing. The field has a menu of the app's
 * own instead, with Copy and Paste. The contract pinned here: Copy takes the
 * selection and nothing else, Paste goes where the caret is, as one line and
 * no longer than the field takes, and the clipboard is read only on a click on
 * Paste and never typed in behind a dialog.
 */
import React, { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { readText, writeText } from "@tauri-apps/plugin-clipboard-manager";
import { DialogKeys } from "./DialogKeys";
import { DISPLAY_CONTROL_RE, isInvisibleSeldomNeeded } from "../displayText";
import {
  MAX_QUERY_LENGTH,
  SearchField,
  isDroppedFromQuery,
  singleLine,
  withoutDropped,
} from "./SearchField";

// The settings store imports invoke; nothing here may reach a backend.
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/plugin-clipboard-manager", () => ({
  readText: vi.fn(() => Promise.resolve("")),
  writeText: vi.fn(() => Promise.resolve()),
}));
// Translations resolve to their keys, so assertions can match on key names.
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("../i18n", () => ({
  default: { t: (key: string) => key, changeLanguage: vi.fn() },
}));

const onEscape = vi.fn();

/** The field as the sidebar holds it: its text is the parent's. */
function Sidebar({
  initial = "",
  dialog = false,
}: {
  initial?: string;
  dialog?: boolean;
}): React.JSX.Element {
  const [value, setValue] = useState(initial);
  return (
    <>
      <SearchField value={value} placeholder="Search" onChange={setValue} onEscape={onEscape} />
      {dialog && (
        <div className="dialog-overlay">
          <DialogKeys onEscape={vi.fn()} />
          <div className="dialog" />
        </div>
      )}
    </>
  );
}

function field(): HTMLInputElement {
  return screen.getByPlaceholderText<HTMLInputElement>("Search");
}

function copyItem(): HTMLElement {
  return screen.getByRole("button", { name: "contextMenu.copy" });
}

function pasteItem(): HTMLElement {
  return screen.getByRole("button", { name: "contextMenu.paste" });
}

/** Click Paste and let the clipboard answer. */
async function clickPaste(): Promise<void> {
  await act(async () => {
    fireEvent.click(pasteItem());
    await Promise.resolve();
  });
}

beforeEach(() => {
  vi.mocked(readText).mockResolvedValue("");
});

/** Characters, by their code points: what the field drops first, then what it keeps. */
const OVERRIDE = String.fromCodePoint(0x202e);
const ISOLATE = String.fromCodePoint(0x2066);
const POP_ISOLATE = String.fromCodePoint(0x2069);
const ZERO_WIDTH = String.fromCodePoint(0x200b);
const LINE_SEPARATOR = String.fromCodePoint(0x2028);
const PARAGRAPH_SEPARATOR = String.fromCodePoint(0x2029);
const TAG_A = String.fromCodePoint(0xe0061);
/** The flag of England: a black flag, five tag characters and a cancel tag. */
const ENGLAND = String.fromCodePoint(0x1f3f4, 0xe0067, 0xe0062, 0xe0065, 0xe006e, 0xe0067, 0xe007f);
/** What the field keeps of it. */
const BLACK_FLAG = String.fromCodePoint(0x1f3f4);
/** What a name may keep: directional marks and the joiner of emoji. */
const MARKS = String.fromCodePoint(0x200e, 0x200f, 0x200d);

describe("isDroppedFromQuery", () => {
  it("drops what the import drops from a name, and the invisible characters a name seldom needs", () => {
    // eslint-disable-next-line security/detect-non-literal-regexp -- the source of a literal
    const one = new RegExp(DISPLAY_CONTROL_RE.source, "u");
    const expected = (code: number): boolean =>
      one.test(String.fromCodePoint(code)) || isInvisibleSeldomNeeded(code);
    for (let code = 0; code <= 0xffff; code++) {
      // Half of a character by itself is not a character to drop.
      if (code >= 0xd800 && code <= 0xdfff) continue;
      expect(isDroppedFromQuery(code), code.toString(16)).toBe(expected(code));
    }
    for (const [from, to] of [
      [0x1bc90, 0x1bcaf],
      [0x1d160, 0x1d18f],
      [0xe0000, 0xe01ff],
    ]) {
      for (let code = from; code <= to; code++) {
        expect(isDroppedFromQuery(code), code.toString(16)).toBe(expected(code));
      }
    }
  });

  it("drops the tag characters and the other invisible characters seldom needed", () => {
    for (const code of [
      0x034f, 0x115f, 0x1160, 0x17b4, 0x17b5, 0x180e, 0x2065, 0x206a, 0x206f, 0x1bca0, 0x1bca3,
      0x1d173, 0x1d17a, 0xe0000, 0xe0041, 0xe007f,
    ]) {
      expect(isDroppedFromQuery(code), code.toString(16)).toBe(true);
    }
  });

  it("keeps what a name may need", () => {
    // A space, letters, directional marks, the joiners, variation selectors,
    // the Mongolian ones among them, the blank Braille pattern and emoji.
    for (const code of [
      0x20, 0x41, 0xe9, 0x061c, 0x180b, 0x200c, 0x200d, 0x200e, 0x200f, 0x2800, 0xfe0f, 0x1f3f4,
      0xe0100,
    ]) {
      expect(isDroppedFromQuery(code), code.toString(16)).toBe(false);
    }
  });
});

describe("withoutDropped", () => {
  it("leaves text without such characters as it is, caret and all", () => {
    expect(withoutDropped("core-router", 4)).toEqual({ text: "core-router", caret: 4 });
    expect(withoutDropped(`a${MARKS}${BLACK_FLAG}b`, 3)).toEqual({
      text: `a${MARKS}${BLACK_FLAG}b`,
      caret: 3,
    });
  });

  it("drops them and keeps the caret behind what came before it", () => {
    // Typed at the caret: "ad", a zero-width space typed between.
    expect(withoutDropped(`a${ZERO_WIDTH}d`, 2)).toEqual({ text: "ad", caret: 1 });
    // A paste from the keyboard of an override and a word, caret behind it.
    expect(withoutDropped(`x${OVERRIDE}edge|y`, 7)).toEqual({ text: "xedge|y", caret: 6 });
    expect(withoutDropped(`${ISOLATE}core${POP_ISOLATE}`, 6)).toEqual({ text: "core", caret: 4 });
    // A character of two units, and a caret before the end.
    expect(withoutDropped(`a${TAG_A}b`, 0)).toEqual({ text: "ab", caret: 0 });
    expect(withoutDropped(`a${TAG_A}b`, 3)).toEqual({ text: "ab", caret: 1 });
    expect(withoutDropped(ENGLAND, ENGLAND.length)).toEqual({
      text: BLACK_FLAG,
      caret: BLACK_FLAG.length,
    });
  });

  it("takes a run of line breaks for a space, as the menu's Paste does", () => {
    expect(withoutDropped(`core\tedge`, 9)).toEqual({ text: "core edge", caret: 9 });
    expect(withoutDropped(`core\r\n${ZERO_WIDTH}${LINE_SEPARATOR}edge`, 12)).toEqual({
      text: "core edge",
      caret: 9,
    });
  });

  it("drops half a character by itself, without a space for it", () => {
    const high = String.fromCharCode(0xd83d);
    const low = String.fromCharCode(0xde00);
    expect(withoutDropped(`core${high}`, 5)).toEqual({ text: "core", caret: 4 });
    expect(withoutDropped(`${low}core`, 5)).toEqual({ text: "core", caret: 4 });
    // A pair is kept whole.
    expect(withoutDropped(`a${high}${low}`, 3)).toEqual({ text: `a${high}${low}`, caret: 3 });
  });
});

describe("singleLine", () => {
  it("drops the line breaks around the text and joins the lines inside", () => {
    expect(singleLine("router-1\r\n")).toBe("router-1");
    expect(singleLine("\n\nrouter-1\n")).toBe("router-1");
    expect(singleLine("core\r\n\r\nedge\nlab")).toBe("core edge lab");
    expect(singleLine("\r\n")).toBe("");
    expect(singleLine(" a b ")).toBe(" a b ");
  });

  it("takes a tab and the other control characters for line breaks", () => {
    expect(singleLine("core\tedge")).toBe("core edge");
    expect(singleLine("\u0000core\u0000\u001b\u007f\u0085edge\u009f")).toBe("core edge");
    // Half of a character of two units, without its other half.
    expect(singleLine("core\ud800edge")).toBe("core edge");
    expect(singleLine("\udc00core\ud800")).toBe("core");
    expect(singleLine("a\ud83d😀\ude00b")).toBe("a \u{1F600} b");
    // Not what a name can have: letters of any script, and a space.
    expect(singleLine("Zürich 東京  ")).toBe("Zürich 東京  ");
  });

  it("takes a long run of line breaks in its stride", () => {
    // A pattern anchored at the end would start over at each of them.
    const run = "\n".repeat(200_000);
    expect(singleLine(`${run}core${run}edge${run}`)).toBe("core edge");
    expect(singleLine(`${run}core${run}edge${run}`, 6)).toBe("core e");
  });

  it("cuts the text to the room there is", () => {
    expect(singleLine("router", 10)).toBe("router");
    expect(singleLine("router", 6)).toBe("router");
    expect(singleLine("router", 3)).toBe("rou");
    expect(singleLine("router", 0)).toBe("");
    expect(singleLine("router", -4)).toBe("");
    expect(singleLine("\n\ncore\nedge\n", 7)).toBe("core ed");
  });

  it("drops what the field drops, wherever it is, and gives it no room", () => {
    expect(singleLine(`${OVERRIDE}moc.elpmaxe`)).toBe("moc.elpmaxe");
    expect(singleLine(`co${ZERO_WIDTH}re${TAG_A}`)).toBe("core");
    expect(singleLine(`${ISOLATE}edge${POP_ISOLATE}`)).toBe("edge");
    expect(singleLine(ENGLAND)).toBe(BLACK_FLAG);
    expect(singleLine(`${ZERO_WIDTH}${OVERRIDE}`)).toBe("");
    // Taking no room, it leaves room for what comes after it.
    expect(singleLine(`${ZERO_WIDTH.repeat(10)}core`, 4)).toBe("core");
    expect(singleLine(`co${TAG_A.repeat(10)}re`, 4)).toBe("core");
    // What a name may keep stays.
    expect(singleLine(`a${MARKS}b`)).toBe(`a${MARKS}b`);
  });

  it("takes the line and paragraph separators for line breaks", () => {
    expect(singleLine(`core${LINE_SEPARATOR}edge${PARAGRAPH_SEPARATOR}`)).toBe("core edge");
    expect(singleLine(`${PARAGRAPH_SEPARATOR}core`)).toBe("core");
  });

  it("counts a dropped character among the line breaks around it", () => {
    expect(singleLine(`core\n${ZERO_WIDTH}\nedge`)).toBe("core edge");
    expect(singleLine(`core${ZERO_WIDTH}\n${OVERRIDE}`)).toBe("core");
    expect(singleLine(`${ZERO_WIDTH}\n${OVERRIDE}core`)).toBe("core");
    expect(singleLine(`core\n${ZERO_WIDTH}edge`, 5)).toBe("core");
  });

  it("goes through a long run of dropped characters in one pass", () => {
    // Taken by the square of its length, this would take far longer than a
    // test has.
    const run = `${ZERO_WIDTH}${TAG_A}`.repeat(500_000);
    expect(singleLine(`${run}core${run}edge${run}`)).toBe("coreedge");
    expect(singleLine(`${run}core\n${run}edge${run}`, 6)).toBe("core e");
  });

  it("ends neither in a space for a line that did not fit nor in half a character", () => {
    expect(singleLine("core\nedge", 4)).toBe("core");
    expect(singleLine("core\nedge", 5)).toBe("core");
    expect(singleLine("core\nedge", 6)).toBe("core e");
    // A space of the text's own stays, also as the last that fits.
    expect(singleLine("ab \nc", 3)).toBe("ab ");
    expect(singleLine("core\n\u{1F600}", 6)).toBe("core");
    // U+1F600 takes two units.
    expect(singleLine("ab\u{1F600}", 3)).toBe("ab");
    expect(singleLine("ab\u{1F600}", 4)).toBe("ab\u{1F600}");
    expect(singleLine("\u{1F600}", 1)).toBe("");
    expect(singleLine("a\n\u{1F600}", 3)).toBe("a");
  });
});

describe("SearchField", () => {
  it("opens a menu with Copy and Paste on a right-click, and nothing else", () => {
    render(<Sidebar />);
    expect(screen.queryByRole("button")).not.toBeInTheDocument();

    // Refused, so that no menu of the webview's comes with it.
    expect(fireEvent.contextMenu(field())).toBe(false);
    expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual([
      "contextMenu.copy",
      "contextMenu.paste",
    ]);
    // Opening the menu reads nothing.
    expect(readText).not.toHaveBeenCalled();
  });

  it("copies the selection, and offers no Copy without one", () => {
    render(<Sidebar initial="core-router-1" />);
    fireEvent.contextMenu(field());
    expect(copyItem()).toBeDisabled();
    fireEvent.keyDown(document, { key: "Escape" });

    field().setSelectionRange(5, 11);
    fireEvent.contextMenu(field());
    expect(copyItem()).toBeEnabled();
    fireEvent.click(copyItem());

    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledWith("router");
    expect(field()).toHaveValue("core-router-1");
    expect(field()).toHaveFocus();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("pastes at the caret and puts the caret behind what was pasted", async () => {
    vi.mocked(readText).mockResolvedValue("router-");
    render(<Sidebar initial="core-1" />);
    field().setSelectionRange(5, 5);
    fireEvent.contextMenu(field());
    await clickPaste();

    expect(field()).toHaveValue("core-router-1");
    expect(field().selectionStart).toBe(12);
    expect(field().selectionEnd).toBe(12);
    expect(field()).toHaveFocus();
    expect(writeText).not.toHaveBeenCalled();
  });

  it("pastes over the selection", async () => {
    vi.mocked(readText).mockResolvedValue("\r\nedge\r\n");
    render(<Sidebar initial="core-router-1" />);
    field().setSelectionRange(0, 4);
    fireEvent.contextMenu(field());
    await clickPaste();

    expect(field()).toHaveValue("edge-router-1");
    expect(field().selectionStart).toBe(4);
  });

  it("pastes into an empty field, as one line", async () => {
    vi.mocked(readText).mockResolvedValue("10.0.0.1\r\n");
    render(<Sidebar />);
    fireEvent.contextMenu(field());
    await clickPaste();
    expect(field()).toHaveValue("10.0.0.1");
  });

  it("leaves the field alone when the clipboard holds no text or cannot be read", async () => {
    render(<Sidebar initial="core" />);
    vi.mocked(readText).mockResolvedValue("\n");
    fireEvent.contextMenu(field());
    await clickPaste();
    expect(field()).toHaveValue("core");

    vi.mocked(readText).mockRejectedValue(new Error("no clipboard"));
    fireEvent.contextMenu(field());
    await clickPaste();
    expect(field()).toHaveValue("core");
  });

  it("pastes nothing when a dialog has opened before the clipboard answers", async () => {
    let answer: ((text: string) => void) | undefined;
    vi.mocked(readText).mockReturnValue(
      new Promise<string>((resolve) => {
        answer = resolve;
      }),
    );
    const { rerender } = render(<Sidebar initial="core" />);
    fireEvent.contextMenu(field());
    fireEvent.click(pasteItem());

    expect(readText).toHaveBeenCalledTimes(1);

    rerender(<Sidebar initial="core" dialog={true} />);
    await act(async () => {
      answer?.("-router");
      await Promise.resolve();
    });
    expect(field()).toHaveValue("core");
  });

  it("pastes nothing into a field that is gone when the clipboard answers", async () => {
    let answer: ((text: string) => void) | undefined;
    vi.mocked(readText).mockReturnValue(
      new Promise<string>((resolve) => {
        answer = resolve;
      }),
    );
    const onChange = vi.fn();
    const { unmount } = render(
      <SearchField value="core" placeholder="Search" onChange={onChange} onEscape={onEscape} />,
    );
    fireEvent.contextMenu(field());
    fireEvent.click(pasteItem());
    unmount();
    await act(async () => {
      answer?.("-router");
      await Promise.resolve();
    });
    expect(onChange).not.toHaveBeenCalled();
  });

  it("drops from a paste what the field drops, and puts the caret behind the rest", async () => {
    vi.mocked(readText).mockResolvedValue(`${OVERRIDE}edge${ZERO_WIDTH}${TAG_A}\r\n`);
    render(<Sidebar initial="core--1" />);
    field().setSelectionRange(5, 5);
    fireEvent.contextMenu(field());
    await clickPaste();
    expect(field()).toHaveValue("core-edge-1");
    expect(field().selectionStart).toBe(9);
  });

  it("drops it from what is typed or pasted from the keyboard as well", () => {
    render(<Sidebar initial="core" />);
    // A paste from the keyboard of an isolate around a word, at the end.
    const typed = `core${ISOLATE}edge${POP_ISOLATE}`;
    fireEvent.change(field(), {
      target: { value: typed, selectionStart: typed.length, selectionEnd: typed.length },
    });
    expect(field()).toHaveValue("coreedge");
    expect(field().selectionStart).toBe(8);

    // A zero-width space typed inside: the text stays as it was, and so
    // does the caret.
    fireEvent.change(field(), {
      target: { value: `co${ZERO_WIDTH}reedge`, selectionStart: 3, selectionEnd: 3 },
    });
    expect(field()).toHaveValue("coreedge");
    expect(field().selectionStart).toBe(2);

    // A flag of a region keeps the flag.
    fireEvent.change(field(), { target: { value: ENGLAND } });
    expect(field()).toHaveValue(BLACK_FLAG);
  });

  it("takes a paste from the keyboard as the menu's Paste does", () => {
    const almost = "a".repeat(MAX_QUERY_LENGTH - 4);
    render(<Sidebar initial={almost} />);
    field().setSelectionRange(almost.length, almost.length);
    // Four places left, and the dropped characters take none of them; a
    // line break at the end goes, as from the menu.
    const pasted = fireEvent.paste(field(), {
      clipboardData: { getData: () => `${ISOLATE}ro${ZERO_WIDTH}ut${POP_ISOLATE}er\r\n` },
    });
    expect(pasted).toBe(false);
    expect(field()).toHaveValue(`${almost}rout`);
    expect(field().selectionStart).toBe(MAX_QUERY_LENGTH);

    // Over a selection, at its place, with the room the selection makes.
    field().setSelectionRange(0, 2);
    fireEvent.paste(field(), { clipboardData: { getData: () => "\r\nedge\r\n" } });
    expect(field()).toHaveValue(`ed${almost.slice(2)}rout`);
    expect(field().selectionStart).toBe(2);
  });

  it("takes nothing from a paste without text, or into a full field", () => {
    const full = "a".repeat(MAX_QUERY_LENGTH);
    render(<Sidebar initial="core" />);
    // An image or files: there is no text, and nothing goes in.
    expect(fireEvent.paste(field(), { clipboardData: { getData: () => "" } })).toBe(false);
    expect(field()).toHaveValue("core");

    fireEvent.change(field(), { target: { value: full } });
    field().setSelectionRange(full.length, full.length);
    fireEvent.paste(field(), { clipboardData: { getData: () => "edge" } });
    expect(field()).toHaveValue(full);
  });

  it("takes no paste from the keyboard while a dialog is open", () => {
    render(<Sidebar initial="core" dialog={true} />);
    const pasted = fireEvent.paste(field(), { clipboardData: { getData: () => "edge" } });
    expect(pasted).toBe(false);
    expect(field()).toHaveValue("core");
  });

  it("takes what is typed as it is where nothing is dropped", () => {
    render(<Sidebar />);
    const typed = `Z${String.fromCodePoint(0xfc)}rich ${MARKS}`;
    fireEvent.change(field(), { target: { value: typed, selectionStart: 2, selectionEnd: 2 } });
    expect(field()).toHaveValue(typed);
    expect(field().selectionStart).toBe(2);
  });

  it("takes no more text than a search goes by, typed or pasted", async () => {
    const almost = "a".repeat(MAX_QUERY_LENGTH - 2);
    vi.mocked(readText).mockResolvedValue("router");
    render(<Sidebar initial={almost} />);
    // The limit for what is typed, and for a paste from the keyboard.
    expect(field()).toHaveAttribute("maxlength", String(MAX_QUERY_LENGTH));

    field().setSelectionRange(almost.length, almost.length);
    fireEvent.contextMenu(field());
    await clickPaste();
    expect(field()).toHaveValue(`${almost}ro`);

    // Full: nothing more goes in at the caret, but a selection makes room.
    fireEvent.contextMenu(field());
    await clickPaste();
    expect(field()).toHaveValue(`${almost}ro`);

    field().setSelectionRange(0, 4);
    fireEvent.contextMenu(field());
    await clickPaste();
    expect(field()).toHaveValue(`rout${almost.slice(4)}ro`);
    expect(field().selectionStart).toBe(4);
  });

  it("pastes no half of a character into the last place", async () => {
    // U+1F600 takes two units, and one is left.
    const almost = "a".repeat(MAX_QUERY_LENGTH - 1);
    vi.mocked(readText).mockResolvedValue("\u{1F600}");
    render(<Sidebar initial={almost} />);
    field().setSelectionRange(almost.length, almost.length);
    fireEvent.contextMenu(field());
    await clickPaste();
    expect(field()).toHaveValue(almost);
  });

  it("leaves the field as it is when the clipboard cannot be written", async () => {
    vi.mocked(writeText).mockRejectedValueOnce(new Error("no clipboard"));
    render(<Sidebar initial="core" />);
    field().setSelectionRange(0, 4);
    fireEvent.contextMenu(field());
    await act(async () => {
      fireEvent.click(copyItem());
      await Promise.resolve();
    });
    expect(writeText).toHaveBeenCalledWith("core");
    expect(field()).toHaveValue("core");
  });

  it("closes its menu when a dialog opens", () => {
    const { rerender } = render(<Sidebar />);
    fireEvent.contextMenu(field());
    expect(pasteItem()).toBeInTheDocument();
    rerender(<Sidebar dialog={true} />);
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("opens no menu from behind a dialog, where the keyboard still reaches", () => {
    render(<Sidebar dialog={true} />);
    expect(fireEvent.contextMenu(field())).toBe(false);
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("gives Escape to the menu first, and then to the search", () => {
    render(<Sidebar initial="core" />);
    fireEvent.contextMenu(field());
    fireEvent.keyDown(field(), { key: "Escape" });
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(onEscape).not.toHaveBeenCalled();

    fireEvent.keyDown(field(), { key: "Escape" });
    expect(onEscape).toHaveBeenCalledTimes(1);
  });

  it("closes its menu when the field is typed in", () => {
    render(<Sidebar initial="core" />);
    fireEvent.contextMenu(field());
    fireEvent.keyDown(field(), { key: "ArrowLeft", shiftKey: true });
    expect(screen.queryByRole("button")).not.toBeInTheDocument();

    fireEvent.contextMenu(field());
    fireEvent.change(field(), { target: { value: "cores" } });
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(field()).toHaveValue("cores");
  });
});
