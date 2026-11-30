import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type {
  RecentProjectAgent,
  RecentProjectObservation,
} from "@pwragent/shared/contracts/settings";
import {
  addManualProjectChoice,
  checkedProjectPaths,
  isProjectChecked,
  keepListedChoices,
  mergeManualProjects,
  PRECHECKED_PROJECT_COUNT,
  projectRecencyLabel,
  rankProjectCandidates,
  selectAllProjects,
  selectNoProjects,
  splitProjectCandidates,
  type ProjectCandidate,
} from "../get-started-projects";

/*
 * The rules are written at the top of get-started-projects.ts. The oracle
 * here is a slow restatement of them, kept separate from the module.
 */

const AGENTS: readonly RecentProjectAgent[] = ["codex", "claude", "acp:gemini", "acp:kimi"];

/** One folder, reported in any of the spellings agents and platforms use. */
function spell(base: string, variant: number): string {
  if (variant === 1) return `${base}/`;
  if (variant === 2) return base.replace(/\//g, "\\");
  if (variant === 3) return `${base.replace(/\//g, "\\")}\\`;
  return base;
}

// `size: "max"` so a run regularly has more folders than are prechecked;
// fast-check otherwise stays near 10 items and never crosses the bound.
const arbInput = fc.uniqueArray(fc.stringMatching(/^[a-z][a-z0-9-]{0,7}$/), {
  minLength: 1,
  maxLength: 30,
  size: "max",
}).chain((names) => {
  const folders = names.map((name) => `/home/dev/${name}`);
  const arbObservation: fc.Arbitrary<RecentProjectObservation> = fc.record({
    folder: fc.integer({ min: 0, max: folders.length - 1 }),
    variant: fc.integer({ min: 0, max: 3 }),
    agent: fc.constantFrom(...AGENTS),
    // A narrow range so ties and undated folders are common.
    lastActiveAt: fc.option(fc.integer({ min: 0, max: 50 }), { nil: undefined }),
  }).map(({ folder, variant, agent, lastActiveAt }) => ({
    path: spell(folders[folder]!, variant),
    agent,
    ...(lastActiveAt === undefined ? {} : { lastActiveAt }),
  }));
  return fc.record({
    folders: fc.constant(folders),
    observations: fc.array(arbObservation, { maxLength: 80, size: "max" }),
  });
});

type Expected = { key: string; lastActiveAt?: number; agents: Set<RecentProjectAgent> };

function oracle(observations: readonly RecentProjectObservation[]): Expected[] {
  const byFolder = new Map<string, Expected>();
  for (const observation of observations) {
    const key = observation.path.replace(/\\/g, "/").replace(/\/+$/, "");
    const entry = byFolder.get(key) ?? { key, agents: new Set<RecentProjectAgent>() };
    entry.agents.add(observation.agent);
    if (observation.lastActiveAt !== undefined) {
      entry.lastActiveAt = Math.max(entry.lastActiveAt ?? Number.NEGATIVE_INFINITY, observation.lastActiveAt);
    }
    byFolder.set(key, entry);
  }
  return [...byFolder.values()].sort((left, right) => {
    if (left.lastActiveAt !== right.lastActiveAt) {
      if (left.lastActiveAt === undefined) return 1;
      if (right.lastActiveAt === undefined) return -1;
      return right.lastActiveAt - left.lastActiveAt;
    }
    return left.key < right.key ? -1 : 1;
  });
}

function newerOrSame(left: ProjectCandidate, right: ProjectCandidate): boolean {
  if (right.lastActiveAt === undefined) return true;
  return left.lastActiveAt !== undefined && left.lastActiveAt >= right.lastActiveAt;
}

describe("Get started project rules", () => {
  it("has one row per folder, naming every agent that used it at its newest time", () => {
    fc.assert(fc.property(arbInput, ({ observations }) => {
      const candidates = rankProjectCandidates(observations);
      const expected = oracle(observations);
      expect(candidates.map((candidate) => candidate.key)).toEqual(expected.map((entry) => entry.key));
      for (const [index, candidate] of candidates.entries()) {
        expect(new Set(candidate.agents)).toEqual(expected[index]!.agents);
        expect(candidate.agents).toHaveLength(expected[index]!.agents.size);
        expect(candidate.lastActiveAt).toBe(expected[index]!.lastActiveAt);
        expect(candidate.rank).toBe(index);
      }
    }));
  });

  it("ranks the same whatever order the agents answered in", () => {
    fc.assert(fc.property(
      arbInput.chain(({ observations }) => fc.tuple(
        fc.constant(observations),
        fc.shuffledSubarray(observations, { minLength: observations.length, maxLength: observations.length }),
      )),
      ([observations, shuffled]) => {
        expect(rankProjectCandidates(shuffled)).toEqual(rankProjectCandidates(observations));
      },
    ));
  });

  it("prechecks exactly the most recent rows, and only those show before Review all", () => {
    fc.assert(fc.property(arbInput, ({ observations }) => {
      const candidates = rankProjectCandidates(observations);
      const none = new Map<string, boolean>();
      const checked = candidates.filter((candidate) => isProjectChecked(candidate, none));
      const unchecked = candidates.filter((candidate) => !isProjectChecked(candidate, none));
      expect(checked).toHaveLength(Math.min(PRECHECKED_PROJECT_COUNT, candidates.length));
      for (const left of checked) {
        for (const right of unchecked) expect(newerOrSame(left, right)).toBe(true);
      }
      const { shown, collapsed } = splitProjectCandidates(candidates);
      expect(shown).toEqual(checked);
      expect([...shown, ...collapsed]).toEqual(candidates);
      expect(checkedProjectPaths(candidates, none)).toEqual(checked.map((candidate) => candidate.path));
    }));
  });

  it("keeps the operator's toggle on a row whatever its rank", () => {
    fc.assert(fc.property(
      arbInput.chain(({ observations }) => {
        const keys = rankProjectCandidates(observations).map((candidate) => candidate.key);
        const toggles: fc.Arbitrary<Array<[string, boolean]>> = keys.length === 0
          ? fc.constant([])
          : fc.array(fc.tuple(fc.constantFrom(...keys), fc.boolean()), { maxLength: 20 });
        return fc.tuple(fc.constant(observations), toggles);
      }),
      ([observations, toggles]) => {
        const choices = new Map(toggles);
        const candidates = rankProjectCandidates(observations);
        for (const candidate of candidates) {
          const chosen = choices.get(candidate.key);
          expect(isProjectChecked(candidate, choices))
            .toBe(chosen ?? candidate.rank < PRECHECKED_PROJECT_COUNT);
        }
      },
    ));
  });

  it("never changes a listed row when a later answer adds rows; added rows start by rank", () => {
    fc.assert(fc.property(
      arbInput.chain(({ observations }) => {
        const keys = rankProjectCandidates(observations).map((candidate) => candidate.key);
        const toggles: fc.Arbitrary<Array<[string, boolean]>> = keys.length === 0
          ? fc.constant([])
          : fc.array(fc.tuple(fc.constantFrom(...keys), fc.boolean()), { maxLength: 20 });
        // Which answer each observation arrives in: the first, or a later one.
        const arrivals = fc.array(fc.boolean(), { minLength: observations.length, maxLength: observations.length });
        return fc.tuple(fc.constant(observations), arrivals, toggles);
      }),
      ([observations, arrivals, toggles]) => {
        const first = observations.filter((_, index) => arrivals[index]);
        const listed = rankProjectCandidates(first);
        const listedKeys = new Set(listed.map((candidate) => candidate.key));
        // The operator toggles only rows that are on screen.
        const choices = new Map(toggles.filter(([key]) => listedKeys.has(key)));
        const shown = new Map(listed.map((candidate) => [candidate.key, isProjectChecked(candidate, choices)]));

        const kept = keepListedChoices(listed, choices);
        for (const candidate of rankProjectCandidates(observations)) {
          const before = shown.get(candidate.key);
          expect(isProjectChecked(candidate, kept))
            .toBe(before ?? candidate.rank < PRECHECKED_PROJECT_COUNT);
        }
      },
    ));
  });

  it("merges the same folder from two agents into one row", () => {
    const candidates = rankProjectCandidates([
      { path: "/home/dev/shop", agent: "claude", lastActiveAt: 20 },
      { path: "/home/dev/blog", agent: "codex", lastActiveAt: 30 },
      { path: "/home/dev/shop/", agent: "codex", lastActiveAt: 40 },
    ]);
    expect(candidates.map((candidate) => [candidate.label, candidate.agents, candidate.lastActiveAt]))
      .toEqual([["shop", ["codex", "claude"], 40], ["blog", ["codex"], 30]]);
  });

  it("names recency by the local calendar day, not by 24-hour spans", () => {
    const now = new Date(2026, 10, 22, 9, 0).getTime();
    expect(projectRecencyLabel(new Date(2026, 10, 22, 0, 30).getTime(), now)).toBe("Today");
    expect(projectRecencyLabel(new Date(2026, 10, 21, 22, 0).getTime(), now)).toBe("Yesterday");
    expect(projectRecencyLabel(new Date(2026, 10, 20, 23, 59).getTime(), now)).toBe("2 days ago");
    expect(projectRecencyLabel(undefined, now)).toBeUndefined();
  });

  it("Select all checks every listed and collapsed folder, and Select none unchecks all of them", () => {
    fc.assert(fc.property(
      arbInput.chain(({ observations }) => {
        const keys = rankProjectCandidates(observations).map((candidate) => candidate.key);
        const toggles: fc.Arbitrary<Array<[string, boolean]>> = keys.length === 0
          ? fc.constant([])
          : fc.array(fc.tuple(fc.constantFrom(...keys), fc.boolean()), { maxLength: 20 });
        return fc.tuple(fc.constant(observations), toggles);
      }),
      ([observations, toggles]) => {
        const candidates = rankProjectCandidates(observations);
        const initial = new Map(toggles);

        const all = selectAllProjects(candidates, initial);
        expect(checkedProjectPaths(candidates, all)).toEqual(candidates.map((candidate) => candidate.path));

        const none = selectNoProjects(candidates, all);
        expect(checkedProjectPaths(candidates, none)).toEqual([]);
      },
    ));
  });

  it("merges manual folders deduplicated across slash spellings and checks them without flipping other rows", () => {
    fc.assert(fc.property(
      arbInput,
      fc.uniqueArray(fc.stringMatching(/^[a-z][a-z0-9-]{0,7}$/), { minLength: 1, maxLength: 4 }),
      fc.integer({ min: 0, max: 3 }),
      ({ observations }, manualNames, variant) => {
        const discovered = rankProjectCandidates(observations);
        const existingPath = discovered[0]?.path;
        const manualPaths = [
          ...(existingPath ? [spell(existingPath, variant)] : []),
          ...manualNames.map((name) => spell(`/home/manual/${name}`, variant)),
        ];
        const merged = mergeManualProjects(discovered, manualPaths);

        // No duplicate keys and monotonic ranks.
        const keys = merged.map((candidate) => candidate.key);
        expect(new Set(keys).size).toBe(keys.length);
        expect(merged.map((candidate) => candidate.rank)).toEqual(merged.map((_, index) => index));

        // Existing rows keep their discovered agent metadata.
        for (const original of discovered) {
          const found = merged.find((candidate) => candidate.key === original.key);
          expect(found?.agents).toEqual(original.agents);
        }

        // Adding a new manual folder checks it without flipping previously visible rows.
        const priorChoices = selectNoProjects(discovered);
        const pickPath = spell(`/home/manual/${manualNames[0]!}`, variant);
        const { choices: afterAdd, key } = addManualProjectChoice(discovered, priorChoices, pickPath);
        expect(key).toBe(`/home/manual/${manualNames[0]!}`);
        const afterMerge = mergeManualProjects(discovered, [pickPath]);
        const addedRow = afterMerge.find((candidate) => candidate.key === key)!;
        expect(isProjectChecked(addedRow, afterAdd)).toBe(true);
        for (const row of afterMerge) {
          if (row.key !== key) {
            expect(isProjectChecked(row, afterAdd)).toBe(false);
          }
        }
      },
    ));
  });

  it("keeps manually picked folders visible in the top slice even when discovery ranks them past PRECHECKED_PROJECT_COUNT", () => {
    fc.assert(fc.property(
      arbInput.filter(({ observations }) => rankProjectCandidates(observations).length > PRECHECKED_PROJECT_COUNT),
      fc.integer({ min: 0, max: 3 }),
      ({ observations }, variant) => {
        const discovered = rankProjectCandidates(observations);
        const tailCandidate = discovered.at(-1)!;
        expect(tailCandidate.rank).toBeGreaterThanOrEqual(PRECHECKED_PROJECT_COUNT);

        // Operator explicitly picks an older folder via Add folder… (in any slash spelling).
        const merged = mergeManualProjects(discovered, [spell(tailCandidate.path, variant)]);
        const { shown } = splitProjectCandidates(merged);
        const promoted = shown.find((candidate) => candidate.key === tailCandidate.key);
        expect(promoted).toBeDefined();
        // Discovered metadata (agents, recency) is preserved on the promoted row.
        expect(promoted?.agents).toEqual(tailCandidate.agents);
        expect(promoted?.lastActiveAt).toBe(tailCandidate.lastActiveAt);
      },
    ));
  });
});
