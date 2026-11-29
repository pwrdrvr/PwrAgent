import assert from "node:assert/strict";
import { test } from "node:test";
import { planFromEvidence } from "./plan.mjs";

function makeEvidence() {
  const revision = "candidate-source";
  const tree = "verified-tree";
  const callers = ["composer", "compact", "intake"];
  const tests = [
    { id: "composer", file: "composer-image-thread-switch.spec.ts" },
    { id: "compact", file: "star-map-composer-attachments.spec.ts" },
    { id: "intake", file: "star-map-intake-animated-images.spec.ts" },
    { id: "unrelated", file: "unrelated.spec.ts" },
  ];
  const lanes = tests.map((entry, index) => {
    const event = { launch: "launch-" + index, testId: entry.id, retry: 0 };
    return {
      manifest: { version: 1, revision, tree, variant: "base", platform: "linux", callers },
      report: { status: "passed", complete: true, errors: 0,
        tests: [{ ...entry, outcome: "expected", completed: true }] },
      events: [
        { ...event, event: "launch" },
        { ...event, event: "ready", installed: true },
        ...(index < 3 ? ["image/gif", "image/webp"].map((mime) => ({
          ...event, event: "image", caller: callers[index], stage: "attachment", mime,
        })) : []),
      ],
    };
  });
  return { revision, tree, inventory: tests, lanes };
}

test("a shared input selects observed specs for all three image callers", () => {
  const decision = planFromEvidence(makeEvidence());
  assert.equal(decision.mode, "shadow");
  assert.deepEqual(decision.lists["shared-webp"], [
    "composer-image-thread-switch.spec.ts",
    "star-map-composer-attachments.spec.ts",
    "star-map-intake-animated-images.spec.ts",
  ]);
  assert.deepEqual(decision.lists["intake-gif-only"], ["star-map-intake-animated-images.spec.ts"]);
  assert.deepEqual(decision.specCoverage["unrelated.spec.ts"], []);
});

for (const [name, corrupt] of [
  ["changed coverage input", (input) => { input.tree = "changed"; }],
  ["missing lane", (input) => { input.lanes.pop(); }],
  ["wrong build probe", (input) => { input.lanes[0].events[1].installed = false; }],
  ["new caller", (input) => { input.lanes[0].events[2].caller = "new-caller"; }],
  ["changed spec inventory", (input) => { input.inventory[0].file = "different.spec.ts"; }],
  ["incomplete run", (input) => { input.lanes[0].report.complete = false; }],
  ["no runtime proof for a passed case", (input) => { input.lanes[3].events = []; }],
  ["missing intake format", (input) => { input.lanes[2].events.pop(); }],
  ["missing variant", (input) => { delete input.lanes[0].manifest.variant; }],
]) {
  test(name + " keeps the full Linux suite", () => {
    const input = makeEvidence();
    corrupt(input);
    const decision = planFromEvidence(input);
    assert.equal(decision.mode, "full");
    assert.deepEqual(decision.lists, {});
  });
}
