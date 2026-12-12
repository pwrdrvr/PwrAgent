import { describe, expect, it } from "vitest";
import {
  FACTORY_DELIVERY_LOOP_STATES,
  type FactoryDeliveryLoopDispatchHold,
  type FactoryDeliveryLoopSnapshot,
  type FactoryDeliveryLoopState,
} from "@pwragent/shared/factory-delivery-loop";
import {
  deriveFactoryBacklogWhoActs,
  FACTORY_BACKLOG_WHO_ACTS_LABELS,
  type FactoryBacklogWhoActsInput,
} from "../factory-backlog-who-acts";
import { describeFactorySafeguards } from "../FactoryBacklogAside";
import { countFactoryExternalRows } from "../FactoryExternalThreads";
import { describeAtlassianPrdScope, describePrdPage } from "../FactoryTrackerRows";

const HOLD_KINDS: readonly (FactoryDeliveryLoopDispatchHold["kind"] | undefined)[] = [
  undefined,
  "external_thread",
  "open_pr",
  "tracker_in_progress",
  "adopted_thread",
];
const BOOLEANS = [false, true] as const;

/** Every input the column can see: the space is finite, so check all of it. */
function everyInput(): FactoryBacklogWhoActsInput[] {
  const inputs: FactoryBacklogWhoActsInput[] = [];
  const states: readonly (FactoryDeliveryLoopState | undefined)[] = [undefined, ...FACTORY_DELIVERY_LOOP_STATES];
  for (const kind of ["todo", "issue"] as const) {
    for (const issueState of states) {
      for (const ready of BOOLEANS) {
        for (const dispatched of BOOLEANS) {
          for (const loopEnrolled of BOOLEANS) {
            for (const loopLive of BOOLEANS) {
              for (const dispatchBlocked of BOOLEANS) {
                for (const holdKind of HOLD_KINDS) {
                  inputs.push({ kind, issueState, ready, dispatched, loopEnrolled, loopLive, dispatchBlocked, holdKind });
                }
              }
            }
          }
        }
      }
    }
  }
  return inputs;
}

describe("Backlog Who acts column", () => {
  const inputs = everyInput();

  it("enumerates the whole input space", () => {
    expect(inputs.length).toBe(2 * (FACTORY_DELIVERY_LOOP_STATES.length + 1) * 2 ** 5 * HOLD_KINDS.length);
  });

  it("always names one of the three actors with a label", () => {
    for (const input of inputs) {
      expect(FACTORY_BACKLOG_WHO_ACTS_LABELS[deriveFactoryBacklogWhoActs(input)]).toBeTruthy();
    }
  });

  it("gives Factory every row it already dispatched or adopted", () => {
    for (const input of inputs) {
      if (input.dispatched || input.holdKind === "adopted_thread") {
        expect(deriveFactoryBacklogWhoActs(input), JSON.stringify(input)).toBe("factory");
      }
    }
  });

  it("never gives Factory an undispatched row unless a live, enrolled loop can take it", () => {
    for (const input of inputs) {
      if (input.dispatched || input.holdKind === "adopted_thread") continue;
      if (deriveFactoryBacklogWhoActs(input) !== "factory") continue;
      expect(input, "Factory acts only on a ready, unblocked, unheld issue the live loop watches").toMatchObject({
        kind: "issue",
        ready: true,
        loopEnrolled: true,
        loopLive: true,
        dispatchBlocked: false,
        holdKind: undefined,
      });
      expect(["input_required", "requires_human"]).not.toContain(input.issueState);
    }
  });

  it("never waits on a tracker for a to-do, and waits on one while a tracker holds the issue", () => {
    for (const input of inputs) {
      const actor = deriveFactoryBacklogWhoActs(input);
      if (input.kind === "todo" && !input.dispatched && input.holdKind !== "tracker_in_progress") {
        expect(actor, JSON.stringify(input)).not.toBe("tracker");
      }
      if (!input.dispatched && input.holdKind === "tracker_in_progress") {
        expect(actor, JSON.stringify(input)).toBe("tracker");
      }
    }
  });

  it("asks you for input-required issues and for rows another thread or PR holds", () => {
    for (const input of inputs) {
      if (input.dispatched) continue;
      const actor = deriveFactoryBacklogWhoActs(input);
      if (input.holdKind === "external_thread" || input.holdKind === "open_pr") {
        expect(actor, JSON.stringify(input)).toBe("you");
      }
      if (
        !input.holdKind
        && input.kind === "issue"
        && (input.issueState === "input_required" || input.issueState === "requires_human")
      ) {
        expect(actor, JSON.stringify(input)).toBe("you");
      }
    }
  });

  it("hands a ready, unblocked issue to the live loop and to you when the loop is off or paused", () => {
    for (const input of inputs) {
      if (input.dispatched || input.holdKind || input.kind !== "issue" || !input.ready || input.dispatchBlocked) continue;
      if (input.issueState === "input_required" || input.issueState === "requires_human") continue;
      expect(deriveFactoryBacklogWhoActs(input), JSON.stringify(input)).toBe(
        input.loopEnrolled && input.loopLive ? "factory" : "you",
      );
    }
  });
});

