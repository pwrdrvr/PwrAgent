import fc from "fast-check";
import { expect, it } from "vitest";
import type { DetCbor } from "@pwragent/shared/contracts/pwf3";
import { LinkPage } from "../../../../../apps/ios/links";
import { tuple } from "../../../../../packages/federation/relay/viewer";
import { dstRunCount } from "./helpers/dst-kit";

/**
 * The phone's end of a localhost page between its two neighbours. Swift hands
 * over one read per connection at a time and waits for it to settle. The
 * gateway starts a stream at a number above every earlier one, and ignores
 * any other number it does not know. Every reply waits until a step frees it.
 */
type Step =
  | { kind: "send"; from: number; end: boolean }
  | { kind: "drop"; from: number }
  | { kind: "computer"; from: number; what: "data" | "end" | "reset" | "hold" | "resume" }
  | { kind: "pushed" } | { kind: "taken"; fails: boolean };
type Stream = { from: number; bytes: number[]; ended: boolean; done: boolean };

const CONNECTIONS = 4;
const turn = () => new Promise<void>((resolve) => { setImmediate(resolve); });

async function replay(steps: Step[]): Promise<void> {
  const pushes: (() => void)[] = [];
  const writes: { resolve: () => void; reject: (error: Error) => void }[] = [];
  let pull: PromiseWithResolvers<Map<number, DetCbor>> | undefined;
  let answer: DetCbor[] = [];
  const gateway = new Map<number, Stream>();
  let last = 0;
  const wrong: string[] = [];
  const swift = Array.from({ length: CONNECTIONS + 1 }, () => ({ given: [] as number[], waiting: 0, sent: false, gone: false, reset: false }));

  function push(items: Map<number, unknown>[]): void {
    for (const item of items) {
      const number = item.get(1) as number;
      const data = item.get(2) as Uint8Array | undefined;
      let stream = gateway.get(number);
      if (!stream) {
        if (number <= last || item.get(4)) continue;
        last = number;
        gateway.set(number, stream = { from: data?.[0] ?? -1, bytes: [], ended: false, done: false });
      }
      if (item.get(4)) stream.done = true;
      if (data && !stream.done) stream.bytes.push(...data);
      if (data?.some((byte, index) => index % 2 === 0 && byte !== stream!.from)) wrong.push("mixed two connections");
    }
  }
  const flush = () => {
    if (!pull || !answer.length) return;
    pull.resolve(tuple(answer));
    pull = undefined;
    answer = [];
  };
  const page = new LinkPage(async (params) => {
    if (params.get(1) === "push") {
      push(params.get(3) as Map<number, unknown>[]);
      await new Promise<void>((resolve) => { pushes.push(resolve); });
    }
    if (params.get(1) !== "pull") return new Map();
    pull = Promise.withResolvers();
    return await pull.promise;
  }, 1, {
    write: () => new Promise((resolve, reject) => { writes.push({ resolve: () => resolve(undefined), reject }); }),
    end: async () => {},
    reset: async (from) => { swift[from]!.reset = true; },
  }, () => { wrong.push("page failed"); });

  for (const step of steps) {
    if (step.kind === "send") {
      const connection = swift[step.from]!;
      // Bytes already on their way when the computer drops a connection still arrive.
      if (connection.waiting || connection.sent || connection.gone) continue;
      const data = Uint8Array.of(step.from, connection.given.length % 251);
      if (!connection.reset) connection.given.push(...data);
      connection.sent = step.end;
      connection.waiting += 1;
      void page.receive(step.from, data, step.end).then(() => { connection.waiting -= 1; });
    }
    if (step.kind === "drop" && !swift[step.from]!.gone) {
      swift[step.from]!.gone = true;
      page.reset(step.from);
    }
    if (step.kind === "computer") {
      const [number, stream] = [...gateway].find(([, entry]) => entry.from === step.from && !entry.done) ?? [];
      if (!stream || !number || (stream.ended && step.what !== "reset" && step.what !== "resume" && step.what !== "hold")) continue;
      if (step.what === "data") answer.push(tuple(number, Uint8Array.of(1)));
      if (step.what === "end") {
        stream.ended = true;
        answer.push(tuple(number, undefined, true));
      }
      if (step.what === "reset") {
        stream.done = true;
        answer.push(tuple(number, undefined, undefined, true));
      }
      if (step.what === "hold" || step.what === "resume") answer.push(tuple(number, undefined, undefined, undefined, step.what === "hold"));
      flush();
    }
    if (step.kind === "pushed") pushes.shift()?.();
    if (step.kind === "taken") {
      const write = writes.shift();
      if (step.fails) write?.reject(new Error("gone"));
      else write?.resolve();
    }
    await turn();
    flush();
  }
  // The computer ends what is left, and nothing is held back any more.
  for (let round = 0; round < 4 || pushes.length || writes.length || answer.length; round++) {
    for (const resolve of pushes.splice(0)) resolve();
    for (const { resolve } of writes.splice(0)) resolve();
    if (round === 2) for (const [number, stream] of gateway) if (!stream.done) answer.push(tuple(number, undefined, undefined, true));
    flush();
    await turn();
  }
  for (const [from, connection] of swift.entries()) {
    const taken = [...gateway.values()].filter((stream) => stream.from === from);
    const bytes = taken.flatMap((stream) => stream.bytes);
    if (taken.length > 1) wrong.push(`connection ${from} started twice`);
    if (connection.waiting) wrong.push(`connection ${from} never told it may send more`);
    if (!connection.gone && !connection.reset && String(bytes) !== String(connection.given)) wrong.push(`connection ${from} lost bytes`);
  }
  page.close();
  expect(wrong).toEqual([]);
}

// Swift counts from 1.
const from = fc.integer({ min: 1, max: CONNECTIONS });
const step: fc.Arbitrary<Step> = fc.oneof(
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("send" as const), from, end: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("drop" as const), from }) },
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("computer" as const), from,
    what: fc.constantFrom("data" as const, "end" as const, "reset" as const, "hold" as const, "resume" as const) }) },
  { weight: 3, arbitrary: fc.constant({ kind: "pushed" as const }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("taken" as const), fails: fc.boolean() }) },
);

it("carries a connection that speaks after a newer one", () => replay([
  // WebKit opens spare connections, and uses them in any order.
  { kind: "send", from: 2, end: false }, { kind: "send", from: 1, end: false },
]));

it("answers a paused connection that the page drops", () => replay([
  { kind: "send", from: 1, end: false }, { kind: "computer", from: 1, what: "hold" }, { kind: "drop", from: 1 }, { kind: "pushed" },
]));

it("never restarts a connection the computer dropped", () => replay([
  { kind: "send", from: 1, end: false }, { kind: "pushed" }, { kind: "computer", from: 1, what: "reset" }, { kind: "send", from: 1, end: false },
]));

it("ends a connection in the page too when it takes no more bytes", () => replay([
  { kind: "send", from: 1, end: false }, { kind: "computer", from: 1, what: "data" }, { kind: "pushed" },
  { kind: "taken", fails: true }, { kind: "send", from: 1, end: false },
]));

it("keeps every connection's bytes and answers every read, whatever happens when", async () => {
  await fc.assert(fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 24, size: "max" }), replay), { numRuns: dstRunCount(5) });
});
