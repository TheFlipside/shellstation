import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { invoke } from "@tauri-apps/api/core";
import {
  DndContext,
  PointerSensor,
  useSensor,
  useSensors,
  type DragStartEvent,
} from "@dnd-kit/core";
import {
  TreeRefreshError,
  isJumpHostCandidate,
  jumpHostForCopy,
  useSessionStore,
} from "../stores/sessionStore";
import type { Folder, Session } from "../stores/sessionStore";
import { useLatest } from "../hooks/useLatest";
import { useToastStore } from "../stores/toastStore";
import {
  SessionTree,
  TreeDragContext,
  NO_ROW,
  createTreeDragStore,
  indexTree,
  parseDndId,
  flattenVisibleItems,
  reachableFolderIds as reachableFolders,
  scrollRowIntoView,
  treeRowId,
  type TreeDrag,
} from "./SessionTree";
import {
  canDrag,
  dropAt,
  dropPointAt,
  dropTree,
  sameDrop,
  stepDrop,
  type DragItem,
  type Drop,
} from "../treeDrop";
import { ConfirmDialog } from "./ConfirmDialog";
import { ContextMenu, type ContextMenuItem } from "./ContextMenu";
import { dialogOpen, useOnDialogOpen } from "./DialogKeys";
import { cancelPointerDrag, usePointerHold, type PointerAt } from "../pointerHold";
import { FolderDialog } from "./FolderDialog";
import { MoveDialog } from "./MoveDialog";
import { SearchField } from "./SearchField";
import { SearchResults, parentRowIn, resultRows, type ResultRow } from "./SearchResults";
import { FolderCredentialDialog } from "./FolderCredentialDialog";
import { BulkEditDialog } from "./BulkEditDialog";
import { SessionDialog, type SessionFormData } from "./SessionDialog";
import { SessionLoginDialog } from "./SessionLoginDialog";
import { FolderLoginDialog } from "./FolderLoginDialog";
import { SessionHighlightDialog } from "./SessionHighlightDialog";
import { FolderIcon, SessionIconComponent } from "./SessionIcons";
import { SettingsDialog } from "./SettingsDialog";
import { CredentialManager } from "./CredentialManager";
import { LoginSequenceManager } from "./LoginSequenceManager";
import { FolderLoginSequenceDialog } from "./FolderLoginSequenceDialog";
import { OpenAllDialog } from "./OpenAllDialog";
import { sessionsUnderFolder } from "../openAll";
import { hostAsWritten, listedName, nameAndHostAsWritten } from "../displayText";
import { nameForNotice, textForNotice } from "../sessionLogNotice";
import { useAppStore } from "../stores/appStore";
import { useSettingsStore } from "../stores/settingsStore";
import { useHighlightStore } from "../stores/highlightStore";
import { useCredentialProfilesStore } from "../stores/credentialProfilesStore";
import { useLoginSequenceStore } from "../stores/loginSequenceStore";

// eslint-disable-next-line @typescript-eslint/no-empty-function
const noop = (): void => {};

/** How many of a batch's failures Open All Sessions tells each by itself. */
const OPEN_ALL_FAILURES_TOLD = 5;

/** How much of a backend's error a failure toast of Open All quotes, in characters. */
const MAX_ERROR_CHARS = 300;

/**
 * Show why the backend did not do what was asked: refused to save a folder
 * or session, which it does for a name or host it does not take and whose
 * dialog has closed by then, or could not sort or delete, or read the tree.
 */
const toastFailure = (err: unknown): void => {
  const msg = err instanceof Error ? err.message : String(err);
  useToastStore.getState().addToast(msg);
};

/** Convert a JSON tags array (e.g. '["prod","eu"]') to a display string ("prod, eu"). */
function tagsToDisplay(json: string): string {
  try {
    const arr: unknown = JSON.parse(json);
    if (Array.isArray(arr)) return (arr as string[]).join(", ");
  } catch {
    /* not valid JSON — return as-is */
  }
  return json;
}

/**
 * Whether the tree lists a session under its Shared heading: another user's
 * shared session whose folder the user cannot see, as in PostgreSQL mode
 * where a session is shared out of a personal folder. A search finds it as
 * it finds a session of a folder the tree shows.
 */
function listedUnderShared(session: Session, folderIds: ReadonlySet<string>): boolean {
  return session.visibility === "shared" && !folderIds.has(session.folder_id);
}

interface ContextState {
  x: number;
  y: number;
  id: string;
  type: "folder" | "session";
  /** Where in the search results the row is that the menu is for (`selectedIn`). */
  of: string | null;
}

interface MoveTarget {
  id: string;
  type: "folder" | "session";
}

/**
 * How long a dragged item has to be held over a closed folder before the
 * folder opens, in milliseconds, so that a folder inside it can be reached
 * in the same drag.
 */
export const DRAG_OPEN_MS = 700;

/**
 * Where the dragged item's preview is, from the pointer, in pixels: to the
 * right of it and below, so that it covers neither the row the pointer is on
 * nor the line that says where a drop goes.
 */
const DRAG_PREVIEW_OFFSET = { x: 12, y: 16 };

