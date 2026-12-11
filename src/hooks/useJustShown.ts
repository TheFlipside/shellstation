import { useCallback, useLayoutEffect, useRef } from "react";

/**
 * How long a prompt counts as just shown, in milliseconds: longer than the
 * second click of a double click takes.
 */
const SETTLE_MS = 500;

/**
 * Tell whether a prompt has only just come up.
 *
 * The next prompt comes up where the last one was, at the click or the Enter
 * that answered it, so a second one meant for the last reaches the next
 * before anyone has seen it.
 *
 * @param id - what the prompt is for. The time starts over where it changes;
 *   prompts that can share one need a `key` each, which starts it over too.
 */
export function useJustShown(id: string): () => boolean {
  const shownAt = useRef(Infinity);
  useLayoutEffect(() => {
    shownAt.current = performance.now();
  }, [id]);
  return useCallback(() => performance.now() - shownAt.current < SETTLE_MS, []);
}
