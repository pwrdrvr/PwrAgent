import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import {
  createUpdatesStore,
  UPDATE_ITEM_ORDER,
  updateAllCopy,
  updatesSummary,
  type UpdateItem,
  type UpdateItemAction,
  type UpdateItemKey,
  type UpdateItemState,
} from "../updates-store";
import { failedItem, offerItem, PRODUCTS, runningItem, succeededItem } from "./update-item-fixture";

const numRuns = Number(process.env.MBT_RUNS ?? 100);

const STATES: UpdateItemState[] = ["offer", "running", "succeeded", "unchanged", "failed"];
const KINDS: UpdateItemAction["kind"][] = [
  "update", "restart", "install", "check", "copy", "releases", "retry",
];

type Step =
  | { type: "publish"; key: UpdateItemKey; state: UpdateItemState; kind: UpdateItemAction["kind"]; disabled: boolean; version: number }
  | { type: "withdraw"; key: UpdateItemKey }
  | { type: "hold"; held: boolean }
  | { type: "dismiss" | "snooze"; key: UpdateItemKey }
  | { type: "toggle" }
  | { type: "press"; key: UpdateItemKey }
  | { type: "updateAll" };

const key = fc.constantFrom(...UPDATE_ITEM_ORDER);
const step: fc.Arbitrary<Step> = fc.oneof(
  {
    weight: 5,
    arbitrary: fc.record({
      type: fc.constant("publish" as const),
      key,
      state: fc.constantFrom(...STATES),
      kind: fc.oneof(
        { weight: 3, arbitrary: fc.constant("update" as const) },
        { weight: 2, arbitrary: fc.constantFrom(...KINDS) },
      ),
      disabled: fc.boolean(),
      version: fc.nat(2),
    }),
  },
  { weight: 2, arbitrary: fc.record({ type: fc.constant("withdraw" as const), key }) },
  { weight: 3, arbitrary: fc.record({ type: fc.constant("hold" as const), held: fc.boolean() }) },
  { weight: 2, arbitrary: fc.record({ type: fc.constantFrom("dismiss" as const, "snooze" as const), key }) },
  { weight: 1, arbitrary: fc.constant({ type: "toggle" as const }) },
  { weight: 1, arbitrary: fc.record({ type: fc.constant("press" as const), key }) },
  { weight: 1, arbitrary: fc.constant({ type: "updateAll" as const }) },
);

function publication(input: Extract<Step, { type: "publish" }>, calls: string[]): UpdateItem {
  const { key: itemKey, state, kind, version } = input;
  const settledOrOffer = state !== "running";
  return {
    key: itemKey,
    product: PRODUCTS[itemKey],
    state,
    title: `${PRODUCTS[itemKey]} ${version}`,
    action: settledOrOffer
      ? { kind, label: kind, name: kind, disabled: input.disabled, run: () => calls.push(`${itemKey}:${kind}`) }
      : undefined,
    link: state === "offer"
      ? { kind: "snooze", label: "Tomorrow", name: "Tomorrow", run: () => calls.push(`${itemKey}:snooze`) }
      : undefined,
    dismiss: settledOrOffer ? () => calls.push(`${itemKey}:dismiss`) : undefined,
    announcement: settledOrOffer ? `${itemKey} ${state} ${version}` : undefined,
  };
}

/**
 * A plain model of what the operator may see: the latest item per product, and
 * which rows were on screen when the pointer arrived.
 */
