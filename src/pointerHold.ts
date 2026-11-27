/**
 * What a drag with the library's pointer sensor needs while an item is held,
 * besides the sensor: the session tree's and the command bar's.
 *
 * - **Where the pointer is.** At each move of the primary pointer, and at
 *   the release, by the release's own coordinates: where a drop goes is
 *   where the button is let go, which for a pen or a touch need not be
 *   where the last move was.
 * - **A release the window did not hear of.** A button let go outside the
 *   window, or while another window had the input, never reaches the
 *   sensor, which would then hold the item until the next release, and
 *   drop it there. The first sign of it ends the drag without a drop: a
 *   move of the primary pointer with its button up, a new press, or the
 *   window losing the focus.
 * - **No context menu.** A press of the other button, or the menu key,
 *   while an item is held opens no menu and selects nothing.
 *
 * The listeners are on the window, in the capture phase, so that they come
 * before the sensor's on the document and before the app's own handlers.
 */
import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";

export interface PointerAt {
  x: number;
  y: number;
}

/**
 * Ends the library's drag without a drop, as its sensor does at a
 * `pointercancel` on the document: the library has no call for it. The
 * sensor then has the drag cancelled (`onDragCancel`). Without a drag under
 * way, nothing listens for it.
 */
export function cancelPointerDrag(): void {
  document.dispatchEvent(new Event("pointercancel"));
}

export interface PointerHoldHandlers {
  /** The pointer has moved while the button is held; `pointer` has where to. */
  onMove: () => void;
  /** The release was missed: the caller ends its drag, without a drop. */
  onLost: () => void;
}

/**
 * While `held`, keeps `pointer` at where the primary pointer is and was let
 * go, and ends the drag where its release was missed.
 */
export function usePointerHold(
  held: boolean,
  pointer: RefObject<PointerAt | null>,
  handlers: PointerHoldHandlers,
): void {
  const latest = useRef(handlers);
  useLayoutEffect(() => {
    latest.current = handlers;
  });

  useEffect(() => {
    if (!held) return;
    // Once for a hold: until the caller has rendered without it, a further
    // sign of the same missed release would end the drag again.
    let lost = false;
    const lose = (): void => {
      if (lost) return;
      lost = true;
      latest.current.onLost();
      cancelPointerDrag();
    };
    const handleMove = (e: PointerEvent): void => {
      if (!e.isPrimary) return;
      // The primary button is up: it was let go where the window did not
      // hear it.
      if ((e.buttons & 1) === 0) {
        lose();
        return;
      }
      pointer.current = { x: e.clientX, y: e.clientY };
      latest.current.onMove();
    };
    const handleUp = (e: PointerEvent): void => {
      if (e.isPrimary) pointer.current = { x: e.clientX, y: e.clientY };
    };
    // A press of the primary pointer comes after a release, so this one's
    // was missed. The other button, pressed while the primary one is held,
    // is no press but a move with both buttons down, which goes on. The
    // press itself goes on to whatever it is on, and can pick up an item of
    // its own.
    const handleDown = (e: PointerEvent): void => {
      if (e.isPrimary) lose();
    };
    const handleMenu = (e: Event): void => {
      e.preventDefault();
      e.stopPropagation();
    };
    window.addEventListener("pointermove", handleMove, true);
    window.addEventListener("pointerup", handleUp, true);
    window.addEventListener("pointerdown", handleDown, true);
    window.addEventListener("contextmenu", handleMenu, true);
    window.addEventListener("blur", lose);
    return () => {
      window.removeEventListener("pointermove", handleMove, true);
      window.removeEventListener("pointerup", handleUp, true);
      window.removeEventListener("pointerdown", handleDown, true);
      window.removeEventListener("contextmenu", handleMenu, true);
      window.removeEventListener("blur", lose);
    };
  }, [held, pointer]);
}
