import { expect, it, vi } from "vitest";
import { PendingServerRequests } from "../app-server/pending-server-requests";
import type { PendingServerRequest } from "../app-server/backend-registry-types";

function card(requestId: string, serverName: string, elicitationId: string): PendingServerRequest {
  return {
    backend: "codex", owner: { backend: "claude", threadId: "child", turnId: "review", elicitationId },
    notification: { method: "mcpServer/elicitation/request", params: {
      threadId: "parent", turnId: "review", requestId, serverName, mode: "url", message: "Sign in", url: "https://example.test/",
    } },
    resolve: vi.fn(), reject: vi.fn(),
  };
}

it("preserves card order on replacement and drops obsolete completion identities", () => {
  const pending = new PendingServerRequests();
  const older = card("first", "files", "old");
  const newer = card("second", "issues", "old");
  pending.set("first", older);
  pending.set("second", newer);
  const replaced = card("first", "files", "new");
  pending.set("first", replaced);
  expect(pending.latestFor("codex", "parent")).toBe(newer);
  expect([...pending.completions("claude", "child", { serverName: "files", elicitationId: "old" })]).toEqual([]);
  // An unscoped legacy completion accepts either its request ID or its elicitation ID.
  expect(pending.completions("claude", "child", { requestId: "second", elicitationId: "new" }))
    .toEqual(new Set(["first", "second"]));
  expect(pending.completions("claude", "child", { serverName: "files", requestId: "second", elicitationId: "new" }))
    .toEqual(new Set(["first"]));
  expect(pending.forEndedTurn("claude", "child", "review")).toEqual(new Set(["first", "second"]));
  pending.delete("second");
  expect(pending.latestFor("codex", "parent")).toBe(replaced);
  pending.clear();
  expect(pending.latestFor("codex", "parent")).toBeUndefined();
  expect(pending.forEndedTurn("claude", "child", "review")).toBeUndefined();
  expect(pending.completions("claude", "child", { elicitationId: "new" }).size).toBe(0);
});
