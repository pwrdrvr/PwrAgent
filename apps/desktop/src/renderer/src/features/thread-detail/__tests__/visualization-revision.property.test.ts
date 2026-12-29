import fc from "fast-check";
import { expect, it } from "vitest";
import { nextShownState, type FilePreviewLoadState } from "../useFilePreviewRead";

it("keeps the last successful revision through loading and errors", () => {
  fc.assert(fc.property(fc.array(fc.boolean(), { maxLength: 24 }), (failures) => {
    const loaded = (index: number) => ({
      status: "loaded", content: "same chart", loadedRevision: String(index),
    } as const);
    let shown: FilePreviewLoadState = loaded(0);
    let lastSuccess = 0;
    for (const [index, failed] of failures.entries()) {
      expect(nextShownState(shown, { status: "loading" })).toBe(shown);
      shown = nextShownState(shown, failed ? { status: "error", error: "Offline" } : loaded(index + 1));
      if (!failed) lastSuccess = index + 1;
      expect(shown).toEqual({ ...loaded(lastSuccess), ...(failed ? { refreshError: "Offline" } : {}) });
    }
  }), { numRuns: 30 });
});
