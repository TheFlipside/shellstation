import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { useHighlightStore, type HighlightRule } from "../stores/highlightStore";
import { HighlightProfileDialog } from "./HighlightProfileDialog";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(() => Promise.resolve()) }));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

function rule(pattern: string): HighlightRule {
  return { pattern, color: "#00ff00", case_sensitive: true, bold: false };
}

function patternFields(): HTMLElement[] {
  return screen.getAllByPlaceholderText("highlighting.patternLabel");
}

beforeEach(() => {
  useHighlightStore.setState({ slowRules: new Set() });
});

describe("HighlightProfileDialog", () => {
  it("says which rules are not applied, and why, until they are changed", () => {
    useHighlightStore.getState().markSlow(rule("(a+)+$"));
    render(
      <HighlightProfileDialog
        title="t"
        initialName="Cisco"
        initialRules={[rule("up"), rule("(up"), rule("(a+)+$"), rule("")]}
        onSubmit={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    const [fine, invalid, slow, empty] = patternFields();
    expect(fine).toBeValid();
    expect(empty).toBeValid();
    expect(invalid).toBeInvalid();
    expect(invalid).toHaveAccessibleDescription("highlighting.patternInvalid");
    expect(slow).toHaveAccessibleDescription("highlighting.patternSlow");

    fireEvent.change(invalid, { target: { value: "(up)" } });
    fireEvent.change(slow, { target: { value: "a+$" } });
    expect(invalid).toBeValid();
    expect(slow).toBeValid();
    expect(screen.queryByText("highlighting.patternInvalid")).toBeNull();
    expect(screen.queryByText("highlighting.patternSlow")).toBeNull();
  });

  // An import takes any pattern, so a profile that has one can be saved.
  it("saves a rule that is not applied as it is", () => {
    const onSubmit = vi.fn();
    render(
      <HighlightProfileDialog
        title="t"
        initialName="Cisco"
        initialRules={[rule("(up")]}
        onSubmit={onSubmit}
        onCancel={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByText("common.save"));
    expect(onSubmit).toHaveBeenCalledWith("Cisco", [rule("(up")]);
  });
});