function replay(steps: Step[]): void {
  const store = createUpdatesStore();
  const calls: string[] = [];
  const latest = new Map<UpdateItemKey, UpdateItem>();
  let shown: UpdateItemKey[] = [];
  let held = false;
  let choice: boolean | undefined;
  // Work the operator started, until its producer next speaks. The value says
  // whether they pressed that row, rather than Update all.
  const started = new Map<UpdateItemKey, boolean>();
  const failedUnseen = new Set<UpdateItemKey>();
  const inUse: boolean[] = [];
  store.subscribe(() => inUse.push(store.inUse()));
  const latestKeys = () => UPDATE_ITEM_ORDER.filter((candidate) => latest.has(candidate));

  for (const current of steps) {
    const before = store.getView();
    calls.length = 0;
    inUse.length = 0;
    let pressed: boolean | undefined;
    const published = (itemKey: UpdateItemKey, item: UpdateItem | undefined) => {
      pressed = started.get(itemKey);
      started.delete(itemKey);
      if (item?.state !== "failed") failedUnseen.delete(itemKey);
      else if (latest.get(itemKey)?.state !== "failed") failedUnseen.add(itemKey);
    };
    switch (current.type) {
      case "publish": {
        const item = publication(current, calls);
        published(current.key, item);
        latest.set(current.key, item);
        store.set(current.key, item);
        break;
      }
      case "withdraw":
        // A producer with nothing to say again is not a change.
        if (latest.has(current.key)) published(current.key, undefined);
        latest.delete(current.key);
        store.set(current.key, undefined);
        break;
      case "hold":
        store.hold(current.held);
        held = current.held && shown.length > 0;
        break;
      case "dismiss":
      case "snooze": {
        const row = before.rows.find((candidate) => candidate.item.key === current.key);
        store[current.type](current.key);
        if (row) {
          latest.delete(current.key);
          failedUnseen.delete(current.key);
          shown = shown.filter((candidate) => candidate !== current.key);
          if (shown.length === 0) {
            held = false;
            // None left, so whatever replaces them starts afresh.
            choice = undefined;
          }
        }
        const expected = current.type === "dismiss"
          ? row?.item.dismiss ? [`${current.key}:dismiss`] : []
          : row?.item.link ? [`${current.key}:snooze`] : [];
        expect(calls).toEqual(expected);
        break;
      }
      case "toggle":
        store.toggle();
        if (before.summary) choice = !before.open;
        break;
      case "press": {
        const action = before.rows.find((row) => row.item.key === current.key)?.item.action;
        if (!action) break;
        store.press(current.key, action);
        expect(calls).toEqual([`${current.key}:${action.kind}`]);
        if (action.kind !== "copy" && action.kind !== "releases") started.set(current.key, true);
        break;
      }
      case "updateAll": {
        store.updateAll();
        // Rows the operator closed over the offers open for the runs.
        if (choice === false) choice = undefined;
        for (const call of calls) started.set(call.split(":")[0] as UpdateItemKey, false);
        // Invariant 7: exactly the enabled Update offers, once each.
        const expected = before.rows.flatMap(({ item, withdrawn }) =>
          !withdrawn && item.state === "offer" && item.action?.kind === "update" && !item.action.disabled
            ? [`${item.key}:update`]
            : []);
        expect(calls).toEqual(expected);
        break;
      }
    }

    // Rows change presence only when nothing is held. An empty tray cannot be.
    if (!held) shown = latestKeys();

    const view = store.getView();
    const keys = view.rows.map((row) => row.item.key);
    // Invariants 1, 2 and 6: one row per product, in one order, and held rows.
    expect(keys).toEqual(shown);
    expect(new Set(keys).size).toBe(keys.length);
    expect(view.held).toBe(held);
    for (const row of view.rows) {
      const item = latest.get(row.item.key);
      // A held row whose item left is marked, so its action is off.
      expect(row.withdrawn).toBe(item === undefined);
      // Rows still update their own content while held.
      if (item) expect(row.item).toBe(item);
    }
    // The stack may move a card only for the operator: held rows, or what
    // follows their own press. Every other publication leaves it still.
    if (current.type === "publish" || current.type === "withdraw") {
      expect(inUse.every((used) => used === (view.held || pressed !== undefined))).toBe(true);
    }
    // The list scrolls to a row the operator started, or to a failure nobody
    // has seen, and to a failure only once the rows are released.
    if (view.reveal !== before.reveal) {
      const revealed = view.reveal!.key;
      expect((pressed && "key" in current && revealed === current.key)
        || (!held && failedUnseen.has(revealed))).toBe(true);
    } else {
      expect(pressed === true).toBe(false);
      if (!held) expect(shown.some((candidate) => failedUnseen.has(candidate))).toBe(false);
    }
    if (!held) for (const candidate of shown) failedUnseen.delete(candidate);
    // Two rows never show without the summary, and one never keeps it unheld.
    if (keys.length >= 2) expect(view.summary).toBe(true);
    if (keys.length < 2 && !held) expect(view.summary).toBe(false);
    if (!view.summary) {
      choice = undefined;
      expect(view.open).toBe(false);
    }
    // Invariant 9: a run or its result is behind the summary only if the
    // operator closed it.
    const active = view.rows.some((row) => row.item.state !== "offer");
    if (view.summary && active) expect(view.open).toBe(choice ?? true);
  }

  store.hold(false);
  expect(store.getView().rows.map((row) => row.item)).toEqual(
    latestKeys().map((candidate) => latest.get(candidate)),
  );
}

describe("Updates store", () => {
  it("shows one ordered row per product, held still, open for a run, whatever arrives", () => {
    fc.assert(fc.property(fc.array(step, { maxLength: 30, size: "max" }), replay), { numRuns });
  });

  it("notifies on every change and hands React one stable view between them", () => {
    const store = createUpdatesStore();
    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);
    const { item } = offerItem("codex");
    store.set("codex", item);
    const view = store.getView();
    expect(store.getView()).toBe(view);
    store.set("codex", item);
    expect(listener).toHaveBeenCalledOnce();
    unsubscribe();
    store.set("codex", undefined);
    expect(listener).toHaveBeenCalledOnce();
  });

  it("releases its hold when the last row leaves under the pointer", () => {
    const store = createUpdatesStore();
    store.set("codex", offerItem("codex").item);
    store.hold(true);
    store.dismiss("codex");
    expect(store.inUse()).toBe(false);
    // No pointer event follows a row that is gone, so the next offer must not
    // wait for one.
    store.set("grok", offerItem("grok").item);
    expect(store.getView().rows).toHaveLength(1);
  });

  it("shows an offer that arrived under the pointer once the last held row is dismissed", () => {
    const store = createUpdatesStore();
    store.set("codex", offerItem("codex").item);
    store.hold(true);
    store.set("grok", offerItem("grok").item);
    expect(store.getView().rows.map((row) => row.item.key)).toEqual(["codex"]);
    store.dismiss("codex");
    expect(store.getView().rows.map((row) => row.item.key)).toEqual(["grok"]);
  });

  // Found by the model: the list was empty for a moment between the two, and
  // the failure was forgotten there.
  it("scrolls to a failure that arrived under the pointer once the last held row is dismissed", () => {
    const store = createUpdatesStore();
    store.set("grok", offerItem("grok").item);
    store.hold(true);
    store.set("pwragent", failedItem("pwragent"));
    expect(store.getView().reveal).toBeUndefined();
    store.dismiss("grok");
    expect(store.getView().reveal).toEqual({ key: "pwragent" });
  });

  it("keeps the summary until release when a dismissal leaves one row", () => {
    const store = createUpdatesStore();
    store.set("codex", offerItem("codex").item);
    store.set("grok", offerItem("grok").item);
    store.toggle();
    store.hold(true);
    store.dismiss("grok");
    expect(store.getView()).toMatchObject({ summary: true, open: true });
    store.hold(false);
    expect(store.getView()).toMatchObject({ summary: false, open: false });
  });
});

