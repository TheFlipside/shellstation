/**
 * What the session search finds (`src/search.ts`): the query anywhere in a
 * folder's name and in a session's name, host, user name or one of its
 * tags, whatever the case and in any script, taken as written, as far as
 * the limits of what is looked at; and that a search lets the window's other
 * work run between rows and stops there when it is no longer wanted.
 *
 * Characters beyond ASCII are written by their code points (`cp`), so that
 * what is tested is what the reader sees named.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Folder, Session } from "./stores/sessionStore";
import {
  QUERY_LOOKED_AT,
  ROWS_COMPARED_AT_A_TIME,
  TAGS_LOOKED_AT,
  TAGS_READ_AS_A_LIST,
  TEXT_LOOKED_AT,
  findsFolderNamed,
  findsInATag,
  findsSession,
  foldedChar,
  foldedPrefix,
  searchNeedle,
  searchTree,
} from "./search";

const cp = (...codes: number[]) => String.fromCodePoint(...codes);

/** Whether `query` is found in `text`, as in a folder's name. */
function finds(query: string, text: string): boolean {
  const needle = searchNeedle(query);
  return needle !== null && findsFolderNamed(needle, text);
}

/** Whether `query` is found in a session's tags held as `tags`. */
function findsTag(query: string, tags: string): boolean {
  const needle = searchNeedle(query);
  return needle !== null && findsInATag(needle, tags);
}

function folder(id: string, name: string): Folder {
  return { id, name, parent_id: null, sort_order: 0, owner: "o", visibility: "personal" };
}

