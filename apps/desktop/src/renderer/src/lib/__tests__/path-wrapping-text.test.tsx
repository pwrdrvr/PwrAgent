import { act, render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { cssRuleBody } from "../../styles/__tests__/css-rule-body";
import { DataTooltipLayer } from "../DataTooltipLayer";
import { splitPathSegments } from "../path-wrapping-segments";
import { PathWrappingText } from "../path-wrapping-text";

/**
 * PathWrappingText in the tooltip portal, and the stylesheet that makes its
 * segments the only line breaks in a path. Where the cuts fall is in
 * path-wrapping-segments.property.test.ts.
 */
const SCREENSHOT_PATH =
  "/Users/dev/.codex/worktrees/a1b2c3d4/Harbor/.agents/skills/token-miser-live-test/SKILL.md";

describe("path wrapping text", () => {
  it("renders prose without a path as the plain string", () => {
    const { container } = render(<div>{PathWrappingText({ text: "Plan mode is on" })}</div>);
    expect(container.innerHTML).toBe("<div>Plan mode is on</div>");
  });

  it("shows a data-tooltip path in directory segments with its text unchanged", async () => {
    const tooltip = `${SCREENSHOT_PATH}\nClick to view markdown · Right-click for skill actions`;
    const screen = render(<>
      <button type="button" className="tooltip-target" data-tooltip={tooltip}>Skill</button>
      <DataTooltipLayer />
    </>);
    await act(async () => {
      screen.getByRole("button", { name: "Skill" }).focus();
    });
    const shown = await screen.findByRole("tooltip");
    expect(shown.textContent).toBe(tooltip);
    const segments = [...shown.querySelectorAll(".path-wrapping-text__segment")].map((node) => node.textContent);
    expect(segments).toEqual(splitPathSegments(SCREENSHOT_PATH));
  });

  it("makes each segment the only place a path line can end, without overflow", () => {
    const segment = cssRuleBody(".path-wrapping-text__segment");
    expect(segment).toMatch(/display:\s*inline-block;/);
    expect(segment).toMatch(/max-width:\s*100%;/);
    expect(segment).toMatch(/overflow-wrap:\s*anywhere;/);
    // A word with no break opportunity at all (a hash, one long name) still
    // has to stay inside the tooltip's border.
    expect(cssRuleBody(".viewport-tooltip")).toMatch(/overflow-wrap:\s*break-word;/);
  });
});
