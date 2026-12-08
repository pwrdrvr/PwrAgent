import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { buildFederatedThreadRef } from "@pwragent/shared/contracts/federation";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { NavigationDirectoryView } from "../../../lib/navigation-loaded-rows";
import type { SettingsSearchItem } from "../../settings/settings-search";
import { assembleJumpPaletteRows, jumpResultKey, type JumpResult } from "../jump-palette-rows";

// The palette's first row is the one Enter opens, so the row order is a
// promise about Enter. These are the rules `assembleJumpPaletteRows` keeps,
// stated over any mix of projects, threads, Settings matches and peer rows.

function thread(id: string, remote: boolean): NavigationThreadSummary {
  return {
    id,
    title: id,
    titleSource: "explicit",
    source: "codex",
    inbox: { inInbox: true },
    linkedDirectories: [],
    ...(remote ? { federation: { instanceLabel: "Peer", peerStatus: "connected", capabilities: [],
      ref: buildFederatedThreadRef({ backend: "codex", instanceId: "peer", threadId: id }) } } : {}),
  } as NavigationThreadSummary;
}

function project(key: string): NavigationDirectoryView {
  return { key, kind: "directory", label: key, path: `/p/${key}` } as NavigationDirectoryView;
}

function setting(id: string): SettingsSearchItem {
  return { id, kind: "field", label: id, path: ["General"], target: { section: "general" } };
}

// Each group is empty half the time: the rules that decide what ↵ opens bite
// when only one group, Settings above all, has rows. Without the weight a run
// of 100 rarely reached "only Settings matched" and missed a dropped hold.
const ids = (prefix: string, max: number) =>
  fc.oneof(
    fc.constant([] as number[]),
    fc.uniqueArray(fc.integer({ min: 0, max: 30 }), { minLength: 1, maxLength: max }),
  ).map((values) => values.map((value) => `${prefix}${value}`));

const inputArbitrary = fc.record({
  leadProjects: ids("lead-", 2).map((keys) => keys.map(project)),
  threads: ids("thread-", 4).map((values) => values.map((id) => thread(id, false))),
  trailingProjects: ids("trail-", 3).map((keys) => keys.map(project)),
  settingResults: ids("setting-", 5).map((values) => values.map(setting)),
  settingsExtra: fc.nat({ max: 20 }),
  remoteThreads: ids("remote-", 3).map((values) => values.map((id) => thread(id, true))),
  threadSearchPending: fc.boolean(),
  peerSearchPending: fc.boolean(),
});

type Input = typeof inputArbitrary extends fc.Arbitrary<infer T> ? T : never;

function assemble(input: Input) {
  return assembleJumpPaletteRows({
    leadProjects: input.leadProjects,
    threads: input.threads,
    trailingProjects: input.trailingProjects,
    settings: {
      results: input.settingResults,
      total: input.settingResults.length + (input.settingResults.length > 0 ? input.settingsExtra : 0),
    },
    remoteThreads: input.remoteThreads,
    threadSearchPending: input.threadSearchPending,
    peerSearchPending: input.peerSearchPending,
  });
}

const isSetting = (row: JumpResult) => row.kind === "setting" || row.kind === "settings-all";

describe("assembleJumpPaletteRows", () => {
  it("puts Settings after every thread, this instance's or a peer's, and every project", () => {
    fc.assert(fc.property(inputArbitrary, (input) => {
      const { rows } = assemble(input);
      const lastOther = rows.findLastIndex((row) => !isSetting(row));
      const firstSetting = rows.findIndex(isSetting);
      if (firstSetting >= 0) expect(firstSetting).toBeGreaterThan(lastOther);
    }));
  });

  it("never lets a setting or partial project be the row Enter opens while a thread may still arrive", () => {
    fc.assert(fc.property(inputArbitrary, (input) => {
      const { rows, settingRows, trailingProjects } = assemble(input);
      if (input.threads.length === 0 && input.threadSearchPending) {
        expect(settingRows).toEqual([]);
        expect(trailingProjects).toEqual([]);
      }
      // Enter opens a setting only when no thread or project was found, and
      // no search, this instance's or a peer's, could still find one.
      const first = rows[0];
      if (first && isSetting(first)) {
        expect(input.threadSearchPending && input.threads.length === 0).toBe(false);
        expect(input.peerSearchPending).toBe(false);
        expect(input.leadProjects.length + input.threads.length + input.remoteThreads.length).toBe(0);
      }
    }));
  });

  it("caps Settings at the matches given, then one row into Settings search when more exist", () => {
    fc.assert(fc.property(inputArbitrary, (input) => {
      const { settingRows } = assemble(input);
      if (settingRows.length === 0) return;
      const shown = settingRows.filter((row) => row.kind === "setting");
      expect(shown).toHaveLength(input.settingResults.length);
      const all = settingRows.filter((row) => row.kind === "settings-all");
      expect(all).toHaveLength(input.settingsExtra > 0 ? 1 : 0);
      if (all.length) expect(settingRows.at(-1)).toEqual({ kind: "settings-all", total: shown.length + input.settingsExtra });
    }));
  });

  it("gives every row a distinct key, so the chosen row survives re-renders", () => {
    fc.assert(fc.property(inputArbitrary, (input) => {
      const keys = assemble(input).rows.map(jumpResultKey);
      expect(new Set(keys).size).toBe(keys.length);
    }));
  });
});
