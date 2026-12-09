/**
 * `useLatest`: a ref that a handler registered once reads, with the value
 * of the render that was put on the page last.
 */
import { describe, expect, it } from "vitest";
import { useEffect } from "react";
import { render } from "@testing-library/react";
import { useLatest } from "./useLatest";

describe("useLatest", () => {
  it("holds the value of the last render, for effects and handlers", () => {
    const seen: number[] = [];
    let read: (() => number) | undefined;
    function Probe({ value }: { value: number }): null {
      const ref = useLatest(value);
      // A handler made once, at the first commit, as a listener is.
      useEffect(() => {
        read = () => ref.current;
      }, [ref]);
      // An effect of each render sees that render's value.
      useEffect(() => {
        seen.push(ref.current);
      });
      return null;
    }
    const { rerender } = render(<Probe value={1} />);
    rerender(<Probe value={2} />);
    rerender(<Probe value={3} />);
    expect(seen).toEqual([1, 2, 3]);
    expect(read?.()).toBe(3);
  });
});
