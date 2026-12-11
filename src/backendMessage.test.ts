/**
 * How the window shows an error of the backend.
 *
 * The contract pinned here: the sentence for a lock that someone else holds
 * and the one for a statement the server stopped are shown in the app's
 * language, without the backend's words for the step that failed and with
 * whatever else is around them; every other message is left as it is; and
 * the sentences are the ones the backend sends.
 */
import type { TFunction } from "i18next";
import { describe, expect, it } from "vitest";
import rust from "../src-tauri/src/db/postgres.rs?raw";
import { LOCK_HELD, STATEMENT_STOPPED, backendMessage } from "./backendMessage";

const t = ((key: string) => `<${key}>`) as unknown as TFunction;
const BUSY = "<common.databaseBusy>";
const STOPPED = "<common.databaseStopped>";

describe("backendMessage", () => {
  it("shows a held lock in the app's language, without the step that failed", () => {
    expect(backendMessage(`Failed to rename folder: ${LOCK_HELD}`, t)).toBe(BUSY);
    expect(
      backendMessage(`Failed to list existing folders: Failed to list folders: ${LOCK_HELD}`, t),
    ).toBe(BUSY);
  });

  it("keeps the item the message is about, and what is after it", () => {
    expect(
      backendMessage(`Failed to import folder 'Lab': Failed to create folder: ${LOCK_HELD}`, t),
    ).toBe(`Failed to import folder 'Lab': ${BUSY}`);
    expect(backendMessage(`Jump host "Lab": ${LOCK_HELD} More.`, t)).toBe(
      `Jump host "Lab": ${BUSY} More.`,
    );
  });

  it("shows the sentence so wherever it is in a message", () => {
    expect(
      backendMessage(`'a': Failed to set it: ${LOCK_HELD} 'b': Failed to set it: ${LOCK_HELD}`, t),
    ).toBe(`'a': ${BUSY} 'b': ${BUSY}`);
  });

  it("shows a statement that the server stopped likewise, also beside a held lock", () => {
    expect(backendMessage(`Failed to list sessions: ${STATEMENT_STOPPED}`, t)).toBe(STOPPED);
    expect(
      backendMessage(
        `'a': Failed to set it: ${STATEMENT_STOPPED} 'b': Failed to set it: ${LOCK_HELD}`,
        t,
      ),
    ).toBe(`'a': ${STOPPED} 'b': ${BUSY}`);
    expect(
      backendMessage(
        `'a': Failed to set it: ${LOCK_HELD} 'b': Failed to set it: ${STATEMENT_STOPPED}`,
        t,
      ),
    ).toBe(`'a': ${BUSY} 'b': ${STOPPED}`);
  });

  it("leaves every other message as it is", () => {
    const other = "Failed to rename folder: error returned from database: no such thing";
    expect(backendMessage(other, t)).toBe(other);
    expect(backendMessage("", t)).toBe("");
  });

  it("knows the sentences the backend sends", () => {
    const held = /const LOCK_HELD: &str =\s*"([^"]*)";/.exec(rust);
    expect(held?.[1]).toBe(LOCK_HELD);
    const stopped = /const STATEMENT_STOPPED: &str =\s*"([^"]*)";/.exec(rust);
    expect(stopped?.[1]).toBe(STATEMENT_STOPPED);
  });
});
