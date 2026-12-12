import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { FACTORY_TRACKER_KINDS, type FactoryTrackerKind } from "@pwragent/shared/factory-delivery-loop";
import { atlassianScopeChanges, formatAtlassianIssueCounts, trackersToSave } from "../FactoryAtlassianScope";

const siteArb = fc.option(fc.constantFrom("acme.atlassian.net", "ops.atlassian.net", "c1"), { nil: null });
const keyArb = fc.option(fc.constantFrom("ACME", "OPS"), { nil: null });
const selectionArb = fc.record({ atlassianSite: siteArb, atlassianProjectKey: keyArb });

describe("Jira scope rules", () => {
  it("saves exactly the edit, and always names the project with a site change", () => {
    // Oracle: applying the command's fields to the saved scope yields the
    // edited scope, and nothing is sent when nothing changed.
    fc.assert(fc.property(selectionArb, selectionArb, (saved, next) => {
      const changes = atlassianScopeChanges(saved, next);
      const same = saved.atlassianSite === next.atlassianSite && saved.atlassianProjectKey === next.atlassianProjectKey;
      expect(changes === undefined).toBe(same);
      if (!changes) return;
      expect({ ...saved, ...changes }).toEqual(next);
      if (saved.atlassianSite !== next.atlassianSite) expect(changes).toHaveProperty("atlassianProjectKey");
    }));
  });

  it("saves Jira intake only where it is offered, and never drops a saved Jira when it is not", () => {
    // Oracle: Jira is on after the save iff Jira is offered and it was
    // checked, or Jira is not offered and it was already saved on. Setup and
    // the Backlog toggles both save through this rule.
    fc.assert(fc.property(
      fc.subarray(["local", "github", "github-ci", "linear", "atlassian"]),
      fc.boolean(),
      fc.option(fc.subarray([...FACTORY_TRACKER_KINDS]), { nil: undefined }),
      (checked, offered, saved) => {
        const trackers = trackersToSave(checked, offered, saved);
        const expectJira = offered ? checked.includes("atlassian") : Boolean(saved?.includes("atlassian"));
        expect(trackers.includes("atlassian")).toBe(expectJira);
        for (const kind of ["local", "github", "linear"] as FactoryTrackerKind[]) {
          expect(trackers.includes(kind)).toBe(checked.includes(kind));
        }
        expect(new Set(trackers).size).toBe(trackers.length);
      },
    ));
  });

  it("formats Jira issue counts", () => {
    expect(formatAtlassianIssueCounts({
      todo: 0,
      otherStatuses: [{ name: "Backlog", count: 4 }, { name: "In Progress", count: 2 }, { name: "In Review", count: 0 }],
      truncated: false,
    })).toBe("0 issues in To Do (4 in Backlog, 2 In Progress)");
    expect(formatAtlassianIssueCounts({ todo: 1, otherStatuses: [], truncated: false })).toBe("1 issue in To Do");
  });
});
