/**
 * How the window shows an error of the backend.
 *
 * The contract pinned here: the one sentence for a lock that someone else
 * holds is shown in the app's language, without the backend's words for the
 * step that failed and with whatever else is around it; every other message
 * is left as it is; and the sentence is the one the backend sends.
 */
import type { TFunction } from "i18next";
import { describe, expect, it } from "vitest";
import rust from "../src-tauri/src/db/postgres.rs?raw";
import { LOCK_HELD, backendMessage } from "./backendMessage";

const t = ((key: string) => `<${key}>`) as unknown as TFunction;
const BUSY = "<common.databaseBusy>";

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

  it("leaves every other message as it is", () => {
    const other = "Failed to rename folder: error returned from database: no such thing";
    expect(backendMessage(other, t)).toBe(other);
    expect(backendMessage("", t)).toBe("");
  });

  it("knows the sentence the backend sends", () => {
    const sent = /const LOCK_HELD: &str =\s*"([^"]*)";/.exec(rust);
    expect(sent?.[1].replace(/\\\s+/g, "")).toBe(LOCK_HELD);
  });
});
