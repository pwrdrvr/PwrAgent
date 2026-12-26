import { EventEmitter, getEventListeners } from "node:events";
import type { Socket } from "node:net";
import fc from "fast-check";
import { expect, it } from "vitest";
import type { Pwf3Frame } from "@pwragent/federation/pwf3/codec";
import { body, tuple } from "@pwragent/federation/pwf3-navigation/wire";
import { fields, type Session } from "@pwragent/federation/pwf3-transport/session";
import { ConnectLinks } from "../federation/connect-links";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const ids = (count: number) => Array.from({ length: count }, (_, i) => i + 1);
const data = (stream: number) => tuple(stream, Uint8Array.of(stream));
const reset = (stream: number) => tuple(stream, undefined, undefined, true);

/** Run real connect.link calls against a port with controllable connection completion. */
function gateway(connect: (attempt: number) => Promise<void>) {
  const life = new AbortController();
  let reply: Pwf3Frame;
  const session = {
    peer: "phone", signal: life.signal, send(frame: Pwf3Frame) { reply = frame; },
  } as unknown as Session;
  const work = { attempts: 0, active: 0, peak: 0, writes: [] as number[] };
  const links = new ConnectLinks({
    allows: () => true,
    open: async () => ({
      check() {}, close() {},
      async connect() {
        work.attempts++;
        work.peak = Math.max(work.peak, ++work.active);
        try { await connect(work.attempts); }
        catch (error) { work.active--; throw error; }
        const socket = Object.assign(new EventEmitter(), {
          readableLength: 0, writableLength: 0, read: () => null,
          write(bytes: Uint8Array) { work.writes.push(bytes[0]!); },
        }) as unknown as Socket;
        return { socket, touch() {}, close() { work.active--; } };
      },
    }),
  });
  async function call(params: ReturnType<typeof tuple>) {
    await links.handle({ lane: 2, streamId: 1, frameType: 1, flags: 0,
      payload: fields("connect.link", 10000, params) }, life.signal, session);
    expect(reply.frameType).toBe(2);
    return body(reply.payload).get(1) as ReturnType<typeof tuple>;
  }
  const open = async () => (await call(tuple("open", tuple("thread", "codex"), "http", "localhost", 8080))).get(1) as number;
  const push = (link: number, changes: ReturnType<typeof tuple>[]) => call(tuple("push", link, changes));
  return { life, work, open, push, call, dispose: () => links.dispose() };
}

it("does not start waiting connections cancelled in the same reset batch", async () => {
  const page = gateway(async () => {});
  try {
    const link = await page.open();
    const streams = ids(9);
    await page.push(link, streams.map(data));
    expect(page.work.active).toBe(8);
    await page.push(link, streams.map(reset));
    expect(page.work.attempts).toBe(8);
    expect(page.work.active).toBe(0);
  } finally { page.dispose(); }
});

it.each(["resolve", "reject"])("keeps a reset dial's slot until its connection settles (%s)", async (outcome) => {
  const first = Promise.withResolvers<void>();
  const page = gateway((attempt) => attempt === 1 ? first.promise : Promise.resolve());
  try {
    const link = await page.open();
    await page.push(link, ids(9).map(data));
    await page.push(link, [reset(1), data(1)]);
    if (outcome === "resolve") first.resolve();
    else first.reject(new Error("connection failed"));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(page.work.peak).toBe(8);
    expect(page.work.writes).toEqual(ids(9).slice(1));
  } finally { page.dispose(); }
});

it("releases the session listener when the last page closes", async () => {
  const page = gateway(async () => {});
  try {
    const link = await page.open();
    await page.call(tuple("close", link));
    expect(getEventListeners(page.life.signal, "abort")).toHaveLength(0);
  } finally { page.dispose(); }
});

it("fills the slot of a failed connection when the phone collects its reset", async () => {
  const page = gateway(async (attempt) => {
    if (attempt === 1) throw new Error("connection failed");
  });
  try {
    const link = await page.open();
    await page.push(link, ids(9).map(data));
    await new Promise<void>((resolve) => setImmediate(resolve));
    const reply = await page.call(tuple("pull", link));
    expect(reply.get(1)).toEqual([reset(1)]);
    expect(page.work.active).toBe(8);
    expect(page.work.writes).toEqual(ids(9).slice(1));
  } finally { page.dispose(); }
});

it("only fills free slots with surviving streams, however resets race with connection completion", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.integer({ min: 9, max: 32 }),
    fc.shuffledSubarray(ids(32)), async (scheduler, count, order) => {
      const page = gateway(() => scheduler.schedule(Promise.resolve(), "connect"));
      try {
        const link = await page.open();
        const streams = ids(count);
        const dropped = order.filter((id) => id <= count);
        const survivors = streams.filter((id) => !dropped.includes(id)).slice(0, 8);
        await page.push(link, streams.map(data));
        const batch = scheduler.schedule(Promise.resolve(), "reset batch").then(() =>
          page.push(link, [...dropped.map(reset), ...dropped.map(data)]));
        await drainSchedulerUntil(scheduler, () => scheduler.count() === 0);
        await batch;
        expect(page.work.peak).toBe(8);
        expect(page.work.active).toBe(survivors.length);
        expect(page.work.attempts).toBe(8 + survivors.filter((id) => id > 8).length);
        expect(page.work.writes.filter((id) => !dropped.includes(id)).sort((a, b) => a - b)).toEqual(survivors);
        page.life.abort();
        expect(page.work.active).toBe(0);
      } finally { page.dispose(); }
    }), { numRuns: dstRunCount(10) });
});