function session(id: string, fields: Partial<Session> = {}): Session {
  return {
    id,
    folder_id: "f",
    name: "s",
    hostname: "h",
    port: 22,
    protocol: "ssh",
    username: "u",
    auth_method: "profile",
    jump_host_id: null,
    tags: "[]",
    icon: "desktop",
    sort_order: 0,
    highlight_profile_id: null,
    credential_profile_id: null,
    login_sequence_id: null,
    legacy_algorithms: false,
    owner: "o",
    visibility: "personal",
    ...fields,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("what a search finds", () => {
  it("ignores case in any script", () => {
    expect(finds("core", "CORE-sw1")).toBe(true);
    expect(finds("CORE", "core-sw1")).toBe(true);
    expect(finds(`z${cp(0xfc)}rich`, `Z${cp(0xdc)}RICH`)).toBe(true);
    expect(
      finds(
        cp(0x41c, 0x41e, 0x421, 0x41a, 0x412, 0x410),
        cp(0x43c, 0x43e, 0x441, 0x43a, 0x432, 0x430),
      ),
    ).toBe(true);
    expect(
      finds(cp(0x391, 0x398, 0x397, 0x39d, 0x391), cp(0x3b1, 0x3b8, 0x3b7, 0x3bd, 0x3b1)),
    ).toBe(true);
  });

  it("takes the sigma at the end of a word for a sigma", () => {
    const capitals = cp(0x39f, 0x394, 0x39f, 0x3a3);
    const written = cp(0x3bf, 0x3b4, 0x3bf, 0x3c2);
    expect(finds(capitals, `${written} 5`)).toBe(true);
    expect(finds(written, capitals)).toBe(true);
    expect(finds(cp(0x3bf, 0x3b4, 0x3bf, 0x3c3), written)).toBe(true);
    expect(finds(cp(0x3a3), cp(0x3c2))).toBe(true);
  });

  it("takes the capital I with a dot for an i, and makes nothing else alike", () => {
    expect(finds("istanbul", `${cp(0x130)}stanbul`)).toBe(true);
    expect(finds(`${cp(0x130)}STANBUL`, "istanbul")).toBe(true);
    expect(finds(cp(0x6771, 0x4eac), `dc-${cp(0x6771, 0x4eac)}-1`)).toBe(true);
    expect(finds(cp(0x6771, 0x4eac), `dc-${cp(0x4eac, 0x6771)}-1`)).toBe(false);
    // Neither sharp s and ss, nor a letter with an accent and one without,
    // nor a letter and the letter with a combining accent.
    expect(finds("strasse", `Stra${cp(0xdf)}e`)).toBe(false);
    expect(finds("zurich", `Z${cp(0xfc)}rich`)).toBe(false);
    expect(finds(`e${cp(0x301)}`, cp(0xe9))).toBe(false);
    expect(finds(`i${cp(0x307)}stanbul`, `${cp(0x130)}stanbul`)).toBe(false);
    // Nor the long s, or a Greek symbol letter, and its letter.
    expect(finds("s", cp(0x17f))).toBe(false);
    expect(finds(cp(0x3b8), cp(0x3d1))).toBe(false);
  });

  it("folds a character to one character", () => {
    expect(foldedChar(cp(0x130))).toBe("i");
    expect(foldedChar(cp(0x3c2))).toBe(cp(0x3c3));
    expect(foldedChar("A")).toBe("a");
    expect(foldedChar("[")).toBe("[");
    expect(foldedPrefix(`A${cp(0x130)}B`)).toBe("aib");
    const longer: number[] = [];
    for (let code = 0; code <= 0x10ffff; code += 1) {
      if (code >= 0xd800 && code <= 0xdfff) continue;
      const folded = foldedChar(cp(code));
      if (Array.from(folded).length !== 1 || foldedChar(folded) !== folded) longer.push(code);
    }
    expect(longer).toEqual([]);
  });

  it("takes its query as written", () => {
    expect(finds("re-s", "core-sw1")).toBe(true);
    expect(finds("core-sw12", "core-sw1")).toBe(false);
    expect(finds("%", "50%")).toBe(true);
    expect(finds("%", "fifty")).toBe(false);
    expect(finds("a_b", "a_b")).toBe(true);
    expect(finds("a_b", "axb")).toBe(false);
    expect(finds("CORP\\admin", "corp\\Admin")).toBe(true);
    expect(finds("CORP\\admin", "CORPadmin")).toBe(false);
    expect(finds("\\%", "50%")).toBe(false);
    expect(finds(".*", "anything")).toBe(false);
  });

  it("looks into the query as far as its limit", () => {
    const query = `${"q".repeat(QUERY_LOOKED_AT)}tail`;
    expect(searchNeedle(query)).toBe("q".repeat(QUERY_LOOKED_AT));
    expect(finds(query, "q".repeat(QUERY_LOOKED_AT))).toBe(true);
  });

  it("finds nothing for a query with a NUL in it", () => {
    expect(searchNeedle("core\0")).toBeNull();
    expect(searchNeedle("\0")).toBeNull();
    expect(finds("core\0", "core\0")).toBe(false);
  });

  it("finds a folder by its own name", () => {
    const needle = searchNeedle("RE LA") ?? "";
    expect(findsFolderNamed(needle, "Core lab")).toBe(true);
    expect(findsFolderNamed(needle, "Core")).toBe(false);
  });

  it("finds a session by its name, host, user name or a tag, and not across them", () => {
    const routerGw = session("s", {
      name: "Edge Router",
      hostname: "gw1.EXAMPLE.net",
      username: "corp\\net",
      tags: '["prod","eu-west"]',
    });
    const found = (query: string) => findsSession(searchNeedle(query) ?? "", routerGw);
    expect(found("edge ROUTER")).toBe(true);
    expect(found("GW1.example")).toBe(true);
    expect(found("corp\\NET")).toBe(true);
    expect(found("prod")).toBe(true);
    expect(found("EU-")).toBe(true);
    expect(found("lab")).toBe(false);
    expect(found("routergw1")).toBe(false);
    expect(found("net corp")).toBe(false);
  });

  it("looks at each tag by itself", () => {
    const tags = '["core","lab"]';
    expect(findsTag("core", tags)).toBe(true);
    expect(findsTag("LA", tags)).toBe(true);
    for (const query of ['"', "[", "]", ",", '","', '["core']) {
      expect(findsTag(query, tags)).toBe(false);
    }
    expect(findsTag("[]", "[]")).toBe(false);
    expect(findsTag('core","lab', tags)).toBe(false);
    expect(findsTag("corelab", tags)).toBe(false);
    expect(findsTag("core,lab", tags)).toBe(false);
    // A tag as it reads, and not as the list writes it.
    const odd = '["a\\"b","c\\\\d","x,y","[Z]","T\\u00fcr"]';
    expect(findsTag('a"b', odd)).toBe(true);
    expect(findsTag('a\\"b', odd)).toBe(false);
    expect(findsTag("c\\d", odd)).toBe(true);
    expect(findsTag("c\\\\d", odd)).toBe(false);
    expect(findsTag("x,y", odd)).toBe(true);
    expect(findsTag("[Z]", odd)).toBe(true);
    expect(findsTag(`T${cp(0xdc)}R`, odd)).toBe(true);
    expect(findsTag("u00fc", odd)).toBe(false);
    expect(findsTag("kelvin", `["\\u212aelvin"]`)).toBe(true);
  });

  it("looks at tags that are no list of texts as they can be", () => {
    const mixed = '["core", 5, true, null, ["lab"], {"x": "lab"}]';
    expect(findsTag("core", mixed)).toBe(true);
    expect(findsTag("lab", mixed)).toBe(false);
    expect(findsTag("5", mixed)).toBe(false);
    // Text that is no JSON list is looked at as it is.
    expect(findsTag("core", "")).toBe(false);
    expect(findsTag("EDGE, dmz", "edge, dmz")).toBe(true);
    expect(findsTag(",", "edge, dmz")).toBe(true);
    expect(findsTag('"core"', '"core"')).toBe(true);
    expect(findsTag("{", '{"a": 1}')).toBe(true);
  });

  it("looks into a name, a host and a user name as far as its limit", () => {
    for (const filler of ["x", cp(0x6771)]) {
      const within = `${filler.repeat(TEXT_LOOKED_AT - 4)}core`;
      const beyond = `${filler.repeat(TEXT_LOOKED_AT - 3)}core`;
      const needle = searchNeedle("CORE") ?? "";
      expect(findsFolderNamed(needle, within)).toBe(true);
      expect(findsFolderNamed(needle, beyond)).toBe(false);
      expect(findsSession(needle, session("a", { name: within }))).toBe(true);
      expect(findsSession(needle, session("a", { hostname: within }))).toBe(true);
      expect(findsSession(needle, session("a", { username: within }))).toBe(true);
      expect(
        findsSession(needle, session("a", { name: beyond, hostname: beyond, username: beyond })),
      ).toBe(false);
    }
    // A character beyond ASCII right after text of ASCII up to the limit is
    // past it, and right before the end of it is folded.
    expect(foldedPrefix(`${"a".repeat(4)}${cp(0xc4)}`, 4)).toBe("aaaa");
    expect(foldedPrefix(`${"a".repeat(3)}${cp(0xc4)}`, 4)).toBe(`aaa${cp(0xe4)}`);
    // Half of a surrogate pair is a character of its own, as the field
    // never holds one.
    const half = String.fromCharCode(0xd83d);
    expect(foldedPrefix(`A${half}B`)).toBe(`a${half}b`);
    expect(finds("b", `x${half}B`)).toBe(true);
    // Characters beyond the plane of most scripts count as one each.
    const wide = cp(0x1f600);
    const full = `${wide.repeat(TEXT_LOOKED_AT - 1)}q`;
    expect(finds("Q", full)).toBe(true);
    expect(finds("Q", `${wide}${full}`)).toBe(false);
  });

  it("reads tags as a list up to its limit in bytes, and looks at longer ones as they are", () => {
    // A list of exactly the limit, in bytes of UTF-8, and one a byte longer.
    const list = (bytes: number) => `["core","${"x".repeat(bytes - 11)}"]`;
    expect(new TextEncoder().encode(list(TAGS_READ_AS_A_LIST))).toHaveLength(TAGS_READ_AS_A_LIST);
    const read = list(TAGS_READ_AS_A_LIST);
    const unread = list(TAGS_READ_AS_A_LIST + 1);
    expect(findsTag("core", read) && findsTag("core", unread)).toBe(true);
    expect(findsTag('"core"', read)).toBe(false);
    expect(findsTag('"core"', unread)).toBe(true);
    expect(findsTag("[", read)).toBe(false);
    expect(findsTag("[", unread)).toBe(true);
    // Counted in bytes: two-byte characters take half as many to be too long.
    const wide = `["core","${cp(0xfc).repeat(TAGS_READ_AS_A_LIST / 2)}"]`;
    expect(findsTag('"core"', wide)).toBe(true);
    // As far as its limit of characters, and no further.
    const tail = (before: number) => `${"y".repeat(before)}core`;
    expect(findsTag("core", tail(TAGS_LOOKED_AT - 4))).toBe(true);
    expect(findsTag("core", tail(TAGS_LOOKED_AT - 3))).toBe(false);
  });
});

describe("a search of the tree", () => {
  const folders = [folder("f1", "Core"), folder("f2", "Lab"), folder("f3", "core-2")];
  const sessions = [
    session("s1", { name: "lab-1" }),
    session("s2", { hostname: "CORE.example" }),
    session("s3", { tags: '["core"]' }),
  ];

  it("finds the folders and sessions in their order", async () => {
    const results = await searchTree("core", folders, sessions, () => true);
    expect(results?.folders.map((f) => f.id)).toEqual(["f1", "f3"]);
    expect(results?.sessions.map((s) => s.id)).toEqual(["s2", "s3"]);
  });

  it("finds nothing for a query with a NUL in it", async () => {
    expect(await searchTree("core\0", folders, sessions, () => true)).toEqual({
      folders: [],
      sessions: [],
    });
  });

  it("lets other work run between rows, and stops there when no longer wanted", async () => {
    vi.useFakeTimers();
    const many = Array.from({ length: 3 * ROWS_COMPARED_AT_A_TIME + 5 }, (_, i) =>
      folder(`f${String(i)}`, i % 3 === 0 ? "core" : "other"),
    );
    // Wanted to the end: every row is compared, with a pause after each
    // `ROWS_COMPARED_AT_A_TIME`, at which the search asks whether it is
    // still wanted: three times for three of them and five rows more.
    let asked = 0;
    const whole = searchTree("core", many, [], () => {
      asked += 1;
      return true;
    });
    await vi.runAllTimersAsync();
    expect((await whole)?.folders).toHaveLength(Math.ceil(many.length / 3));
    expect(asked).toBe(3);

    // No longer wanted at the first pause: it ends there, with nothing.
    const calledOff = searchTree("core", many, [], () => false);
    await vi.runAllTimersAsync();
    expect(await calledOff).toBeNull();

    // Long rows pause sooner: fewer of them than make a pause by their
    // number, each counted as twice the characters looked at, 8192, so
    // that a pause comes after every 128 of them (1 MiB of text).
    const name = "z".repeat(3 * TEXT_LOOKED_AT);
    const long = Array.from({ length: ROWS_COMPARED_AT_A_TIME - 1 }, (_, i) =>
      folder(`l${String(i)}`, name),
    );
    let pauses = 0;
    const paused = searchTree("core", long, [], () => {
      pauses += 1;
      return true;
    });
    await vi.runAllTimersAsync();
    expect(await paused).toEqual({ folders: [], sessions: [] });
    expect(pauses).toBe(Math.floor(long.length / 128));
  });
});
