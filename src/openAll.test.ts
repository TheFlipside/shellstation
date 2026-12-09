/**
 * Open All Sessions: which sessions a folder's entry opens, and in which
 * order their tabs come.
 *
 * The contract pinned here: the sessions are those of the folder and of
 * every folder below it, in the order the tree shows them, each folder's
 * folders before its own sessions, and a loop of folders ends the walk. The
 * batch connects at most `OPEN_ALL_AT_ONCE` at a time, puts the tabs in that
 * order whatever order the sessions connect in, tells each failure by its
 * session and goes on, and passes over a session that is gone by its turn.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { OPEN_ALL_AT_ONCE, batchTabIndex, sessionsUnderFolder } from "./openAll";
import { useSessionStore, type Folder, type Session } from "./stores/sessionStore";
import { useTerminalStore } from "./stores/terminalStore";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

function folder(id: string, parentId: string | null = null): Folder {
  return {
    id,
    name: id,
    parent_id: parentId,
    sort_order: 0,
    owner: "local",
    visibility: "personal",
  };
}

function session(id: string, folderId: string, protocol = "ssh"): Session {
  return {
    id,
    folder_id: folderId,
    name: id,
    hostname: `${id}.example`,
    port: 22,
    protocol,
    username: "admin",
    auth_method: "profile",
    jump_host_id: null,
    tags: "[]",
    icon: "desktop",
    sort_order: 0,
    highlight_profile_id: null,
    credential_profile_id: null,
    login_sequence_id: null,
    legacy_algorithms: false,
    owner: "local",
    visibility: "personal",
  };
}

const ids = (list: readonly Session[]): string[] => list.map((s) => s.id);

describe("sessionsUnderFolder", () => {
  const folders = [
    folder("prod"),
    folder("eu", "prod"),
    folder("web", "eu"),
    folder("us", "prod"),
    folder("lab"),
  ];
  const sessions = [
    session("prod-1", "prod"),
    session("eu-1", "eu"),
    session("web-1", "web"),
    session("web-2", "web"),
    session("us-1", "us"),
    session("prod-2", "prod"),
    session("lab-1", "lab"),
  ];

  it("lists the folder's folders, each with what it holds, before its own sessions", () => {
    expect(ids(sessionsUnderFolder(folders, sessions, "prod"))).toEqual([
      "web-1",
      "web-2",
      "eu-1",
      "us-1",
      "prod-1",
      "prod-2",
    ]);
  });

  it("lists nothing of another folder, and nothing for an empty one", () => {
    expect(ids(sessionsUnderFolder(folders, sessions, "lab"))).toEqual(["lab-1"]);
    expect(ids(sessionsUnderFolder(folders, sessions, "eu"))).toEqual(["web-1", "web-2", "eu-1"]);
    expect(sessionsUnderFolder([...folders, folder("empty")], sessions, "empty")).toEqual([]);
    expect(sessionsUnderFolder(folders, sessions, "not-there")).toEqual([]);
  });

  // A loop can be there from before the database refused one.
  it("ends at a loop of folders, listing each session once", () => {
    const loop = [folder("a", "c"), folder("b", "a"), folder("c", "b")];
    const inLoop = [session("a-1", "a"), session("b-1", "b"), session("c-1", "c")];
    expect(ids(sessionsUnderFolder(loop, inLoop, "a"))).toEqual(["c-1", "b-1", "a-1"]);
  });

  // An engine takes no more than some tens of thousands of arguments to a
  // call, so a list of sessions handed on as arguments would fail here.
  it("lists a folder of very many sessions", () => {
    const count = 200_000;
    const many = Array.from({ length: count }, (_, i) => session(`s${String(i)}`, "lab"));
    const listed = sessionsUnderFolder(folders, many, "lab");
    expect(listed).toHaveLength(count);
    expect(listed[count - 1].id).toBe(`s${String(count - 1)}`);
  });

  it("goes down a chain of any depth", () => {
    const depth = 20_000;
    const chain = Array.from({ length: depth }, (_, i) =>
      folder(`f${String(i)}`, i === 0 ? null : `f${String(i - 1)}`),
    );
    const deepest = session("deep", `f${String(depth - 1)}`);
    expect(ids(sessionsUnderFolder(chain, [deepest], "f0"))).toEqual(["deep"]);
  });
});

describe("batchTabIndex", () => {
  it("puts a tab right after the nearest earlier one of the batch", () => {
    // Tab "b" (place 1) connected after "a" (0) and "c" (2), and was added last.
    expect(batchTabIndex(["x", "a", "c", "b"], ["a", "b", "c"], 1)).toBe(2);
  });

  it("puts a tab right before the nearest later one where no earlier one is open", () => {
    expect(batchTabIndex(["x", "c", "a"], ["a", undefined, "c"], 0)).toBe(1);
  });

  it("passes over the batch's tabs that were closed, and leaves a lone tab where it is", () => {
    // "a" was closed: "b" goes before "c".
    expect(batchTabIndex(["c", "b"], ["a", "b", "c"], 1)).toBe(0);
    expect(batchTabIndex(["x", "b"], [undefined, "b"], 1)).toBeNull();
  });

  it("gives the index after the tab is taken out where it moves to the right", () => {
    expect(batchTabIndex(["b", "a", "x"], ["a", "b"], 1)).toBe(1);
  });
});

describe("connectSessions", () => {
  const sessions = ["s0", "s1", "s2", "s3", "s4", "s5"].map((id) => session(id, "f"));

  interface Pending {
    resolve: (connId: string) => void;
    reject: (err: Error) => void;
  }
  /** The connects under way, by session, each with how to end it. */
  let pending: Map<string, Pending>;
  let mostAtOnce: number;

  beforeEach(() => {
    vi.clearAllMocks();
    pending = new Map();
    mostAtOnce = 0;
    useSessionStore.setState({ folders: [folder("f")], sessions });
    useTerminalStore.setState({ tabs: [], openOrder: [], activeTabId: null });
    vi.mocked(invoke).mockImplementation((command: string, args?: unknown) => {
      if (command !== "session_connect") return Promise.resolve();
      const { id } = args as { id: string };
      return new Promise((resolve, reject) => {
        // Taken out of the map as it is ended, before the batch goes on.
        pending.set(id, {
          resolve: (connId) => {
            pending.delete(id);
            resolve(connId);
          },
          reject: (err) => {
            pending.delete(id);
            reject(err);
          },
        });
        mostAtOnce = Math.max(mostAtOnce, pending.size);
      });
    });
  });

  /** The connects under way, once the batch has taken `count` of them. */
  async function underWay(count: number): Promise<string[]> {
    await vi.waitFor(() => {
      expect(pending.size).toBe(count);
    });
    return [...pending.keys()];
  }

  /** The connect of a session, once the batch has sent it. */
  async function connectOf(id: string): Promise<Pending> {
    await vi.waitFor(() => {
      if (!pending.has(id)) throw new Error(`no connect under way for ${id}`);
    });
    const found = pending.get(id);
    if (!found) throw new Error(`no connect under way for ${id}`);
    return found;
  }

  function tabTitles(): string[] {
    return useTerminalStore.getState().tabs.map((tab) => tab.title);
  }

  function activeTitle(): string | undefined {
    const { tabs, activeTabId } = useTerminalStore.getState();
    return tabs.find((tab) => tab.id === activeTabId)?.title;
  }

  it("connects a few at a time and puts the tabs in the sessions' order", async () => {
    useTerminalStore.getState().addTab("local", "local", "local");
    const failures: string[] = [];
    const done = useSessionStore.getState().connectSessions(ids(sessions), (s) => {
      failures.push(s.id);
    });
    expect(await underWay(4)).toEqual(["s0", "s1", "s2", "s3"]);

    // They connect in reverse order. The tab shown is that of the first
    // session that is open so far.
    const shown: (string | undefined)[] = [];
    for (const id of ["s3", "s2", "s1", "s0", "s5", "s4"]) {
      (await connectOf(id)).resolve(`conn-${id}`);
      await vi.waitFor(() => {
        expect(tabTitles()).toContain(id);
      });
      shown.push(activeTitle());
    }
    await done;

    expect(mostAtOnce).toBe(OPEN_ALL_AT_ONCE);
    expect(failures).toEqual([]);
    expect(tabTitles()).toEqual(["local", "s0", "s1", "s2", "s3", "s4", "s5"]);
    expect(shown).toEqual(["s3", "s2", "s1", "s0", "s0", "s0"]);
    expect(useTerminalStore.getState().tabs[1]).toMatchObject({
      id: "conn-s0",
      type: "ssh",
      sessionDbId: "s0",
    });
  });

  it("leaves the tab shown that the user went to while the batch was opening", async () => {
    useTerminalStore.getState().addTab("local", "local", "local");
    const done = useSessionStore.getState().connectSessions(["s0", "s1", "s2"], () => {
      throw new Error("no failure expected");
    });
    (await connectOf("s0")).resolve("conn-s0");
    await vi.waitFor(() => {
      expect(activeTitle()).toBe("s0");
    });
    // The user goes back to a tab of their own.
    useTerminalStore.getState().setActiveTab("local");
    (await connectOf("s2")).resolve("conn-s2");
    (await connectOf("s1")).resolve("conn-s1");
    await done;

    expect(tabTitles()).toEqual(["local", "s0", "s1", "s2"]);
    expect(activeTitle()).toBe("local");
  });

  it("leaves the batch's own tab shown that the user went to", async () => {
    const done = useSessionStore.getState().connectSessions(["s0", "s1", "s2"], () => {
      throw new Error("no failure expected");
    });
    (await connectOf("s0")).resolve("conn-s0");
    (await connectOf("s1")).resolve("conn-s1");
    await vi.waitFor(() => {
      expect(tabTitles()).toEqual(["s0", "s1"]);
    });
    expect(activeTitle()).toBe("s0");
    useTerminalStore.getState().setActiveTab("conn-s1");
    (await connectOf("s2")).resolve("conn-s2");
    await done;

    expect(activeTitle()).toBe("s1");
  });

  it("tells each failure by its session and goes on with the sessions still to come", async () => {
    const failures: string[] = [];
    const done = useSessionStore.getState().connectSessions(ids(sessions), (s, err) => {
      failures.push(`${s.id}: ${String(err)}`);
    });
    await underWay(4);
    (await connectOf("s1")).reject(new Error("refused"));
    // The worker whose connect failed takes the next session.
    expect(await underWay(4)).toEqual(["s0", "s2", "s3", "s4"]);
    for (const id of ["s0", "s2", "s3", "s4", "s5"]) (await connectOf(id)).resolve(`conn-${id}`);
    await done;

    expect(failures).toEqual(["s1: Error: refused"]);
    expect(tabTitles()).toEqual(["s0", "s2", "s3", "s4", "s5"]);
  });

  it("closes a session whose tab could not be added, and tells it as a failure", async () => {
    const addTab = useTerminalStore.getState().addTab;
    useTerminalStore.setState({
      addTab: () => {
        throw new Error("no tab");
      },
    });
    try {
      const failures: string[] = [];
      const done = useSessionStore.getState().connectSessions(["s0"], (s, err) => {
        failures.push(`${s.id}: ${String(err)}`);
      });
      (await connectOf("s0")).resolve("conn-s0");
      await done;
      expect(failures).toEqual(["s0: Error: no tab"]);
      expect(vi.mocked(invoke)).toHaveBeenCalledWith("ssh_disconnect", { id: "conn-s0" });
    } finally {
      useTerminalStore.setState({ addTab });
    }
  });

  it("goes on to the end when the caller's own handling of a failure throws", async () => {
    const done = useSessionStore.getState().connectSessions(["s0", "s1", "s2", "s3", "s4"], () => {
      throw new Error("the caller's own");
    });
    (await connectOf("s0")).reject(new Error("refused"));
    for (const id of ["s1", "s2", "s3", "s4"]) (await connectOf(id)).resolve(`conn-${id}`);
    await expect(done).resolves.toBeUndefined();
    expect(tabTitles()).toEqual(["s1", "s2", "s3", "s4"]);
  });

  it("passes over a session that is gone by its turn, and connects one given twice once", async () => {
    const failures: string[] = [];
    const done = useSessionStore.getState().connectSessions(["s0", "gone", "s1", "s0"], (s) => {
      failures.push(s.id);
    });
    expect(await underWay(2)).toEqual(["s0", "s1"]);
    (await connectOf("s1")).resolve("conn-s1");
    (await connectOf("s0")).resolve("conn-s0");
    await done;
    expect(failures).toEqual([]);
    expect(
      vi.mocked(invoke).mock.calls.filter(([command]) => command === "session_connect"),
    ).toHaveLength(2);
    expect(tabTitles()).toEqual(["s0", "s1"]);
  });
});
