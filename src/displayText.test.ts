/**
 * How text another user wrote is shown next to a decision: the characters
 * that would change how it displays are written out, not obeyed and not
 * dropped, a host is shown in printable ASCII, and neither is longer than
 * it is allowed to be.
 */
import { describe, expect, it } from "vitest";
import {
  PATH_SEPARATOR_CHAR,
  hostAsWritten,
  hostTextAsWritten,
  listedName,
  messageAsWritten,
  nameAndHostAsWritten,
  pathNameAsWritten,
  shownAsWritten,
  typedAsWritten,
} from "./displayText";

describe("shownAsWritten", () => {
  it("leaves ordinary text as it is", () => {
    for (const text of ["", "core-switch", "db.corp.example.com", "Büro ✓", "サーバー"]) {
      expect(shownAsWritten(text, 64)).toBe(text);
    }
    // Directional marks belong to names; see `DISPLAY_CONTROL_RE`.
    expect(shownAsWritten("edge\u200e\u200f", 64)).toBe("edge\u200e\u200f");
  });

  it("writes out a character that would reorder or hide text", () => {
    expect(shownAsWritten("\u202emoc.elpmaxe.live", 64)).toBe("\\u{202E}moc.elpmaxe.live");
    expect(shownAsWritten("good\u200b.example", 64)).toBe("good\\u{200B}.example");
    expect(shownAsWritten("a\u2066b\u2069c", 64)).toBe("a\\u{2066}b\\u{2069}c");
    expect(shownAsWritten("line\u2028break", 64)).toBe("line\\u{2028}break");
    expect(shownAsWritten("\ufeff\u00ad\u3164", 64)).toBe("\\u{FEFF}\\u{00AD}\\u{3164}");
  });

  it("writes out control characters", () => {
    expect(shownAsWritten("a\nb\tc\u0007\u009b", 64)).toBe(
      "a\\u{000A}b\\u{0009}c\\u{0007}\\u{009B}",
    );
  });

  it("leaves no such character in what it returns", () => {
    const all = String.fromCodePoint(
      0x00,
      0x1f,
      0x7f,
      0x9f,
      0xad,
      0x200b,
      0x2028,
      0x2029,
      0x202a,
      0x202e,
      0x2060,
      0x2064,
      0x2066,
      0x2069,
      0x3164,
      0xfeff,
      0xffa0,
      0xfff9,
      0xfffb,
    );
    // Nothing but written-out code points, one for each character.
    const written = shownAsWritten(all, 64).match(/\\u\{[0-9A-F]{4}\}/g) ?? [];
    expect(written).toHaveLength(Array.from(all).length);
    expect(written.join("")).toBe(shownAsWritten(all, 64));
  });

  it("cuts a long text, by character and before writing anything out", () => {
    expect(shownAsWritten("a".repeat(64), 64)).toBe("a".repeat(64));
    expect(shownAsWritten("a".repeat(65), 64)).toBe(`${"a".repeat(64)}…`);
    // A character outside the BMP counts once and is not split.
    expect(shownAsWritten("😀".repeat(5), 3)).toBe("😀😀😀…");
    // The cut is of the text as written, so no written-out code point is
    // cut in two.
    expect(shownAsWritten("ab\u202ecd", 3)).toBe("ab\\u{202E}…");
  });
});

describe("listedName", () => {
  it("shows every name the app saves whole, and cuts a longer one", () => {
    expect(listedName("Büro ✓")).toBe("Büro ✓");
    expect(listedName("a".repeat(255))).toBe("a".repeat(255));
    expect(listedName("a".repeat(256))).toBe(`${"a".repeat(255)}…`);
    expect(listedName("\u202eevil")).toBe("\\u{202E}evil");
  });
});

describe("nameAndHostAsWritten", () => {
  it("keeps a name between isolates and a host in printable ASCII", () => {
    const [open, close] = [String.fromCodePoint(0x2068), String.fromCodePoint(0x2069)];
    expect(nameAndHostAsWritten("core", "core.example")).toBe(`${open}core${close} (core.example)`);
    // An isolate's end in the name does not end the one around it.
    expect(nameAndHostAsWritten(`a${close}b`, "b\u0430r")).toBe(
      `${open}a\\u{2069}b${close} (b\\u{0430}r)`,
    );
  });
});

