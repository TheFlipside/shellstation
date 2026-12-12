/**
 * The notices at a start in PostgreSQL mode that name the user's own
 * sessions going through another user's jump host, and those whose such
 * jump host was deleted. They must name the sessions, without the characters
 * that change how text displays and not without end, and stay until
 * dismissed.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import i18n from "./i18n";
import { showJumpHostNotice } from "./jumpHostNotice";
import { useToastStore } from "./stores/toastStore";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

const RLO = String.fromCodePoint(0x202e);

function session(n: number, name = `s${String(n)}`): { id: string; name: string } {
  return { id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`, name };
}

function notes(throughOther: unknown[], lost: unknown[]): void {
  vi.mocked(invoke).mockResolvedValue({ throughOther, lost });
}

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

beforeEach(() => {
  useToastStore.setState(useToastStore.getInitialState(), true);
  vi.mocked(invoke).mockReset();
});

describe("showJumpHostNotice", () => {
  it("says nothing where no session goes through another user's jump host", async () => {
    notes([], []);
    await showJumpHostNotice();
    expect(invoke).toHaveBeenCalledWith("session_jump_host_notes");
    expect(useToastStore.getState().toasts).toEqual([]);
  });

  it("says nothing where the backend cannot tell", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.mocked(invoke).mockRejectedValue(new Error("no"));
    await showJumpHostNotice();
    expect(useToastStore.getState().toasts).toEqual([]);
    warn.mockRestore();
  });

  it("names the sessions of each kind, in toasts that stay", async () => {
    notes([session(1, "core")], [session(2, "edge")]);
    await showJumpHostNotice();
    const toasts = useToastStore.getState().toasts;
    expect(toasts).toHaveLength(2);
    expect(toasts[0]).toMatchObject({ level: "warning", sticky: true });
    expect(toasts[0].message).toBe(
      "Sessions of yours that go through a jump host of another user, and are not connected through it: “core”. A jump host has to be one of your own sessions. Edit each and pick one of your own, or none.",
    );
    expect(toasts[1]).toMatchObject({ level: "warning", sticky: true });
    expect(toasts[1].message).toBe(
      "Sessions of yours that went through a jump host of another user and name none any more, as when that session is deleted: “edge”. They are not connected to directly in its place. Edit each, pick a jump host of your own or none, and save it.",
    );
  });

  it("names five and counts the rest, each name cut and without what reorders text", async () => {
    const long = `a${RLO}${"b".repeat(100)}`;
    notes([], [session(1, long), ...[2, 3, 4, 5, 6, 7, 8].map((n) => session(n))]);
    await showJumpHostNotice();
    const [toast] = useToastStore.getState().toasts;
    expect(toast.message).not.toContain(RLO);
    expect(toast.message).toContain(`“a${"b".repeat(63)}…”, “s2”, “s3”, “s4”, “s5” and 3 more`);
    expect(toast.message).not.toContain("s6");
  });
});
