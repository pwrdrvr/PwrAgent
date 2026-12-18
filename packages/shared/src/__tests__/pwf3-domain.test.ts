import { expect, expectTypeOf, it } from "vitest";
import { BranchFlag, collectionNames, inlineWorkspaceLimit, type ThreadIndexRow,
  type BranchEntry, type WorkspaceGitSummary, type ThreadDetailHeader } from "../contracts/pwf3-domain";

it("fixes flag positions and bounds lazy collections", () => {
  expect(BranchFlag).toEqual({ LOCAL: 1, REMOTE: 2, BASE: 4, IN_USE: 8, HANDOFF_PINNED: 16 });
  expect(new Set(collectionNames).size).toBe(10);
  expect(inlineWorkspaceLimit).toBe(16);
  expectTypeOf<keyof BranchEntry>().toEqualTypeOf<"name" | "flags" | "lastCommitAtMs">();
  expectTypeOf<keyof ThreadIndexRow>().toEqualTypeOf<
    "threadId" | "parentThreadId" | "rootThreadId" | "title" | "statusFlags" | "providerKind"
    | "attentionRank" | "updatedAtMs" | "primaryRepoKey" | "linkedRepoCount" | "unreadCount"
    | "pendingRequestCount" | "prBadge" | "queueDepth" | "linkOriginId" | "rowRev" | "backendId"
  >();
  expectTypeOf<keyof WorkspaceGitSummary>().toEqualTypeOf<
    "dirId" | "path" | "repoKey" | "headBranch" | "headShaShort" | "gitFlags"
    | "ahead" | "behind" | "branchCount" | "commitCount" | "gitRev"
  >();
  expectTypeOf<keyof ThreadDetailHeader>().toEqualTypeOf<
    "threadId" | "model" | "executionMode" | "providerSessionState" | "activeLeaseId"
    | "workspaceSummaryCount" | "workspaceSummaries" | "collectionManifest"
  >();
});
