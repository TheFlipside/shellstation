import React, { useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { readText, writeText } from "@tauri-apps/plugin-clipboard-manager";
import { ContextMenu, type ContextMenuItem } from "./ContextMenu";
import { dialogOpen } from "./DialogKeys";
import { isInvisibleSeldomNeeded } from "../displayText";

// A clipboard that cannot be read or written leaves the field as it is and
// says nothing, as in the terminal: there is nothing the user could do about
// it here, and the keyboard still pastes.
// eslint-disable-next-line @typescript-eslint/no-empty-function
const noop = (): void => {};

/**
 * The longest query the field takes, in UTF-16 units. A clipboard can hold
 * megabytes, and the query is searched for in every folder and session the
 * window holds, as it is.
 */
export const MAX_QUERY_LENGTH = 200;

/**
 * Whether the field drops the character `code` from what it takes, typed or
 * pasted: the characters that change how text displays and that the import
 * drops from a name (`DISPLAY_CONTROL_RE` in `displayText.ts`, control
 * characters among them), and the invisible characters that a name seldom
 * needs (`isInvisibleSeldomNeeded`), the tag characters among them, which the
 * import keeps.
 *
 * Kept in the field, they made a query that reads as another: an override
 * shows the text behind it in the other order, and a zero-width character
 * splits a word that looks whole, so that it finds nothing. No name the app's
 * commands save has one of the first kind; one that has a tag character, as
 * the flag of a region has, is still found by the rest of the name. A name
 * with one of the others is not found by a query that spans it.
 *
 * Written out by code point and not as a pattern, since a paste goes through
 * the clipboard's text by it one character at a time, and the clipboard can
 * hold megabytes. A test holds it to `DISPLAY_CONTROL_RE`.
 */
export function isDroppedFromQuery(code: number): boolean {
  return (
    code < 0x20 ||
    (code >= 0x7f && code <= 0x9f) ||
    code === 0xad ||
    code === 0x200b ||
    code === 0x2028 ||
    code === 0x2029 ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2060 && code <= 0x2064) ||
    (code >= 0x2066 && code <= 0x2069) ||
    code === 0x3164 ||
    code === 0xfeff ||
    code === 0xffa0 ||
    (code >= 0xfff9 && code <= 0xfffb) ||
    isInvisibleSeldomNeeded(code)
  );
}

/** How many UTF-16 units the character at `index` takes: two for one beyond the BMP. */
function unitsOf(text: string, index: number): number {
  return (text.codePointAt(index) ?? 0) > 0xffff ? 2 : 1;
}

/**
 * How many UTF-16 units the character at `index` takes where the field drops
 * it (`isDroppedFromQuery`), and 0 where it keeps it. Half of a character by
 * itself is kept here: it is a line break to `isControl`.
 */
function droppedLength(text: string, index: number): number {
  return isDroppedFromQuery(text.codePointAt(index) ?? 0) ? unitsOf(text, index) : 0;
}

/** Whether the UTF-16 unit at `index` is half of a character without its other half. */
function isLoneHalf(text: string, index: number): boolean {
  const code = text.charCodeAt(index);
  return code >= 0xd800 && code <= 0xdfff && isControl(text, index);
}

/**
 * `text` as the field takes it, and where `caret`, an index into `text`, is
 * in that. For what reaches the field by any way but the menu's Paste:
 * typed, pasted from the keyboard, dropped, or composed. Each run of line
 * breaks and other control characters becomes one space and the other
 * characters the field drops are left out, as in the menu's Paste. Two things
 * differ from it, since this is the whole field and not a clipboard: a run at
 * either end is a space as well, where it can be the gap between what was
 * there and what is typed next, and half a character by itself is left out,
 * where the menu's Paste takes it for a line break, since here it is what the
 * field's length limit can leave of a character at its end. A caret inside
 * a run or a character that is left out goes to where it began. The browser
 * has held the text to that limit by then, so this is short.
 */
export function withoutDropped(text: string, caret: number): { text: string; caret: number } {
  let kept = "";
  let caretKept = 0;
  let at = 0;
  while (at < text.length) {
    if (isLoneHalf(text, at)) {
      at += 1;
    } else if (isControl(text, at)) {
      at = skipBreaks(text, at);
      kept += " ";
    } else {
      const dropped = droppedLength(text, at);
      const length = dropped > 0 ? dropped : unitsOf(text, at);
      if (dropped === 0) kept += text.slice(at, at + length);
      at += length;
    }
    if (at <= caret) caretKept = kept.length;
  }
  return { text: kept, caret: caretKept };
}

