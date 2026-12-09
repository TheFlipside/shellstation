/**
 * The pace of the session search.
 *
 * The search is made in the window, over the folders and sessions the store
 * holds (`src/search.ts`, whose own tests pin what is found). The contract
 * pinned here: the field's text is searched for once it has stood for
 * `SEARCH_PAUSE_MS`, and not at each change; a later text, a cleared field
 * and a refresh call off the search under way, and what it finds is not
 * shown; the search after a refresh is made at once, in what the refresh
 * read, without the refresh waiting for it; and nothing is asked of the
 * backend.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Folder, SearchResults, Session } from "./sessionStore";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../search", () => ({ searchTree: vi.fn() }));

type StoreModule = typeof import("./sessionStore");

/** A search the window made and that has not ended. */
interface Made {
  query: string;
  folders: readonly Folder[];
  sessions: readonly Session[];
  /** Whether the search is still wanted, as it asks at its pauses. */
  wanted: () => boolean;
  /** Ends the search with what it found, or `null` where it was called off. */
  end: (results: SearchResults | null) => void;
}

/** Every search the window made, in order. */
let made: Made[] = [];
let store: StoreModule["useSessionStore"];
let pause: number;
let invoked: string[] = [];

function folder(name: string): Folder {
  return {
    id: `f-${name}`,
    name,
    parent_id: null,
    sort_order: 0,
    owner: "local",
    visibility: "personal",
  };
}

function found(name: string): SearchResults {
  return { folders: [folder(name)], sessions: [] };
}

/** The queries of the searches that were made. */
function queries(): string[] {
  return made.map((search) => search.query);
}

/** Lets what waits on a search go on, without any time passing. */
async function settle(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
}

function type(query: string): void {
  store.getState().searchSessions(query);
}

/** Types `query` and waits until the pause is over. */
async function typeAndPause(query: string): Promise<void> {
  type(query);
  await vi.advanceTimersByTimeAsync(pause);
}

/** What the backend lists at the next refresh. */
let listed: Folder[] = [];

