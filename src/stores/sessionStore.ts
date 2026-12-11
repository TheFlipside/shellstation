import { create } from "zustand";
import { invoke } from "@tauri-apps/api/core";
import { useAppStore } from "./appStore";
import { useTerminalStore, type TabMeta } from "./terminalStore";
import { invokeConnect } from "../page";
import { NO_LOGIN, writeOwnLogin, type OwnLogin } from "../ownLogin";
import type { Drop } from "../treeDrop";
import { searchTree, type SearchResults } from "../search";
import { OPEN_ALL_AT_ONCE, batchTabIndex } from "../openAll";

export type { SearchResults } from "../search";

export interface Folder {
  id: string;
  name: string;
  parent_id: string | null;
  sort_order: number;
  owner: string;
  visibility: "personal" | "shared";
}

export interface Session {
  id: string;
  folder_id: string;
  name: string;
  hostname: string;
  port: number;
  protocol: string;
  username: string;
  auth_method: string;
  jump_host_id: string | null;
  tags: string;
  icon: string;
  sort_order: number;
  highlight_profile_id: string | null;
  credential_profile_id: string | null;
  login_sequence_id: string | null;
  legacy_algorithms: boolean;
  owner: string;
  visibility: "personal" | "shared";
}

export function sessionHasTag(session: Session, tag: string): boolean {
  try {
    const parsed: unknown = JSON.parse(session.tags || "[]");
    return (
      Array.isArray(parsed) &&
      parsed.some((t) => typeof t === "string" && t.toLowerCase() === tag.toLowerCase())
    );
  } catch {
    return false;
  }
}

/**
 * Whether a session is offered as a jump host: an SSH session tagged
 * `jumphost`.
 *
 * In PostgreSQL mode it must also be one of the user's own sessions. A
 * session's jump host has to be a session of the same owner, the dialogs
 * that set one are for the user's own sessions, and the backend and the
 * database refuse any other. `pgUser` is the role the app connected as, or
 * `null` when the app does not run against PostgreSQL; as long as that role
 * is not known, no session is taken for the user's own.
 */
export function isJumpHostCandidate(
  session: Session,
  pgMode: boolean,
  pgUser: string | null,
): boolean {
  if (session.protocol !== "ssh") return false;
  if (pgMode && session.owner !== pgUser) return false;
  return sessionHasTag(session, "jumphost");
}

/**
 * The sessions the session dialog lists as jump hosts: the candidates, without
 * the session being edited (`editedId`), which is no jump host for itself.
 *
 * The jump host that is set (`assignedId`, empty for none) stays in the list
 * even if it is no candidate: one that lost its tag, or, in PostgreSQL mode,
 * another user's session named before that was refused. The user sees what is
 * set and can change it. Saving the session with it unchanged is not refused;
 * picking it for another session is.
 */
export function jumpHostChoices(
  sessions: Session[],
  editedId: string | undefined,
  assignedId: string,
  pgMode: boolean,
  pgUser: string | null,
): Session[] {
  return sessions.filter((s) => {
    if (s.id === editedId) return false;
    if (s.id === assignedId) return s.protocol === "ssh";
    return isJumpHostCandidate(s, pgMode, pgUser);
  });
}

/**
 * The jump host a copy of `session` starts with: the session's own, or none.
 *
 * In PostgreSQL mode a session can still name another user's session from
 * before that was refused. The copy is a new session, for which it is
 * refused, so the copy starts without it. So does the copy of a session whose
 * jump host is not among `sessions`.
 */
export function jumpHostForCopy(
  session: Session,
  sessions: Session[],
  pgMode: boolean,
  pgUser: string | null,
): string | null {
  if (!pgMode || session.jump_host_id === null) return session.jump_host_id;
  const jumpHost = sessions.find((s) => s.id === session.jump_host_id);
  return jumpHost?.owner === pgUser ? session.jump_host_id : null;
}

/** As many jump hosts as the backend connects through (`MAX_JUMP_HOPS`). */
const MAX_JUMP_HOPS = 10;

export interface JumpHostChain {
  /** The jump hosts of a session, the one it names first. */
  hops: Session[];
  /**
   * Whether that is the whole chain. It is not where the chain goes on to a
   * session that is not among those the user can see, to one of another
   * owner than the session naming it, back to a session it has been through,
   * or beyond what the backend connects through. A connect is refused at such
   * a link.
   */
  complete: boolean;
}

