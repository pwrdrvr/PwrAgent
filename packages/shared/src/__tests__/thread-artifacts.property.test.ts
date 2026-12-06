import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type {
  AppServerThreadActivityEntry,
  AppServerThreadArtifactChange,
  AppServerThreadArtifactRef,
  AppServerThreadEntry,
} from "../contracts/normalized-app-server";
import {
  collectThreadArtifacts,
  collectTurnArtifactsByTurn,
  countChangesArtifacts,
  extractCodeArtifactUuid,
  formatArtifactVersion,
  formatShortArtifactUrl,
  httpsArtifactUrl,
} from "../thread-artifacts";

const UUIDS = [
  "483c1a30-1111-4222-8333-444444444444",
  "630f38d3-9e88-4301-bf28-0d6e5f81bd5b",
  "9a1b2c3d-0000-4000-a000-111111111111",
  "f0e1d2c3-aaaa-4bbb-8ccc-222222222222",
] as const;

const SLUGS = [
  "9vMQKXLMcp8phcnzjsJaUk",
  "DEUQW4g8qq7csZHvDLZKyt",
  "q7Rk2x9LpM3nW8zB",
  "Hd81xK9mQ2vR4tY",
] as const;

const TITLES = [
  "PwrGit",
  "Sidebar Density Comparison",
  "Release Notes 1.6.4",
  "Download Stats",
] as const;

type SyntheticArtifactOp = {
  artifactIndex: number;
  turnIndex: number;
  change: AppServerThreadArtifactChange;
  urlForm: "canonical" | "codeUuid";
  includeArtifactId: boolean;
  includeTitle: boolean;
  version?: string;
  pageName?: string;
  collapsed: boolean;
};

function canonicalUrlFor(index: number): string {
  return `https://claude.ai/artifact/${SLUGS[index]}`;
}

function codeUuidUrlFor(index: number): string {
  return `https://claude.ai/code/artifact/${UUIDS[index]}`;
}

function makeActivityEntry(
  op: SyntheticArtifactOp,
  seq: number,
): AppServerThreadActivityEntry {
  const url = op.urlForm === "canonical"
    ? canonicalUrlFor(op.artifactIndex)
    : codeUuidUrlFor(op.artifactIndex);
  const id = op.includeArtifactId ? UUIDS[op.artifactIndex] : undefined;
  const title = op.includeTitle ? TITLES[op.artifactIndex] : undefined;
  const ref: AppServerThreadArtifactRef = {
    ...(id ? { id } : {}),
    url,
    ...(title ? { title } : {}),
    ...(op.version ? { version: op.version } : {}),
    change: op.change,
    ...(op.pageName ? { pageName: op.pageName } : {}),
    touchedAt: 1_700_000_000_000 + seq * 1_000,
  };
  const turnId = `turn-${op.turnIndex}`;
  const detail = {
    id: `detail-${seq}`,
    kind: (op.change === "read" || op.change === "opened" ? "read" : "write") as "read" | "write",
    label: `${op.change} ${title ?? "artifact"}`,
    ...(op.change === "deleted" ? {} : { url }),
    status: "completed" as const,
    artifact: {
      ...(id ? { id } : {}),
      url,
      ...(title ? { title } : {}),
      ...(op.version ? { version: op.version } : {}),
      change: op.change,
      ...(op.pageName ? { pageName: op.pageName } : {}),
    },
  };
  return {
    type: "activity",
    id: `act-${seq}`,
    summary: detail.label,
    createdAt: 1_700_000_000_000 + seq * 1_000,
    status: "completed",
    details: op.collapsed ? [] : [detail],
    artifacts: [ref],
    ...(op.collapsed
      ? {
          detailsRef: {
            backend: "claude" as const,
            threadId: "thread-1",
            turnId,
            entryId: `act-${seq}`,
            revision: `rev-${seq}`,
          },
        }
      : {}),
    turn: {
      id: turnId,
      status: "completed",
      startedAt: 1_700_000_000_000 + op.turnIndex * 10_000,
      completedAt: 1_700_000_000_000 + op.turnIndex * 10_000 + 5_000,
    },
  };
}