beforeEach(async () => {
  vi.useFakeTimers();
  // The pace is kept in the module, so each test has a module of its own.
  vi.resetModules();
  made = [];
  invoked = [];
  listed = [folder("listed")];
  const { invoke } = await import("@tauri-apps/api/core");
  vi.mocked(invoke).mockImplementation((command: string) => {
    invoked.push(command);
    return Promise.resolve(command === "folder_list" ? listed : []);
  });
  const { searchTree } = await import("../search");
  vi.mocked(searchTree).mockImplementation(
    (query, folders, sessions, wanted) =>
      new Promise<SearchResults | null>((resolve) => {
        made.push({ query, folders, sessions, wanted, end: resolve });
      }),
  );
  const module = await import("./sessionStore");
  store = module.useSessionStore;
  pause = module.SEARCH_PAUSE_MS;
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe("the pace of the session search", () => {
  it("pauses for a quarter of a second", () => {
    // The other tests go by the constant, whatever it is.
    expect(pause).toBe(250);
  });

  it("searches once the text has stood for the pause, for the text it has then", async () => {
    type("r");
    await vi.advanceTimersByTimeAsync(pause - 1);
    type("ro");
    await vi.advanceTimersByTimeAsync(pause - 1);
    type("rou");
    await vi.advanceTimersByTimeAsync(pause - 1);
    // Three changes, each before the pause of the one before was over.
    expect(queries()).toEqual([]);
    expect(store.getState().searchQuery).toBe("rou");
    expect(store.getState().searchResults).toBeNull();

    await vi.advanceTimersByTimeAsync(1);
    expect(queries()).toEqual(["rou"]);

    made[0].end(found("router"));
    await settle();
    expect(store.getState().searchResults).toEqual(found("router"));
    // And no other search is made for it.
    await vi.advanceTimersByTimeAsync(10 * pause);
    expect(queries()).toEqual(["rou"]);
  });

  it("searches in what the store holds", async () => {
    const folders = [folder("held")];
    store.setState({ folders });
    await typeAndPause("held");
    expect(made[0].folders).toBe(folders);
    expect(made[0].sessions).toBe(store.getState().sessions);
  });

  it("asks the backend for nothing", async () => {
    await typeAndPause("lab");
    made[0].end(found("lab"));
    await settle();
    expect(store.getState().searchResults).toEqual(found("lab"));
    expect(invoked).toEqual([]);
  });

  it("calls off the search under way at the next text, and shows only the later one", async () => {
    await typeAndPause("ab");
    expect(made[0].wanted()).toBe(true);

    type("abc");
    // Called off at once, before the pause of the new text is over.
    expect(made[0].wanted()).toBe(false);
    await vi.advanceTimersByTimeAsync(pause);
    expect(queries()).toEqual(["ab", "abc"]);
    expect(made[1].wanted()).toBe(true);

    // What the first would have found, had it not been called off, is not
    // shown, before or after the later one has its answer.
    made[0].end(found("ab"));
    await settle();
    expect(store.getState().searchResults).toBeNull();
    made[1].end(found("abc"));
    await settle();
    expect(store.getState().searchResults).toEqual(found("abc"));
  });

  it("shows no answer of an earlier search for a text the field has again", async () => {
    await typeAndPause("ab");
    await typeAndPause("abc");
    await typeAndPause("ab");
    expect(queries()).toEqual(["ab", "abc", "ab"]);

    // The first search for "ab" ends late, with what it found then.
    made[0].end(found("stale"));
    await settle();
    expect(store.getState().searchResults).toBeNull();
    made[2].end(found("ab"));
    await settle();
    expect(store.getState().searchResults).toEqual(found("ab"));
  });

  it("drops the end of a search that was called off", async () => {
    await typeAndPause("ab");
    type("abc");
    made[0].end(null);
    await settle();
    expect(store.getState().searchResults).toBeNull();
  });

  it("does not search for a text that is cleared within the pause", async () => {
    type("lab");
    store.getState().clearSearch();
    await vi.advanceTimersByTimeAsync(10 * pause);
    expect(queries()).toEqual([]);
  });

  it("does not search for a text that an empty one follows within the pause", async () => {
    type("lab");
    type("");
    await vi.advanceTimersByTimeAsync(10 * pause);
    expect(queries()).toEqual([]);
  });

  it("does not search for spaces alone, and takes the results away at once", async () => {
    store.setState({ searchQuery: "lab", searchResults: found("before") });
    type("   ");
    expect(store.getState().searchResults).toBeNull();
    await vi.advanceTimersByTimeAsync(10 * pause);
    expect(queries()).toEqual([]);
  });

  it("calls off the search under way when the field is cleared", async () => {
    await typeAndPause("lab");
    store.getState().clearSearch();
    expect(made[0].wanted()).toBe(false);
    made[0].end(found("lab"));
    await settle();
    expect(store.getState().searchResults).toBeNull();
  });

  it("gives a text typed right after a clear a pause of its own", async () => {
    type("lab");
    await vi.advanceTimersByTimeAsync(pause - 1);
    store.getState().clearSearch();
    type("labs");
    await vi.advanceTimersByTimeAsync(pause - 1);
    expect(queries()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(queries()).toEqual(["labs"]);
  });
});

describe("the search after a refresh", () => {
  it("is made at once, in what the refresh read, which does not wait for it", async () => {
    await typeAndPause("lab");
    made[0].end(found("lab"));
    await settle();

    await store.getState().loadAll();
    // The refresh is done, and the search under way.
    expect(queries()).toEqual(["lab", "lab"]);
    expect(made[1].folders).toEqual(listed);
    // What was found before stays until then.
    expect(store.getState().searchResults).toEqual(found("lab"));
    made[1].end(found("lab again"));
    await settle();
    expect(store.getState().searchResults).toEqual(found("lab again"));
  });

  it("is not made without a text in the field", async () => {
    await store.getState().loadAll();
    type("  ");
    await store.getState().loadAll();
    expect(queries()).toEqual([]);
  });

  it("calls off the search under way, made in what was there before", async () => {
    await typeAndPause("lab");
    await store.getState().loadAll();
    expect(made[0].wanted()).toBe(false);
    expect(made[1].wanted()).toBe(true);
    made[0].end(found("before the refresh"));
    made[1].end(found("after the refresh"));
    await settle();
    expect(store.getState().searchResults).toEqual(found("after the refresh"));
  });

  it("takes the place of the search a pause was running for", async () => {
    store.setState({ searchQuery: "lab", searchResults: found("before") });
    type("labs");
    await store.getState().loadAll();
    expect(queries()).toEqual(["labs"]);
    // The pause has nothing left to search for.
    await vi.advanceTimersByTimeAsync(10 * pause);
    expect(queries()).toEqual(["labs"]);
  });
});

describe("the selection when the search ends", () => {
  it("goes back to the item's row of its own, as the tree has it", () => {
    for (const end of [
      () => {
        store.getState().clearSearch();
      },
      () => {
        type("  ");
      },
    ]) {
      store.getState().selectItem("s-1", "session", "f-1");
      expect(store.getState().selectedIn).toBe("f-1");
      end();
      expect(store.getState().searchResults).toBeNull();
      expect(store.getState().selectedItemId).toBe("s-1");
      expect(store.getState().selectedIn).toBeNull();
    }
  });
});