/**
 * The jump hosts that connecting to `session` goes through, as far as the
 * user can connect through them.
 *
 * This is for another user's shared session in PostgreSQL mode, whose jump
 * hosts are that user's sessions too, link by link. The connecting user needs
 * a credential profile of their own for each, so the dialog that assigns them
 * lists these. It follows the rule the backend connects by
 * (`jump_host_is_its_owners`), and stops where the backend refuses.
 */
export function jumpHostChain(session: Session, sessions: Session[]): JumpHostChain {
  const hops: Session[] = [];
  // As the backend has it: only a Telnet session goes through none.
  if (session.protocol === "telnet") return { hops, complete: true };
  // The session itself counts as been through: a chain that comes back to it
  // is refused, and it is not listed as its own jump host. (The backend lists
  // it once more before it refuses; the refusal is the same.)
  const seen = new Set<string>([session.id]);
  let current = session;
  while (current.jump_host_id !== null) {
    const jumpHostId = current.jump_host_id;
    const next = sessions.find((s) => s.id === jumpHostId);
    // No session of that ID among them counts as one of another owner.
    if (next?.owner !== current.owner || seen.has(next.id) || hops.length >= MAX_JUMP_HOPS) {
      return { hops, complete: false };
    }
    seen.add(next.id);
    hops.push(next);
    current = next;
  }
  return { hops, complete: true };
}

interface SessionState {
  folders: Folder[];
  sessions: Session[];
  expandedFolderIds: Set<string>;
  selectedItemId: string | null;
  selectedItemType: "folder" | "session" | null;
  /**
   * Which of the selected item's rows in the search results is selected: the
   * ID of the folder that was found in whose content it is listed, or `null`
   * for its row of its own, as a folder or session that was found. An item
   * can be listed twice there. The tree has one row for each item and shows
   * it selected whatever this is.
   */
  selectedIn: string | null;
  searchQuery: string;
  /**
   * What the search for the field's text found, or `null` while the tree is
   * shown: with an empty field, and until the first search for a text has
   * its answer.
   */
  searchResults: SearchResults | null;
  lastFingerprint: string;

  loadAll: () => Promise<void>;
  checkForUpdates: () => Promise<void>;

  // Folders
  createFolder: (name: string, parentId: string | null) => Promise<void>;
  renameFolder: (id: string, name: string) => Promise<void>;
  moveFolder: (id: string, newParentId: string | null) => Promise<void>;
  deleteFolder: (id: string) => Promise<void>;

  // Sessions
  /**
   * Create a session, and keep with it what the user picked for it alone in
   * PostgreSQL mode: its highlight profile, and its credential profile and
   * login sequence (`ownLogin`). Where one of the two fails the session is
   * there without it and `onNotKept` is told why; the other is kept all the
   * same, and the tree is read again either way.
   */
  createSession: (
    params: CreateSessionParams,
    onNotKept: (what: "highlight" | "login", err: unknown) => void,
  ) => Promise<void>;
  /**
   * Save a session, and move it to `params.folderId` where that is given.
   * Where the highlight profile chosen for it cannot be kept in PostgreSQL
   * mode, the rest is done all the same and `onHighlightNotKept` is told
   * why. The tree is read again once the session is saved, also where the
   * move fails.
   */
  updateSession: (
    id: string,
    params: UpdateSessionParams,
    onHighlightNotKept: (error: string) => void,
  ) => Promise<void>;
  moveSession: (id: string, newFolderId: string) => Promise<void>;
  deleteSession: (id: string) => Promise<void>;
  /**
   * Choose the highlight profile a session is shown with, or none. In
   * PostgreSQL mode that is the user's own choice, also for another user's
   * shared session, and changes nothing for anyone else.
   */
  setSessionHighlightProfile: (id: string, profileId: string | null) => Promise<void>;
  /**
   * Takes the search field's text, and searches for it once it has stood
   * for `SEARCH_PAUSE_MS`. A text of spaces alone is searched for no more
   * than an empty one.
   */
  searchSessions: (query: string) => void;
  clearSearch: () => void;

