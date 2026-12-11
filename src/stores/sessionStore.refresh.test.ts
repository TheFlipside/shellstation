/**
 * The check for changes that someone else made, which the window repeats.
 *
 * The contract pinned here: the tree is read again when the data changed and
 * not otherwise, and a change whose tree could not be read is found again by
 * the next check.
 */
import { beforeEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { useSessionStore } from "./sessionStore";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

let hash = "first";
let listFails = false;

const reads = (): number =>
  vi.mocked(invoke).mock.calls.filter(([command]) => command === "folder_list").length;

beforeEach(() => {
  vi.clearAllMocks();
  hash = "first";
  listFails = false;
  useSessionStore.setState({ lastFingerprint: "" });
  vi.mocked(invoke).mockImplementation((command: string) => {
    if (command === "session_data_fingerprint") return Promise.resolve({ hash });
    if (command === "folder_list" && listFails) return Promise.reject(new Error("locked"));
    return Promise.resolve([]);
  });
});

it("reads the tree when the data changed, and not otherwise", async () => {
  const { checkForUpdates } = useSessionStore.getState();
  await checkForUpdates();
  await checkForUpdates();
  expect(reads()).toBe(1);
  hash = "second";
  await checkForUpdates();
  expect(reads()).toBe(2);
});

it("finds a change again whose tree could not be read", async () => {
  const { checkForUpdates } = useSessionStore.getState();
  await checkForUpdates();
  hash = "second";
  listFails = true;
  await expect(checkForUpdates()).rejects.toThrow("locked");
  listFails = false;
  await checkForUpdates();
  expect(reads()).toBe(3);
  await checkForUpdates();
  expect(reads()).toBe(3);
});
