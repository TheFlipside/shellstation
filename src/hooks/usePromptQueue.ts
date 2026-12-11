import { useCallback, useEffect, useState } from "react";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

/** A prompt of the backend, as the window has it. */
export interface QueuedPrompt<T> {
  request: T;
  /** Tells it from every other one, also from the next of its session. */
  number: number;
  /** Whether the backend has stopped waiting for its answer. */
  ended: boolean;
}

interface PromptQueue<T> {
  /** The prompts, the one to show first. */
  prompts: QueuedPrompt<T>[];
  /** How many there have been. */
  count: number;
}

// For a listener that cannot be registered, which only happens outside Tauri.
// eslint-disable-next-line @typescript-eslint/no-empty-function
const noop = (): void => {};

/**
 * The prompts the backend sends with `event`, shown one after the other: the
 * first of them, and a function that takes it away and goes on to the next.
 *
 * The backend waits for an answer for a minute from when it sends a prompt,
 * also while that prompt waits here for others, and says with
 * `ssh-prompt-ended` that it has stopped. A prompt that has not been shown
 * yet then goes unseen. The one that is shown stays, marked as ended, until
 * the user takes it away: the next one would otherwise come up by itself
 * under a click, or under a password that is being typed, meant for the one
 * before.
 */
export function usePromptQueue<T extends { sessionId: string }>(
  event: string,
): [QueuedPrompt<T> | undefined, () => void] {
  const [queue, setQueue] = useState<PromptQueue<T>>({ prompts: [], count: 0 });

  useEffect(() => {
    // `cancelled` is for an unmount before `listen()` has resolved, as under
    // React's strict mode: the listener is then removed as it is there, and
    // takes nothing meanwhile.
    let cancelled = false;
    const unlisten: UnlistenFn[] = [];
    const keep = (fn: UnlistenFn): void => {
      if (cancelled) fn();
      else unlisten.push(fn);
    };

    listen<T>(event, ({ payload }) => {
      if (cancelled) return;
      setQueue(({ prompts, count }) => ({
        prompts: [...prompts, { request: payload, number: count + 1, ended: false }],
        count: count + 1,
      }));
    })
      .then(keep)
      .catch(noop);
    listen<string>("ssh-prompt-ended", ({ payload: sessionId }) => {
      if (cancelled) return;
      setQueue((queue) => ({
        ...queue,
        prompts: queue.prompts.flatMap((prompt, i) => {
          if (prompt.request.sessionId !== sessionId) return [prompt];
          return i === 0 ? [{ ...prompt, ended: true }] : [];
        }),
      }));
    })
      .then(keep)
      .catch(noop);

    return () => {
      cancelled = true;
      for (const fn of unlisten) fn();
    };
  }, [event]);

  const next = useCallback(() => {
    setQueue((queue) => ({ ...queue, prompts: queue.prompts.slice(1) }));
  }, []);

  const shown: QueuedPrompt<T> | undefined = queue.prompts[0];
  return [shown, next];
}