  // Bulk operations
  folderApplyCredentialProfile: (folderId: string, profileId: string | null) => Promise<number>;
  folderApplyLoginSequence: (folderId: string, sequenceId: string | null) => Promise<number>;
  /**
   * Edit every session in a folder and below it, and say how many were
   * changed. Where the highlight profile cannot be kept for them in
   * PostgreSQL mode, the rest of the edit is made and `onHighlightNotKept`
   * is told why.
   */
  folderBulkEditSessions: (
    folderId: string,
    edit: BulkSessionEdit,
    onHighlightNotKept: (error: string) => void,
  ) => Promise<number>;

  // Reordering
  /**
   * Does what a drop in the tree says (`dropAt` in `treeDrop.ts`): moves the
   * item to another folder where it says so, and puts its siblings there in
   * the order it gives. The tree is read again whatever comes of it: where
   * the move was done and the order was refused, the item is in the folder,
   * at its end.
   */
  applyDrop: (drop: Drop) => Promise<void>;
  sortFolderAlphabetically: (parentId: string | null, recursive?: boolean) => Promise<void>;
  sortSessionsAlphabetically: (folderId: string) => Promise<void>;
  sortSessionsByHostname: (folderId: string) => Promise<void>;

  // UI
  toggleFolder: (id: string) => void;
  expandFolder: (id: string) => void;
  collapseFolder: (id: string) => void;
  /** Selects an item, in the search results the row of it that `inResult` says (`selectedIn`). */
  selectItem: (id: string, type: "folder" | "session", inResult?: string | null) => void;
  clearSelection: () => void;

  // Connect
  connectSession: (id: string) => Promise<void>;
  /**
   * Connect the given sessions, `OPEN_ALL_AT_ONCE` at a time, and open a tab
   * for each that connects, the tabs in the order of `ids` whatever order
   * they connect in, with the first of them shown. An id given twice is
   * connected once. A session that is no longer there by the time its turn
   * comes is passed over; one that fails is handed to `onFailure`, and the
   * others go on. Never rejects: resolves once every one has connected or
   * failed, also where `onFailure` throws.
   */
  connectSessions: (
    ids: readonly string[],
    onFailure: (session: Session, err: unknown) => void,
  ) => Promise<void>;
}

/**
 * A drop or a delete that was carried out, after which the tree could not be
 * read again, so that it still shows the item where it was. The message is
 * the refresh's failure.
 */
export class TreeRefreshError extends Error {
  constructor(failure: unknown) {
    super(failure instanceof Error ? failure.message : String(failure));
    this.name = "TreeRefreshError";
  }
}

/** What the commands that keep a highlight profile besides answer about it. */
interface HighlightKept {
  /** Why the highlight profile could not be kept, if so. */
  highlight_error: string | null;
}

export interface CreateSessionParams {
  folderId: string;
  name: string;
  hostname: string;
  port: number;
  protocol?: string;
  username?: string;
  tags: string;
  icon: string;
  jumpHostId?: string | null;
  highlightProfileId?: string | null;
  credentialProfileId?: string | null;
  loginSequenceId?: string | null;
  legacyAlgorithms?: boolean;
  /** In PostgreSQL mode, what to assign to it for the user alone. */
  ownLogin?: OwnLogin | null;
}

export interface BulkSessionEdit {
  /** undefined = leave alone; null = clear; string = set */
  jumpHostId?: string | null;
  /** undefined = leave alone; null = clear; string = set */
  highlightProfileId?: string | null;
  /** undefined = leave alone; null = clear; string = set */
  loginSequenceId?: string | null;
  icon?: string;
}

export interface UpdateSessionParams {
  /** The folder to move it to. Left out, it stays in the one it is in. */
  folderId?: string;
  name?: string;
  hostname?: string;
  port?: number;
  protocol?: string;
  username?: string;
  tags?: string;
  icon?: string;
  jumpHostId?: string | null;
  highlightProfileId?: string | null;
  credentialProfileId?: string | null;
  loginSequenceId?: string | null;
  legacyAlgorithms?: boolean;
}

/**
 * How long the search field's text has to stand before it is searched for,
 * in milliseconds. The list follows the text once the typing pauses, and
 * not at each character, which for a large tree would have the window go
 * through every folder and session it holds at each one.
 */
export const SEARCH_PAUSE_MS = 250;

// The search is made in the window, over the folders and sessions the store
// holds (`src/search.ts`), and asks the backend for nothing. A search that
// a later one replaces is called off at its next pause, so one runs at a
// time, for the latest text.

/** Runs out when the field's text has stood for `SEARCH_PAUSE_MS`. */
let searchPause: ReturnType<typeof setTimeout> | undefined;
/** The number of the latest search; one with another number is called off. */
let latestSearch = 0;

