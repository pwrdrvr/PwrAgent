import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import type { FactoryTrackerWorkItem } from "@pwragent/owner-core/factory-tracker";
import {
  createEmptyDeliveryLoopAttempts,
  type FactoryDeliveryLoopIssueInput,
  type FactoryDeliveryLoopState,
} from "@pwragent/shared/factory-delivery-loop";
import { SqliteFactoryWorkItemDagStore } from "@pwragent/sqlite-storage/factory-work-item-dag-store";
import { hydrateDeliveryLoopGraphToDag } from "../factory/factory-work-item-dag-hydration";
import { atlassianIssueId } from "../factory/factory-tracker-atlassian";
import { StateDb } from "../state/state-db";
import { ACME_SITE } from "./factory-tracker-atlassian-fixture";

/**
 * Jira blocker edges persist in the work-item DAG under their own source, a
 * dry run derives the same ready front as a persisted run, and only a full
 * read prunes edges. Runs against a real StateDb, so the run count stays at
 * the heavy-fixture budget; the read rules are properties in
 * factory-atlassian-delivery-loop.property.test.ts.
 */

const PROJECT_KEY = "directory:/tmp/acme-web";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

async function openDagStore(): Promise<SqliteFactoryWorkItemDagStore> {
  const dir = await mkdtemp(path.join(tmpdir(), "pwragent-jira-dag-"));
  const db = StateDb.open(path.join(dir, "state.db"));
  cleanups.push(async () => {
    db.close();
    await rm(dir, { recursive: true, force: true });
  });
  let clock = 1_790_000_000_000;
  return new SqliteFactoryWorkItemDagStore(db, () => ++clock);
}

function jiraTrackerItem(
  number: number,
  state: FactoryDeliveryLoopState,
  blockers: readonly number[],
): FactoryTrackerWorkItem {
  return {
    id: atlassianIssueId(ACME_SITE, String(10_000 + number)),
    key: `ACME-${number}`,
    source: "atlassian",
    title: `Acme task ACME-${number}`,
    state,
    labels: [],
    updatedAt: 1,
    blockedBy: blockers.map((blocker) => ({
      id: atlassianIssueId(ACME_SITE, String(10_000 + blocker)),
      key: `ACME-${blocker}`,
      state: "todo" as const,
    })),
  };
}

function trackerItemAsIssue(item: FactoryTrackerWorkItem): FactoryDeliveryLoopIssueInput {
  return {
    id: item.id,
    key: item.key,
    title: item.title,
    source: "atlassian",
    state: item.state,
    labels: [],
    updatedAt: 1,
    blockedBy: item.blockedBy,
    preflightStatus: "skipped",
    attempts: createEmptyDeliveryLoopAttempts(),
  } as FactoryDeliveryLoopIssueInput;
}

describe("Jira blocker edges in the work-item DAG", () => {
  it("persists Jira edges under their own source with dry-run parity, pruning only on a full read", async () => {
    const graphArb = fc.array(
      fc.record({
        state: fc.constantFrom<FactoryDeliveryLoopState>("todo", "in_progress", "done"),
        blockers: fc.uniqueArray(fc.integer({ min: 0, max: 7 }), { maxLength: 2 }),
      }),
      { minLength: 2, maxLength: 8 },
    );
    // One database for the whole property; each run gets its own project.
    const store = await openDagStore();
    let runIndex = 0;
    await fc.assert(
      fc.asyncProperty(graphArb, graphArb, fc.boolean(), async (first, second, fullSync) => {
        runIndex += 1;
        const projectKey = `${PROJECT_KEY}-${runIndex}`;
        // Blockers point only at earlier items so the tracker graph is acyclic.
        const build = (specs: typeof first) => specs.map((spec, index) => jiraTrackerItem(
          index + 1,
          spec.state,
          spec.blockers.filter((blocker) => blocker < index).map((blocker) => blocker + 1),
        ));
        const run = (items: FactoryTrackerWorkItem[], persist: boolean, now: number) => hydrateDeliveryLoopGraphToDag({
          projectKey,
          dagStore: store,
          persist,
          atlassianTrackerItems: items,
          atlassianFullSync: fullSync,
          mergedIssues: items.map(trackerItemAsIssue),
          now,
        });
        const previous = build(first);
        run(previous, true, 1_000);
        const next = build(second);
        const dry = run(next, false, 2_000);
        const persisted = run(next, true, 2_000);
        expect(dry.readyFrontIds.slice().sort()).toEqual(persisted.readyFrontIds.slice().sort());
        const snapshot = store.getSnapshot(projectKey, { now: 2_000 });
        expect(snapshot.edges.every((edge) => edge.source === "atlassian")).toBe(true);
        const edgeKeys = new Set(snapshot.edges.map((edge) => `${edge.fromId}>${edge.toId}`));
        for (const item of next) {
          for (const blocker of item.blockedBy) {
            expect(edgeKeys.has(`${blocker.id}>${item.id}`)).toBe(true);
          }
        }
        const nextKeys = new Set(next.flatMap((item) => item.blockedBy.map((blocker) => `${blocker.id}>${item.id}`)));
        if (fullSync) {
          expect([...edgeKeys].every((key) => nextKeys.has(key))).toBe(true);
        } else {
          // A partial read keeps every earlier edge, and an item whose kept
          // blocker is still open stays out of both ready fronts.
          const nextState = new Map(next.map((item) => [item.id, item.state]));
          for (const item of previous) {
            for (const blocker of item.blockedBy) {
              expect(edgeKeys.has(`${blocker.id}>${item.id}`)).toBe(true);
              const blockerState = nextState.get(blocker.id);
              if (nextState.has(item.id) && blockerState !== undefined && blockerState !== "done") {
                expect(dry.readyFrontIds).not.toContain(item.id);
                expect(persisted.readyFrontIds).not.toContain(item.id);
              }
            }
          }
        }
      }),
      {
        numRuns: 5,
        // A partial read that drops an edge the earlier read had.
        examples: [[
          [{ state: "todo", blockers: [] }, { state: "todo", blockers: [0] }],
          [{ state: "todo", blockers: [] }, { state: "todo", blockers: [] }],
          false,
        ]],
      },
    );
  }, 20_000);
});
