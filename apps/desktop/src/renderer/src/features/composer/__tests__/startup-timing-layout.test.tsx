import "@testing-library/jest-dom/vitest";
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cssRuleBody } from "../../../styles/__tests__/css-rule-body";
import { StartupTiming } from "../StartupTiming";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

/**
 * The full startup timing ("Submitted … · Owner started … · 7s elapsed") wrapped
 * to a different number of lines as its clock ticked, and could split a time
 * from its AM/PM. A headless Chromium search over pane widths
 * (200–1100px), clocks and step lists found three faults; these checks pin the
 * structure and rules that fixed them. Counterexamples, at the merge base:
 * - 753px pane: 2 lines at 7s, 1 line at 9m 59s, 2 lines at 1h 2m.
 * - 396px pane: "8:53:08 PM" broken across two lines.
 * - 660px pane: the centered step list moved 3px when a step's time grew.
 */
describe("startup timing layout", () => {
  it("puts the ticking clock on its own line, after the times", () => {
    vi.spyOn(Date, "now").mockReturnValue(1_000 + 7_000);
    const { container } = render(<StartupTiming submittedAt={1_000} startedAt={1_040} />);
    const timing = container.querySelector(".startup-timing")!;
    expect([...timing.children].map((child) => child.className))
      .toEqual(["startup-timing__times", "startup-timing__elapsed"]);
    expect(timing.querySelector(".startup-timing__elapsed")).toHaveTextContent(/^7s elapsed$/);
    // Every time sits in a whole-wrapping segment of the times line.
    expect([...container.querySelectorAll("time")].map((time) => time.closest(".startup-timing__times .startup-timing__segment")))
      .not.toContain(null);
  });

  it("keeps the compact form plain for the sidebar row", () => {
    vi.spyOn(Date, "now").mockReturnValue(1_000 + 7_000);
    const { container } = render(<StartupTiming submittedAt={1_000} compact />);
    expect(container.textContent).toBe("Starting · 7s");
    expect(container.querySelector(".startup-timing")).toBeNull();
  });

  it("keeps the rules the layout depends on", () => {
    expect(cssRuleBody(".startup-timing time, .startup-timing__elapsed")).toMatch(/white-space:\s*nowrap/);
    expect(cssRuleBody(".startup-timing")).toMatch(/flex-direction:\s*column/);
    expect(cssRuleBody(".startup-timing__times")).toMatch(/flex-wrap:\s*wrap/);
    expect(cssRuleBody(".thread-startup-steps__time")).toMatch(/min-width:\s*7ch/);
  });
});
