import fc from "fast-check";
import { afterEach, expect, it, vi } from "vitest";
import { ReadError } from "../packages/federation/relay/viewer";
import { WireErrorCode as E } from "../packages/shared/src/contracts/pwf3";
import { followEveryMs, followMisses, followStart, launchState, launchValues, lostMisses, pickModel, pickSetting } from "../apps/ios/launch";

const levels = ["low", "medium", "high"], speeds = ["standard", "fast", "ultrafast"], access = ["default", "auto", "full-access"];
const list = values => fc.subarray(values);
const model = fc.record({ id: fc.constantFrom("a", "b", "c"), efforts: list(levels), speeds: fc.constantFrom([], ["standard", "fast"], speeds) })
  .chain(row => fc.record({ ...Object.fromEntries(Object.entries(row).map(([key, value]) => [key, fc.constant(value)])),
    effort: row.efforts.length ? fc.constantFrom(undefined, ...row.efforts) : fc.constant(undefined) }));
// What a computer can offer: what it opens on is always in its own list.
const offer = fc.record({ models: fc.uniqueArray(model, { selector: ({ id }) => id, maxLength: 3 }), modes: list(access.slice(1)).map(more => ["default", ...more]) })
  .chain(({ models, modes }) => (models.length ? fc.constantFrom(...models) : fc.constant(undefined)).chain(open => fc.record({
    models: fc.constant(models), more: fc.constant(0), access: fc.constant(modes), opens: fc.constantFrom(...modes),
    model: fc.constant(open?.id), speed: open?.speeds.length ? fc.constantFrom(...open.speeds) : fc.constant(open && "standard"),
  })));
const offers = (options, values, project) => {
  const row = options.models.find(({ id }) => id === values.model);
  return (values.model === undefined ? !options.models.length : !!row)
    && (values.effort === undefined || row.efforts.includes(values.effort))
    && (values.speed === undefined || values.speed === "standard" || row.speeds.includes(values.speed))
    && options.access.includes(values.access) && (values.workspace === undefined || !!project.workspace)
    // Without a list the computer checks the environment itself.
    && (!values.environment || !project.environments || project.environments.some(({ id }) => id === values.environment));
};
const where = fc.constantFrom(undefined, "local", "worktree");
const project = fc.record({ workspace: where, environments: fc.option(fc.subarray(["web", "ios"], { minLength: 1 })
  .map(ids => ids.map(id => ({ id }))), { nil: undefined }) })
  .chain(({ workspace, environments }) => fc.record({ workspace: fc.constant(workspace), environments: fc.constant(environments),
    environment: fc.constantFrom(undefined, ...environments?.map(({ id }) => id) ?? []) }));
const place = fc.record({ workspace: where, environment: fc.constantFrom(undefined, "", "web", "ios") });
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
  fc.assert(fc.property(offer, offer, fc.array(tap, { maxLength: 6 }), project, place, (before, now, taps, project, place) => {
    const picks = use(before, {}, taps);
    // Every tap was on something offered, so nothing is missing yet.
    expect(launchState(before, picks).gone).toEqual([]);
    const state = launchState(now, picks, project, place), values = launchValues(state, picks);
    // A level belongs to the model it was chosen for, not to the next default.
    if (picks.effort !== undefined || picks.speed === "fast") expect(values.model).toBe(picks.model);
    if (!state.gone.length) expect(offers(now, values, project)).toBe(true);
    // Whatever the computer has changed, a choice is kept or asked for again.
    for (const [field, value] of Object.entries(picks)) {
      if (value === undefined || (field === "speed" && value === "standard")) continue;
      expect(values[field]).toBe(value);
    }
    if (place.workspace === "worktree") expect(values.workspace).toBe("worktree");
    if (place.environment) expect(values.environment).toBe(place.environment);
    // A project's own environment never replaces a choice of none.
    if (place.environment === "") expect(values.environment || undefined).toBe(undefined);
  }), { numRuns: 100 });
});

