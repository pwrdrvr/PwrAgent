import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { isPwrAgentWorktreeFolderId } from "../app-server/codex-folder-worktrees";

describe("isPwrAgentWorktreeFolderId", () => {
  it("recognizes PwrAgent's creation-time ids and none of the ChatGPT app's", () => {
    const now = Date.UTC(2026, 11, 23);
    fc.assert(fc.property(fc.integer({ min: Date.UTC(2025, 1, 1), max: now }), (created) => {
      expect(isPwrAgentWorktreeFolderId(created.toString(36), now)).toBe(true);
    }));
    fc.assert(fc.property(fc.integer({ min: 0, max: 0xffff }), (id) => {
      expect(isPwrAgentWorktreeFolderId(id.toString(16).padStart(4, "0"), now)).toBe(false);
    }));
    for (const id of ["recovery", "zzzzzzzz", "00000000", "MU2VELSJ", ""]) expect(isPwrAgentWorktreeFolderId(id, now)).toBe(false);
  });
});
