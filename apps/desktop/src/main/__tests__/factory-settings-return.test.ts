import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  describeFactoryReturn,
  factoryTrackerSettingsRoute,
  parseFactoryReturnState,
  type FactoryReturnState,
} from "@pwragent/shared/factory-settings-return";
import { createFactorySettingsReturnStore } from "../shell/factory-settings-return";

// I5: Factory's Connect → Settings → Back to Factory round trip. The store is
// the whole of the way back; this model test states its rules as a reference
// model and drives the real store with random operation sequences.

type Op =
  | { kind: "begin"; state: FactoryReturnState }
  | { kind: "pending" }
  | { kind: "complete" }
  | { kind: "takeRestore" }
  | { kind: "dismiss" };

const stateArb: fc.Arbitrary<FactoryReturnState> = fc.record({
  projectKey: fc.constantFrom("directory:/repo/aster", "github:pwrdrvr/pwragent", "directory:/repo/ops"),
  view: fc.constantFrom("queue", "board", "backlog"),
  step: fc.option(fc.constantFrom("track", "workflow", "dry-run", "authority", "first-work"), { nil: undefined }),
}).map((state) => {
  const next: FactoryReturnState = { projectKey: state.projectKey, view: state.view };
  if (state.step) next.step = state.step;
  return next;
});

const opArb: fc.Arbitrary<Op> = fc.oneof(
  stateArb.map((state): Op => ({ kind: "begin", state })),
  fc.constant<Op>({ kind: "pending" }),
  fc.constant<Op>({ kind: "complete" }),
  fc.constant<Op>({ kind: "takeRestore" }),
  fc.constant<Op>({ kind: "dismiss" }),
);

describe("Factory Settings return store (I5)", () => {
  it("returns exactly the newest detour's place, once, and only after Back to Factory", () => {
    fc.assert(
      fc.property(fc.array(opArb, { minLength: 1, maxLength: 24 }), (ops) => {
        const store = createFactorySettingsReturnStore();
        // Reference model.
        let pending: FactoryReturnState | undefined;
        let restore: FactoryReturnState | undefined;
        for (const op of ops) {
          switch (op.kind) {
            case "begin":
              store.begin(op.state);
              pending = op.state;
              restore = undefined;
              break;
            case "pending":
              expect(store.pending()).toEqual(pending);
              break;
            case "complete": {
              const completed = store.complete();
              expect(completed).toEqual(pending);
              if (pending) restore = pending;
              pending = undefined;
              break;
            }
            case "takeRestore":
              expect(store.takeRestore()).toEqual(restore);
              restore = undefined;
              break;
            case "dismiss":
              store.dismiss();
              pending = undefined;
              break;
          }
        }
      }),
      { numRuns: 100 },
    );
  });

  it("restores project, view and step exactly as Connect captured them", () => {
    const store = createFactorySettingsReturnStore();
    const place: FactoryReturnState = {
      projectKey: "directory:/repo/aster",
      view: "queue",
      step: "track",
      tracker: "atlassian",
      projectLabel: "Aster",
    };
    store.begin(place);
    expect(store.takeRestore()).toBeUndefined();
    expect(store.pending()).toEqual(place);
    expect(store.complete()).toEqual(place);
    expect(store.pending()).toBeUndefined();
    expect(store.takeRestore()).toEqual(place);
    expect(store.takeRestore()).toBeUndefined();
  });

  it("copies state in and out, so a caller cannot edit the held place", () => {
    const store = createFactorySettingsReturnStore();
    const place: FactoryReturnState = { projectKey: "directory:/repo", view: "backlog" };
    store.begin(place);
    place.view = "board";
    const read = store.pending()!;
    read.projectKey = "changed";
    expect(store.pending()).toEqual({ projectKey: "directory:/repo", view: "backlog" });
  });
});

describe("Factory tracker Settings routes (I5)", () => {
  it("deep-links each tracker to the Settings section that connects it", () => {
    expect(factoryTrackerSettingsRoute("linear")).toEqual({ section: "plugins" });
    expect(factoryTrackerSettingsRoute("atlassian")).toEqual({ section: "plugins" });
    expect(factoryTrackerSettingsRoute("github")).toEqual({ section: "git" });
  });

  it("accepts only a well-formed return state and drops unknown or bad fields", () => {
    expect(parseFactoryReturnState({ projectKey: "directory:/repo", view: "backlog", extra: 1 }))
      .toEqual({ projectKey: "directory:/repo", view: "backlog" });
    expect(parseFactoryReturnState({ projectKey: "directory:/repo", view: "queue", step: "workflow", tracker: "linear" }))
      .toEqual({ projectKey: "directory:/repo", view: "queue", step: "workflow", tracker: "linear" });
    expect(parseFactoryReturnState({ projectKey: "directory:/repo", view: "queue", step: "deploy", tracker: "slack" }))
      .toEqual({ projectKey: "directory:/repo", view: "queue" });
    for (const bad of [null, "backlog", {}, { projectKey: "", view: "backlog" }, { projectKey: "k", view: "settings" }]) {
      expect(parseFactoryReturnState(bad)).toBeUndefined();
    }
  });

  it("names the place the back bar returns to", () => {
    expect(describeFactoryReturn({ projectKey: "k", projectLabel: "Aster", view: "queue", step: "track" }))
      .toBe("Aster · Setup step 1");
    expect(describeFactoryReturn({ projectKey: "k", projectLabel: "Aster", view: "backlog" }))
      .toBe("Aster · Backlog");
  });
});