function endSearchPause(): void {
  clearTimeout(searchPause);
  searchPause = undefined;
}

/** Calls off the search under way, if there is one. */
function callOffSearch(): void {
  latestSearch += 1;
}

/**
 * Searches for the field's text in what the store holds now, in place of a
 * search that is under way, which is called off. What it finds is put into
 * the store if the field still has the text it was made for. Never rejects.
 */
function runSearch(): void {
  endSearchPause();
  callOffSearch();
  const number = latestSearch;
  const { searchQuery: query, folders, sessions } = useSessionStore.getState();
  if (!query.trim()) return;
  void searchTree(query, folders, sessions, () => latestSearch === number).then((results) => {
    if (
      results !== null &&
      latestSearch === number &&
      useSessionStore.getState().searchQuery === query
    ) {
      useSessionStore.setState({ searchResults: results });
    }
  });
}

/**
 * Has the backend sort, and reads the tree again, also where the sort
 * failed: the user's own items can be in their new order although where
 * other users' are shown among them could not be kept. The failure told is
 * the sort's, and the refresh's only where the sort went through.
 */
async function sortAndReload(command: string, args: Record<string, unknown>): Promise<void> {
  const reload = (): Promise<void> => useSessionStore.getState().loadAll();
  try {
    await invoke(command, args);
  } catch (failure) {
    await reload().catch(() => undefined);
    throw failure;
  }
  await reload();
}

/** Reads the tree again after a delete, whose failure this one's is not. */
async function loadAfterDelete(): Promise<void> {
  try {
    await useSessionStore.getState().loadAll();
  } catch (failure) {
    throw new TreeRefreshError(failure);
  }
}

