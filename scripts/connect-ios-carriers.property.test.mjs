import fc from "fast-check";
import { afterEach, expect, it, vi } from "vitest";
import { headstartMs, openCarrier, refusedMs, staleMs, waitingMs, Ways } from "../apps/ios/carriers";
import { explain, failure } from "../apps/ios/connection-facts";
import { PhoneSocket, to64, ways } from "../apps/ios/phone-socket";

const computer = "00000000-0000-4000-8000-000000000001", other = "00000000-0000-4000-8000-000000000002";
const permanent = ["access:connect-declined", "access:connect-unlisted"];
const passing = ["access:connect-offline", "access:connect-no-answer", "access:connect-limit", "access:connect-waiting", "access:connect-failed", "access:no-internet", "access:timeout"];
const cloudflare = fc.constantFrom("ready", "sign-in", "access:http-530", "access:no-internet", "access:timeout", "access:storage");
const connect = fc.constantFrom("ready", "access:connect-sign-in", ...permanent, ...passing);
afterEach(() => vi.useRealTimers());

/** An iPhone whose ways answer after a time. It counts what stays open. */
function phone(plan) {
  const asked = [], up = new Set();
  return {
    asked, up,
    open: async carrier => {
      asked.push({ carrier, at: Date.now() });
      const { answer, after } = plan[carrier];
      await new Promise(done => setTimeout(done, after));
      if (answer === "ready") up.add(carrier);
      else if (answer !== "sign-in") throw new Error(answer);
      return answer;
    },
    close: carrier => { up.delete(carrier); },
  };
}
const after = fc.constantFrom(1, 40, 900, headstartMs - 1, headstartMs + 1, 9000, 20000);
const plan = fc.record({ cloudflare: fc.record({ answer: cloudflare, after }), connect: fc.record({ answer: connect, after }) });
const tryOnce = fc.record({ plan, kind: fc.constantFrom("usual", "usual", "usual", "usual", "interactive", "pairing"),
  wait: fc.constantFrom(0, 1000, 14_999, 15_000, 60_000, refusedMs, -3_600_000), network: fc.boolean(), stop: fc.option(fc.nat(25000), { freq: 5 }) });

it("opens the first way that answers, waits for no dead one, and leaves nothing else open", async () => {
  vi.useFakeTimers();
  await fc.assert(fc.asyncProperty(fc.array(tryOnce, { minLength: 1, maxLength: 10, size: "max" }), async tries => {
    const ways = new Ways();
    // A refusal is asked again after 15 seconds, then a minute, then every five.
    let refusedAt, refusals = 0;
    const patience = () => [15_000, 60_000, refusedMs][Math.min(refusals, 3) - 1];
    for (const { plan, kind, wait, network, stop } of tries) {
      vi.setSystemTime(Date.now() + wait);
      if (network) ways.networkChanged();
      const { asked, up, open, close } = phone(plan), from = Date.now(), resting = ways.resting(computer);
      const barred = refusedAt !== undefined && from - refusedAt >= 0 && from - refusedAt < patience();
      let stopped = false, took, said;
      const usual = kind === "usual";
      const result = openCarrier(open, close, { interactive: kind === "interactive", pairing: kind === "pairing", computer, ways, stopped: () => stopped })
        .then(way => way ?? "sign-in", error => error.message).finally(() => {
          took = Date.now() - from;
          said = ways.refused(computer);
        });
      if (stop !== null) setTimeout(() => { stopped = true; up.clear(); }, stop);
      await vi.advanceTimersByTimeAsync(60000);
      const got = await result, order = asked.map(({ carrier }) => carrier);
      const cut = stop !== null && stop <= took;
      // Only a try without a network is made again, while the other way still runs.
      for (const [index, carrier] of order.entries()) if (order.indexOf(carrier) < index) expect(plan[carrier].answer).toBe("access:no-internet");
      // Signing in is about Cloudflare Access alone, and a new iPhone is only ever approved there.
      if (!usual || barred) expect(order).toEqual(["cloudflare"]);
      // A refusal counts when it was heard. In the same millisecond as another end, either order is right.
      const heard = order.includes("connect") && asked.find(({ carrier }) => carrier === "connect").at - from + plan.connect.after;
      const end = Math.min(took, stop ?? Infinity);
      if (permanent.includes(plan.connect.answer) && heard !== false && (heard < end || (heard === end && said))) {
        refusedAt = from + heard;
        refusals++;
      // Any later answer replaces it, also after the clock was set back.
      } else if (heard !== false && (heard < end || (heard === end && !said))) refusedAt = undefined;
      if (got === "connect") refusals = 0;
      // Nothing is left open but the way that is in use.
      expect([...up]).toEqual(stop === null && ["cloudflare", "connect"].includes(got) ? [got] : []);
      if (cut) continue;
      const ends = asked.map(({ carrier, at }) => ({ carrier, ready: plan[carrier].answer === "ready", at: at - from + plan[carrier].after }));
      const [best] = ends.filter(({ ready }) => ready).toSorted((a, b) => a.at - b.at);
      if (best) {
        expect(took).toBe(best.at);
        expect(ends.filter(({ ready, at }) => ready && at === took).map(({ carrier }) => carrier)).toContain(got);
        // A dead first way costs no more than its head start.
        expect(asked.at(1)?.at ?? from).toBeLessThanOrEqual(from + headstartMs);
      } else if (usual) {
        // A way that may work was not left out, except one that asked for a rest.
        if (!barred && !resting) expect(new Set(order).size).toBe(2);
        const { answer } = plan.cloudflare, second = order.includes("connect") ? plan.connect.answer : resting;
        // With Access working, or down, what it said counts. Without it, a way that may work again is tried again.
        expect(got).toBe(answer !== "sign-in" ? answer : passing.includes(second) ? second : "sign-in");
      } else expect(got).toBe(plan.cloudflare.answer);
    }
  }), { numRuns: 100 });
});

