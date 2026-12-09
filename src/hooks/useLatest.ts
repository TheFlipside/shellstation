import { useLayoutEffect, useRef, type RefObject } from "react";

/**
 * A ref that holds `value` as of the last render that was put on the page,
 * for handlers that are registered once and read it when they run, such as
 * the listeners a terminal sets up for its session.
 *
 * The ref is written once the render is committed, in a layout effect, and
 * not during the render itself: a render React throws away, or one not put
 * on the page yet, would otherwise hand its values to handlers that run in
 * the meantime. Layout effects run before every passive effect and every
 * event, so a handler or effect sees the value of the render that is shown.
 * A layout effect of the same component declared before this hook would see
 * the value before; none reads such a ref.
 */
export function useLatest<T>(value: T): RefObject<T> {
  const ref = useRef(value);
  useLayoutEffect(() => {
    ref.current = value;
  });
  return ref;
}
