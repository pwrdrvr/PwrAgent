import { describe, expect, it } from "vitest";
import { shouldShowUnpinnedDivider, type UnpinnedDividerInput } from "../unpinned-divider";

/**
 * The Unpinned divider appears only when it separates the unpinned rows from
 * pins or is the only way back to them. The input space is small, so every
 * combination is checked against the rules in words. A Snoozed or Settled
 * section is not an input: it never draws the divider on its own (the
 * rendered and model tests check that through `DirectoriesList`).
 */

const kinds: UnpinnedDividerInput["kind"][] = ["directory", "workspace", "unlinked"];
const inputs: UnpinnedDividerInput[] = kinds.flatMap((kind) =>
  [true, false].flatMap((hasUnpinnedRows) =>
    [0, 1].flatMap((pinnedRootCount) =>
      [true, false, undefined].flatMap((collapsed) =>
        [true, false].map((reopenedFromDivider) => ({
          kind,
          hasUnpinnedRows,
          pinnedRootCount,
          collapsed,
          reopenedFromDivider,
        }))))));

const named = inputs.filter((input) => input.kind !== "unlinked" && input.hasUnpinnedRows);

describe("shouldShowUnpinnedDivider", () => {
  it("never draws a divider over no unpinned rows, or in the unlinked bucket", () => {
    for (const input of inputs) {
      if (input.kind === "unlinked" || !input.hasUnpinnedRows) {
        expect(shouldShowUnpinnedDivider(input), JSON.stringify(input)).toBe(false);
      }
    }
  });

  it("keeps folded unpinned rows reachable", () => {
    for (const input of named.filter(({ collapsed }) => collapsed === true)) {
      expect(shouldShowUnpinnedDivider(input), JSON.stringify(input)).toBe(true);
    }
  });

  it("separates unpinned rows from pins", () => {
    for (const input of named.filter(({ pinnedRootCount }) => pinnedRootCount > 0)) {
      expect(shouldShowUnpinnedDivider(input), JSON.stringify(input)).toBe(true);
    }
  });

  it("keeps the divider the operator just opened the section from", () => {
    for (const input of named.filter(({ reopenedFromDivider }) => reopenedFromDivider)) {
      expect(shouldShowUnpinnedDivider(input), JSON.stringify(input)).toBe(true);
    }
  });

  it("draws nothing when an open project has no pins", () => {
    const open = named.filter((input) =>
      input.collapsed !== true
      && input.pinnedRootCount === 0
      && !input.reopenedFromDivider);
    // Directory and workspace, each with a saved open fold or none.
    expect(open).toHaveLength(4);
    for (const input of open) {
      expect(shouldShowUnpinnedDivider(input), JSON.stringify(input)).toBe(false);
    }
  });
});