it("property: an untouched sheet starts with what the computer opens on", () => {
  fc.assert(fc.property(offer, project, (options, project) => {
    const values = launchValues(launchState(options, {}, project), {}), open = options.models.find(({ id }) => id === options.model);
    expect(values).toEqual({ model: options.model, effort: open?.effort, speed: open?.speeds.length ? options.speed : undefined,
      access: options.opens, workspace: project.workspace,
      environment: project.environments && (project.environment ?? "") });
  }), { numRuns: 100 });
});

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

const quiet = ["none", "offline", "late", "dropped"];
const asks = fc.array(fc.record({
  // What the next ask meets: no session, an unreachable computer, a lost reply, a closed socket, or an answer.
  meets: fc.constantFrom(...quiet, "working", "working", "done", "refused", "restarted"),
  times: fc.constantFrom(1, 2, lostMisses, followMisses - 1, followMisses), locked: fc.nat(100),
}), { minLength: 1, maxLength: 8, size: "max" });

async function follow(steps, heard = true) {
  vi.useFakeTimers({ toFake: ["setTimeout"] });
  const page = { hidden: false };
  vi.stubGlobal("document", page);
  const line = steps.flatMap(step => Array.from({ length: step.times }, (_, i) => ({ meets: step.meets, locked: i ? 0 : step.locked })));
  let at = 0, lastly;
  const ask = () => {
    expect(page.hidden).toBe(false);
    const { meets } = line[at++] ?? { meets: "done" };
    if (meets === "none") return undefined;
    if (meets === "working" || meets === "done") return Promise.resolve(new Map([[4, meets === "done" ? "completed" : "dispatching"]]));
    return Promise.reject(meets === "dropped" ? new Error("Disconnected") : new ReadError({ offline: E.ERR_PEER_OFFLINE,
      late: E.ERR_DEADLINE_EXCEEDED, refused: E.ERR_INVALID_REQUEST, restarted: E.ERR_RESOURCE_NOT_FOUND }[meets], meets));
  };
  // The person's view: every answer resets their patience, and a locked iPhone does not use it.
  let want, silence = 0, count = 0, started = 0, patience = heard ? followMisses : lostMisses;
  for (const { meets } of [...line, { meets: "done" }]) {
    count++;
    if (meets === "done") want = "completed";
    else if (meets === "refused") want = E.ERR_INVALID_REQUEST;
    else if (meets === "restarted") want = E.ERR_PEER_DISCONNECTED;
    else if (meets === "working") { silence = 0; patience = followMisses; }
    else if (++silence === patience) want = E.ERR_PEER_DISCONNECTED;
    if (want) break;
  }
  const done = followStart(ask, () => { started++; }, heard ? undefined : lostMisses).then(answer => { lastly = answer.get(4); }, error => { lastly = error.code; });
  while (lastly === undefined) {
    const { locked } = line[at] ?? { locked: 0 };
    page.hidden = true;
    for (let i = 0; i < locked; i++) await vi.advanceTimersByTimeAsync(followEveryMs);
    page.hidden = false;
    await vi.advanceTimersByTimeAsync(followEveryMs);
  }
  await done;
  expect(lastly).toBe(want);
  expect(at).toBe(count);
  // The sheet says it is being set up only once the computer has said so.
  expect(started).toBe(line.slice(0, count).filter(({ meets }) => meets === "working").length);
}

it("property: following a Start ends with what the computer says, and gives up only on a computer that stays silent", async () => {
  await fc.assert(fc.asyncProperty(asks, fc.boolean(), follow), { numRuns: Number(process.env.MBT_RUNS ?? 20) });
}, process.env.MBT_RUNS ? 120_000 : undefined);

it("keeps following across an hour in a pocket and a new network", () => follow([
  { meets: "working", times: 1, locked: 1200 }, { meets: "none", times: followMisses - 1, locked: 0 }, { meets: "done", times: 1, locked: 0 },
]));
