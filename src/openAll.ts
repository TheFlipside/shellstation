import type { Folder, Session } from "./stores/sessionStore";

/**
 * How many of a folder's sessions **Open All Sessions** connects at once.
 *
 * A connect returns once the session is up, after its host key and its
 * login, so one after another would take as long as all of them together.
 * All at once would not do either: a host key that is not on record yet
 * puts up a prompt, the prompts wait in a queue, and neither the backend,
 * which gives a prompt 120 s to get its turn, nor the host waits for long.
 */
export const OPEN_ALL_AT_ONCE = 4;

/** The fewest and the most sessions the warning can be set to start above. */
export const OPEN_ALL_THRESHOLD = { min: 1, max: 300 } as const;

/** What the warning starts above unless the user sets another number. */
export const DEFAULT_OPEN_ALL_THRESHOLD = 10;

/** Whether `value` is a number the warning can be set to start above. */
export function isOpenAllThreshold(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= OPEN_ALL_THRESHOLD.min &&
    value <= OPEN_ALL_THRESHOLD.max
  );
}

/**
 * The sessions in a folder and in the folders below it, in the order the
 * tree shows them: each folder's folders, each with what it holds, before
 * its own sessions. `folders` and `sessions` are taken in the order the
 * tree lists them, which is the order the backend gives them in.
 *
 * Gone through without a function that calls itself, as the tree's own
 * walks are, since another user can share a chain of folders as deep as
 * they like, and each folder is gone into once, so that a loop of folders,
 * which can be there from before the database refused one, ends the walk.
 */
export function sessionsUnderFolder(
  folders: readonly Folder[],
  sessions: readonly Session[],
  folderId: string,
): Session[] {
  const foldersIn = new Map<string, Folder[]>();
  for (const folder of folders) {
    if (folder.parent_id === null) continue;
    const siblings = foldersIn.get(folder.parent_id);
    if (siblings) siblings.push(folder);
    else foldersIn.set(folder.parent_id, [folder]);
  }
  const sessionsIn = new Map<string, Session[]>();
  for (const session of sessions) {
    const siblings = sessionsIn.get(session.folder_id);
    if (siblings) siblings.push(session);
    else sessionsIn.set(session.folder_id, [session]);
  }

  const result: Session[] = [];
  // What is still to come, as a stack, the next on top: a folder to go
  // into, or the sessions of a folder whose folders have been gone through.
  type Step = { into: string } | { sessionsOf: string };
  const pending: Step[] = [{ into: folderId }];
  const entered = new Set<string>();
  for (let step = pending.pop(); step !== undefined; step = pending.pop()) {
    if ("sessionsOf" in step) {
      // One by one: a spread would pass the whole list as arguments, which
      // an engine refuses past some tens of thousands, and a folder another
      // user shares can hold that many.
      for (const session of sessionsIn.get(step.sessionsOf) ?? []) result.push(session);
      continue;
    }
    if (entered.has(step.into)) continue;
    entered.add(step.into);
    pending.push({ sessionsOf: step.into });
    const below = foldersIn.get(step.into) ?? [];
    for (let i = below.length - 1; i >= 0; i--) pending.push({ into: below[i].id });
  }
  return result;
}

/**
 * Where a tab that a batch opened goes among the tabs, so that the batch's
 * tabs come in the order of its sessions whatever order they connected in:
 * right after the nearest tab of an earlier session that is still open, or
 * else right before the nearest of a later one. `null` where neither is
 * open, and the tab stays where it was put.
 *
 * `tabIds` are the tabs in the order they are shown, `opened` the batch's
 * tabs by the place of their session, and `at` the place of this one. The
 * answer is the index the tab is to have once it has been taken out of the
 * list, which is what `reorderTabs` takes.
 */
export function batchTabIndex(
  tabIds: readonly string[],
  opened: readonly (string | undefined)[],
  at: number,
): number | null {
  const own = opened[at];
  if (own === undefined) return null;
  const from = tabIds.indexOf(own);
  if (from === -1) return null;
  const shownAt = (id: string | undefined): number => (id === undefined ? -1 : tabIds.indexOf(id));
  let to: number | null = null;
  for (let i = at - 1; i >= 0 && to === null; i--) {
    const index = shownAt(opened[i]);
    if (index !== -1) to = index + 1;
  }
  for (let i = at + 1; i < opened.length && to === null; i++) {
    const index = shownAt(opened[i]);
    if (index !== -1) to = index;
  }
  if (to === null) return null;
  // Taking the tab out moves everything after it one place up.
  return from < to ? to - 1 : to;
}
