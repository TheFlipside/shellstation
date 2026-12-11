import { useCallback, useLayoutEffect, useRef, type RefObject } from "react";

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
 * before anyone has seen it. What such a click or key would do is the
 * prompt's to leave undone, by what this tells. The press of a click does one
 * thing more, which is left undone here: it takes the focus to what is
 * pressed. A prompt's field would lose it, and a button that has it would be
 * pressed by the next Enter.
 *
 * @param box - the prompt's box, in its overlay.
 * @param id - what the prompt is for. The time starts over where it changes;
 *   prompts that can share one need a `key` each, which starts it over too.
 */
export function useJustShown(box: RefObject<HTMLElement | null>, id: string): () => boolean {
  const shownAt = useRef(Infinity);
  useLayoutEffect(() => {
    shownAt.current = performance.now();
  }, [id]);
  const justShown = useCallback(() => performance.now() - shownAt.current < SETTLE_MS, []);
  useLayoutEffect(() => {
    // At the document, as the next prompt's box can be smaller, and the
    // click beside it. Only for this prompt: another dialog can lie over it.
    const keepFocus = (event: MouseEvent): void => {
      const overlay = box.current?.closest(".dialog-overlay");
      if (overlay?.contains(event.target as Node) === true && justShown()) event.preventDefault();
    };
    document.addEventListener("mousedown", keepFocus, true);
    return () => {
      document.removeEventListener("mousedown", keepFocus, true);
    };
  }, [box, justShown]);
  return justShown;
}