/**
 * Whether the UTF-16 unit is a line break or another control character (C0,
 * DEL, C1), or half of a character without its other half: nothing that a
 * field of one line holds, or that a session's name, host or user name has.
 * A half by itself is no text at all, and the backend refuses a command
 * whose parameter has one. The line and paragraph separators (U+2028 and
 * U+2029) end a line as a line feed does.
 */
function isControl(text: string, index: number): boolean {
  const code = text.charCodeAt(index);
  if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return true;
  if (code === 0x2028 || code === 0x2029) return true;
  if (code >= 0xd800 && code <= 0xdbff) {
    // A first half, and no second one after it. Past the end there is NaN.
    const next = text.charCodeAt(index + 1);
    return !(next >= 0xdc00 && next <= 0xdfff);
  }
  if (code >= 0xdc00 && code <= 0xdfff) {
    // A second half, and no first one before it.
    const before = index > 0 ? text.charCodeAt(index - 1) : Number.NaN;
    return !(before >= 0xd800 && before <= 0xdbff);
  }
  return false;
}

/**
 * Clipboard text as a field of one line takes it, and at most `room` UTF-16
 * units of it: without the line breaks around it, which a copied line brings
 * along, and with one space for each run of them inside. A tab, the other
 * control characters, the line and paragraph separators and half a character
 * by itself count as line breaks. The other characters that the field drops
 * (`isDroppedFromQuery`) are left out wherever they are, and take no room; in
 * a run of line breaks they are part of the run.
 *
 * One pass over the text, which ends once the room is filled, or at the end
 * of a text that is mostly characters the field drops or line breaks, which
 * fill none of it: what is on the clipboard can be megabytes of anything. Not a pattern, since one anchored
 * at the end (`/[\r\n]+$/`) starts over at every line break of a run that is
 * not at the end, and takes time by the square of that run's length.
 */
export function singleLine(text: string, room: number = Number.POSITIVE_INFINITY): string {
  let line = "";
  // Whether the line ends in the space of a run, with nothing after it yet.
  let joined = false;
  let at = skipBreaks(text, 0);
  while (at < text.length && line.length < room) {
    // A line break first: the control characters are among what the field
    // drops, and a run of them is a space.
    if (isControl(text, at)) {
      at = skipBreaks(text, at);
      // No space for a run at the end, which is dropped like the one at the
      // start, nor for one that nothing would follow for lack of room.
      if (at === text.length || line.length + 1 >= room) break;
      line += " ";
      joined = true;
      continue;
    }
    const dropped = droppedLength(text, at);
    if (dropped > 0) {
      at += dropped;
      continue;
    }
    const limit = Math.min(text.length, at + (room - line.length));
    let end = at;
    while (end < limit && !isControl(text, end) && droppedLength(text, end) === 0) end += 1;
    // Cut short by the room: not between the two units of one character.
    if (end === limit && end < text.length) {
      const last = text.charCodeAt(end - 1);
      if (last >= 0xd800 && last <= 0xdbff) end -= 1;
    }
    // The room that is left is half of the next character's.
    if (end === at) break;
    line += text.slice(at, end);
    joined = false;
    at = end;
  }
  return joined ? line.slice(0, -1) : line;
}

/**
 * Where a run of line breaks that starts at `at` ends, with the characters
 * the field drops that are among them or right after them.
 */
function skipBreaks(text: string, at: number): number {
  let end = at;
  while (end < text.length) {
    if (isControl(text, end)) {
      end += 1;
      continue;
    }
    const dropped = droppedLength(text, end);
    if (dropped === 0) break;
    end += dropped;
  }
  return end;
}

/** The field's menu: where it is, and whether the field had a selection when it opened. */
interface MenuState {
  x: number;
  y: number;
  selection: boolean;
}

interface SearchFieldProps {
  value: string;
  placeholder: string;
  /** Called with the field's new text, as typed or pasted. */
  onChange: (value: string) => void;
  /** Called on Escape, unless that closed the field's menu. */
  onEscape: () => void;
}

