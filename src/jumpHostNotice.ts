import { invoke } from "@tauri-apps/api/core";
import i18n from "./i18n";
import { textForNotice } from "./sessionLogNotice";
import { useToastStore } from "./stores/toastStore";

/** A session of the user's own, as the backend names it. */
interface NotedSession {
  id: string;
  name: string;
}

/**
 * In PostgreSQL mode, the user's own sessions that go through another user's
 * jump host, and those whose such jump host was deleted
 * (`jump_host_watch.rs`).
 */
interface JumpHostNotes {
  throughOther: NotedSession[];
  lost: NotedSession[];
}

/** How many sessions a notice names, and how much of each name. */
const MAX_NAMED = 5;
const MAX_NAME_CHARS = 64;

/** The names of `sessions` for a notice: some of them, and how many more. */
function named(sessions: NotedSession[]): string {
  // Each is the user's own, but a row from before the commands refused a
  // character can still have one that changes how text displays.
  const names = sessions
    .slice(0, MAX_NAMED)
    .map((s) => `“${textForNotice(s.name, MAX_NAME_CHARS)}”`)
    .join(", ");
  const more = sessions.length - MAX_NAMED;
  return more > 0 ? `${names} ${i18n.t("session.jumpHostNoticeMore", { count: more })}` : names;
}

/**
 * Say which of the user's own sessions go through another user's jump host,
 * which they are not connected through, and which have lost theirs since,
 * which they are not connected to directly in its place. Each takes the
 * owner's pick of a jump host to end. The notices stay until dismissed and
 * come back at the next start for as long as they are true. Nothing in
 * SQLite mode, and nothing where the backend cannot tell.
 */
export async function showJumpHostNotice(): Promise<void> {
  let notes: JumpHostNotes;
  try {
    notes = await invoke<JumpHostNotes>("session_jump_host_notes");
  } catch (err) {
    // eslint-disable-next-line no-console -- diagnostic detail goes to devtools, not the UI
    console.warn("could not read the sessions with another user's jump host", err);
    return;
  }
  const { addToast } = useToastStore.getState();
  if (notes.throughOther.length > 0) {
    addToast(
      i18n.t("session.jumpHostOtherNotice", { names: named(notes.throughOther) }),
      "warning",
      { sticky: true },
    );
  }
  if (notes.lost.length > 0) {
    addToast(i18n.t("session.jumpHostLostNotice", { names: named(notes.lost) }), "warning", {
      sticky: true,
    });
  }
}
