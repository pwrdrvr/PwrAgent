import "@testing-library/jest-dom/vitest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { REVEAL_HIGHLIGHT_MS, flashRevealed } from "../settings-reveal";

afterEach(() => {
  vi.useRealTimers();
});

describe("flashRevealed", () => {
  it("restarts the outline on a second reveal instead of letting the first timer clear it", () => {
    vi.useFakeTimers();
    const element = document.createElement("div");
    flashRevealed(element);
    vi.advanceTimersByTime(REVEAL_HIGHLIGHT_MS - 400);
    flashRevealed(element);
    vi.advanceTimersByTime(800);
    expect(element).toHaveAttribute("data-search-revealed");
    vi.advanceTimersByTime(REVEAL_HIGHLIGHT_MS);
    expect(element).not.toHaveAttribute("data-search-revealed");
  });
});

describe("a field that renders after its card was revealed", () => {
  it("still takes the reveal over: focus and outline move to the field", async () => {
    const { render, act } = await import("@testing-library/react");
    const { SettingsRevealProvider } = await import("../settings-reveal");
    const { SettingsField, SettingsSection, SettingsSectionStack } = await import("../SettingsLayout");
    const claimed = new Set<string>();
    const claim = (key: string) => (claimed.has(key) ? false : (claimed.add(key), true));
    const request = { id: 1, kind: "field" as const, label: "Late field", sectionSlug: "late-card", sectionFallback: true };
    const view = (withField: boolean) => (
      <SettingsRevealProvider claim={claim} request={request}>
        <SettingsSectionStack aria-label="Pane" paneId="pane">
          <SettingsSection sectionId="late-card" title="Late card">
            {withField ? <SettingsField layout="trailing" label="Late field" control={<input aria-label="Late input" />} /> : null}
          </SettingsSection>
        </SettingsSectionStack>
      </SettingsRevealProvider>
    );
    const { rerender, container } = render(view(false));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    // The card stood in for the field.
    expect(container.querySelector("section.settings-panel")).toHaveAttribute("data-search-revealed");
    rerender(view(true));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
    expect(container.querySelector(".settings-field")).toHaveAttribute("data-search-revealed");
    expect(container.querySelector("input")).toHaveFocus();
  });
});