describe("Updates announcements", () => {
  const texts = (store: ReturnType<typeof createUpdatesStore>) =>
    store.getAnnouncements().map((announcement) => announcement.text);

  it("says an offer once, however often its producer reads it again", () => {
    const store = createUpdatesStore();
    store.set("codex", offerItem("codex").item);
    store.set("codex", offerItem("codex").item);
    store.set("codex", undefined);
    store.set("codex", offerItem("codex").item);
    expect(texts(store)).toEqual(["Codex 2.0.0 is available"]);
  });

  it("says a second failure of the same update, and never a run's progress", () => {
    const store = createUpdatesStore();
    store.set("codex", failedItem("codex"));
    store.set("codex", runningItem("codex", 10));
    store.set("codex", runningItem("codex", 90));
    store.set("codex", failedItem("codex"));
    expect(texts(store)).toEqual(["Codex update failed", "Codex update failed"]);
  });

  it("speaks while the rows are held, and never grows without bound", () => {
    const store = createUpdatesStore();
    store.set("codex", offerItem("codex").item);
    store.hold(true);
    store.set("grok", offerItem("grok").item);
    expect(texts(store)).toContain("Grok Build 2.0.0 is available");
    for (let version = 0; version < 40; version += 1) {
      store.set("grok", offerItem("grok", { announcement: `Grok Build ${version} is available` }).item);
    }
    expect(texts(store).length).toBeLessThanOrEqual(8);
    expect(texts(store).at(-1)).toBe("Grok Build 39 is available");
  });
});

describe("Updates summary copy", () => {
  const row = (item: UpdateItem, withdrawn = false) => ({ item, withdrawn });

  it("counts offers, follows one run's percentage, then counts runs", () => {
    const codex = offerItem("codex").item;
    const grok = offerItem("grok").item;
    expect(updatesSummary([row(codex), row(grok)])).toEqual({
      tone: "offer", title: "2 updates", names: "Codex, Grok Build",
    });
    expect(updatesSummary([row(runningItem("codex", 42)), row(grok)]).title).toBe("Updating Codex · 42%");
    expect(updatesSummary([row(runningItem("codex")), row(grok)]).title).toBe("Updating Codex");
    expect(updatesSummary([row(runningItem("codex")), row(runningItem("grok")), row(offerItem("antigravity").item)]).title)
      .toBe("Updating 2 of 3");
  });

  it("puts a failure before a run, because only it needs the operator", () => {
    expect(updatesSummary([row(failedItem("codex")), row(runningItem("grok", 10))])).toMatchObject({
      tone: "error", title: "Codex update failed",
    });
    expect(updatesSummary([row(failedItem("codex")), row(failedItem("grok")), row(succeededItem("antigravity"))]).title)
      .toBe("2 updates failed");
  });

  it("warns for a Codex that is too old", () => {
    expect(updatesSummary([row(offerItem("codex", { warning: true }).item), row(offerItem("grok").item)]).tone).toBe("warning");
  });

  it("names what Update all runs, and says PwrAgent waits", () => {
    const codex = offerItem("codex").item;
    const grok = offerItem("grok").item;
    const agy = offerItem("antigravity").item;
    expect(updateAllCopy([row(codex)])).toBeUndefined();
    expect(updateAllCopy([row(offerItem("pwragent").item), row(codex)])).toBeUndefined();
    expect(updateAllCopy([row(codex), row(grok, true)])).toBeUndefined();
    expect(updateAllCopy([row(codex), row(grok), row(agy)])).toEqual({
      name: "Update all: Codex, Grok Build and Antigravity",
      detail: "Update all: Codex, Grok Build and Antigravity",
    });
    expect(updateAllCopy([row(offerItem("pwragent").item), row(codex), row(grok)])).toEqual({
      name: "Update all: Codex and Grok Build",
      detail: "Update all: Codex and Grok Build. PwrAgent waits for Restart.",
    });
  });
});