/**
 * The sidebar's search field, with a context menu of its own for Copy and
 * Paste.
 *
 * The webview's context menu is suppressed for the whole window (`main.tsx`):
 * it is a web page's menu, with a refresh and, in a development build, the
 * inspector. A text field's usual menu went with it, so a right-click here
 * pasted nothing. This menu is the app's, like the one of a session or a tab,
 * and holds only the two entries. It reads and writes the clipboard through
 * the clipboard plugin, as the terminal does, and reads it only on a click on
 * Paste. A paste from the keyboard is taken the same way, from the paste's
 * own text: as one line, and as far as the field has room once it has
 * dropped what it drops. The webview's undo does not take it back.
 */
export function SearchField({
  value,
  placeholder,
  onChange,
  onEscape,
}: SearchFieldProps): React.JSX.Element {
  const { t } = useTranslation();
  const inputRef = useRef<HTMLInputElement>(null);
  const [menu, setMenu] = useState<MenuState | null>(null);

  // Where the caret goes after a paste. A field whose text is set from
  // outside has its caret at the end; it belongs behind what was pasted. An
  // object, so that two pastes that end at the same place are two changes.
  const [caret, setCaret] = useState<{ at: number } | null>(null);
  useLayoutEffect(() => {
    if (caret === null) return;
    inputRef.current?.setSelectionRange(caret.at, caret.at);
  }, [caret]);

  const copy = (): void => {
    const input = inputRef.current;
    if (!input) return;
    // A field keeps its selection while the menu's button has the focus.
    const text = input.value.slice(input.selectionStart ?? 0, input.selectionEnd ?? 0);
    if (text) writeText(text).catch(noop);
    input.focus();
  };

  // Puts text from the clipboard where the caret is, over the selection, as
  // one line and as far as the field has room. The room is counted after the
  // field has dropped what it drops, so that those characters take none.
  const insert = (clipboard: string): void => {
    const input = inputRef.current;
    if (!input) return;
    // The field as it is now, not as it was at the click.
    const current = input.value;
    const start = input.selectionStart ?? current.length;
    const end = input.selectionEnd ?? start;
    // What the field has room for, with the selection gone.
    const room = MAX_QUERY_LENGTH - (current.length - (end - start));
    if (room <= 0) return;
    const text = singleLine(clipboard, room);
    if (!text) return;
    // The parent has the new text in place when this returns, as the
    // sidebar's store has: the caret is set against the text of the render
    // that follows.
    onChange(current.slice(0, start) + text + current.slice(end));
    setCaret({ at: start + text.length });
    input.focus();
  };

  const paste = (): void => {
    readText()
      .then((clipboard) => {
        if (!inputRef.current?.isConnected) return;
        // The clipboard answers later. A dialog that has opened by then lies
        // over the field, and nothing is typed into what is behind a dialog.
        if (dialogOpen()) return;
        insert(clipboard);
      })
      .catch(noop);
  };

  const items: ContextMenuItem[] = [
    { label: t("contextMenu.copy"), onClick: copy, disabled: !menu?.selection },
    { label: t("contextMenu.paste"), onClick: paste },
  ];

  return (
    <>
      <input
        ref={inputRef}
        type="text"
        placeholder={placeholder}
        value={value}
        maxLength={MAX_QUERY_LENGTH}
        onChange={(e) => {
          setMenu(null);
          const input = e.target;
          // What the field drops goes, whichever way it came in, and the
          // caret stays behind what was typed or pasted. The text is passed
          // on as it is where nothing was dropped, which leaves an input
          // method's composition alone.
          const typed = input.value;
          const kept = withoutDropped(typed, input.selectionStart ?? typed.length);
          onChange(kept.text);
          if (kept.text !== typed) setCaret({ at: kept.caret });
        }}
        onPaste={(e) => {
          // A paste from the keyboard is taken as the menu's Paste takes
          // one. Left to the webview, it is cut to the field's length
          // before the field drops anything, so what is dropped took room.
          e.preventDefault();
          setMenu(null);
          if (dialogOpen()) return;
          insert(e.clipboardData.getData("text/plain"));
        }}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            // With the menu open, Escape is for the menu.
            if (menu !== null) {
              setMenu(null);
            } else {
              onEscape();
            }
            return;
          }
          // A key can change the selection, which Copy was offered by.
          setMenu(null);
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          const input = e.currentTarget;
          setMenu({
            x: e.clientX,
            y: e.clientY,
            selection: input.selectionStart !== input.selectionEnd,
          });
        }}
      />
      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          items={items}
          onClose={() => {
            setMenu(null);
          }}
        />
      )}
    </>
  );
}
