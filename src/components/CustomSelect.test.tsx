/**
 * The select's list, where it stops taking input: it is closed then, and
 * does not come back open once the select takes input again.
 */
import { describe, expect, it } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { CustomSelect } from "./CustomSelect";

const options = [
  { value: "a", label: "Alpha" },
  { value: "b", label: "Beta" },
];

function select(disabled: boolean): React.JSX.Element {
  return (
    <CustomSelect value="a" options={options} onChange={() => undefined} disabled={disabled} />
  );
}

/** The label of the option the keys are at. */
function focused(): string | null {
  return document.querySelector(".custom-select-option-focused")?.textContent ?? null;
}

describe("CustomSelect", () => {
  it("closes its list when it is disabled, and keeps it closed when enabled again", () => {
    const { rerender } = render(select(false));
    const trigger = screen.getByRole("button");
    fireEvent.click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    // The keys move the focus from the selected option to the next.
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    expect(focused()).toBe("Beta");

    rerender(select(true));
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("listbox")).toBeNull();

    rerender(select(false));
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("listbox")).toBeNull();
    // And it opens again on a click, at the selected option, and not where
    // the keys had left the focus before it was disabled.
    fireEvent.click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(focused()).toBe("Alpha");
  });
});