describe("Backlog aside helpers", () => {
  function loopSnapshot(preflightEnabled: boolean, totalAttempts: number) {
    return { config: { preflightEnabled, caps: { totalAttempts } } } as unknown as FactoryDeliveryLoopSnapshot;
  }

  it("summarizes safeguards in one line", () => {
    expect(describeFactorySafeguards(loopSnapshot(true, 3), 2)).toBe("Pre-flight on · WIP 2 · 3 attempts per issue");
    expect(describeFactorySafeguards(loopSnapshot(false, 1), 1)).toBe("Pre-flight off · WIP 1 · 1 attempt per issue");
  });

  it("describes the PRD scope by page count and space", () => {
    expect(describeAtlassianPrdScope(undefined)).toBeUndefined();
    expect(describeAtlassianPrdScope({ prdPages: [] } as never)).toBeUndefined();
    expect(describeAtlassianPrdScope({ prdPages: ["1"] } as never)).toBe("1 page");
    expect(describeAtlassianPrdScope({ prdPages: [], confluenceSpace: "PRD" } as never)).toBe("Space PRD");
    expect(describeAtlassianPrdScope({ prdPages: ["1", "2"], confluenceSpace: "PRD" } as never)).toBe(
      "2 pages in space PRD",
    );
  });

  it("titles PRD pages from their URL slug or ID and links IDs on the connected site only", () => {
    expect(describePrdPage("333", "https://acme.atlassian.net/")).toEqual({
      key: "333",
      title: "Page 333",
      url: "https://acme.atlassian.net/wiki/pages/viewpage.action?pageId=333",
    });
    expect(describePrdPage("333", undefined)).toEqual({ key: "333", title: "Page 333" });
    expect(describePrdPage("333", "javascript:alert(1)")).toEqual({ key: "333", title: "Page 333" });
    expect(describePrdPage("Launch plan", "acme.atlassian.net")).toEqual({ key: "Launch plan", title: "Page Launch plan" });
    const slug = "https://acme.atlassian.net/wiki/spaces/PRD/pages/444/Checkout+Redesign";
    expect(describePrdPage(slug, undefined)).toEqual({ key: slug, title: "Checkout Redesign", url: slug });
    const bare = "https://acme.atlassian.net/wiki/spaces/PRD/pages/555";
    expect(describePrdPage(bare, undefined)).toEqual({ key: bare, title: "Page 555", url: bare });
  });

  it("counts the External filter's rows: outside threads plus issues a tracker or open PR holds", () => {
    const snapshot = {
      projectKey: "acme",
      externalThreads: [{ threadRef: "t-1" }, { threadRef: "t-2" }],
      issues: [{ id: "i-1", key: "PWR-1" }, { id: "i-2", key: "PWR-2" }, { id: "i-3", key: "PWR-3" }, { id: "i-4", key: "PWR-4" }],
      dispatchHoldsByIssueId: {
        "i-1": { kind: "tracker_in_progress", reason: "" },
        "i-2": { kind: "open_pr", reason: "", prNumber: 4 },
        "i-3": { kind: "external_thread", reason: "", threadRef: "t-1" },
        "i-4": { kind: "adopted_thread", reason: "" },
      },
    } as unknown as FactoryDeliveryLoopSnapshot;
    expect(countFactoryExternalRows([snapshot])).toBe(4);
    expect(countFactoryExternalRows([snapshot, { ...snapshot, externalThreads: undefined }])).toBe(6);
    expect(countFactoryExternalRows([])).toBe(0);
  });
});
