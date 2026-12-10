import { invoke } from "@tauri-apps/api/core";

/**
 * What the user has assigned to a session in PostgreSQL mode: a credential
 * profile and a login sequence by their IDs, each "" where there is none.
 *
 * Both are the user's own and are kept in the per-user mappings
 * (`session_credentials`, `session_login_sequences`), not in the session's
 * row, which other users can read.
 */
export interface OwnLogin {
  credentialProfileId: string;
  loginSequenceId: string;
}

/** What is assigned to a session that was just created. */
export const NO_LOGIN: Readonly<OwnLogin> = { credentialProfileId: "", loginSequenceId: "" };

export async function readOwnLogin(sessionId: string): Promise<OwnLogin> {
  const [profile, sequence] = await Promise.all([
    invoke<string | null>("get_session_credential", { sessionId }),
    invoke<string | null>("get_session_login_sequence", { sessionId }),
  ]);
  return { credentialProfileId: profile ?? "", loginSequenceId: sequence ?? "" };
}

/**
 * Assign `picked` to the session, one after the other, and only what differs
 * from `done`, which is what is assigned to it now.
 *
 * `done` is kept up to date as each is written: where this fails, it says
 * what is assigned by then, so that trying again writes only the rest.
 */
export async function writeOwnLogin(
  sessionId: string,
  picked: Readonly<OwnLogin>,
  done: OwnLogin,
): Promise<void> {
  if (picked.credentialProfileId !== done.credentialProfileId) {
    await invoke("set_session_credential", {
      sessionId,
      credentialProfileId: picked.credentialProfileId || null,
    });
    done.credentialProfileId = picked.credentialProfileId;
  }
  if (picked.loginSequenceId !== done.loginSequenceId) {
    await invoke("set_session_login_sequence", {
      sessionId,
      loginSequenceId: picked.loginSequenceId || null,
    });
    done.loginSequenceId = picked.loginSequenceId;
  }
}