describe("messageAsWritten", () => {
  it("writes out what would change how it displays, and puts it on one line", () => {
    expect(messageAsWritten('no "a\u202eb"')).toBe('no "a\\u{202E}b"');
    expect(messageAsWritten("one\r\n\ttwo\u0007")).toBe("one two\\u{0007}");
  });

  it("keeps the backend's longest message whole and cuts one of any length", () => {
    const longest = "h".repeat(6500);
    expect(messageAsWritten(longest)).toBe(longest);
    expect(messageAsWritten("h".repeat(100_000))).toHaveLength(8001);
  });
});

describe("hostAsWritten", () => {
  it("leaves a host in printable ASCII as it is", () => {
    for (const host of ["", "db.corp.example.com", "10.0.0.2", "[fe80::1%eth0]", "a_b-c.d"]) {
      expect(hostAsWritten(host)).toBe(host);
    }
  });

  it("writes out a letter of another script that looks like a Latin one", () => {
    // A Cyrillic a in "bastion".
    expect(hostAsWritten("b\u0430stion.corp")).toBe("b\\u{0430}stion.corp");
    expect(hostAsWritten("bücher.example")).toBe("b\\u{00FC}cher.example");
  });

  it("writes out what a name may keep: marks, selectors, right-to-left letters", () => {
    expect(hostAsWritten("a\u200eb\u200fc")).toBe("a\\u{200E}b\\u{200F}c");
    expect(hostAsWritten("a\ufe0fb")).toBe("a\\u{FE0F}b");
    expect(hostAsWritten("\u05d0.example")).toBe("\\u{05D0}.example");
    // A tag character, outside the BMP, as one code point.
    expect(hostAsWritten(`a${String.fromCodePoint(0xe0041)}b`)).toBe("a\\u{E0041}b");
  });

  it("writes out control characters and the characters that hide or reorder", () => {
    expect(hostAsWritten("\u202emoc.elpmaxe.live")).toBe("\\u{202E}moc.elpmaxe.live");
    expect(hostAsWritten("good\u200b.example\n")).toBe("good\\u{200B}.example\\u{000A}");
  });

  it("returns nothing but printable ASCII for a host that is not cut", () => {
    const odd = `${String.fromCodePoint(0x00, 0x7f, 0x80, 0x202e, 0x430, 0x1f600)}host`;
    expect(hostAsWritten(odd)).toMatch(/^[ -~]*$/);
  });

  it("cuts a host that is longer than the app lets one be", () => {
    expect(hostAsWritten("a".repeat(255))).toBe("a".repeat(255));
    expect(hostAsWritten("a".repeat(256))).toBe(`${"a".repeat(255)}…`);
    expect(hostAsWritten("ssh-and-more", 3)).toBe("ssh…");
  });
});

describe("typedAsWritten", () => {
  it("leaves a user name in printable ASCII as it is", () => {
    for (const name of ["", "admin", "svc_backup-01", "first.last@example.com", "a b"]) {
      expect(typedAsWritten(name)).toBe(name);
    }
  });

  it("doubles a backslash, so that one that was written is told from one that was not", () => {
    expect(typedAsWritten("CORP\\admin")).toBe("CORP\\\\admin");
    // The text of a written-out character, and the character itself.
    expect(typedAsWritten("\\u{0430}")).toBe("\\\\u{0430}");
    expect(typedAsWritten(String.fromCodePoint(0x430))).toBe("\\u{0430}");
    expect(typedAsWritten("[\\]")).toBe("[\\\\]");
  });

  it("writes out everything else that is not printable ASCII", () => {
    expect(typedAsWritten("ro\rot\n")).toBe("ro\\u{000D}ot\\u{000A}");
    expect(typedAsWritten(`a${String.fromCodePoint(0x202e)}b`)).toBe("a\\u{202E}b");
    expect(typedAsWritten("ü")).toBe("\\u{00FC}");
  });

  it("cuts a user name that is longer than the app lets one be", () => {
    expect(typedAsWritten("u".repeat(255))).toBe("u".repeat(255));
    expect(typedAsWritten("u".repeat(256))).toBe(`${"u".repeat(255)}…`);
  });
});

