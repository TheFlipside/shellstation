import { useCallback, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { HostVerifyRequest } from "../components/HostVerifyDialog";
import type { KbdInteractiveRequest } from "../components/KbdInteractiveDialog";

/** What the backend asks the user: to trust a host's key, or for a login. */
type Prompt =
  | { asked: "hostKey"; request: HostVerifyRequest }
  | { asked: "login"; request: KbdInteractiveRequest };

/** A prompt of the backend, as the window has it. */
export type QueuedPrompt = Prompt & {
  /** Tells it from every other one, also from the next of its session. */
  number: number;
  /** Whether the backend has stopped waiting for its answer. */
  ended: boolean;
};

interface PromptQueue {
  /** The prompts, the one to show first. */
  prompts: QueuedPrompt[];
  /** How many there have been. */
  count: number;
}

// For a listener that cannot be registered, or a backend that cannot be
// told, which only happens outside Tauri.
// eslint-disable-next-line @typescript-eslint/no-empty-function
const noop = (): void => {};

/**
 * The prompts the backend sends, shown one after the other in the order they
 * come: the first of them, and a function that takes it away and goes on to
 * the next. Host keys and logins are in one queue, so that none is under
 * another while its time runs.
 *
 * The backend waits a minute for an answer from when it is told here that
 * the prompt is shown, and two for that. It says with `ssh-prompt-ended`
 * that it has stopped. A prompt that has not been shown yet then goes
 * unseen. The one that is shown stays, marked as ended, until the user takes
 * it away: the next one would otherwise come up by itself under a click, or
 * under a password that is being typed, meant for the one before.
 */
export function usePromptQueue(): [QueuedPrompt | undefined, () => void] {
  const [queue, setQueue] = useState<PromptQueue>({ prompts: [], count: 0 });

  useEffect(() => {
    // `cancelled` is for an unmount before `listen()` has resolved, as under
    // React's strict mode: the listener is then removed as it is there, and
    // takes nothing meanwhile.
    let cancelled = false;
    const unlisten: UnlistenFn[] = [];
    const keep = (listening: Promise<UnlistenFn>): void => {
      listening
        .then((fn) => {
          if (cancelled) fn();
          else unlisten.push(fn);
        })
        .catch(noop);
    };
    const change = (update: (queue: PromptQueue) => PromptQueue): void => {
      if (!cancelled) setQueue(update);
    };
    const add = (prompt: Prompt): void => {
      change(({ prompts, count }) => ({
        prompts: [...prompts, { ...prompt, number: count + 1, ended: false }],
        count: count + 1,
      }));
    };

    keep(
      listen<HostVerifyRequest>("ssh-host-verify", ({ payload }) => {
        add({ asked: "hostKey", request: payload });
      }),
    );
    keep(
      listen<KbdInteractiveRequest>("ssh-kbd-interactive", ({ payload }) => {
        add({ asked: "login", request: payload });
      }),
    );
    keep(
      listen<string>("ssh-prompt-ended", ({ payload: sessionId }) => {
        change((queue) => ({
          ...queue,
          prompts: queue.prompts.flatMap((prompt, i) => {
            if (prompt.request.sessionId !== sessionId) return [prompt];
            return i === 0 ? [{ ...prompt, ended: true }] : [];
          }),
        }));
      }),
    );

    return () => {
      cancelled = true;
      for (const fn of unlisten) fn();
    };
  }, []);

  const next = useCallback(() => {
    setQueue((queue) => ({ ...queue, prompts: queue.prompts.slice(1) }));
  }, []);

  const shown = queue.prompts.length > 0 ? queue.prompts[0] : undefined;
  const number = shown?.number;
  const sessionId = shown?.request.sessionId;
  // Once for each prompt: the next of the same session has another number.
  useEffect(() => {
    if (number !== undefined) invoke("ssh_prompt_shown", { id: sessionId }).catch(noop);
  }, [number, sessionId]);

  return [shown, next];
}