export const useSessionStore = create<SessionState>((set, get) => ({
  folders: [],
  sessions: [],
  expandedFolderIds: new Set<string>(
    (() => {
      try {
        const parsed: unknown = JSON.parse(
          localStorage.getItem("shellstation:expandedFolders") ?? "[]",
        );
        return Array.isArray(parsed)
          ? parsed.filter((x): x is string => typeof x === "string")
          : [];
      } catch {
        return [];
      }
    })(),
  ),
  selectedItemId: null,
  selectedItemType: null,
  selectedIn: null,
  searchQuery: "",
  searchResults: null,
  lastFingerprint: "",

  loadAll: async () => {
    const [folders, sessions] = await Promise.all([
      invoke<Folder[]>("folder_list"),
      invoke<Session[]>("session_list_all"),
    ]);
    const folderIds = new Set(folders.map((f) => f.id));
    const expanded = get().expandedFolderIds;
    let pruned = false;
    const next = new Set<string>();
    for (const id of expanded) {
      if (folderIds.has(id)) {
        next.add(id);
      } else {
        pruned = true;
      }
    }
    if (pruned) {
      localStorage.setItem("shellstation:expandedFolders", JSON.stringify([...next]));
    }
    set({ folders, sessions, expandedFolderIds: pruned ? next : expanded });
    // What a search found is from before the change: search once more, for
    // the text the field has, at once and in place of a search that a pause
    // was running for or that is under way. The refresh does not wait for
    // it: the folders and sessions are in place.
    if (get().searchQuery.trim()) {
      runSearch();
    }
  },

  checkForUpdates: async () => {
    const fp = await invoke<{ hash: string }>("session_data_fingerprint");
    const prev = get().lastFingerprint;
    if (fp.hash !== prev) {
      set({ lastFingerprint: fp.hash });
      try {
        await get().loadAll();
      } catch (err) {
        // The change is not shown yet, so the next check has to find it again.
        if (get().lastFingerprint === fp.hash) set({ lastFingerprint: prev });
        throw err;
      }
    }
  },

  // ── Folders ──────────────────────────────────────────────────────────

  createFolder: async (name, parentId) => {
    await invoke("folder_create", { name, parentId });
    await get().loadAll();
  },

  renameFolder: async (id, name) => {
    await invoke("folder_rename", { id, name });
    await get().loadAll();
  },

  moveFolder: async (id, newParentId) => {
    await invoke("folder_move", { id, newParentId });
    await get().loadAll();
  },

  deleteFolder: async (id) => {
    await invoke("folder_delete", { id });
    set((state) => {
      const next = new Set(state.expandedFolderIds);
      next.delete(id);
      localStorage.setItem("shellstation:expandedFolders", JSON.stringify([...next]));
      return { expandedFolderIds: next };
    });
    await loadAfterDelete();
  },

  // ── Sessions ─────────────────────────────────────────────────────────

  createSession: async (params, onNotKept) => {
    const created = await invoke<Session & HighlightKept>("session_create", {
      folderId: params.folderId,
      name: params.name,
      hostname: params.hostname,
      port: params.port,
      protocol: params.protocol ?? "ssh",
      username: params.username ?? null,
      tags: params.tags,
      icon: params.icon,
      jumpHostId: params.jumpHostId ?? null,
      highlightProfileId: params.highlightProfileId ?? null,
      credentialProfileId: params.credentialProfileId ?? null,
      loginSequenceId: params.loginSequenceId ?? null,
      legacyAlgorithms: params.legacyAlgorithms ?? false,
    });
    if (typeof created.highlight_error === "string") {
      onNotKept("highlight", created.highlight_error);
    }
    if (params.ownLogin) {
      try {
        await writeOwnLogin(created.id, params.ownLogin, { ...NO_LOGIN });
      } catch (err) {
        onNotKept("login", err);
      }
    }
    await get().loadAll();
  },

  updateSession: async (id, params, onHighlightNotKept) => {
    const updated = await invoke<HighlightKept>("session_update", {
      id,
      name: params.name ?? null,
      hostname: params.hostname ?? null,
      port: params.port ?? null,
      protocol: params.protocol ?? null,
      username: params.username ?? null,
      tags: params.tags ?? null,
      icon: params.icon ?? null,
      jumpHostId: params.jumpHostId !== undefined ? params.jumpHostId : null,
      highlightProfileId:
        params.highlightProfileId !== undefined ? params.highlightProfileId : null,
      credentialProfileId:
        params.credentialProfileId !== undefined ? params.credentialProfileId : null,
      loginSequenceId: params.loginSequenceId !== undefined ? params.loginSequenceId : null,
      legacyAlgorithms: params.legacyAlgorithms ?? null,
    });
    if (typeof updated.highlight_error === "string") {
      onHighlightNotKept(updated.highlight_error);
    }
    // Before the tree is read: a read that fails must not keep the session
    // from where the user put it.
    if (params.folderId !== undefined) {
      try {
        await invoke("session_move", { id, newFolderId: params.folderId });
      } catch (failure) {
        // The session is saved, so the tree is read all the same; a refresh
        // that fails as well leaves the first failure to be told.
        await get()
          .loadAll()
          .catch(() => undefined);
        throw failure;
      }
    }
    await get().loadAll();
  },

  moveSession: async (id, newFolderId) => {
    await invoke("session_move", { id, newFolderId });
    await get().loadAll();
  },

  deleteSession: async (id) => {
    await invoke("session_delete", { id });
    await loadAfterDelete();
  },

  setSessionHighlightProfile: async (id, profileId) => {
    await invoke("session_set_highlight_profile", {
      sessionId: id,
      highlightProfileId: profileId,
    });
    await get().loadAll();
  },

  searchSessions: (query) => {
    endSearchPause();
    // What a search under way would find is for a text the field no longer
    // has.
    callOffSearch();
    if (!query.trim()) {
      // The tree again, where an item has one row: the selection is at it.
      set({ searchQuery: query, searchResults: null, selectedIn: null });
      return;
    }
    set({ searchQuery: query });
    searchPause = setTimeout(() => {
      searchPause = undefined;
      runSearch();
    }, SEARCH_PAUSE_MS);
  },

  clearSearch: () => {
    endSearchPause();
    callOffSearch();
    set({ searchQuery: "", searchResults: null, selectedIn: null });
  },

  // ── Bulk operations ─────────────────────────────────────────────────

  folderApplyCredentialProfile: async (folderId, profileId) => {
    const { dbBackend } = useAppStore.getState();
    let count: number;
    if (dbBackend === "postgres") {
      count = await invoke<number>("bulk_set_session_credentials", {
        folderId,
        credentialProfileId: profileId ?? null,
      });
    } else {
      count = await invoke<number>("folder_apply_credential_profile", {
        folderId,
        profileId: profileId ?? null,
      });
    }
    await get().loadAll();
    return count;
  },

  folderApplyLoginSequence: async (folderId, sequenceId) => {
    const { dbBackend } = useAppStore.getState();
    let count: number;
    if (dbBackend === "postgres") {
      count = await invoke<number>("bulk_set_session_login_sequences", {
        folderId,
        loginSequenceId: sequenceId ?? null,
      });
    } else {
      count = await invoke<number>("folder_apply_login_sequence", {
        folderId,
        sequenceId: sequenceId ?? null,
      });
    }
    await get().loadAll();
    return count;
  },

  folderBulkEditSessions: async (folderId, edit, onHighlightNotKept) => {
    const edited = await invoke<HighlightKept & { sessions: number }>("folder_bulk_edit_sessions", {
      folderId,
      setJumpHost: edit.jumpHostId !== undefined,
      jumpHostId: edit.jumpHostId ?? null,
      setHighlightProfile: edit.highlightProfileId !== undefined,
      highlightProfileId: edit.highlightProfileId ?? null,
      setLoginSequence: edit.loginSequenceId !== undefined,
      loginSequenceId: edit.loginSequenceId ?? null,
      icon: edit.icon ?? null,
    });
    if (typeof edited.highlight_error === "string") {
      onHighlightNotKept(edited.highlight_error);
    }
    await get().loadAll();
    return edited.sessions;
  },

  // ── Reordering ──────────────────────────────────────────────────────

  applyDrop: async ({ item, parentId, moves, order }) => {
    // `dropAt` gives no such drop: a session is always in a folder.
    if (item.type === "session" && parentId === null) {
      throw new Error("A session cannot be at the top level.");
    }
    try {
      if (item.type === "folder") {
        if (moves) await invoke("folder_move", { id: item.id, newParentId: parentId });
        if (order) await invoke("folder_reorder", { parentId, orderedIds: order });
      } else {
        if (moves) await invoke("session_move", { id: item.id, newFolderId: parentId });
        if (order) await invoke("session_reorder", { folderId: parentId, orderedIds: order });
      }
    } catch (failure) {
      // The first step may be done. What the tree shows is what is there;
      // a refresh that fails as well leaves the first failure to be told.
      await get()
        .loadAll()
        .catch(() => undefined);
      throw failure;
    }
    try {
      await get().loadAll();
    } catch (failure) {
      throw new TreeRefreshError(failure);
    }
  },

  sortFolderAlphabetically: (parentId, recursive) =>
    sortAndReload("folder_sort_alphabetically", {
      parentId,
      recursive: recursive ?? false,
    }),

  sortSessionsAlphabetically: (folderId) =>
    sortAndReload("session_sort_alphabetically", { folderId }),

  sortSessionsByHostname: (folderId) => sortAndReload("session_sort_by_hostname", { folderId }),

  // ── UI ─────────────────────────────────────────────────────────────

  toggleFolder: (id) => {
    set((state) => {
      const next = new Set(state.expandedFolderIds);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      localStorage.setItem("shellstation:expandedFolders", JSON.stringify([...next]));
      return { expandedFolderIds: next };
    });
  },

  expandFolder: (id) => {
    set((state) => {
      if (state.expandedFolderIds.has(id)) return state;
      const next = new Set(state.expandedFolderIds);
      next.add(id);
      localStorage.setItem("shellstation:expandedFolders", JSON.stringify([...next]));
      return { expandedFolderIds: next };
    });
  },

  collapseFolder: (id) => {
    set((state) => {
      if (!state.expandedFolderIds.has(id)) return state;
      const next = new Set(state.expandedFolderIds);
      next.delete(id);
      localStorage.setItem("shellstation:expandedFolders", JSON.stringify([...next]));
      return { expandedFolderIds: next };
    });
  },

  selectItem: (id, type_, inResult = null) => {
    set({ selectedItemId: id, selectedItemType: type_, selectedIn: inResult });
  },

  clearSelection: () => {
    set({ selectedItemId: null, selectedItemType: null, selectedIn: null });
  },

  // ── Connect ────────────────────────────────────────────────────────

  connectSession: async (id) => {
    const session = get().sessions.find((s) => s.id === id);
    if (!session) return;

    // The connection settings are read by the backend itself.
    const connId = await invokeConnect("session_connect", { id, cols: 80, rows: 24 });

    const { type, meta } = sessionTabKind(session);
    useTerminalStore.getState().addTab(connId, session.name, type, meta, session.id);
  },

  connectSessions: async (ids, onFailure) => {
    // Each session once, at the place it first has.
    const queue = [...new Set(ids)];
    // The batch's tabs by the place of their session in `queue`.
    const opened: (string | undefined)[] = [];
    // The caller's own failure must not end a worker, and with it the batch,
    // while the other workers go on connecting.
    const report = (session: Session, err: unknown): void => {
      try {
        onFailure(session, err);
      } catch {
        // Nothing to tell it with.
      }
    };
    // The tab the batch itself showed last; `null` before it has shown one.
    let shownByBatch: string | null = null;
    let next = 0;
    const connectNext = async (): Promise<void> => {
      while (next < queue.length) {
        const at = next++;
        const session = get().sessions.find((s) => s.id === queue[at]);
        if (!session) continue;
        // Before the connect, so that nothing that could throw stands
        // between a session that is up and its tab.
        const { type, meta } = sessionTabKind(session);
        let connId: string;
        try {
          connId = await invokeConnect("session_connect", { id: session.id, cols: 80, rows: 24 });
        } catch (err) {
          report(session, err);
          continue;
        }
        const shownBefore = useTerminalStore.getState().activeTabId;
        try {
          useTerminalStore.getState().addTab(connId, session.name, type, meta, session.id);
        } catch (err) {
          // Without a tab nothing could close the session: it is closed here.
          invoke(type === "ssh" ? "ssh_disconnect" : "telnet_disconnect", { id: connId }).catch(
            () => undefined,
          );
          report(session, err);
          continue;
        }
        opened[at] = connId;
        try {
          placeBatchTab(opened, at);
        } catch {
          // The tab is there, where it was added, and its session is up.
        }
        try {
          shownByBatch = showBatchTab(opened, shownBefore, shownByBatch);
        } catch {
          // The tab just added is shown, as `addTab` left it.
        }
      }
    };
    const workers = Array.from({ length: Math.min(OPEN_ALL_AT_ONCE, queue.length) }, connectNext);
    await Promise.all(workers);
  },
}));