// A valid sample of 100 histories exercised just 20 races. Guarantee 24
// races independently of sign-in, pairing, refusals and random stops above.
const carriers = ["cloudflare", "connect"];
const races = carriers.flatMap(first => carriers.flatMap(winner =>
  [1, 40, 900, headstartMs - 1, headstartMs + 1, 9000].map(delay => ({ first, winner, delay }))));
it.each(races)("keeps only $winner when $first leads and both answer after a $delay ms race", async ({ first, winner, delay }) => {
  vi.useFakeTimers();
  const ways = new Ways(), from = Date.now();
  if (first === "connect") ways.failed(computer, "cloudflare");
  const second = first === "connect" ? "cloudflare" : "connect";
  const { asked, up, open, close } = phone({
    [first]: { answer: "ready", after: headstartMs + delay + Number(first !== winner) },
    [second]: { answer: "ready", after: delay + Number(second !== winner) },
  });
  const result = openCarrier(open, close, { interactive: false, computer, ways, stopped: () => false })
    .then(carrier => ({ carrier, at: Date.now() }));
  await vi.advanceTimersByTimeAsync(headstartMs + delay + 1);
  expect(asked).toEqual([{ carrier: first, at: from }, { carrier: second, at: from + headstartMs }]);
  expect(await result).toEqual({ carrier: winner, at: from + headstartMs + delay });
  expect([...up]).toEqual([winner]);
});

it("goes first to the way that worked while Cloudflare is out, and back when the network is another one", async () => {
  vi.useFakeTimers();
  const ways = new Ways(), usual = { interactive: false, computer, ways, stopped: () => false };
  const go = async plan => {
    const { asked, open, close } = phone(plan), from = Date.now(), result = openCarrier(open, close, usual).then(way => [way, Date.now() - from]);
    await vi.advanceTimersByTimeAsync(30000);
    return [...await result, ...asked.map(({ carrier }) => carrier)];
  };
  const dead = { cloudflare: { answer: "access:timeout", after: 20000 }, connect: { answer: "ready", after: 800 } };
  const fine = { cloudflare: { answer: "ready", after: 300 }, connect: { answer: "ready", after: 800 } };
  expect(await go(dead)).toEqual(["connect", headstartMs + 800, "cloudflare", "connect"]);
  expect(await go(dead)).toEqual(["connect", 800, "connect"]);
  ways.networkChanged();
  expect(await go(fine)).toEqual(["cloudflare", 300, "cloudflare"]);
  // A computer that never answers there counts as much as an address that does not.
  ways.failed(computer, "cloudflare");
  expect(await go(fine)).toEqual(["connect", 800, "connect"]);
  vi.setSystemTime(Date.now() + staleMs);
  expect(await go(fine)).toEqual(["cloudflare", 300, "cloudflare"]);
});

it("spends few of the account's offers on a computer that stays away", async () => {
  vi.useFakeTimers();
  const ways = new Ways(), away = { cloudflare: { answer: "sign-in", after: 1 }, connect: { answer: "access:connect-offline", after: 300 } };
  let offers = 0;
  const from = Date.now();
  // The app tries again at least every half minute. The dashboard and a thread each do.
  while (Date.now() - from < 3_600_000) {
    for (let view = 0; view < 2; view++) {
      const { asked, open, close } = phone(away), result = openCarrier(open, close, { interactive: false, computer, ways, stopped: () => false }).catch(error => error.message);
      await vi.advanceTimersByTimeAsync(400);
      // It says why, and is not mistaken for a phone that only has to sign in.
      expect(await result).toBe("access:connect-offline");
      offers += asked.filter(({ carrier }) => carrier === "connect").length;
    }
    await vi.advanceTimersByTimeAsync(20000);
  }
  expect(offers).toBeLessThan(40);
});

