import { describe, expect, it } from "vitest";
import type { FederationTarget } from "@pwragent/shared/contracts/federation";
import { projectSearchFiles } from "../project-search-files";

const remote: FederationTarget = { scope: "remote", instanceId: "peer" };
const thread = { id: "t1", source: "codex" as const, title: "Renew leases" };

describe("projectSearchFiles", () => {
  it("offers the selected local thread", () => {
    expect(projectSearchFiles(undefined, thread, undefined)?.thread)
      .toEqual({ backend: "codex", threadId: "t1", title: "Renew leases" });
  });

  it("never offers a peer's thread, whose files are on the peer", () => {
    const peerThread = { ...thread, federation: { ref: { target: remote } } } as Parameters<typeof projectSearchFiles>[1];
    expect(projectSearchFiles(undefined, peerThread, undefined)).toEqual({ thread: undefined, editorApplication: undefined });
  });

  it("offers projects with no thread selected, and nothing in a window onto a peer", () => {
    expect(projectSearchFiles(undefined, undefined, undefined)).toBeDefined();
    expect(projectSearchFiles(remote, thread, undefined)).toBeUndefined();
  });
});