const artifactOpArb: fc.Arbitrary<SyntheticArtifactOp> = fc.record({
  artifactIndex: fc.integer({ min: 0, max: UUIDS.length - 1 }),
  turnIndex: fc.integer({ min: 1, max: 5 }),
  change: fc.constantFrom<AppServerThreadArtifactChange>(
    "created",
    "updated",
    "unchanged",
    "read",
    "opened",
    "deleted",
    "touched",
  ),
  urlForm: fc.constantFrom<"canonical" | "codeUuid">("canonical", "codeUuid"),
  includeArtifactId: fc.boolean(),
  includeTitle: fc.boolean(),
  version: fc.option(fc.integer({ min: 1, max: 99 }).map(String), { nil: undefined }),
  pageName: fc.option(fc.constantFrom("UX Review", "Overview", "Metrics"), { nil: undefined }),
  collapsed: fc.boolean(),
});

describe("thread artifacts", () => {
  it("merges the two URL forms from thread cd8de13d (code/artifact UUID read + artifact/id publish)", () => {
    const uuid = "483c1a30-9f8e-4c12-b012-123456789abc";
    const entries: AppServerThreadEntry[] = [
      {
        type: "activity",
        id: "read-1",
        summary: "Read PwrGit",
        createdAt: 1000,
        status: "completed",
        details: [{
          id: "read-1",
          kind: "read",
          label: "Read PwrGit",
          url: `https://claude.ai/code/artifact/${uuid}`,
          status: "completed",
          artifact: {
            url: `https://claude.ai/code/artifact/${uuid}`,
            title: "PwrGit",
            change: "read",
          },
        }],
        turn: { id: "turn-1", status: "completed", completedAt: 1500 },
      },
      {
        type: "activity",
        id: "pub-1",
        summary: "Updated PwrGit · v48",
        createdAt: 2000,
        status: "completed",
        details: [{
          id: "pub-1",
          kind: "write",
          label: "Updated PwrGit · v48",
          url: "https://claude.ai/artifact/9vMQKXLMcp8phcnzjsJaUk",
          status: "completed",
          artifact: {
            id: uuid,
            url: "https://claude.ai/artifact/9vMQKXLMcp8phcnzjsJaUk",
            title: "PwrGit",
            version: "48",
            pageName: "Upstream Tags After Moving On – UX Review",
            change: "updated",
          },
        }],
        turn: { id: "turn-2", status: "completed", completedAt: 2500 },
      },
      {
        type: "activity",
        id: "pub-2",
        summary: "Updated PwrGit · v49",
        createdAt: 3000,
        status: "completed",
        details: [],
        detailsRef: {
          backend: "claude",
          threadId: "cd8de13d",
          turnId: "turn-2",
          entryId: "pub-2",
          revision: "rev-2",
        },
        artifacts: [{
          id: uuid,
          url: "https://claude.ai/artifact/9vMQKXLMcp8phcnzjsJaUk",
          title: "PwrGit",
          version: "49",
          pageName: "Upstream Tags After Moving On – UX Review",
          change: "updated",
          touchedAt: 3000,
        }],
        turn: { id: "turn-2", status: "completed", completedAt: 3500 },
      },
    ];

    const details = collectThreadArtifacts(entries);
    expect(details).toEqual([{
      key: uuid,
      id: uuid,
      url: "https://claude.ai/artifact/9vMQKXLMcp8phcnzjsJaUk",
      title: "PwrGit",
      state: "updated",
      version: "v49",
      pageName: "Upstream Tags After Moving On – UX Review",
      touchedAt: 3000,
      lastTurnId: "turn-2",
      lastTurnTimeMs: 3500,
    }]);
    expect(countChangesArtifacts(details)).toBe(1);

    const byTurn = collectTurnArtifactsByTurn(entries);
    expect(byTurn.get("turn-1")).toBeUndefined();
    expect(byTurn.get("turn-2")).toEqual([{
      key: uuid,
      id: uuid,
      url: "https://claude.ai/artifact/9vMQKXLMcp8phcnzjsJaUk",
      title: "PwrGit",
      verb: "updated",
      version: "v49",
      pageName: "Upstream Tags After Moving On – UX Review",
    }]);
  });

  it("enforces section 06 rules for unchanged, auxiliary touches, read, open, and delete", () => {
    const urlA = "https://claude.ai/artifact/9vMQKXLMcp8phcnzjsJaUk";
    const urlB = "https://claude.ai/artifact/DEUQW4g8qq7csZHvDLZKyt";
    const urlC = "https://claude.ai/artifact/q7Rk2x9LpM3nW8zB";
    const entries: AppServerThreadEntry[] = [
      // Auxiliary touch before any publish never creates an entry.
      {
        type: "activity",
        id: "pin-unknown",
        summary: "Pinned an artifact",
        createdAt: 100,
        status: "completed",
        details: [],
        artifacts: [{ url: urlB, change: "touched", touchedAt: 100 }],
        turn: { id: "t1", status: "completed" },
      },
      // Unchanged publish creates neither turn card nor Details entry.
      {
        type: "activity",
        id: "unchanged-1",
        summary: "Published PwrGit · no changes",
        createdAt: 200,
        status: "completed",
        details: [],
        artifacts: [{ url: urlA, title: "PwrGit", change: "unchanged", touchedAt: 200 }],
        turn: { id: "t1", status: "completed" },
      },
      // Open creates a verb-less turn card row, but no Details entry.
      {
        type: "activity",
        id: "open-1",
        summary: "Opened Deck",
        createdAt: 300,
        status: "completed",
        details: [],
        artifacts: [{ url: urlC, title: "Deck", change: "opened", touchedAt: 300 }],
        turn: { id: "t1", status: "completed" },
      },
      // Publish creates entry A.
      {
        type: "activity",
        id: "pub-a",
        summary: "Published PwrGit",
        createdAt: 400,
        status: "completed",
        details: [],
        artifacts: [{ url: urlA, title: "PwrGit", change: "created", touchedAt: 400 }],
        turn: { id: "t2", status: "completed" },
      },
      // Auxiliary touch on existing entry A bumps its time and lastTurnId without changing state.
      {
        type: "activity",
        id: "upload-a",
        summary: "Uploaded a file to an artifact",
        createdAt: 500,
        status: "completed",
        details: [],
        artifacts: [{ url: urlA, change: "touched", touchedAt: 500 }],
        turn: { id: "t3", status: "completed" },
      },
      // Read of already-published A merges and does not downgrade it to read.
      {
        type: "activity",
        id: "read-a",
        summary: "Read PwrGit",
        createdAt: 600,
        status: "completed",
        details: [],
        artifacts: [{ url: urlA, title: "PwrGit", change: "read", touchedAt: 600 }],
        turn: { id: "t4", status: "completed" },
      },
      // Read of B creates quiet uncounted Read entry.
      {
        type: "activity",
        id: "read-b",
        summary: "Read Spec",
        createdAt: 700,
        status: "completed",
        details: [],
        artifacts: [{ url: urlB, title: "Spec", change: "read", touchedAt: 700 }],
        turn: { id: "t4", status: "completed" },
      },
      // Delete of A strikes it through and drops its link.
      {
        type: "activity",
        id: "del-a",
        summary: "Deleted PwrGit",
        createdAt: 800,
        status: "completed",
        details: [],
        artifacts: [{ url: urlA, title: "PwrGit", change: "deleted", touchedAt: 800 }],
        turn: { id: "t5", status: "completed" },
      },
    ];

    const details = collectThreadArtifacts(entries);
    expect(details).toEqual([
      {
        key: urlA,
        title: "PwrGit",
        state: "deleted",
        touchedAt: 800,
        lastTurnId: "t5",
        lastTurnTimeMs: 800,
      },
      {
        key: urlB,
        url: urlB,
        title: "Spec",
        state: "read",
        touchedAt: 700,
        lastTurnId: "t4",
        lastTurnTimeMs: 700,
      },
    ]);
    expect(details[0]?.url).toBeUndefined();
    expect(countChangesArtifacts(details)).toBe(0);

    const byTurn = collectTurnArtifactsByTurn(entries);
    expect(byTurn.get("t1")).toEqual([{
      key: urlC,
      url: urlC,
      title: "Deck",
    }]);
    expect(byTurn.get("t2")).toEqual([{
      key: urlA,
      url: urlA,
      title: "PwrGit",
      verb: "new",
    }]);
    expect(byTurn.get("t3")).toBeUndefined();
    expect(byTurn.get("t4")).toBeUndefined();
    expect(byTurn.get("t5")).toBeUndefined();
  });

  it("extracts UUIDs, normalizes versions, and formats short URLs", () => {
    expect(extractCodeArtifactUuid("https://claude.ai/code/artifact/483C1A30-1111-4222-8333-444444444444"))
      .toBe("483c1a30-1111-4222-8333-444444444444");
    expect(extractCodeArtifactUuid("https://claude.ai/artifact/9vMQKXLMcp8phcnzjsJaUk")).toBeUndefined();
    expect(formatArtifactVersion("49")).toBe("v49");
    expect(formatArtifactVersion("v49")).toBe("v49");
    expect(formatArtifactVersion("V3")).toBe("v3");
    expect(formatShortArtifactUrl("https://claude.ai/artifact/q7Rk2x9LpM3nW8zB")).toBe("claude.ai/artifact/q7Rk2…");
    expect(httpsArtifactUrl("http://claude.ai/artifact/abc")).toBeUndefined();
    expect(httpsArtifactUrl("https://user:pass@claude.ai/artifact/abc")).toBeUndefined();
  });

  it("property: two URL forms with shared artifact_id collapse into one Details entry, survive collapse, and obey counts and turn-card rules", () => {
    fc.assert(
      fc.property(
        fc.array(artifactOpArb, { minLength: 1, maxLength: 30, size: "max" }),
        (ops) => {
          // Ensure every canonical-URL op also carries artifact_id when testing
          // cross-URL identity merging (as Claude's publish results do).
          const entries = ops.map((op, index) =>
            makeActivityEntry(
              op.urlForm === "canonical" ? { ...op, includeArtifactId: true } : op,
              index + 1,
            ),
          );
          const uncollapsedEntries = ops.map((op, index) =>
            makeActivityEntry(
              op.urlForm === "canonical"
                ? { ...op, includeArtifactId: true, collapsed: false }
                : { ...op, collapsed: false },
              index + 1,
            ),
          );

          const details = collectThreadArtifacts(entries);
          const uncollapsedDetails = collectThreadArtifacts(uncollapsedEntries);
          // Collapsed detailsRef entries produce identical results to inline details.
          expect(details).toEqual(uncollapsedDetails);

          // At most one Details row per distinct artifact identity.
          const ids = details.map((item) => item.id).filter(Boolean);
          expect(new Set(ids).size).toBe(ids.length);
          expect(details.length).toBeLessThanOrEqual(UUIDS.length);

          // Deleted rows never expose a link; non-deleted rows always expose an https link.
          for (const item of details) {
            if (item.state === "deleted") {
              expect(item.url).toBeUndefined();
            } else {
              expect(httpsArtifactUrl(item.url)).toBe(item.url);
            }
          }

          // Changes count counts only published and updated rows (never read or deleted).
          const expectedCount = details.filter(
            (item) => item.state === "published" || item.state === "updated",
          ).length;
          expect(countChangesArtifacts(details)).toBe(expectedCount);

          // Auxiliary touches, unchanged, and opened alone never create Details entries.
          for (const item of details) {
            const matchingOps = ops.filter(
              (op) => UUIDS[op.artifactIndex] === item.id,
            );
            expect(
              matchingOps.some((op) =>
                op.change === "created"
                || op.change === "updated"
                || op.change === "read"
                || op.change === "deleted",
              ),
            ).toBe(true);
          }

          // Turn cards survive collapse identically, deduplicate per turn, and
          // never include read-only, touched, unchanged-only, or same-turn deleted rows.
          const byTurn = collectTurnArtifactsByTurn(entries);
          const uncollapsedByTurn = collectTurnArtifactsByTurn(uncollapsedEntries);
          expect(byTurn).toEqual(uncollapsedByTurn);

          for (const [turnId, turnItems] of byTurn) {
            const turnKeys = turnItems.map((item) => item.key);
            expect(new Set(turnKeys).size).toBe(turnKeys.length);
            for (const item of turnItems) {
              expect(httpsArtifactUrl(item.url)).toBe(item.url);
              const turnNumber = Number(turnId.replace("turn-", ""));
              const turnOps = ops.filter(
                (op) =>
                  op.turnIndex === turnNumber
                  && UUIDS[op.artifactIndex] === item.id,
              );
              expect(
                turnOps.some((op) =>
                  op.change === "created"
                  || op.change === "updated"
                  || op.change === "opened",
                ),
              ).toBe(true);
              expect(turnOps.at(-1)?.change).not.toBe("deleted");
            }
          }
        },
      ),
    );
  });

  it("property: cross-URL bridge merges previously separate read-by-canonical and read-by-uuid entries when a publish connects them", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: UUIDS.length - 1 }),
        fc.boolean(),
        (index, canonicalFirst) => {
          const uuid = UUIDS[index]!;
          const canonical = canonicalUrlFor(index);
          const codeUuid = codeUuidUrlFor(index);
          const firstUrl = canonicalFirst ? canonical : codeUuid;
          const secondUrl = canonicalFirst ? codeUuid : canonical;
          const entries: AppServerThreadEntry[] = [
            {
              type: "activity",
              id: "r1",
              summary: "Read",
              createdAt: 100,
              status: "completed",
              details: [],
              artifacts: [{ url: firstUrl, change: "read", touchedAt: 100 }],
              turn: { id: "t1", status: "completed" },
            },
            {
              type: "activity",
              id: "r2",
              summary: "Read",
              createdAt: 200,
              status: "completed",
              details: [],
              artifacts: [{ url: secondUrl, change: "read", touchedAt: 200 }],
              turn: { id: "t1", status: "completed" },
            },
            {
              type: "activity",
              id: "p1",
              summary: "Updated",
              createdAt: 300,
              status: "completed",
              details: [],
              artifacts: [{
                id: uuid,
                url: canonical,
                title: TITLES[index],
                version: "7",
                change: "updated",
                touchedAt: 300,
              }],
              turn: { id: "t2", status: "completed" },
            },
          ];

          const details = collectThreadArtifacts(entries);
          expect(details).toHaveLength(1);
          expect(details[0]).toMatchObject({
            id: uuid,
            url: canonical,
            title: TITLES[index],
            state: "updated",
            version: "v7",
          });
        },
      ),
    );
  });

  it("preserves prior title and newer publish verb/version/page when bridging two URL forms in turn cards", () => {
    const uuid = "483c1a30-1111-4222-8333-444444444444";
    const codeUrl = `https://claude.ai/code/artifact/${uuid}`;
    const canonicalUrl = "https://claude.ai/artifact/9vMQKXLMcp8phcnzjsJaUk";

    // Case 1: Earlier turn reads canonical URL with a title and another read
    // touches `/code/artifact/{uuid}` without a title; a later untitled open
    // carrying both id and canonical URL bridges them without losing the title.
    const crossTurnEntries: AppServerThreadEntry[] = [
      {
        type: "activity",
        id: "r-canon",
        summary: "Read PwrGit",
        createdAt: 100,
        status: "completed",
        details: [],
        artifacts: [{ url: canonicalUrl, title: "PwrGit", change: "read", touchedAt: 100 }],
        turn: { id: "t1", status: "completed" },
      },
      {
        type: "activity",
        id: "r-code",
        summary: "Read an artifact",
        createdAt: 200,
        status: "completed",
        details: [],
        artifacts: [{ url: codeUrl, change: "read", touchedAt: 200 }],
        turn: { id: "t1", status: "completed" },
      },
      {
        type: "activity",
        id: "open-bridge",
        summary: "Opened an artifact",
        createdAt: 300,
        status: "completed",
        details: [],
        artifacts: [{ id: uuid, url: canonicalUrl, change: "opened", touchedAt: 300 }],
        turn: { id: "t2", status: "completed" },
      },
    ];
    const crossTurn = collectTurnArtifactsByTurn(crossTurnEntries).get("t2");
    expect(crossTurn).toEqual([{
      key: uuid,
      id: uuid,
      url: canonicalUrl,
      title: "PwrGit",
    }]);

    // Case 2: Within one turn, an earlier created publish on `/code/artifact/{uuid}`
    // and a newer updated publish on canonical URL (without id) are bridged by an
    // opened call carrying both id and canonical URL; the merged row keeps the
    // earlier first-touched slot while adopting the newer publish's verb/version/page/title.
    const sameTurnEntries: AppServerThreadEntry[] = [
      {
        type: "activity",
        id: "pub-1",
        summary: "Published Draft",
        createdAt: 100,
        status: "completed",
        details: [],
        artifacts: [{ url: codeUrl, title: "Draft", change: "created", touchedAt: 100 }],
        turn: { id: "t3", status: "completed" },
      },
      {
        type: "activity",
        id: "other-open",
        summary: "Opened Other",
        createdAt: 150,
        status: "completed",
        details: [],
        artifacts: [{
          url: "https://claude.ai/artifact/other123",
          title: "Other",
          change: "opened",
          touchedAt: 150,
        }],
        turn: { id: "t3", status: "completed" },
      },
      {
        type: "activity",
        id: "pub-2",
        summary: "Updated PwrGit",
        createdAt: 200,
        status: "completed",
        details: [],
        artifacts: [{
          url: canonicalUrl,
          title: "PwrGit",
          version: "v49",
          pageName: "Overview",
          change: "updated",
          touchedAt: 200,
        }],
        turn: { id: "t3", status: "completed" },
      },
      {
        type: "activity",
        id: "open-2",
        summary: "Opened PwrGit",
        createdAt: 250,
        status: "completed",
        details: [],
        artifacts: [{ id: uuid, url: canonicalUrl, change: "opened", touchedAt: 250 }],
        turn: { id: "t3", status: "completed" },
      },
    ];
    const sameTurn = collectTurnArtifactsByTurn(sameTurnEntries).get("t3");
    expect(sameTurn).toEqual([
      {
        key: uuid,
        id: uuid,
        url: canonicalUrl,
        title: "PwrGit",
        verb: "updated",
        version: "v49",
        pageName: "Overview",
      },
      {
        key: "https://claude.ai/artifact/other123",
        url: "https://claude.ai/artifact/other123",
        title: "Other",
      },
    ]);
  });

  it("keeps a newer publish over an older deleted record when bridged and refreshes untitled fallback titles on canonical URL upgrades", () => {
    const uuid = "483c1a30-1111-4222-8333-444444444444";
    const codeUrl = `https://claude.ai/code/artifact/${uuid}`;
    const canonicalUrl = "https://claude.ai/artifact/9vMQKXLMcp8phcnzjsJaUk";

    // Wiggle 1: older delete on `/code/artifact/{uuid}` bridged with a newer
    // update on canonical URL must keep the newer update rather than letting
    // the stale deleted state win.
    const revived = collectThreadArtifacts([
      {
        type: "activity",
        id: "del-1",
        summary: "Deleted PwrGit",
        createdAt: 100,
        status: "completed",
        details: [],
        artifacts: [{ url: codeUrl, title: "PwrGit", change: "deleted", touchedAt: 100 }],
        turn: { id: "t1", status: "completed", completedAt: 100 },
      },
      {
        type: "activity",
        id: "upd-2",
        summary: "Updated PwrGit",
        createdAt: 200,
        status: "completed",
        details: [],
        artifacts: [{ url: canonicalUrl, title: "PwrGit", version: "v5", change: "updated", touchedAt: 200 }],
        turn: { id: "t2", status: "completed", completedAt: 200 },
      },
      {
        type: "activity",
        id: "read-bridge",
        summary: "Read PwrGit",
        createdAt: 300,
        status: "completed",
        details: [],
        artifacts: [{ id: uuid, url: canonicalUrl, title: "PwrGit", change: "read", touchedAt: 300 }],
        turn: { id: "t3", status: "completed", completedAt: 300 },
      },
    ]);
    expect(revived).toHaveLength(1);
    expect(revived[0]).toMatchObject({
      id: uuid,
      url: canonicalUrl,
      state: "updated",
      version: "v5",
      touchedAt: 200,
      lastTurnId: "t2",
    });

    // Wiggle 2: untitled artifact upgrading from `/code/artifact/{uuid}` to
    // canonical URL refreshes its fallback title in both Details and turn cards.
    const upgradedEntries: AppServerThreadEntry[] = [
      {
        type: "activity",
        id: "c1",
        summary: "Published",
        createdAt: 100,
        status: "completed",
        details: [],
        artifacts: [{ url: codeUrl, change: "created", touchedAt: 100 }],
        turn: { id: "t1", status: "completed", completedAt: 100 },
      },
      {
        type: "activity",
        id: "c2",
        summary: "Updated",
        createdAt: 200,
        status: "completed",
        details: [],
        artifacts: [{ id: uuid, url: canonicalUrl, change: "updated", version: "v2", touchedAt: 200 }],
        turn: { id: "t1", status: "completed", completedAt: 200 },
      },
    ];
    expect(collectThreadArtifacts(upgradedEntries)[0]?.title).toBe("claude.ai/artifact/9vMQK…");
    expect(collectTurnArtifactsByTurn(upgradedEntries).get("t1")?.[0]?.title).toBe("claude.ai/artifact/9vMQK…");
  });

  // Page-link model. A design-canvas publish names the page it changed and
  // links to it (`…#page-<name>`). The rule: a link names the page its row
  // names. For the Details record that is the latest publish's page; for a
  // turn card it is the latest publish in that turn. Reads, touches and opens
  // leave the page alone, and either URL form can carry any event.
  type PageLinkOp = {
    kind: "publish" | "read" | "touched" | "opened" | "deleted";
    form: "canonical" | "codeUuid";
    /** Without the artifact id, a canonical link joins other events only through a bridge. */
    withId?: boolean;
    created?: boolean;
    page?: "Upstream-Tags" | "Published-Tags";
    turn: 1 | 2;
  };
  const pageLinkOpArb: fc.Arbitrary<PageLinkOp> = fc.record({
    kind: fc.constantFrom("publish" as const, "publish" as const, "read" as const, "touched" as const, "opened" as const, "deleted" as const),
    form: fc.constantFrom("canonical" as const, "codeUuid" as const),
    page: fc.option(fc.constantFrom("Upstream-Tags" as const, "Published-Tags" as const), { nil: undefined }),
    turn: fc.constantFrom(1 as const, 2 as const),
    withId: fc.boolean(),
    created: fc.boolean(),
  }).map((op) => (op.kind === "publish" ? op : { ...op, page: undefined }));

  const pageLinkEntry = (op: PageLinkOp, seq: number): AppServerThreadActivityEntry => {
    const base = op.form === "canonical" ? canonicalUrlFor(0) : codeUuidUrlFor(0);
    const url = op.page ? `${base}#page-${op.page}` : base;
    const change: AppServerThreadArtifactChange = op.kind === "publish" ? (op.created ? "created" : "updated") : op.kind;
    const ref: AppServerThreadArtifactRef = {
      ...(op.withId === false ? {} : { id: UUIDS[0] }),
      url,
      title: "PwrGit",
      change,
      ...(op.page ? { pageName: op.page } : {}),
      touchedAt: 1_700_000_000_000 + seq * 1_000,
    };
    return {
      type: "activity",
      id: `act-${seq}`,
      summary: `${change} PwrGit`,
      createdAt: 1_700_000_000_000 + seq * 1_000,
      status: "completed",
      details: [],
      artifacts: [ref],
      turn: {
        id: `t${op.turn}`,
        status: "completed",
        startedAt: 1_700_000_000_000 + op.turn * 10_000,
        completedAt: 1_700_000_000_000 + op.turn * 10_000 + 5_000,
      },
    };
  };

  const pageOfUrl = (url: string | undefined): string | undefined => {
    const hash = url?.indexOf("#") ?? -1;
    return url && hash >= 0 ? url.slice(hash + "#page-".length) : undefined;
  };

  function replayPageLinks(rawOps: readonly PageLinkOp[]): void {
    // Turns run in order: a turn-1 event never follows a turn-2 event.
    const ops = [...rawOps].sort((left, right) => left.turn - right.turn);
    const entries = ops.map(pageLinkEntry);

    const records = collectThreadArtifacts(entries);
    const byTurn = collectTurnArtifactsByTurn(entries);
    // Every record and card with a link: the link names exactly the page it names.
    // A deleted record has no link.
    for (const item of [...records, ...[...byTurn.values()].flat()].filter((row) => row.url)) {
      expect({ key: item.key, linked: pageOfUrl(item.url) }).toEqual({ key: item.key, linked: item.pageName });
    }
    // Ordering oracles hold where every event carries the id, so all of them reach one record.
    if (ops.some((op) => op.withId === false)) {
      return;
    }

    const sinceDelete = ops.slice(ops.map((op) => op.kind).lastIndexOf("deleted") + 1);
    const lastPublish = sinceDelete.filter((op) => op.kind === "publish").at(-1);
    const record = records[0];
    if (lastPublish && record) {
      expect({ page: record.pageName, linked: pageOfUrl(record.url) })
        .toEqual({ page: lastPublish.page, linked: lastPublish.page });
    }

    for (const turn of [1, 2] as const) {
      const turnOps = ops.filter((op) => op.turn === turn);
      const sinceTurnDelete = turnOps.slice(turnOps.map((op) => op.kind).lastIndexOf("deleted") + 1);
      const turnPublish = sinceTurnDelete.filter((op) => op.kind === "publish").at(-1);
      const row = byTurn.get(`t${turn}`)?.[0];
      // Scope: a card for a turn that only opened the canvas names no page; which
      // page its link opens is not part of this rule.
      if (turnPublish && row) {
        expect({ turn, page: row.pageName, linked: pageOfUrl(row.url) })
          .toEqual({ turn, page: turnPublish.page, linked: turnPublish.page });
      }
    }
  }

  // #5084 review: a read of the canvas after a page publish dropped the page link.
  it("keeps a page link through a later read of the same canvas", () => {
    replayPageLinks([
      { kind: "publish", form: "canonical", page: "Upstream-Tags", turn: 1 },
      { kind: "read", form: "canonical", turn: 1 },
    ]);
  });

  // Model search: a page published through `/code/artifact/<uuid>`, then a read of the
  // canonical link. The canonical form won and took the bare link with it.
  it("keeps a page link when a later event upgrades the link to the canonical form", () => {
    replayPageLinks([
      { kind: "publish", form: "codeUuid", page: "Upstream-Tags", turn: 1 },
      { kind: "read", form: "canonical", turn: 1 },
    ]);
  });

  // The same upgrade the other way: a canonical page link, then a page-less publish
  // through the `/code/` form. The canonical form stays, and must lose the old page.
  it("drops an older page link when a page-less publish arrives through the other link form", () => {
    replayPageLinks([
      { kind: "publish", form: "canonical", page: "Upstream-Tags", turn: 1 },
      { kind: "publish", form: "codeUuid", turn: 1 },
    ]);
  });

  it("property: a link names the page its record or turn card names", () => {
    fc.assert(fc.property(fc.array(pageLinkOpArb, { minLength: 1, maxLength: 10 }), replayPageLinks), {
      // MBT_RUNS widens a local search; the shared package has no Node types.
      numRuns: Number((globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env.MBT_RUNS ?? 20),
    });
  });
});