it("keeps what one computer refused from the others, and forgets it when told to", () => {
  const ways = new Ways();
  ways.failed(computer, "connect", new Error("access:connect-declined"));
  ways.networkChanged();
  expect([ways.refused(computer), ways.refused(other)]).toEqual([true, false]);
  expect([ways.askAgain(computer), ways.askAgain(other)]).toEqual([expect.closeTo(15_000, -3), undefined]);
  ways.clear();
  expect(ways.refused(computer)).toBe(false);
  // Nobody asked the service, so there is nothing to spare it from.
  for (const why of ["access:no-internet", "access:connect-sign-in"]) {
    ways.failed(computer, "connect", new Error(why));
    expect(ways.resting(computer)).toBeUndefined();
  }
});

it("explains every way that Connect can fail, in words of its own", () => {
  const said = passing.filter(word => word.includes("connect-")).map(word => explain(failure(new Error(word)), "Studio").what);
  expect(new Set(said).size).toBe(said.length);
  for (const what of said) expect(what).toContain("PwrDrvr Connect");
});

it("passes a direct link's setup messages through the session, and records only to it", async () => {
  const calls = [], next = [Promise.withResolvers()], sent = [], records = [];
  const push = value => { next.at(-1).resolve(value); next.push(Promise.withResolvers()); };
  let taken = 0;
  vi.stubGlobal("window", { webkit: { messageHandlers: { phone: { async postMessage(call) {
    calls.push([call.action, call.attempt, call.data].filter(part => part !== undefined).join(" "));
    if (call.action === "open") return call.connect ? "ready:direct" : "sign-in";
    return call.action === "next" ? next[taken++].promise : "";
  } } } } });
  try {
    const life = new AbortController(), socket = new PhoneSocket({ id: computer, key: "key", hostname: "studio.example.com", team: "team" }, life.signal);
    socket.addEventListener("message", event => records.push([...new Uint8Array(event.data)]));
    expect(await socket.open(false)).toBe(true);
    expect(socket.way).toBe("relay");
    socket.send(Uint8Array.of(1));
    // One that comes before the session can carry it is dropped. The next attempt has its own.
    push("signal:1:" + to64(Uint8Array.of(9)));
    await vi.waitFor(() => expect(taken).toBe(2));
    socket.direct.ready((attempt, payload) => { if (attempt === 3) throw new Error("full"); sent.push([attempt, ...payload]); });
    push("signal:2:" + to64(Uint8Array.of(1, 7)));
    push("signal:2:");
    push("signal:3:" + to64(Uint8Array.of(1)));
    push("direct:direct-lan");
    push(to64(Uint8Array.of(5, 6)));
    await vi.waitFor(() => expect(records).toEqual([[5, 6]]));
    expect(sent).toEqual([[2, 1, 7], [2]]);
    expect(socket.way).toBe("direct-lan");
    socket.direct.receive(2, new Uint8Array());
    expect(calls.filter(call => !call.startsWith("next"))).toEqual(["open", "open", "send AQ==", "direct", "signal 2 "]);
    life.abort();
  } finally { vi.unstubAllGlobals(); }
});

it("asks again for a way that had no network, while the other one hangs", async () => {
  vi.useFakeTimers();
  const from = Date.now(), asked = [], ways = new Ways();
  ways.failed(computer, "cloudflare");
  const opened = openCarrier(async carrier => {
    asked.push([carrier, Date.now() - from]);
    await new Promise(done => setTimeout(done, carrier === "connect" ? 100 : 20000));
    if (carrier === "connect" && asked.length > 2) return "ready";
    throw new Error(carrier === "connect" ? "access:no-internet" : "access:timeout");
  }, () => {}, { interactive: false, computer, ways, stopped: () => false });
  await vi.advanceTimersByTimeAsync(30000);
  expect(await opened).toBe("connect");
  expect(asked).toEqual([["connect", 0], ["cloudflare", 100], ["connect", 100 + headstartMs]]);
});

