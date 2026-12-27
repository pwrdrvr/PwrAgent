import { createHash, randomUUID } from "node:crypto";
import { encodeCbor } from "@pwragent/federation/pwf3/cbor";
import { record, tuple } from "@pwragent/federation/pwf3-navigation/wire";
import type { DetCbor } from "@pwragent/shared/contracts/pwf3";
import fc from "fast-check";
import { expect, it } from "vitest";
import { ConnectActions, type ConnectActionsPort } from "../federation/connect-actions";
import type { ConnectCaller } from "../federation/connect-threads";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const owner = "owner";

function dispatch(tag: "thread.create", id: string, target: DetCbor, input: DetCbor) {
  const hash = createHash("sha256").update(encodeCbor(tuple(tag, owner, undefined, undefined, undefined, target, input))).digest();
  return record(tuple(tag, owner, id, Date.now(), hash, target, input));
}
const create = (id: string, title = "0") =>
  dispatch("thread.create", id, tuple(owner), tuple("codex", "scratch", undefined, title));

// One phone attested by two gateways, and a second phone. The namespace is
// what keeps their receipts apart.
const callers = ["phone:a@studio", "phone:a@laptop", "phone:b@studio"];

type Step =
  | { kind: "send"; caller: number; request: number; fails: boolean }
  | { kind: "access"; caller: number; allowed: boolean }
  | { kind: "run"; steps: number };
const step: fc.Arbitrary<Step> = fc.oneof(
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("send" as const), caller: fc.nat(2), request: fc.nat(1), fails: fc.boolean() }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("access" as const), caller: fc.nat(2), allowed: fc.boolean() }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("run" as const), steps: fc.integer({ min: 1, max: 4 }) }) },
);

/**
 * The owner promises that one request starts at most one thread, that every
 * answer to it names that thread, and that nothing starts without access.
 */
async function replay(s: fc.Scheduler, steps: Step[]) {
  const allowed = callers.map(() => true);
  const started: string[] = [];
  // Which attempt reaches the provider is only known there, so failure is a
  // property of the provider's next start and not of a request.
  const failures: boolean[] = [];
  let unauthorized = 0;
  const port = {
    index: () => s.schedule(Promise.resolve({ threads: [], directories: [] }), "index"),
    canonicalReview: async () => undefined,
    backends: () => s.schedule(Promise.resolve([{ id: "codex", label: "Codex" }]), "backends"),
    // The title names the caller, so the provider can tell who is starting.
    async createThread({ title }: { title?: string }) {
      if (!allowed[Number(title)]) unauthorized++;
      const fails = failures.shift() ?? false;
      await s.schedule(Promise.resolve(), "start");
      if (fails) throw new Error("Provider refused");
      const threadId = "thread-" + started.length;
      started.push(threadId);
      return { backend: "codex", threadId, executionMode: "default" };
    },
  } as unknown as ConnectActionsPort;
  const actions = new ConnectActions(port, () => {});
  const caller = (index: number): ConnectCaller => ({ owner, receipts: callers[index]!, allows: () => allowed[index]! });
  const ids = callers.map(() => [randomUUID(), randomUUID()]);
  const answers = new Map<string, Set<string>>();
  const pending: Promise<void>[] = [];
  let settled = 0;
  const send = (index: number, request: number) => {
    const key = index + "/" + request;
    pending.push(actions.command("thread.create", true, create(ids[index]![request]!, String(index)), caller(index)).then(receipt => {
      const names = answers.get(key) ?? new Set<string>();
      names.add(String(record(receipt.get(9)).get(1)));
      answers.set(key, names);
    }, () => {}).finally(() => { settled++; }));
  };
  for (const entry of steps) {
    if (entry.kind === "send") {
      failures.push(entry.fails);
      send(entry.caller, entry.request);
    } else if (entry.kind === "access") allowed[entry.caller] = entry.allowed;
    else for (let i = 0; i < entry.steps && s.count(); i++) await s.waitOne();
  }
  await drainSchedulerUntil(s, () => settled === pending.length);
  // A phone that lost every answer asks again with the same request.
  failures.length = 0;
  allowed.fill(true);
  const before = started.length;
  const known = answers.size;
  for (const key of [...answers.keys()]) send(Number(key.split("/")[0]), Number(key.split("/")[1]));
  await drainSchedulerUntil(s, () => settled === pending.length);
  expect(started).toHaveLength(before);
  expect(unauthorized).toBe(0);
  expect(answers.size).toBe(known);
  const named = [...answers.values()].map(names => [...names]);
  // One answer per request, and one request per started thread.
  expect(named.every(names => names.length === 1)).toBe(true);
  expect(named.flat().sort()).toEqual([...started].sort());
}

it("starts one thread per request in every order of retries, failures and access changes", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.array(step, { minLength: 1, maxLength: 14, size: "max" }), replay),
    { numRuns: dstRunCount(20) });
});

it.each([
  { pressure: "same phone", count: 128, source: () => callers[0]! },
  { pressure: "another phone", count: 200, source: () => callers[2]! },
  { pressure: "many phones", count: 65, source: (i: number) => "phone:other-" + i },
])("keeps the first live receipt under pressure from $pressure", async ({ count, source }) => {
  let started = 0;
  const actions = new ConnectActions({
    index: async () => ({ threads: [], directories: [] }), canonicalReview: async () => undefined,
    backends: () => [{ id: "codex", label: "Codex" }],
    createThread: async () => ({ backend: "codex", threadId: "thread-" + ++started, executionMode: "default" }),
  } as unknown as ConnectActionsPort, () => {});
  const from = (receipts: string): ConnectCaller => ({ owner, receipts, allows: () => true });
  const id = randomUUID();
  const request = create(id);
  const first = await actions.command("thread.create", true, request, from(callers[0]!));
  for (let i = 0; i < count; i++) await actions.command("thread.create", true, create(randomUUID()), from(source(i)));
  const again = await actions.command("thread.create", true, request, from(callers[0]!));
  expect(record(again.get(9)).get(1)).toBe(record(first.get(9)).get(1));
  expect(started).toBe(count + 1);
});