/**
 * Put a tab that a batch has just opened among the batch's others, in the
 * order of their sessions.
 */
function placeBatchTab(opened: readonly (string | undefined)[], at: number): void {
  const terminals = useTerminalStore.getState();
  const tabIds = terminals.tabs.map((tab) => tab.id);
  const to = batchTabIndex(tabIds, opened, at);
  const own = opened[at];
  if (to !== null && own !== undefined) terminals.reorderTabs(tabIds.indexOf(own), to);
}

/**
 * Which tab is shown once a batch has added one, which `addTab` shows. A
 * batch's tabs connect in no order, so the one shown would be whichever
 * connected last: the tab of the batch's first session that is open is
 * shown instead. But once the batch has shown a tab (`shownByBatch`), and
 * the user has gone to another since, any other, the batch's own included,
 * the tab the user went to (`shownBefore`, shown before this one was added)
 * stays shown: a batch can go on connecting for minutes, and must not take
 * the user away from where they are typing. A user who has gone back to the
 * tab the batch showed cannot be told from one who never left it, and is
 * taken to the batch's first tab as that one would be. Returns the tab the batch now
 * counts as the one it showed.
 */
function showBatchTab(
  opened: readonly (string | undefined)[],
  shownBefore: string | null,
  shownByBatch: string | null,
): string | null {
  const terminals = useTerminalStore.getState();
  const open = new Set(terminals.tabs.map((tab) => tab.id));
  const userWentElsewhere =
    shownByBatch !== null &&
    shownBefore !== null &&
    shownBefore !== shownByBatch &&
    open.has(shownBefore);
  if (userWentElsewhere) {
    terminals.setActiveTab(shownBefore);
    return shownByBatch;
  }
  const first = opened.find((id) => id !== undefined && open.has(id));
  if (first === undefined) return shownByBatch;
  terminals.setActiveTab(first);
  return first;
}

/**
 * The tab type and meta for a connection to a saved session. session_connect
 * picks the protocol from the saved session, so it, not an existing tab,
 * decides how the connection is written to and closed.
 */
export function sessionTabKind(session: Session): {
  type: "ssh" | "telnet";
  meta: TabMeta;
} {
  return session.protocol === "telnet"
    ? { type: "telnet", meta: { host: session.hostname, port: session.port } }
    : { type: "ssh", meta: { host: session.hostname, username: session.username } };
}