// The link opened, and the network left before the computer could answer.
it.each([["nothing", 3000], ["a word", undefined], ["a session", undefined]])("gives a handshake three seconds on another network when it hears %s", async (heard, closes) => {
  vi.useFakeTimers();
  ways.clear();
  const calls = [], answers = [], life = new AbortController();
  vi.stubGlobal("window", { webkit: { messageHandlers: { phone: { postMessage: async ({ action }) => {
    calls.push(action);
    if (action === "next") return new Promise(resolve => answers.push(resolve));
    return action === "open" ? "ready" : "";
  } } } } });
  try {
    const socket = new PhoneSocket({ id: computer, key: "key", hostname: "studio.example.com", team: "team" }, life.signal);
    expect(await socket.open(false)).toBe(true);
    let closed;
    socket.addEventListener("close", () => { closed = Date.now(); });
    socket.send(new Uint8Array(1));
    if (heard === "a session") socket.ready();
    await vi.advanceTimersByTimeAsync(1000);
    const from = Date.now();
    ways.networkChanged();
    await vi.advanceTimersByTimeAsync(1000);
    // iOS says it twice. That is no more time.
    ways.networkChanged();
    if (heard === "a word") answers[0](to64(new Uint8Array(1)));
    await vi.advanceTimersByTimeAsync(20000);
    expect(closed && closed - from).toBe(closes);
    // It says nothing about Cloudflare on the network that is here now.
    expect(ways.order(computer)).toEqual(["cloudflare", "connect"]);
  } finally {
    life.abort();
    vi.unstubAllGlobals();
  }
});

it("tells a viewer that came too late that the link has ended", async () => {
  vi.stubGlobal("window", { webkit: { messageHandlers: { phone: { postMessage: async ({ action }) => action === "open" ? "ready" : "" } } } });
  try {
    const socket = new PhoneSocket({ id: computer, key: "key", hostname: "studio.example.com", team: "team" }, new AbortController().signal);
    await socket.open(false);
    socket.close();
    const closed = vi.fn();
    socket.addEventListener("close", closed);
    socket.send(new Uint8Array(1));
    expect(closed).toHaveBeenCalledOnce();
  } finally { vi.unstubAllGlobals(); }
});

it("asks Swift soon again when it only spares the account's offers", () => {
  vi.useFakeTimers();
  const ways = new Ways();
  for (let n = 0; n < 8; n++) {
    ways.failed(computer, "connect", new Error("access:connect-waiting"));
    expect(ways.resting(computer)).toBe("access:connect-waiting");
    vi.setSystemTime(Date.now() + waitingMs);
    expect(ways.resting(computer)).toBeUndefined();
  }
});

// A reply can meet the end of the link before the read that waits does.
it("hears from a send, too, that the computer removed this iPhone", async () => {
  const pending = [];
  let sends = 0;
  vi.stubGlobal("window", { webkit: { messageHandlers: { phone: { postMessage: async ({ action }) => {
    if (action === "open") return "ready";
    if (action === "next") return new Promise(resolve => pending.push(resolve));
    if (action === "send" && ++sends === 2) throw new Error("access-removed");
    return "";
  } } } } });
  try {
    const socket = new PhoneSocket({ id: computer, key: "key", hostname: "studio.example.com", team: "team" }, new AbortController().signal);
    await socket.open(false);
    socket.send(new Uint8Array(1));
    socket.send(new Uint8Array(1));
    await vi.waitFor(() => expect(socket.removed).toBe(true));
  } finally { vi.unstubAllGlobals(); }
});

// Found by the property above, which waited without end. Each way was asked
// again while the other still ran, so neither was ever the last.
it.each([[20000, 9000], [9000, 20000], [20000, 20000]])("gives up in time when both ways say slowly that there is no network (%i and %i ms)", async (cloudflare, connect) => {
  vi.useFakeTimers();
  const from = Date.now(), { open, close } = phone({ cloudflare: { answer: "access:no-internet", after: cloudflare }, connect: { answer: "access:no-internet", after: connect } });
  let took;
  openCarrier(open, close, { interactive: false, computer, ways: new Ways(), stopped: () => false }).catch(() => { took = Date.now() - from; });
  await vi.advanceTimersByTimeAsync(120000);
  expect(took).toBeLessThanOrEqual(42500);
});

it.each([
  ["tailscale-direct", 47830, "tailscale-direct"],
  ["tailscale", 8443, "tailscale"],
])("never races PwrDrvr Connect relay for %s and forwards host and port to Swift", async (team, port, expectedWay) => {
  const opens = [];
  vi.stubGlobal("window", { webkit: { messageHandlers: { phone: { async postMessage(call) {
    if (call.action === "open") {
      opens.push(call);
      return "ready";
    }
    if (call.action === "next") return new Promise(() => {});
    return "";
  } } } } });
  try {
    const life = new AbortController();
    const socket = new PhoneSocket(
      { id: computer, key: "key", hostname: "studio.example.ts.net", team, port },
      life.signal,
    );
    expect(await socket.open(false)).toBe(true);
    expect(socket.way).toBe(expectedWay);
    expect(opens).toEqual([
      expect.objectContaining({
        action: "open",
        host: "studio.example.ts.net",
        team,
        port: String(port),
      }),
    ]);
    expect(opens.some(call => call.connect !== undefined)).toBe(false);
    life.abort();
  } finally {
    vi.unstubAllGlobals();
  }
});
