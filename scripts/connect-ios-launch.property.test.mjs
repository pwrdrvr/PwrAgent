import fc from "fast-check";
import { afterEach, expect, it, vi } from "vitest";
import { deliverCommand, followEveryMs, followSilenceMs, lostSilenceMs, quickFollowMs, quickFollows, threadCreation } from "../packages/federation/src/pwf3-client/commands";
import { WireErrorCode as E } from "../packages/shared/src/contracts/pwf3";
import { recentRows, recentsKept, recentsShown, rememberRecent, storedRecents } from "../apps/ios/recents";
import { launchState, launchValues, pickModel, pickSetting } from "../apps/ios/launch";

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

const recent = fc.record({ backend: fc.constantFrom("codex", "claude", "gone"), model: fc.constantFrom(undefined, "a", "b", "c", "d"),
  effort: fc.constantFrom(undefined, ...levels, "max"), speed: fc.constantFrom(undefined, ...speeds) });

it("property: every recent on show starts as it reads, newest first, and nothing it leaves out could", () => {
  fc.assert(fc.property(fc.array(recent, { maxLength: 40 }), offer, offer, (started, codex, claude) => {
    const backends = [{ id: "codex", label: "Codex", launch: codex }, { id: "claude", label: "Claude", launch: claude }];
    let kept = [];
    for (const [at, item] of started.entries()) kept = rememberRecent(kept, { ...item, at });
    expect(kept.length).toBeLessThanOrEqual(recentsKept);
    expect(storedRecents(JSON.parse(JSON.stringify(kept)))).toEqual(JSON.parse(JSON.stringify(kept)));
    // The order in storage is by computer, not by time.
    const rows = recentRows([...kept].reverse(), backends);
    const asked = rows.map(({ backend, picks }) => {
      const state = launchState(backend.launch, picks), values = launchValues(state, picks);
      expect(state.gone).toEqual([]);
      expect(offers(backend.launch, values, {})).toBe(true);
      return JSON.stringify([backend.id, values.model, values.effort, values.speed ?? "standard"]);
    });
    expect(new Set(asked).size).toBe(rows.length);
    // The oracle asks for each in turn, and takes what the computer would start.
    const want = new Set();
    for (const { backend, model, effort, speed } of kept) {
      const options = backends.find(({ id }) => id === backend)?.launch, row = options?.models.find(({ id }) => id === model);
      if (!options || (options.models.length ? !row : model !== undefined) || (effort !== undefined && !row?.efforts.includes(effort))) continue;
      want.add(JSON.stringify([backend, model, effort ?? row?.effort, row?.speeds.includes(speed) ? speed : "standard"]));
    }
    expect(asked).toEqual([...want].slice(0, recentsShown));
  }), { numRuns: 100 });
});

it("reads each list of models once, however many recents it no longer offers", () => {
  let reads = 0;
  const models = Array.from({ length: 100 }, (_, i) => ({ efforts: [], speeds: [], get id() { reads++; return "m" + i; } }));
  const gone = Array.from({ length: 640 }, (_, at) => ({ backend: "codex", model: "gone" + at, at }));
  expect(recentRows(gone, [{ id: "codex", label: "Codex", launch: { models, access: [] } }])).toEqual([]);
  expect(reads).toBeLessThanOrEqual(models.length);
});

it("property: storage that another build wrote never breaks the picker", () => {
  fc.assert(fc.property(fc.oneof(fc.jsonValue(), fc.array(fc.oneof(fc.jsonValue(), recent.map(item => ({ ...item, at: 1 })),
    fc.record({ backend: fc.jsonValue(), model: fc.jsonValue(), effort: fc.jsonValue(), speed: fc.jsonValue(), at: fc.jsonValue() })))), value => {
    const recents = storedRecents(value);
    for (const { backend, model } of recents) expect([typeof backend, ["string", "undefined"].includes(typeof model)]).toEqual(["string", true]);
    expect(() => recentRows(recents, [])).not.toThrow();
  }), { numRuns: 100 });
});

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

const quiet = ["none", "offline", "late", "dropped"];
const asks = fc.array(fc.record({
  // What the next ask meets: no session, an unreachable computer, a lost reply, a closed socket, or an answer.
  meets: fc.constantFrom(...quiet, "working", "working", "done", "refused", "unconfirmed", "restarted"),
  times: fc.constantFrom(1, 2, lostSilenceMs / followEveryMs, 39, 60), locked: fc.nat(100),
}), { minLength: 1, maxLength: 8, size: "max" });

