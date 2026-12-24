import fc from "fast-check";
import { expect, it } from "vitest";
import { launchState, launchValues, pickModel, pickSetting } from "../apps/ios/launch";

const levels = ["low", "medium", "high"], speeds = ["standard", "fast", "ultrafast"], access = ["default", "auto"];
const list = values => fc.subarray(values);
const model = fc.record({ id: fc.constantFrom("a", "b", "c"), efforts: list(levels), speeds: fc.constantFrom([], ["standard", "fast"], speeds) })
  .chain(row => fc.record({ ...Object.fromEntries(Object.entries(row).map(([key, value]) => [key, fc.constant(value)])),
    effort: row.efforts.length ? fc.constantFrom(undefined, ...row.efforts) : fc.constant(undefined) }));
// What a computer can offer: what it opens on is always in its own list.
const offer = fc.record({ models: fc.uniqueArray(model, { selector: ({ id }) => id, maxLength: 3 }), auto: fc.boolean() })
  .chain(({ models, auto }) => (models.length ? fc.constantFrom(...models) : fc.constant(undefined)).chain(open => fc.record({
    models: fc.constant(models), more: fc.constant(0), withheld: fc.constant(["full-access"]), access: fc.constant(auto ? access : ["default"]),
    model: fc.constant(open?.id), speed: open?.speeds.length ? fc.constantFrom(...open.speeds) : fc.constant(open && "standard"),
  })));
const offers = (options, values, workspace) => {
  const row = options.models.find(({ id }) => id === values.model);
  return (values.model === undefined ? !options.models.length : !!row)
    && (values.effort === undefined || row.efforts.includes(values.effort))
    && (values.speed === undefined || values.speed === "standard" || row.speeds.includes(values.speed))
    && options.access.includes(values.access) && (values.workspace === undefined || !!workspace);
};
const where = fc.constantFrom(undefined, "local", "worktree");
const tap = fc.record({ field: fc.constantFrom("model", "effort", "speed", "access"), at: fc.nat() });

/** Tap what the menus list. Nothing else can be chosen. */
function use(options, picks, taps) {
  for (const { field, at } of taps) {
    const { model } = launchState(options, picks);
    const menu = { model: options.models.map(({ id }) => id), effort: model?.efforts ?? [], speed: model?.speeds ?? [], access: options.access }[field];
    const value = menu[at % menu.length];
    if (value === undefined) continue;
    picks = field === "model" ? pickModel(options, picks, value) : pickSetting(options, picks, { [field]: value });
  }
  return picks;
}

it("property: a Start that is allowed asks only for what the computer offers", () => {
  fc.assert(fc.property(offer, offer, fc.array(tap, { maxLength: 6 }), where, where, (before, now, taps, opens, place) => {
    const picks = use(before, {}, taps);
    // Every tap was on something offered, so nothing is missing yet.
    expect(launchState(before, picks, opens, opens && place).gone).toEqual([]);
    const state = launchState(now, picks, opens, place), values = launchValues(state, picks);
    // A level belongs to the model it was chosen for, not to the next default.
    if (picks.effort !== undefined || picks.speed === "fast") expect(values.model).toBe(picks.model);
    if (!state.gone.length) expect(offers(now, values, opens)).toBe(true);
    // Whatever the computer has changed, a choice is kept or asked for again.
    for (const [field, value] of Object.entries(picks)) {
      if (value === undefined || (field === "speed" && value === "standard")) continue;
      expect(values[field]).toBe(value);
    }
    if (place === "worktree") expect(values.workspace).toBe("worktree");
  }), { numRuns: 100 });
});

it("property: an untouched sheet starts with what the computer opens on", () => {
  fc.assert(fc.property(offer, where, (options, opens) => {
    const values = launchValues(launchState(options, {}, opens), {}), open = options.models.find(({ id }) => id === options.model);
    expect(values).toEqual({ model: options.model, effort: open?.effort, speed: open?.speeds.length ? options.speed : undefined,
      access: "default", workspace: opens });
  }), { numRuns: 100 });
});