export function SessionSidebar(): React.JSX.Element {
  const { t } = useTranslation();
  const store = useSessionStore();
  const {
    folders,
    sessions,
    searchQuery,
    searchResults,
    loadAll,
    checkForUpdates,
    createFolder,
    renameFolder,
    deleteFolder,
    createSession,
    updateSession,
    moveSession,
    moveFolder,
    deleteSession,
    searchSessions,
    clearSearch,
    connectSession,
    selectedItemId,
    selectedItemType,
    selectedIn,
    selectItem,
    expandedFolderIds,
    expandFolder,
    collapseFolder,
    toggleFolder,
    clearSelection,
  } = store;
  const { dbBackend, pgUser } = useAppStore();

  const [ctx, setCtx] = useState<ContextState | null>(null);
  const [folderDialog, setFolderDialog] = useState<{
    mode: "create" | "rename";
    parentId: string | null;
    folderId?: string;
    initialName?: string;
  } | null>(null);
  const [sessionDialog, setSessionDialog] = useState<{
    mode: "create" | "edit";
    folderId: string;
    sessionId?: string;
    initial?: Partial<SessionFormData>;
  } | null>(null);
  const [moveTarget, setMoveTarget] = useState<MoveTarget | null>(null);
  const [confirmDialog, setConfirmDialog] = useState<{
    message: string;
    onConfirm: () => void;
  } | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  const [showCredentialManager, setShowCredentialManager] = useState(false);
  const [showLoginSequenceManager, setShowLoginSequenceManager] = useState(false);
  const [credentialFolder, setCredentialFolder] = useState<{
    id: string;
    name: string;
  } | null>(null);
  const [loginSequenceFolder, setLoginSequenceFolder] = useState<{
    id: string;
    name: string;
  } | null>(null);
  // Another user's shared session whose login the user is assigning.
  const [loginSession, setLoginSession] = useState<Session | null>(null);
  // Another user's shared folder whose sessions the user assigns a login of
  // their own to.
  const [loginFolder, setLoginFolder] = useState<Folder | null>(null);
  // Another user's shared session whose highlight profile the user is choosing.
  const [highlightSession, setHighlightSession] = useState<Session | null>(null);
  const [bulkEditFolder, setBulkEditFolder] = useState<{
    id: string;
    name: string;
  } | null>(null);
  // A folder whose sessions Open All would open more of than the warning
  // starts above, while the user is asked.
  const [openAllFolder, setOpenAllFolder] = useState<{
    name: string;
    sessionIds: string[];
  } | null>(null);
  // The item being dragged, and what dropping it where the pointer is would
  // do, which is what the tree marks. The ref has the drop that the state
  // was last set to, to tell whether a new one differs.
  const [activeItem, setActiveItem] = useState<DragItem | null>(null);
  const [drop, setDrop] = useState<Drop | null>(null);
  const dropRef = useRef<Drop | null>(null);
  // Where the pointer was last, in the window, or where it was let go.
  const pointer = useRef<PointerAt | null>(null);
  const previewRef = useRef<HTMLDivElement | null>(null);

  // Whether a drop is being carried out. Nothing is picked up until the tree
  // that comes of it is there: a drop would be judged by the tree before it.
  const [placing, setPlacing] = useState(false);
  // The same, at once: two keys pressed before the state shows would both
  // pass a check of the state.
  const placingRef = useRef(false);
  const treeRef = useRef<HTMLDivElement>(null);

  // Scroll target. Set by handlers that mutate the tree (delete, create,
  // search-clear) when the target element doesn't exist in the DOM yet. The
  // effect below scrolls to it after the *next* render — by then the store
  // has flushed and the new tree is committed, so scrollIntoView resolves
  // correctly. Each request is a new object, so it is scrolled to once.
  // Replaces a less reliable `requestAnimationFrame` pattern that could
  // fire before React's render finished.
  // A row: in the search results an item can be listed twice (`selectedIn`).
  const [pendingScroll, setPendingScroll] = useState<ResultRow | null>(null);
  const setPendingScrollId = useCallback(
    (type: ResultRow["type"], id: string, of: string | null = null): void => {
      setPendingScroll({ type, id, of });
    },
    [],
  );
  // Initial capture is intentional. Refs survive StrictMode's mount/remount,
  // so the double-effect run is idempotent: the second run sees the same
  // `searchResults` and short-circuits the `wasFiltered && !isFiltered`
  // condition. Do NOT reset to null here.
  const prevSearchResultsRef = useRef(searchResults);
  // The folders a search found that the user has closed in its results. A
  // folder that was found lists what is in it until then, however it is in
  // the tree, and the tree's own open folders are not changed by it.
  const [closedResultFolders, setClosedResultFolders] = useState<ReadonlySet<string>>(
    () => new Set<string>(),
  );
  const toggleResultFolder = useCallback((id: string): void => {
    setClosedResultFolders((closed) => {
      const next = new Set(closed);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  }, []);
  // The next search starts with every folder it finds open again. Set during
  // the render, as React has state that follows a prop, so that no render
  // shows the next search with folders closed. (The selection goes back to
  // the item's row of its own in the store, where the search is cleared.)
  if (searchResults === null && closedResultFolders.size > 0) {
    setClosedResultFolders(new Set<string>());
  }

  // An item is picked up with the pointer alone. The library's keyboard
  // sensor picks one up on Enter and Space, which are the tree's own keys:
  // Enter on a row that had been clicked connected or opened it and picked
  // it up as well, to be dropped by whatever Enter or Space came next.
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }));

  const { autoRefreshInterval, uiScale } = useSettingsStore();
  const zoom = uiScale / 100;

  // The preview is outside the sidebar, which is scaled with CSS `zoom`, and
  // is placed by the pointer's own coordinates, so no scale comes between
  // the two. It is scaled to the sidebar's size by a transform of its own.
  const placePreview = useCallback((): void => {
    const preview = previewRef.current;
    const at = pointer.current;
    if (!preview || !at) return;
    const x = String(at.x + DRAG_PREVIEW_OFFSET.x);
    const y = String(at.y + DRAG_PREVIEW_OFFSET.y);
    preview.style.transform = `translate(${x}px, ${y}px) scale(${String(zoom)})`;
  }, [zoom]);
  const setPreview = useCallback(
    (preview: HTMLDivElement | null): void => {
      previewRef.current = preview;
      placePreview();
    },
    [placePreview],
  );

  const loadHighlightProfiles = useHighlightStore((s) => s.loadProfiles);
  const loadCredentialProfiles = useCredentialProfilesStore((s) => s.loadAll);
  const loadLoginSequences = useLoginSequenceStore((s) => s.loadAll);

  useEffect(() => {
    // Told, as a tree that could not be read looks like one with nothing in it.
    loadAll().catch(toastFailure);
    loadHighlightProfiles().catch(noop);
    loadCredentialProfiles().catch(noop);
    loadLoginSequences().catch(noop);
  }, [loadAll, loadHighlightProfiles, loadCredentialProfiles, loadLoginSequences]);

  // Auto-refresh polling when interval is set (for multi-user PostgreSQL setups).
  // Polls a lightweight fingerprint; only fetches full data when it changes.
  useEffect(() => {
    if (autoRefreshInterval <= 0) return;
    const id = window.setInterval(() => {
      checkForUpdates().catch(noop);
    }, autoRefreshInterval * 1000);
    return () => {
      window.clearInterval(id);
    };
  }, [autoRefreshInterval, checkForUpdates]);

  /** Clone the given session by opening the SessionDialog in create mode with prefilled data. */
  const isPgMode = dbBackend === "postgres";
  const cloneSession = useCallback(
    (session: Session) => {
      setSessionDialog({
        mode: "create",
        folderId: session.folder_id,
        initial: {
          folderId: session.folder_id,
          name: session.name + "_copy",
          hostname: session.hostname,
          port: session.port,
          protocol: session.protocol,
          username: session.username,
          tags: tagsToDisplay(session.tags),
          icon: session.icon,
          jumpHostId: jumpHostForCopy(session, sessions, isPgMode, pgUser),
          highlightProfileId: session.highlight_profile_id,
          credentialProfileId: session.credential_profile_id,
          loginSequenceId: session.login_sequence_id,
          legacyAlgorithms: session.legacy_algorithms,
        },
      });
    },
    [sessions, isPgMode, pgUser],
  );

  const handleSessionDoubleClick = useCallback(
    (id: string) => {
      connectSession(id).catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        useToastStore.getState().addToast(t("terminal.connectionFailed", { message: msg }));
      });
    },
    [connectSession, t],
  );

  // Open All Sessions: the first failures are told each by itself, naming
  // its session, since a batch can fail for some sessions and not for
  // others; the rest in one toast at the end, so that a folder of many
  // sessions that fail, as another user's shared one can be, does not push
  // the user's other toasts out. The backend's error can quote a host or
  // user name another user wrote, so it is quoted as the name is.
  const openSessions = useCallback(
    (sessionIds: readonly string[]): void => {
      const toasts = useToastStore.getState();
      let failed = 0;
      useSessionStore
        .getState()
        .connectSessions(sessionIds, (session, err) => {
          failed += 1;
          if (failed > OPEN_ALL_FAILURES_TOLD) return;
          const msg = err instanceof Error ? err.message : String(err);
          toasts.addToast(
            t("terminal.connectionFailedFor", {
              name: nameForNotice(session.name),
              message: textForNotice(msg, MAX_ERROR_CHARS),
            }),
          );
        })
        .then(() => {
          const untold = failed - OPEN_ALL_FAILURES_TOLD;
          if (untold > 0) {
            toasts.addToast(t("terminal.connectionFailedMore", { count: String(untold) }));
          }
        })
        .catch(noop);
    },
    [t],
  );

  // Opens them at once up to the number the warning starts above, and asks
  // first beyond it, unless the user has switched the warning off.
  const handleOpenAll = useCallback(
    (folder: Folder): void => {
      const sessionIds = sessionsUnderFolder(folders, sessions, folder.id).map((s) => s.id);
      if (sessionIds.length === 0) return;
      const { confirmOpenAll, openAllThreshold } = useSettingsStore.getState();
      if (confirmOpenAll && sessionIds.length > openAllThreshold) {
        setOpenAllFolder({ name: folder.name, sessionIds });
        return;
      }
      openSessions(sessionIds);
    },
    [folders, sessions, openSessions],
  );

  // Consume a pending scroll request after the tree has rendered. Used by
  // delete/create handlers and the search-clear restore: when those flows
  // set `pendingScrollId`, this effect fires on the resulting render and
  // scrolls the target into view once the DOM matches.
  // Dep array deliberately omits `folders`/`sessions`/`searchResults` —
  // setPendingScrollId is always called in the same microtask as the store
  // mutation it pairs with, so the underlying data is already committed by
  // the time this effect runs. Adding those deps would cause spurious
  // re-fires (cheap no-ops, but noise).
  // Each request is an object of its own, so the effect runs once for each,
  // also for the same row twice, without the state being put back.
  useEffect(() => {
    if (!pendingScroll) return;
    scrollRowIntoView(pendingScroll.type, pendingScroll.id, pendingScroll.of);
  }, [pendingScroll]);

  // When the search input is cleared, the tree (which had been replaced by
  // the flat search-results list) remounts at scroll-top zero. Restore the
  // previously-selected item to its visible position so the user doesn't
  // lose their place.
  useEffect(() => {
    const wasFiltered = prevSearchResultsRef.current !== null;
    const isFiltered = searchResults !== null;
    prevSearchResultsRef.current = searchResults;
    if (wasFiltered && !isFiltered && selectedItemId && selectedItemType) {
      setPendingScrollId(selectedItemType, selectedItemId);
    }
  }, [searchResults, selectedItemId, selectedItemType, setPendingScrollId]);

  // Everything by the folder it is in, for the tree and for what a folder
  // lists that a search found.
  const treeIndex = useMemo(() => indexTree(folders, sessions), [folders, sessions]);

  // The tree as a drop is judged by, with the pointer or with the keys.
  const dropData = useMemo(
    () => dropTree(folders, sessions, treeIndex, expandedFolderIds, isPgMode, pgUser),
    [folders, sessions, treeIndex, expandedFolderIds, isPgMode, pgUser],
  );
  const searching = searchResults !== null;
  const selectedSession = selectedItemType === "session" ? selectedItemId : null;

  // Carries out a drop, from the pointer or from the keys, and shows what
  // was moved where it is now.
  const placeDrop = useCallback(
    (dropped: Drop): void => {
      if (placingRef.current) return;
      placingRef.current = true;
      setPlacing(true);
      // Within the chain, so that whatever comes of it ends in the `finally`.
      Promise.resolve()
        .then(() => useSessionStore.getState().applyDrop(dropped))
        .then(() => {
          if (dropped.parentId !== null) expandFolder(dropped.parentId);
          selectItem(dropped.item.id, dropped.item.type);
          setPendingScrollId(dropped.item.type, dropped.item.id);
        })
        .catch((err: unknown) => {
          // The drop was carried out, and only the tree that shows it is
          // missing: that is not told as the drop's failure.
          if (err instanceof TreeRefreshError) {
            useToastStore.getState().addToast(t("sidebar.movedNotShown"));
            return;
          }
          const msg = err instanceof Error ? err.message : String(err);
          useToastStore.getState().addToast(msg);
        })
        .finally(() => {
          placingRef.current = false;
          setPlacing(false);
        });
    },
    [expandFolder, selectItem, setPendingScrollId, t],
  );

  // Compute which folders are reachable from root (parent chain resolves to null).
  // Folders whose parent is missing from the visible set are orphaned and should not
  // appear in folder pickers or contain searchable sessions.
  const folderIds = useMemo(() => new Set(folders.map((f) => f.id)), [folders]);
  const reachableFolderIds = useMemo(() => reachableFolders(folders), [folders]);

  // Filter search results to the sessions the tree shows: those in a folder
  // it shows, and those it lists under Shared. Left out are sessions in a
  // folder that is there but unreachable (orphaned by a broken parent chain
  // after DB manipulation or multi-user RLS), which the tree does not show.
  const displaySessions = useMemo(() => {
    if (!searchResults) return sessions;
    return searchResults.sessions.filter(
      (s) => reachableFolderIds.has(s.folder_id) || listedUnderShared(s, folderIds),
    );
  }, [searchResults, sessions, reachableFolderIds, folderIds]);

  // The folders a search found, held to the same rule: one that the tree
  // does not show is not listed.
  const foundFolders = useMemo(
    () => (searchResults ? searchResults.folders.filter((f) => reachableFolderIds.has(f.id)) : []),
    [searchResults, reachableFolderIds],
  );

  const foundFolderIds = useMemo(() => new Set(foundFolders.map((f) => f.id)), [foundFolders]);

  // Selects an item at one of its rows and brings that row into view.
  const showRow = useCallback(
    (row: ResultRow): void => {
      selectItem(row.id, row.type, row.of);
      scrollRowIntoView(row.type, row.id, row.of);
    },
    [selectItem],
  );

  // One place up or down among its siblings, the way without a pointer.
  // Not in what a search lists, whose order is not the tree's, and not
  // while an item is held, whose drop is judged by the tree as it is.
  const stepItem = useCallback(
    (item: DragItem, step: "up" | "down"): Drop | null =>
      searching || placing || activeItem !== null ? null : stepDrop(item, step, dropData),
    [searching, placing, activeItem, dropData],
  );

  // In the search results the keys go by the rows listed there, and act on
  // the selected item only at the row it was selected at. The order of the
  // tree, and what is selected but not listed, are not what the user sees.
  const listedRows = useCallback(
    (): ResultRow[] =>
      resultRows(foundFolders, displaySessions, treeIndex, closedResultFolders, expandedFolderIds),
    [foundFolders, displaySessions, treeIndex, closedResultFolders, expandedFolderIds],
  );

  // The rows the keys go by: those of the search results, or the tree's.
  // Read as of the moment a delete is confirmed, since the tree can be read
  // again while the user is asked.
  const shownRows = useLatest((): ResultRow[] =>
    searching
      ? listedRows()
      : flattenVisibleItems(treeIndex, expandedFolderIds).map((row) => ({ ...row, of: null })),
  );

  // Asks whether to delete an item, listed at `of`, and deletes it. The
  // nearest row above it that is still there is selected afterwards, so that
  // the list stays where the user was. The row right above can be gone as
  // well: in the search results an item can be listed twice, and what is in a
  // folder can be listed above it. Nothing is selected where no row is left
  // above, nor for a session under Shared, which the keys do not go to.
  const askToDelete = useCallback(
    (type: "folder" | "session", id: string, of: string | null): void => {
      const childCount = sessions.filter((s) => s.folder_id === id).length;
      const message =
        type === "session"
          ? t("session.deleteConfirm", {
              name: listedName(sessions.find((s) => s.id === id)?.name ?? ""),
            })
          : childCount > 0
            ? t("folder.deleteWithSessions", { count: String(childCount) })
            : t("folder.deleteEmpty");
      // The dialog gives the focus back to what had it, which can be the row
      // that is deleted: the tree itself has it instead, so that the keys go
      // on from the row that is selected then. It is taken from the tree's
      // row or its context menu, where a delete is asked for, and from
      // nothing else, such as a terminal.
      treeRef.current?.focus({ preventScroll: true });
      // The dialog is there until the delete is done: a second click on its
      // button does not send it again.
      let sent = false;
      setConfirmDialog({
        message,
        onConfirm: () => {
          if (sent) return;
          sent = true;
          const rows = shownRows.current();
          const at = rows.findIndex((r) => r.id === id && r.type === type && r.of === of);
          (type === "folder" ? deleteFolder(id) : deleteSession(id))
            .then(() => {
              const now = useSessionStore.getState();
              const left = {
                folder: new Set(now.folders.map((f) => f.id)),
                session: new Set(now.sessions.map((s) => s.id)),
              };
              let above = at - 1;
              while (above >= 0 && !left[rows[above].type].has(rows[above].id)) above -= 1;
              if (above >= 0) {
                const row = rows[above];
                selectItem(row.id, row.type, row.of);
                setPendingScrollId(row.type, row.id, row.of);
              } else {
                clearSelection();
              }
            })
            .catch((err: unknown) => {
              // Deleted, and only the tree without the item is missing: that
              // is not told as the delete's failure.
              if (err instanceof TreeRefreshError) {
                useToastStore.getState().addToast(t("sidebar.deletedNotShown"));
              } else {
                toastFailure(err);
              }
            })
            .finally(() => {
              setConfirmDialog(null);
            });
        },
      });
    },
    [
      sessions,
      shownRows,
      deleteFolder,
      deleteSession,
      selectItem,
      setPendingScrollId,
      clearSelection,
      t,
    ],
  );

  // The arrow keys in the search results. Up and Down go to the row before
  // or after; Right and Left open and close a folder where the results show
  // it so, a folder that was found by the results' own state, and Left goes
  // from an item in a folder's content to that folder's row.
  const arrowInResults = useCallback(
    (key: string, rows: readonly ResultRow[], at: number): void => {
      if (rows.length === 0) return;
      if (key === "ArrowDown") {
        showRow(rows[at < rows.length - 1 ? at + 1 : 0]);
        return;
      }
      if (key === "ArrowUp") {
        showRow(rows[at > 0 ? at - 1 : rows.length - 1]);
        return;
      }
      if (at < 0) return;
      const row = rows[at];
      // A folder that is listed by its name in another one's content, and
      // that lists nothing there.
      const apart = row.type === "folder" && row.of !== null && foundFolderIds.has(row.id);
      if (row.type === "folder" && !apart) {
        const open =
          row.of === null ? !closedResultFolders.has(row.id) : expandedFolderIds.has(row.id);
        if (key === "ArrowRight" && !open) {
          if (row.of === null) toggleResultFolder(row.id);
          else expandFolder(row.id);
          return;
        }
        if (key === "ArrowLeft" && open) {
          if (row.of === null) toggleResultFolder(row.id);
          else collapseFolder(row.id);
          return;
        }
      }
      // A row of its own has no folder's row above it in the results.
      if (key !== "ArrowLeft" || row.of === null) return;
      const parentId =
        row.type === "folder"
          ? folders.find((f) => f.id === row.id)?.parent_id
          : sessions.find((s) => s.id === row.id)?.folder_id;
      if (parentId === undefined || parentId === null) return;
      showRow({ id: parentId, type: "folder", of: parentRowIn(row.of, parentId) });
    },
    [
      folders,
      sessions,
      foundFolderIds,
      closedResultFolders,
      expandedFolderIds,
      toggleResultFolder,
      expandFolder,
      collapseFolder,
      showRow,
    ],
  );

  // Arrow-key and Enter navigation within the session tree.
  const handleTreeKeyDown = useCallback(
    (e: React.KeyboardEvent): void => {
      // Skip all tree key handling when a modal dialog is open — the dialog
      // captures Enter/Escape via its own hooks but cannot prevent the tree's
      // React onKeyDown from firing first.
      if (
        confirmDialog ||
        folderDialog ||
        sessionDialog ||
        loginSession ||
        loginFolder ||
        highlightSession ||
        dialogOpen()
      )
        return;

      const key = e.key;
      const arrow = ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(key);
      if (key !== "Enter" && key !== "F2" && key !== "Delete" && !arrow) return;
      // A click leaves the focus on the row clicked. The tree has it from
      // the first key on, since it says which row is selected, and the row
      // that was clicked soon is not.
      treeRef.current?.focus({ preventScroll: true });

      // What the search results list, and where the selection is among it.
      // By its type as well: a folder and a session are rows of two tables,
      // and in PostgreSQL mode another user can give a folder the ID of one
      // of the user's sessions.
      const rows = searching ? listedRows() : null;
      const at =
        rows === null
          ? -1
          : rows.findIndex(
              (r) => r.id === selectedItemId && r.type === selectedItemType && r.of === selectedIn,
            );
      // Whether the selected item is shown selected, which in the results it
      // is only where it is listed.
      const shown = selectedItemId !== null && (rows === null || at >= 0);

      // Enter: toggle folder or connect session. A folder that a search
      // found is opened and closed in the results, not in the tree, and one
      // listed by its name in another's content goes to its row of its own.
      if (key === "Enter") {
        if (!shown || !selectedItemId) return;
        if (selectedItemType === "session") {
          handleSessionDoubleClick(selectedItemId);
        } else if (selectedItemType === "folder") {
          if (rows === null) toggleFolder(selectedItemId);
          else if (selectedIn === null) toggleResultFolder(selectedItemId);
          else if (foundFolderIds.has(selectedItemId)) {
            showRow({ id: selectedItemId, type: "folder", of: null });
          } else toggleFolder(selectedItemId);
        }
        return;
      }

      // F2: rename folder or edit session (owned items only in PG mode).
      // For another user's shared session it opens the user's own login.
      if (key === "F2" && selectedItemId) {
        e.preventDefault();
        if (!shown) return;
        if (selectedItemType === "folder") {
          const folder = folders.find((f) => f.id === selectedItemId);
          if (isPgMode && folder?.owner !== pgUser) return;
          setFolderDialog({
            mode: "rename",
            parentId: null,
            folderId: selectedItemId,
            initialName: folder?.name,
          });
        } else if (selectedItemType === "session") {
          const session = sessions.find((s) => s.id === selectedItemId);
          if (!session) return;
          if (isPgMode && session.owner !== pgUser) {
            // While the role is not known, no session is taken for another
            // user's either.
            if (pgUser !== null) setLoginSession(session);
            return;
          }
          setSessionDialog({
            mode: "edit",
            folderId: session.folder_id,
            sessionId: session.id,
            initial: {
              folderId: session.folder_id,
              name: session.name,
              hostname: session.hostname,
              port: session.port,
              protocol: session.protocol,
              username: session.username,
              tags: tagsToDisplay(session.tags),
              icon: session.icon,
              jumpHostId: session.jump_host_id,
              highlightProfileId: session.highlight_profile_id,
              credentialProfileId: session.credential_profile_id,
              loginSequenceId: session.login_sequence_id,
              legacyAlgorithms: session.legacy_algorithms,
            },
          });
        }
        return;
      }

      // Delete: trigger delete confirmation for selected item (owned items only in PG mode)
      if (key === "Delete" && selectedItemId) {
        e.preventDefault();
        if (!shown) return;
        const item =
          selectedItemType === "folder"
            ? folders.find((f) => f.id === selectedItemId)
            : sessions.find((s) => s.id === selectedItemId);
        if (!selectedItemType || (isPgMode && item?.owner !== pgUser)) return;
        askToDelete(selectedItemType, selectedItemId, rows === null ? null : selectedIn);
        return;
      }

      if (!arrow) return;
      e.preventDefault();

      // Alt+Up and Alt+Down put the selected item one place up or down.
      const onlyAlt = e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey;
      if (onlyAlt && (key === "ArrowUp" || key === "ArrowDown")) {
        if (!selectedItemId || !selectedItemType) return;
        const step = stepItem(
          { type: selectedItemType, id: selectedItemId },
          key === "ArrowUp" ? "up" : "down",
        );
        if (step) placeDrop(step);
        return;
      }

      if (rows !== null) {
        arrowInResults(key, rows, at);
        return;
      }

      const visible = flattenVisibleItems(treeIndex, expandedFolderIds);
      if (visible.length === 0) return;

      const currentIdx = selectedItemId
        ? visible.findIndex((item) => item.id === selectedItemId && item.type === selectedItemType)
        : -1;

      if (key === "ArrowDown") {
        const next = currentIdx < visible.length - 1 ? currentIdx + 1 : 0;
        showRow({ ...visible[next], of: null });
      } else if (key === "ArrowUp") {
        const next = currentIdx > 0 ? currentIdx - 1 : visible.length - 1;
        showRow({ ...visible[next], of: null });
      } else if (key === "ArrowRight") {
        if (selectedItemType === "folder" && selectedItemId) {
          expandFolder(selectedItemId);
        }
      } else if (key === "ArrowLeft") {
        if (selectedItemType === "folder" && selectedItemId) {
          if (expandedFolderIds.has(selectedItemId)) {
            collapseFolder(selectedItemId);
          } else {
            // Navigate to parent folder
            const folder = folders.find((f) => f.id === selectedItemId);
            if (folder?.parent_id) {
              showRow({ id: folder.parent_id, type: "folder", of: null });
            }
          }
        } else if (selectedItemType === "session" && selectedItemId) {
          // Navigate to the session's parent folder
          const session = sessions.find((s) => s.id === selectedItemId);
          if (session) {
            showRow({ id: session.folder_id, type: "folder", of: null });
          }
        }
      }
    },
    [
      folders,
      sessions,
      treeIndex,
      expandedFolderIds,
      selectedItemId,
      selectedItemType,
      selectedIn,
      expandFolder,
      collapseFolder,
      toggleFolder,
      searching,
      listedRows,
      arrowInResults,
      foundFolderIds,
      showRow,
      toggleResultFolder,
      handleSessionDoubleClick,
      confirmDialog,
      folderDialog,
      sessionDialog,
      loginSession,
      loginFolder,
      highlightSession,
      askToDelete,
      isPgMode,
      pgUser,
      stepItem,
      placeDrop,
    ],
  );

  // Ctrl+D clones the currently selected session.
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent): void => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "d") {
        // Typed into a dialog, it is not for the tree behind it.
        if (dialogOpen()) return;
        if (selectedItemType !== "session" || !selectedItemId) return;
        // In the search results, only a session listed where it is selected.
        if (
          searching &&
          !listedRows().some(
            (r) => r.id === selectedItemId && r.type === "session" && r.of === selectedIn,
          )
        ) {
          return;
        }
        const session = sessions.find((s) => s.id === selectedItemId);
        if (!session) return;
        if (isPgMode && session.owner !== pgUser) return;
        e.preventDefault();
        cloneSession(session);
      }
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [
    selectedItemId,
    selectedItemType,
    selectedIn,
    searching,
    listedRows,
    sessions,
    cloneSession,
    isPgMode,
    pgUser,
  ]);

  const handleContextMenu = useCallback(
    (e: React.MouseEvent, id: string, type: "folder" | "session") => {
      // Each row selects itself at its place before it asks for its menu.
      const { selectedItemId: at, selectedIn: of } = useSessionStore.getState();
      setCtx({ x: e.clientX, y: e.clientY, id, type, of: at === id ? of : null });
    },
    [],
  );

  const handleSortRootAlphabetically = useCallback((): void => {
    store.sortFolderAlphabetically(null).catch(toastFailure);
  }, [store]);

  const getActiveItemData = useCallback((): { folder?: Folder; session?: Session } => {
    if (!activeItem) return {};
    if (activeItem.type === "folder") {
      return { folder: folders.find((f) => f.id === activeItem.id) };
    }
    return { session: sessions.find((s) => s.id === activeItem.id) };
  }, [activeItem, folders, sessions]);

  // Move Up and Move Down, for an item the user may move: greyed out where
  // it cannot go that way.
  const stepItems = useCallback(
    (item: DragItem): ContextMenuItem[] =>
      (["up", "down"] as const).map((step) => {
        const drop = stepItem(item, step);
        return {
          label: t(step === "up" ? "contextMenu.moveUp" : "contextMenu.moveDown"),
          disabled: drop === null,
          onClick: () => {
            if (drop) placeDrop(drop);
          },
        };
      }),
    [stepItem, placeDrop, t],
  );

  const getContextItems = useCallback((): ContextMenuItem[] => {
    if (!ctx) return [];

    const isPg = dbBackend === "postgres";

    if (ctx.type === "folder") {
      const folder = folders.find((f) => f.id === ctx.id);
      const isOwner = isPg && folder?.owner === pgUser;
      // When isOwner is true, folder is guaranteed to be defined (owner equality
      // requires a non-undefined left side). Cast once for the visibility toggle.
      const ownerFolder = isOwner ? folder : null;
      // Whoever's the folder is: a session is connected to by the user's
      // own login, which the backend checks for each.
      const hasSessions = folder
        ? sessionsUnderFolder(folders, sessions, folder.id).length > 0
        : false;
      return [
        {
          label: t("contextMenu.openAll"),
          disabled: !hasSessions,
          onClick: () => {
            if (folder) handleOpenAll(folder);
          },
        },
        ...(!isPg || isOwner
          ? [
              {
                label: t("contextMenu.newSession"),
                onClick: () => {
                  setSessionDialog({ mode: "create", folderId: ctx.id });
                },
              },
              {
                label: t("contextMenu.newSubfolder"),
                onClick: () => {
                  setFolderDialog({ mode: "create", parentId: ctx.id });
                },
              },
            ]
          : []),
        ...(!isPg || isOwner
          ? [
              {
                label: t("contextMenu.rename"),
                onClick: () => {
                  setFolderDialog({
                    mode: "rename",
                    parentId: null,
                    folderId: ctx.id,
                    initialName: folder?.name,
                  });
                },
              },
              {
                label: t("contextMenu.sortAlphabetically"),
                onClick: () => {
                  store.sortFolderAlphabetically(ctx.id, true).catch(toastFailure);
                },
              },
              {
                label: t("contextMenu.sortByHostname"),
                onClick: () => {
                  store.sortSessionsByHostname(ctx.id).catch(toastFailure);
                },
              },
              {
                label: t("contextMenu.applyCredentialProfile"),
                onClick: () => {
                  setCredentialFolder({ id: ctx.id, name: folder?.name ?? "" });
                },
              },
              {
                label: t("contextMenu.applyLoginSequence"),
                onClick: () => {
                  setLoginSequenceFolder({ id: ctx.id, name: folder?.name ?? "" });
                },
              },
              {
                label: t("contextMenu.bulkEdit"),
                onClick: () => {
                  setBulkEditFolder({ id: ctx.id, name: folder?.name ?? "" });
                },
              },
            ]
          : []),
        ...(!isPg || isOwner
          ? [
              {
                label: t("contextMenu.moveTo"),
                onClick: () => {
                  setMoveTarget({ id: ctx.id, type: "folder" });
                },
              },
              ...stepItems({ type: "folder", id: ctx.id }),
            ]
          : []),
        // Another user's shared folder is not the user's to change, but the
        // login the user connects to its sessions with is: each of them is
        // listed and confirmed, as in My Login. Not while the role is not
        // known.
        ...(isPg && pgUser !== null && !isOwner && folder
          ? [
              {
                label: t("contextMenu.myLoginFolder"),
                onClick: () => {
                  setLoginFolder(folder);
                },
              },
            ]
          : []),
        ...(ownerFolder
          ? [
              {
                label:
                  ownerFolder.visibility === "shared"
                    ? t("contextMenu.makePersonal")
                    : t("contextMenu.makeShared"),
                onClick: () => {
                  const toggled = ownerFolder.visibility === "shared" ? "personal" : "shared";
                  invoke("set_visibility", { id: ctx.id, itemType: "folder", visibility: toggled })
                    .then(() => loadAll().catch(noop))
                    .catch((err: unknown) => {
                      useToastStore.getState().addToast(String(err));
                    });
                },
              },
            ]
          : []),
        ...(!isPg || isOwner
          ? [
              {
                label: t("contextMenu.delete"),
                danger: true,
                onClick: () => {
                  askToDelete("folder", ctx.id, ctx.of);
                },
              },
            ]
          : []),
      ];
    }

    // Session context menu
    const session = sessions.find((s) => s.id === ctx.id);
    const isSessionOwner = isPg && session?.owner === pgUser;
    const ownerSession = isSessionOwner ? session : null;
    return [
      {
        label: t("contextMenu.connect"),
        onClick: () => {
          handleSessionDoubleClick(ctx.id);
        },
      },
      ...(!isPg || isSessionOwner
        ? [
            {
              label: t("contextMenu.edit"),
              onClick: () => {
                if (!session) return;
                setSessionDialog({
                  mode: "edit",
                  folderId: session.folder_id,
                  sessionId: session.id,
                  initial: {
                    folderId: session.folder_id,
                    name: session.name,
                    hostname: session.hostname,
                    port: session.port,
                    protocol: session.protocol,
                    username: session.username,
                    tags: tagsToDisplay(session.tags),
                    icon: session.icon,
                    jumpHostId: session.jump_host_id,
                    highlightProfileId: session.highlight_profile_id,
                    credentialProfileId: session.credential_profile_id,
                    loginSequenceId: session.login_sequence_id,
                    legacyAlgorithms: session.legacy_algorithms,
                  },
                });
              },
            },
            {
              label: t("contextMenu.clone"),
              onClick: () => {
                if (session) cloneSession(session);
              },
            },
          ]
        : []),
      // Another user's shared session is not the user's to edit, but the
      // login the user connects to it with is. Not while the role is not
      // known: every session would count as another user's then.
      ...(isPg && pgUser !== null && !isSessionOwner && session
        ? [
            {
              label: t("contextMenu.myLogin"),
              onClick: () => {
                setLoginSession(session);
              },
            },
          ]
        : []),
      // Nor is how its output is highlighted in the user's own window the
      // owner's: highlight profiles are each user's own. For a session of
      // the user's own that is in the session dialog. While the role is not
      // known no session has that dialog, so all of them have this.
      ...(isPg && !isSessionOwner && session
        ? [
            {
              label: t("contextMenu.myHighlighting"),
              onClick: () => {
                setHighlightSession(session);
              },
            },
          ]
        : []),
      ...(!isPg || isSessionOwner
        ? [
            {
              label: t("contextMenu.moveTo"),
              onClick: () => {
                setMoveTarget({ id: ctx.id, type: "session" });
              },
            },
            ...stepItems({ type: "session", id: ctx.id }),
          ]
        : []),
      ...(ownerSession
        ? [
            {
              label:
                ownerSession.visibility === "shared"
                  ? t("contextMenu.makePersonal")
                  : t("contextMenu.makeShared"),
              onClick: () => {
                const toggled = ownerSession.visibility === "shared" ? "personal" : "shared";
                invoke("set_visibility", { id: ctx.id, itemType: "session", visibility: toggled })
                  .then(() => loadAll().catch(noop))
                  .catch((err: unknown) => {
                    useToastStore.getState().addToast(String(err));
                  });
              },
            },
          ]
        : []),
      ...(!isPg || isSessionOwner
        ? [
            {
              label: t("contextMenu.delete"),
              danger: true,
              onClick: () => {
                askToDelete("session", ctx.id, ctx.of);
              },
            },
          ]
        : []),
    ];
  }, [
    ctx,
    dbBackend,
    pgUser,
    folders,
    sessions,
    t,
    store,
    loadAll,
    cloneSession,
    handleSessionDoubleClick,
    handleOpenAll,
    askToDelete,
    stepItems,
  ]);

  const handleFolderSubmit = useCallback(
    (name: string): void => {
      if (!folderDialog) return;
      if (folderDialog.mode === "create") {
        const parentId = folderDialog.parentId;
        createFolder(name, parentId)
          .then(() => {
            if (parentId) {
              selectItem(parentId, "folder");
              setPendingScrollId("folder", parentId);
            }
          })
          .catch(toastFailure);
      } else if (folderDialog.folderId) {
        renameFolder(folderDialog.folderId, name).catch(toastFailure);
      }
      setFolderDialog(null);
      treeRef.current?.focus();
    },
    [folderDialog, createFolder, renameFolder, selectItem, setPendingScrollId],
  );

  const handleSessionSubmit = useCallback(
    (data: SessionFormData): void => {
      if (!sessionDialog) return;
      const tagsJson = data.tags
        ? JSON.stringify(
            data.tags
              .split(",")
              .map((tg) => tg.trim())
              .filter(Boolean),
          )
        : "[]";

      if (sessionDialog.mode === "create") {
        createSession(
          {
            folderId: data.folderId,
            name: data.name,
            hostname: data.hostname,
            port: data.port,
            protocol: data.protocol,
            username: data.username,
            tags: tagsJson,
            icon: data.icon,
            jumpHostId: data.jumpHostId ?? undefined,
            highlightProfileId: data.highlightProfileId ?? undefined,
            credentialProfileId: data.credentialProfileId ?? undefined,
            loginSequenceId: data.loginSequenceId ?? undefined,
            legacyAlgorithms: data.legacyAlgorithms,
            ownLogin: data.ownLogin,
          },
          (what, err) => {
            const error = err instanceof Error ? err.message : String(err);
            useToastStore
              .getState()
              .addToast(
                what === "highlight"
                  ? t("session.createdWithoutHighlight", { error })
                  : t("session.createdWithoutLogin", { error }),
              );
          },
        )
          .then(() => {
            selectItem(data.folderId, "folder");
            setPendingScrollId("folder", data.folderId);
          })
          .catch(toastFailure);
      } else if (sessionDialog.sessionId) {
        const sid = sessionDialog.sessionId;
        updateSession(
          sid,
          {
            folderId: data.folderId !== sessionDialog.folderId ? data.folderId : undefined,
            name: data.name,
            hostname: data.hostname,
            port: data.port,
            protocol: data.protocol,
            username: data.username,
            tags: tagsJson,
            icon: data.icon,
            jumpHostId: data.jumpHostId,
            highlightProfileId: data.highlightProfileId,
            credentialProfileId: data.credentialProfileId,
            loginSequenceId: data.loginSequenceId,
            legacyAlgorithms: data.legacyAlgorithms,
          },
          (error) => {
            useToastStore.getState().addToast(t("session.savedWithoutHighlight", { error }));
          },
        ).catch(toastFailure);
      }
      setSessionDialog(null);
      treeRef.current?.focus();
    },
    [sessionDialog, createSession, updateSession, selectItem, setPendingScrollId, t],
  );

  const handleMoveSubmit = (targetFolderId: string): void => {
    if (!moveTarget) return;
    if (moveTarget.type === "session") {
      moveSession(moveTarget.id, targetFolderId).catch(noop);
    } else {
      const newParent = targetFolderId === "__root__" ? null : targetFolderId;
      moveFolder(moveTarget.id, newParent).catch(noop);
    }
    setMoveTarget(null);
  };

  // ── Drag and drop ──────────────────────────────────────────────────

  const endDrag = useCallback((): void => {
    pointer.current = null;
    dropRef.current = null;
    setDrop(null);
    setActiveItem(null);
  }, []);

  // Ends the drag without a drop, the library's with it, so that the next
  // press can pick something up. Only a drag of the tree's own: the cancel
  // goes to whatever drag the library has under way.
  const cancelDrag = useCallback((): void => {
    if (activeItem === null) return;
    endDrag();
    cancelPointerDrag();
  }, [activeItem, endDrag]);

  const handleDragStart = useCallback((event: DragStartEvent): void => {
    const parsed = parseDndId(String(event.active.id));
    // Nothing is picked up under a dialog, as one that opened between the
    // press and the first move.
    if (!parsed || dialogOpen()) return;
    const from = event.activatorEvent;
    pointer.current = from instanceof MouseEvent ? { x: from.clientX, y: from.clientY } : null;
    setActiveItem(parsed);
  }, []);

  // What a drop of the dragged item would do where the pointer is now. A
  // dialog covers the window, so nothing is under the pointer but the
  // dialog; the question is not left to that alone.
  const dropNow = useCallback((): Drop | null => {
    const at = pointer.current;
    const tree = treeRef.current;
    // The tree is not what a search lists, where nothing is dropped.
    if (!activeItem || !at || !tree || searching || dialogOpen()) return null;
    const point = dropPointAt(at.x, at.y, tree, zoom);
    return point ? dropAt(activeItem, point, dropData) : null;
  }, [activeItem, dropData, searching, zoom]);

  // A dialog that opens while an item is held ends the drag: the release
  // that follows, under the dialog, drops nothing.
  useOnDialogOpen(cancelDrag);

  const handleDragEnd = useCallback((): void => {
    // Asked again at the release, and not taken from the last move: the
    // tree may have been read again since, and what was under the pointer
    // then may not be now.
    const dropped = dropNow();
    endDrag();
    if (dropped) placeDrop(dropped);
  }, [dropNow, endDrag, placeDrop]);

  // While an item is dragged: what a drop where the pointer is would do.
  // The tree scrolls under a pointer that is held still, and it changes, as
  // when a folder opens, so both are a reason to look again, as a move is.
  const judgeDrop = useCallback((): void => {
    const next = dropNow();
    if (sameDrop(dropRef.current, next)) return;
    dropRef.current = next;
    setDrop(next);
  }, [dropNow]);
  useEffect(() => {
    if (!activeItem) return;
    const tree = treeRef.current;
    tree?.addEventListener("scroll", judgeDrop, { passive: true });
    judgeDrop();
    return () => {
      tree?.removeEventListener("scroll", judgeDrop);
    };
  }, [activeItem, judgeDrop]);
  usePointerHold(activeItem !== null, pointer, {
    onMove: () => {
      placePreview();
      judgeDrop();
    },
    onLost: endDrag,
  });

  // A closed folder that an item is held over, to go into it, opens. Only
  // that folder's being closed counts, so that a folder opened or closed
  // elsewhere meanwhile does not start the time over.
  const intoFolder = drop?.mark.kind === "into" ? drop.mark.folderId : null;
  const heldOver = intoFolder !== null && !expandedFolderIds.has(intoFolder) ? intoFolder : null;
  useEffect(() => {
    if (heldOver === null) return;
    const timer = window.setTimeout(() => {
      expandFolder(heldOver);
    }, DRAG_OPEN_MS);
    return () => {
      window.clearTimeout(timer);
    };
  }, [heldOver, expandFolder]);

  // What the rows show of the drag, in a store from which each reads its
  // own part, so that a new mark renders only the rows it is on and was on.
  const dropMark = drop?.mark ?? null;
  const [treeDrag] = useState(() => createTreeDragStore(NO_ROW));
  useLayoutEffect(() => {
    const next: TreeDrag = {
      canDrag: (item) => !placing && canDrag(item, dropData),
      dragged: activeItem,
      mark: dropMark,
    };
    treeDrag.setState(next, true);
  }, [treeDrag, placing, dropData, activeItem, dropMark]);

  // The dragged item, for its preview. One that is gone from the tree while
  // it is held, as after a refresh, has none.
  const dragged = getActiveItemData();

  // Folders eligible for session/move dialogs: owned by current user and tree-reachable.
  const ownedReachableFolders = useMemo(
    () =>
      dbBackend === "postgres"
        ? folders.filter((f) => f.owner === pgUser && reachableFolderIds.has(f.id))
        : folders,
    [folders, dbBackend, pgUser, reachableFolderIds],
  );

  // Orphan shared sessions: sessions whose folder_id doesn't match any loaded folder.
  // In PG mode with RLS, this happens when another user shares a session but its folder
  // is personal and therefore not visible.
  const orphanShared = useMemo(
    () => sessions.filter((s) => listedUnderShared(s, folderIds)),
    [sessions, folderIds],
  );
  const showSharedFolder = !searchResults && orphanShared.length > 0;
  const [sharedExpanded, setSharedExpanded] = useState(false);
  // Collapse the shared folder whenever it disappears so that re-appearance
  // starts in the collapsed state rather than reusing stale expansion.
  // During the render, as state that follows another value.
  if (!showSharedFolder && sharedExpanded) setSharedExpanded(false);
  // Where the search is cleared with a session of the Shared heading
  // selected, which a search finds as well, the heading opens, so that the
  // tree shows the selection and scrolls to it, as it does an item of a
  // folder that is open.
  const [sharedSearching, setSharedSearching] = useState(searchResults !== null);
  if (sharedSearching !== (searchResults !== null)) {
    setSharedSearching(searchResults !== null);
    if (
      searchResults === null &&
      selectedItemType === "session" &&
      orphanShared.some((s) => s.id === selectedItemId)
    ) {
      setSharedExpanded(true);
    }
  }

  return (
    <div className="session-sidebar">
      <div className="sidebar-header">
        <span className="sidebar-title">{t("sidebar.title")}</span>
        <div className="sidebar-actions">
          <button
            type="button"
            className="sidebar-btn"
            title={t("sidebar.newFolder")}
            onClick={() => {
              setFolderDialog({ mode: "create", parentId: null });
            }}
          >
            +F
          </button>
          <button
            type="button"
            className="sidebar-btn"
            title={t("sidebar.newSession")}
            onClick={() => {
              if (folders.length === 0) {
                useToastStore.getState().addToast(t("sidebar.createFolderFirst"));
                return;
              }
              let targetFolderId = folders[0].id;
              if (selectedItemId) {
                if (selectedItemType === "folder") {
                  targetFolderId = selectedItemId;
                } else if (selectedItemType === "session") {
                  const sel = sessions.find((s) => s.id === selectedItemId);
                  if (sel) targetFolderId = sel.folder_id;
                }
              }
              setSessionDialog({ mode: "create", folderId: targetFolderId });
            }}
          >
            +S
          </button>
          <button
            type="button"
            className="sidebar-btn"
            title={t("sidebar.sortAlphabetically")}
            onClick={handleSortRootAlphabetically}
          >
            A&#x2193;
          </button>
          <button
            type="button"
            className="sidebar-btn"
            title={t("sidebar.refresh")}
            onClick={() => {
              loadAll().catch(toastFailure);
            }}
          >
            {"\u21BB"}
          </button>
        </div>
      </div>
      <div className="sidebar-search">
        <SearchField
          placeholder={t("sidebar.searchPlaceholder")}
          value={searchQuery}
          onChange={(value) => {
            if (value) {
              searchSessions(value);
            } else {
              clearSearch();
            }
          }}
          onEscape={() => {
            clearSearch();
            treeRef.current?.focus();
          }}
        />
        {searchQuery && (
          <button
            type="button"
            className="sidebar-search-clear"
            onClick={() => {
              clearSearch();
            }}
            title={t("sidebar.clearSearch")}
          >
            &times;
          </button>
        )}
      </div>
      <DndContext
        sensors={sensors}
        onDragStart={handleDragStart}
        onDragEnd={handleDragEnd}
        onDragCancel={endDrag}
      >
        <div
          className={`sidebar-tree${activeItem ? " sidebar-tree-dragging" : ""}${
            dropMark?.kind === "end" ? " sidebar-tree-drop-end" : ""
          }`}
          role="tree"
          aria-label={t("sidebar.title")}
          // The keys move the selection and not the focus: this is what has
          // a screen reader say the row that is selected. In the tree an
          // item has the one row, wherever a search had selected it.
          aria-activedescendant={
            selectedItemId !== null && selectedItemType !== null
              ? treeRowId(selectedItemType, selectedItemId, searchResults ? selectedIn : null)
              : undefined
          }
          tabIndex={0}
          onKeyDown={handleTreeKeyDown}
          ref={treeRef}
        >
          {searchResults ? (
            <SearchResults
              foundFolders={foundFolders}
              foundSessions={displaySessions}
              folders={folders}
              index={treeIndex}
              closedFolderIds={closedResultFolders}
              onToggleFolder={toggleResultFolder}
              onContextMenu={handleContextMenu}
              onSessionDoubleClick={handleSessionDoubleClick}
            />
          ) : (
            <TreeDragContext.Provider value={treeDrag}>
              <SessionTree
                parentId={null}
                depth={0}
                index={treeIndex}
                onContextMenu={handleContextMenu}
                onSessionDoubleClick={handleSessionDoubleClick}
              />
            </TreeDragContext.Provider>
          )}
          {!searchResults && folders.length === 0 && orphanShared.length === 0 && (
            <div className="sidebar-empty">{t("sidebar.empty")}</div>
          )}
          {showSharedFolder && (
            <>
              <div
                className="tree-item tree-folder"
                style={{ "--tree-depth": 0 } as React.CSSProperties}
                onDoubleClick={() => {
                  setSharedExpanded((v) => !v);
                }}
                role="treeitem"
                aria-level={1}
                aria-expanded={sharedExpanded ? "true" : "false"}
                tabIndex={-1}
              >
                <span
                  className="tree-chevron"
                  onClick={(e) => {
                    e.stopPropagation();
                    setSharedExpanded((v) => !v);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      e.stopPropagation();
                      setSharedExpanded((v) => !v);
                    }
                  }}
                  role="button"
                  tabIndex={0}
                  aria-label={t(sharedExpanded ? "sidebar.collapse" : "sidebar.expand")}
                >
                  {sharedExpanded ? "\u25BE" : "\u25B8"}
                </span>
                <span className="tree-icon">{"\uD83C\uDF10"}</span>
                <span className="tree-label">{t("sidebar.sharedFolder")}</span>
              </div>
              {sharedExpanded &&
                orphanShared.map((s) => (
                  <div
                    key={s.id}
                    id={treeRowId("session", s.id, null)}
                    className={`tree-item tree-session ${selectedSession === s.id ? "tree-item-selected" : ""}`}
                    style={{ "--tree-depth": 1 } as React.CSSProperties}
                    data-item-id={s.id}
                    onClick={() => {
                      selectItem(s.id, "session");
                    }}
                    onDoubleClick={() => {
                      handleSessionDoubleClick(s.id);
                    }}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      selectItem(s.id, "session");
                      handleContextMenu(e, s.id, "session");
                    }}
                    role="treeitem"
                    aria-level={2}
                    aria-selected={selectedSession === s.id}
                    tabIndex={-1}
                  >
                    <span className="tree-icon">
                      <SessionIconComponent iconKey={s.icon} />
                    </span>
                    <span
                      className="tree-label tree-label-shared"
                      title={nameAndHostAsWritten(s.name, s.hostname)}
                    >
                      {listedName(s.name)}
                    </span>
                    <span className="tree-meta">{hostAsWritten(s.hostname)}</span>
                  </div>
                ))}
            </>
          )}
        </div>
      </DndContext>

      {/* The dragged item's preview, beside the pointer. In the body, as the
          context menu is: the sidebar is scaled, and what is fixed inside it
          is placed in its units and not the window's. */}
      {(dragged.folder ?? dragged.session) &&
        createPortal(
          <div ref={setPreview} className="tree-item-drag-overlay" aria-hidden="true">
            <span className="tree-icon">
              {dragged.session ? (
                <SessionIconComponent iconKey={dragged.session.icon} />
              ) : (
                <FolderIcon />
              )}
            </span>
            <span className="tree-label">
              {listedName((dragged.folder ?? dragged.session)?.name ?? "")}
            </span>
          </div>,
          document.body,
        )}

      {ctx && (
        <ContextMenu
          x={ctx.x}
          y={ctx.y}
          // The items' handlers read refs when they are clicked; building them
          // reads none, which the rule cannot tell from inside the callback.
          // eslint-disable-next-line react-hooks/refs
          items={getContextItems()}
          onClose={() => {
            setCtx(null);
          }}
        />
      )}

      {folderDialog && (
        <FolderDialog
          title={
            folderDialog.mode === "create" ? t("folder.dialogCreate") : t("folder.dialogRename")
          }
          initialName={folderDialog.initialName}
          onSubmit={handleFolderSubmit}
          onCancel={() => {
            setFolderDialog(null);
            treeRef.current?.focus();
          }}
        />
      )}

      {sessionDialog && (
        <SessionDialog
          title={
            sessionDialog.mode === "create" ? t("session.dialogCreate") : t("session.dialogEdit")
          }
          folders={ownedReachableFolders}
          sessions={sessions}
          defaultFolderId={sessionDialog.folderId}
          sessionId={sessionDialog.sessionId}
          initial={sessionDialog.initial}
          onSubmit={handleSessionSubmit}
          onCancel={() => {
            setSessionDialog(null);
            treeRef.current?.focus();
          }}
          onManageCredentials={() => {
            setShowCredentialManager(true);
          }}
          onManageLoginSequences={() => {
            setShowLoginSequenceManager(true);
          }}
        />
      )}

      {loginSession && (
        <SessionLoginDialog
          session={loginSession}
          sessions={sessions}
          onClose={() => {
            setLoginSession(null);
            treeRef.current?.focus();
          }}
          onManageCredentials={() => {
            setShowCredentialManager(true);
          }}
          onManageLoginSequences={() => {
            setShowLoginSequenceManager(true);
          }}
        />
      )}

      {loginFolder && pgUser !== null && (
        <FolderLoginDialog
          folder={loginFolder}
          folders={folders}
          sessions={sessions}
          pgUser={pgUser}
          onClose={() => {
            setLoginFolder(null);
            treeRef.current?.focus();
          }}
          onManageCredentials={() => {
            setShowCredentialManager(true);
          }}
          onManageLoginSequences={() => {
            setShowLoginSequenceManager(true);
          }}
        />
      )}

      {highlightSession && (
        <SessionHighlightDialog
          session={highlightSession}
          onSubmit={(profileId) => {
            store
              .setSessionHighlightProfile(highlightSession.id, profileId)
              .catch((err: unknown) => {
                const msg = err instanceof Error ? err.message : String(err);
                useToastStore.getState().addToast(msg);
              });
            setHighlightSession(null);
            treeRef.current?.focus();
          }}
          onCancel={() => {
            setHighlightSession(null);
            treeRef.current?.focus();
          }}
        />
      )}

      {bulkEditFolder && (
        <BulkEditDialog
          folderName={bulkEditFolder.name}
          jumpHostCandidates={sessions.filter((s) => isJumpHostCandidate(s, isPgMode, pgUser))}
          onSubmit={(edit) => {
            store
              .folderBulkEditSessions(bulkEditFolder.id, edit, (error) => {
                useToastStore.getState().addToast(t("bulkEdit.withoutHighlight", { error }));
              })
              .then((count) => {
                useToastStore
                  .getState()
                  .addToast(t("bulkEdit.success", { count: String(count) }), "info");
              })
              .catch((err: unknown) => {
                const msg = err instanceof Error ? err.message : String(err);
                useToastStore.getState().addToast(msg);
              });
            setBulkEditFolder(null);
          }}
          onCancel={() => {
            setBulkEditFolder(null);
          }}
        />
      )}

      {credentialFolder && (
        <FolderCredentialDialog
          folderName={credentialFolder.name}
          onSubmit={(profileId) => {
            store
              .folderApplyCredentialProfile(credentialFolder.id, profileId)
              .then((count) => {
                useToastStore
                  .getState()
                  .addToast(t("folderCredential.success", { count: String(count) }), "info");
              })
              .catch((err: unknown) => {
                const msg = err instanceof Error ? err.message : String(err);
                useToastStore.getState().addToast(msg);
              });
            setCredentialFolder(null);
          }}
          onCancel={() => {
            setCredentialFolder(null);
          }}
          onManageCredentials={() => {
            setShowCredentialManager(true);
          }}
        />
      )}

      {loginSequenceFolder && (
        <FolderLoginSequenceDialog
          folderName={loginSequenceFolder.name}
          onSubmit={(sequenceId) => {
            store
              .folderApplyLoginSequence(loginSequenceFolder.id, sequenceId)
              .then((count) => {
                useToastStore
                  .getState()
                  .addToast(t("folderLoginSequence.success", { count: String(count) }), "info");
              })
              .catch((err: unknown) => {
                const msg = err instanceof Error ? err.message : String(err);
                useToastStore.getState().addToast(msg);
              });
            setLoginSequenceFolder(null);
          }}
          onCancel={() => {
            setLoginSequenceFolder(null);
          }}
          onManageSequences={() => {
            setShowLoginSequenceManager(true);
          }}
        />
      )}

      <div className="sidebar-footer">
        <button
          type="button"
          className="sidebar-btn sidebar-btn-settings"
          title={t("settings.title")}
          onClick={() => {
            setShowSettings(true);
          }}
        >
          {"\u2699"}
        </button>
        <button
          type="button"
          className="sidebar-btn sidebar-btn-settings"
          title={t("credentialProfiles.open")}
          onClick={() => {
            setShowCredentialManager(true);
          }}
        >
          <svg
            width="20"
            height="20"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <circle cx="8" cy="14" r="4" />
            <path d="M11 11l10-10" />
            <path d="M17 5l3 3" />
            <path d="M14 8l3 3" />
          </svg>
        </button>
        <button
          type="button"
          className="sidebar-btn sidebar-btn-settings"
          title={t("loginSequences.open")}
          onClick={() => {
            setShowLoginSequenceManager(true);
          }}
        >
          <svg
            width="20"
            height="20"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <rect x="2" y="3" width="20" height="4" rx="1" />
            <rect x="2" y="10" width="20" height="4" rx="1" />
            <rect x="2" y="17" width="20" height="4" rx="1" />
            <circle cx="18" cy="5" r="3" fill="currentColor" />
          </svg>
        </button>
      </div>

      {showSettings && (
        <SettingsDialog
          onClose={() => {
            setShowSettings(false);
          }}
        />
      )}

      {showCredentialManager && (
        <CredentialManager
          onClose={() => {
            setShowCredentialManager(false);
          }}
        />
      )}

      {showLoginSequenceManager && (
        <LoginSequenceManager
          onClose={() => {
            setShowLoginSequenceManager(false);
          }}
        />
      )}

      {moveTarget && (
        <MoveDialog
          folders={ownedReachableFolders}
          excludeId={moveTarget.id}
          showRoot={moveTarget.type === "folder"}
          onSubmit={handleMoveSubmit}
          onCancel={() => {
            setMoveTarget(null);
          }}
        />
      )}

      {openAllFolder && (
        <OpenAllDialog
          folderName={openAllFolder.name}
          count={openAllFolder.sessionIds.length}
          onConfirm={(warnAgain) => {
            if (!warnAgain) useSettingsStore.getState().setConfirmOpenAll(false);
            setOpenAllFolder(null);
            openSessions(openAllFolder.sessionIds);
          }}
          onCancel={() => {
            setOpenAllFolder(null);
          }}
        />
      )}
      {confirmDialog && (
        <ConfirmDialog
          message={confirmDialog.message}
          onConfirm={confirmDialog.onConfirm}
          onCancel={() => {
            setConfirmDialog(null);
          }}
        />
      )}
    </div>
  );
}