async function follow(steps, heard = true) {
  vi.useFakeTimers({ toFake: ["setTimeout"] });
  const page = { hidden: false };
  vi.stubGlobal("document", page);
  const line = steps.flatMap(step => Array.from({ length: step.times }, (_, i) => ({ meets: step.meets, locked: i ? 0 : step.locked })));
  let at = 0, lastly;
  // The person's view: every answer resets their patience, and a locked iPhone does not use it.
  let want, silence = 0, asked = 0, started = Number(heard), patience = heard ? followSilenceMs : lostSilenceMs, told = 0;
  const request = threadCreation({ requestId: "new", owner: "owner", createdAtMs: 1n }, { backend: "codex" });
  const reply = state => ({ ok: true, value: { ...request, state } });
  const lost = { ok: false, error: { code: E.ERR_PEER_DISCONNECTED, retryable: true } };
  const ask = () => {
    expect(page.hidden).toBe(false);
    // Nothing is asked once the wait is over.
    expect(want).toBe(undefined);
    const { meets } = line[at++] ?? { meets: "done" };
    silence += asked;
    if (meets === "done") want = "completed";
    else if (meets === "refused") want = E.ERR_INVALID_REQUEST;
    else if (meets === "unconfirmed") want = E.ERR_INTERNAL;
    else if (meets === "restarted") want = E.ERR_PEER_DISCONNECTED;
    else if (meets === "working") { silence = 0; started++; patience = followSilenceMs; }
    else if (silence >= patience) want = E.ERR_PEER_DISCONNECTED;
    if (meets === "none") return undefined;
    if (meets === "working" || meets === "done") return Promise.resolve(reply(meets === "done" ? "completed" : "dispatching"));
    return Promise.resolve(meets === "dropped" ? lost : { ok: false, error: {
      code: { offline: E.ERR_PEER_OFFLINE, late: E.ERR_DEADLINE_EXCEEDED,
        refused: E.ERR_INVALID_REQUEST, unconfirmed: E.ERR_INTERNAL, restarted: E.ERR_RESOURCE_NOT_FOUND }[meets], message: meets,
    } });
  };
  const done = deliverCommand(request, { dispatch: async () => heard ? reply("dispatching") : lost, receipt: ask }, {
    kind: "foreground", starting: () => { told++; }, followLoss: true, visible: () => !page.hidden,
    pause: ms => new Promise(resolve => setTimeout(resolve, asked = ms)),
  }).then(answer => { lastly = answer.ok ? answer.value.state : answer.error.code; });
  for (let slept = -1; lastly === undefined;) {
    const { locked } = slept === at ? { locked: 0 } : line[at] ?? { locked: 0 };
    slept = at;
    page.hidden = true;
    for (let i = 0; i < locked; i++) await vi.advanceTimersByTimeAsync(followEveryMs);
    page.hidden = false;
    await vi.advanceTimersByTimeAsync(quickFollowMs);
  }
  await done;
  expect(lastly).toBe(want);
  // It is said to be set up only once the computer has said so.
  expect(told).toBe(started);
}

it("property: following a Start ends with what the computer says, and gives up only on a computer that stays silent", async () => {
  await fc.assert(fc.asyncProperty(asks, fc.boolean(), follow), { numRuns: Number(process.env.MBT_RUNS ?? 20) });
}, process.env.MBT_RUNS ? 120_000 : undefined);

it("keeps following across an hour in a pocket and a new network", () => follow([
  { meets: "working", times: 1, locked: 1200 }, { meets: "none", times: 39, locked: 0 }, { meets: "done", times: 1, locked: 0 },
]));

it("asks often at first, and then less", async () => {
  const waits = [], request = threadCreation({ requestId: "new", owner: "owner", createdAtMs: 1n }, { backend: "codex" });
  const reply = state => ({ ok: true, value: { ...request, state } });
  await deliverCommand(request, { dispatch: async () => reply("dispatching"), receipt: async () => reply(waits.length < 40 ? "dispatching" : "completed") }, {
    kind: "foreground", starting: () => {}, followLoss: true, visible: () => true, pause: async ms => { waits.push(ms); },
  });
  expect(waits).toEqual(Array.from({ length: 40 }, (_, i) => i < quickFollows ? quickFollowMs : followEveryMs));
});