describe("hostTextAsWritten", () => {
  it("leaves a login's ordinary texts as they are", () => {
    for (const text of [
      "Password:",
      "CORP\\admin's password:",
      "Mot de passe" + String.fromCodePoint(0xa0) + ":",
      "ワンタイムパスワード:",
      "Enter a passcode or select one:\n\n 1. Push to XXX-1234\n 2. Phone call\n\nOption (1-2):",
    ]) {
      expect(hostTextAsWritten(text, 1000)).toBe(text);
    }
  });

  it("writes out what would change how the text displays", () => {
    const rlo = String.fromCodePoint(0x202e);
    const bell = String.fromCodePoint(7);
    const tag = String.fromCodePoint(0xe0041);
    expect(hostTextAsWritten(`a${rlo}b${bell}c${tag}d`, 100)).toBe(
      "a\\u{202E}b\\u{0007}c\\u{E0041}d",
    );
  });

  it("keeps line breaks of any kind, and one empty line in a row", () => {
    expect(hostTextAsWritten("\r\n\n a\r\nb\rc \t\n\n \n\n\nd\n\n", 100)).toBe(" a\nb\nc\n\nd");
  });

  it("is empty where nothing shows, and says where it was cut", () => {
    expect(hostTextAsWritten("", 10)).toBe("");
    expect(hostTextAsWritten(" \n\t ", 10)).toBe("");
    expect(hostTextAsWritten(String.fromCodePoint(0x2800), 10)).toBe("");
    expect(hostTextAsWritten("0123456789ab", 10)).toBe("0123456789…");
    // What the cut left out is not passed over in silence.
    expect(hostTextAsWritten(" ".repeat(50) + "Password:", 10)).toBe("…");
  });

  it("goes through a long text in the time its start takes", () => {
    const long = " ".repeat(4 * 1024 * 1024);
    const started = performance.now();
    for (let n = 0; n < 100; n++) hostTextAsWritten(long, 4000);
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

describe("pathNameAsWritten", () => {
  const separator = String.fromCodePoint(0x203a);
  const ellipsis = String.fromCodePoint(0x2026);

  it("leaves a folder's name as it is, in any script", () => {
    expect(PATH_SEPARATOR_CHAR).toBe(separator);
    for (const name of ["", "Production", "10.0.0.0/24", "a > b", "Zürich", "東京"]) {
      expect(pathNameAsWritten(name, 64)).toBe(name);
    }
  });

  it("writes out what a path gives a meaning of its own", () => {
    // The separator: one folder is not to read as two, one in the other.
    expect(pathNameAsWritten(`Customers ${separator} Production`, 64)).toBe(
      "Customers \\u{203A} Production",
    );
    // The ellipsis, which stands for folders that are left out.
    expect(pathNameAsWritten(ellipsis, 64)).toBe("\\u{2026}");
    expect(pathNameAsWritten(`Lab${ellipsis}`, 64)).toBe("Lab\\u{2026}");
  });

  it("doubles a backslash, so that text is told from a character written out", () => {
    expect(pathNameAsWritten("CORP\\net", 64)).toBe("CORP\\\\net");
    expect(pathNameAsWritten("a\\u{203A}b", 64)).toBe("a\\\\u{203A}b");
    expect(pathNameAsWritten(`a${separator}b`, 64)).toBe("a\\u{203A}b");
  });

  it("writes out the characters that change how a name displays", () => {
    const override = String.fromCodePoint(0x202e);
    const zeroWidth = String.fromCodePoint(0x200b);
    expect(pathNameAsWritten(`a${override}b${zeroWidth}c\nd`, 64)).toBe(
      "a\\u{202E}b\\u{200B}c\\u{000A}d",
    );
  });

  it("cuts a name after as many characters as it is given, before writing any out", () => {
    expect(pathNameAsWritten("n".repeat(24), 24)).toBe("n".repeat(24));
    expect(pathNameAsWritten("n".repeat(25), 24)).toBe(`${"n".repeat(24)}…`);
    // The mark of the cut is the one ellipsis that is not written out.
    expect(pathNameAsWritten(`ab${separator}cd`, 3)).toBe("ab\\u{203A}…");
  });

  it("cuts by characters, also where they take two units each", () => {
    const face = String.fromCodePoint(0x1f600);
    expect(pathNameAsWritten(face.repeat(3), 3)).toBe(face.repeat(3));
    expect(pathNameAsWritten(face.repeat(4), 3)).toBe(`${face.repeat(3)}…`);
    expect(pathNameAsWritten(face.repeat(100), 3)).toBe(`${face.repeat(3)}…`);
    // A cut that would fall inside one takes neither half of it.
    expect(pathNameAsWritten(`a${face.repeat(100)}`, 2)).toBe(`a${face}…`);
    expect(pathNameAsWritten(`ab${face.repeat(100)}`, 2)).toBe("ab…");
  });

  it("cuts first and writes out what is left, a backslash and a control among it", () => {
    const override = String.fromCodePoint(0x202e);
    // Four characters of six: the two that are written out or doubled count
    // as one each, and what is past the cut is not shown in any form.
    expect(pathNameAsWritten(`a\\${override}b${separator}c`, 4)).toBe("a\\\\\\u{202E}b…");
    // A name's own ellipsis is written out; the one of the cut is not.
    expect(pathNameAsWritten(`${ellipsis}${ellipsis}x`, 2)).toBe("\\u{2026}\\u{2026}…");
  });

  it("writes out a character that shows as nothing or as a gap, and leaves a space", () => {
    const written = (code: number): string =>
      `\\u{${code.toString(16).toUpperCase().padStart(4, "0")}}`;
    for (const code of [
      0xa0, 0x2002, 0x202f, 0x3000, 0x115f, 0x1160, 0x2800, 0x034f, 0x17b4, 0x180e, 0x206a, 0x1bca0,
      0x1d173, 0xe0020, 0xe007f,
    ]) {
      expect(pathNameAsWritten(`a${String.fromCodePoint(code)}b`, 64), code.toString(16)).toBe(
        `a${written(code)}b`,
      );
    }
    // A part of a path made of them does not look empty.
    const blank = String.fromCodePoint(0x2800, 0x3164, 0xe0041);
    expect(pathNameAsWritten(blank, 64)).toMatch(/^[ -~]+$/);
    // The space of ASCII, and what a name may keep, stay as they are.
    expect(pathNameAsWritten("Web Servers", 64)).toBe("Web Servers");
    const joined = String.fromCodePoint(0x1f468, 0x200d, 0x1f4bb, 0x200e);
    expect(pathNameAsWritten(joined, 64)).toBe(joined);
    // Nothing but a path shows them so.
    expect(shownAsWritten(String.fromCodePoint(0x2800), 64)).toBe(String.fromCodePoint(0x2800));
  });

  it("writes out a name with nothing in it that shows, its spaces included", () => {
    const w = (...codes: number[]): string =>
      codes.map((c) => `\\u{${c.toString(16).toUpperCase().padStart(4, "0")}}`).join("");
    // Variation selectors, a joiner, directional marks and a combining mark,
    // which a name may keep, show as nothing by themselves.
    for (const codes of [
      [0xfe0f],
      [0x200d, 0x200e],
      [0x0301, 0x0301],
      [0x20, 0x20],
      [0x20, 0xfe0f],
    ]) {
      expect(pathNameAsWritten(String.fromCodePoint(...codes), 64), codes.join()).toBe(w(...codes));
    }
    // One that shows something keeps its marks and spaces as they are.
    const flag = String.fromCodePoint(0x2764, 0xfe0f);
    expect(pathNameAsWritten(`Lab ${flag}`, 64)).toBe(`Lab ${flag}`);
    // An empty name stays empty.
    expect(pathNameAsWritten("", 64)).toBe("");
  });

  it("writes out a combining mark with nothing under it, and keeps one on a letter or symbol", () => {
    const acute = String.fromCodePoint(0x0301);
    const selector = String.fromCodePoint(0xfe0f);
    const ideographicSpace = String.fromCodePoint(0x3000);
    // At the start, where it would sit on the separator before the name.
    expect(pathNameAsWritten(`${acute}Lab`, 64)).toBe(`\\u{0301}Lab`);
    // After a character written out, where it would sit on its closing brace,
    // and after a doubled backslash; a second mark goes the same way.
    expect(pathNameAsWritten(`Lab${ideographicSpace}${acute}${acute}`, 64)).toBe(
      `Lab\\u{3000}\\u{0301}\\u{0301}`,
    );
    expect(pathNameAsWritten(`Lab\\${acute}`, 64)).toBe(`Lab\\\\\\u{0301}`);
    // On a letter, a digit or a symbol it stays, stacked or not.
    expect(pathNameAsWritten(`Cafe${acute}${acute}`, 64)).toBe(`Cafe${acute}${acute}`);
    // A joiner or a directional mark between a letter and its mark keeps it
    // on the letter, but adds no letter where there is none.
    const beh = String.fromCodePoint(0x628);
    const fatha = String.fromCodePoint(0x64e);
    const nonJoiner = String.fromCodePoint(0x200c);
    expect(pathNameAsWritten(`${beh}${nonJoiner}${fatha}`, 64)).toBe(`${beh}${nonJoiner}${fatha}`);
    expect(pathNameAsWritten(`Lab${ideographicSpace}${nonJoiner}${acute}`, 64)).toBe(
      `Lab\\u{3000}${nonJoiner}\\u{0301}`,
    );
    expect(pathNameAsWritten(`Lab ${String.fromCodePoint(0x2764)}${selector}`, 64)).toBe(
      `Lab ${String.fromCodePoint(0x2764)}${selector}`,
    );
  });

  it("writes out a skin tone with nothing under it, and a number sign at the end", () => {
    const tone = String.fromCodePoint(0x1f3fd);
    const thumb = String.fromCodePoint(0x1f44d);
    const nbsp = String.fromCodePoint(0xa0);
    expect(pathNameAsWritten(`${tone}Lab`, 64)).toBe("\\u{1F3FD}Lab");
    expect(pathNameAsWritten(`Lab${nbsp}${tone}`, 64)).toBe("Lab\\u{00A0}\\u{1F3FD}");
    expect(pathNameAsWritten(`Lab ${thumb}${tone}`, 64)).toBe(`Lab ${thumb}${tone}`);
    // An Arabic number sign stands before the number it goes with; at the
    // end of the name it would be drawn over the separator.
    const sign = String.fromCodePoint(0x0600);
    expect(pathNameAsWritten(`Lab ${sign}12`, 64)).toBe(`Lab ${sign}12`);
    expect(pathNameAsWritten(`Lab ${sign}`, 64)).toBe("Lab \\u{0600}");
  });

  it("goes through the start of a name only, however long the name is", () => {
    // Megabytes, as a row written past the app's own checks can have.
    const long = "n".repeat(8 * 1024 * 1024);
    const started = performance.now();
    for (let n = 0; n < 2000; n++) {
      expect(pathNameAsWritten(long, 24)).toHaveLength(25);
    }
    // Counting the whole name took some 100 ms for each of these.
    expect(performance.now() - started).toBeLessThan(2000);
    expect(shownAsWritten(long, 64)).toBe(`${"n".repeat(64)}…`);
    expect(hostAsWritten(long)).toBe(`${"n".repeat(255)}…`);
    expect(typedAsWritten(long)).toBe(`${"n".repeat(255)}…`);
  });
});
