import { createHash, generateKeyPairSync } from "node:crypto";
import fc from "fast-check";
import { expect, it, onTestFinished, vi } from "vitest";
import { ConnectBridge } from "@pwragent/federation/pwf3-transport/connect-bridge";
import type { Session } from "@pwragent/federation/pwf3-transport/session";
import { failure } from "@pwragent/federation/pwf3/cbor";
import { tuple } from "@pwragent/federation/pwf3-navigation/wire";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { CORE_NATIVE, PeerRole } from "@pwragent/shared/contracts/pwf3-registry";
import { ReadError } from "../../../../../packages/federation/relay/viewer";
import type { Computer as Pairing } from "../../../../../apps/ios/dashboard";
import { gatewaySession, type GatewayWindow } from "../../../../../apps/ios/gateway";
import { ConnectReads } from "../federation/connect-reads";
import { Pwf3IdentityKeyStore } from "../federation/pwf3-identity-key-store";
import { connectPhone, phoneIdentity } from "./helpers/connect-phone";

const gatewayId = "00000000-0000-4000-8000-000000000000";
const name = (n: number) => "00000000-0000-4000-8000-" + String(n + 1).padStart(12, "0");
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** A connected computer. Its link ends for good, as a real session's does. */
class Computer {
  link?: AbortController;
  grant = 7;
  refuses = false;
  reads = 0;
  version = 0;
  gate?: Promise<void>;
  constructor(readonly id: string, public threads: number) {}

  connect(bridge: ConnectBridge) {
    const life = this.link = new AbortController();
    const session = {
      peer: this.id, role: PeerRole.dual, peerRole: PeerRole.dual, features: CORE_NATIVE, signal: life.signal,
      profiles: new Map([[1, 3], [13, 5]]), receiveScopes: 7n, peerReceiveScopes: 7n, onConnectNarrowed() {}, send() {},
    } as unknown as Session;
    bridge.peer(session, () => this.grant, async (_phone, limit, cursor, signal, known) => {
      this.reads++;
      await this.gate;
      if (signal.aborted || life.signal.aborted) return failure(E.ERR_PEER_DISCONNECTED);
      if (this.refuses) return failure(E.ERR_SCOPE_DENIED);
      const revision = createHash("sha256").update([this.id, this.version, this.threads].join("/")).digest();
      if (known && revision.equals(known)) return { ok: true, value: {
        kind: "Unchanged", collection_rev: revision, resume_seq: 0n, metadata: tuple("complete"),
      } };
      const start = cursor ? Number(Buffer.from(cursor)) : 0;
      const end = Math.min(this.threads, start + limit);
      return { ok: true, value: {
        kind: "Page", collection_rev: revision, range_rev: Buffer.alloc(32), resume_seq: 0n,
        baseline_token: Buffer.alloc(16), metadata: tuple("complete"),
        next_cursor: end < this.threads ? Buffer.from(String(end)) : undefined,
        items: Array.from({ length: end - start }, (_, i) => tuple(String(start + i).padStart(3, "0"), undefined, undefined,
          "Thread v" + this.version, undefined, 1, undefined, 1000 - start - i).set(17, "codex").set(18, "recent").set(19, false)),
      } };
    }, async () => failure(E.ERR_SCOPE_DENIED));
  }
}

/** The shipped phone list code, over its encrypted session, against the real gateway. */
function fleet(computers: Computer[], localThreads = 1, version?: number) {
  const pem = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const bridge = new ConnectBridge();
  const gateway = { id: gatewayId, identity: Pwf3IdentityKeyStore.fromPem(gatewayId, pem), connectBridge: bridge };
  const work = { local: 0, clears: 0, connections: 0, refused: 0 };
  const reads = new ConnectReads({
    canonicalReview: async () => undefined, read: async () => ({}),
    index: async () => {
      work.local++;
      return { directories: [], threads: Array.from({ length: localThreads }, (_, n) => ({
        id: String(n).padStart(3, "0"), source: "codex" as const, title: "Local", titleSource: "explicit" as const,
        inbox: { inInbox: false as const }, updatedAt: 1000 - n, linkedDirectories: [],
      })) };
    },
    gateway: {
      local: () => gatewayId, owners: phone => bridge.summaryOwners(phone),
      setEventSubscriptions() {}, retained: (_device, _grants, owners) => bridge.remainingSummaryOwners(owners),
      access: phone => bridge.threadAccess(phone), threads: (phone, owner) => bridge.ownerThreads(phone, owner),
    },
  });
  const stopPolicy = bridge.onSummaryPolicyChanged(() => reads.refreshDashboard());
  const user = phoneIdentity();
  const history: string[][] = [];
  let shown: GatewayWindow | undefined, stop = false;
  let session: ReturnType<typeof gatewaySession> | undefined;
  let current: Awaited<ReturnType<typeof connectPhone>> | undefined;
  const show = (view?: GatewayWindow) => {
    shown = view;
    history.push([...new Set([...view?.items.values() ?? []].map(item => item.remote ?? gatewayId))]);
  };
  let attempt = 0;
  async function dial() {
    const mine = ++attempt;
    work.connections++;
    const active = current = await connectPhone(gateway, reads, 7n, user, true, version);
    // The host reports a closed session to the gateway.
    active.session.signal.addEventListener("abort", () => reads.closed(active.session), { once: true });
    let ended = false;
    session = gatewaySession({ id: gatewayId } as Pairing, active.viewer, {
      active: () => mine === attempt && !ended && !stop, retained: () => shown,
      invalidate() { work.clears++; show(); }, publish: show,
      fail(error) {
        if (mine !== attempt || stop) return;
        ended = true;
        if (error instanceof ReadError && error.code === E.ERR_SCOPE_DENIED) return void work.refused++;
        active.close();
        setTimeout(() => void dial(), 1);
      },
    });
    await session.start();
  }
  for (const computer of computers) computer.connect(bridge);
  onTestFinished(() => {
    stop = true;
    current?.close();
    stopPolicy();
    reads.dispose();
  });
  return {
    bridge, reads, work, history, dial, computers,
    get shown() { return shown; }, get session() { return session!; }, get phone() { return current!; },
    owners: () => [...new Set([...shown?.items.values() ?? []].map(item => item.remote ?? gatewayId))].sort(),
    ownerReads: () => computers.reduce((sum, computer) => sum + computer.reads, 0),
    listed: (size: number) => vi.waitFor(() => expect(shown?.items.size).toBe(size), { timeout: 8000, interval: 5 }),
  };
}

async function reconnect(count: number, gap: number) {
  const t = fleet(Array.from({ length: count }, (_, n) => new Computer(name(n), 1)));
  void t.dial();
  await t.listed(count + 1);
  await pause(250);
  const before = { ...t.work, owner: t.ownerReads() };
  for (const computer of t.computers) { computer.link!.abort(); if (gap) await pause(gap); }
  await t.listed(1);
  await pause(150);
  for (const computer of t.computers) { computer.connect(t.bridge); if (gap) await pause(gap); }
  await t.listed(count + 1);
  await pause(250);
  return { ownerReads: t.ownerReads() - before.owner, localReads: t.work.local - before.local,
    clears: t.work.clears - before.clears, connections: t.work.connections - before.connections };
}

// The work one reconnect may cost. Before CONNECT v6, computers returning
// one at a time cost n * n owner reads, 2 * n gateway reads and 2 * n clears.
it.each([1, 2, 4, 8])("reads only the computers that return, and never clears the list, for %i reconnecting", async n => {
  // One read lists the computer. One more closes the gap before its feed.
  const budget = { ownerReads: 2 * n, localReads: 0, clears: 0, connections: 0 };
  expect(await Promise.all([reconnect(n, 0), reconnect(n, 200)])).toEqual([budget, budget]);
}, 20000);

it("removes a computer that left without waiting for any other computer", async () => {
  const [left, other] = [new Computer(name(0), 3), new Computer(name(1), 3)];
  const t = fleet([left, other]);
  void t.dial();
  await t.listed(7);
  const stalled = Promise.withResolvers<void>();
  other.gate = stalled.promise;
  t.reads.invalidateRemote(other.id);
  await vi.waitFor(() => expect(other.reads).toBeGreaterThan(1));
  left.link!.abort();
  await vi.waitFor(() => expect(t.owners()).toEqual([gatewayId, other.id]), 1000);
  stalled.resolve();
  expect(t.work).toMatchObject({ clears: 0, connections: 1 });
});

it("removes a computer from every loaded page, not only the first", async () => {
  const [left, other] = [new Computer(name(0), 90), new Computer(name(1), 90)];
  const t = fleet([left, other]);
  void t.dial();
  await t.listed(50);
  await t.session.load(t.shown!.next);
  await vi.waitFor(() => expect(t.shown!.depth).toBe(2));
  expect(t.shown!.items.size).toBeGreaterThan(90);
  // The rest of the range cannot be read again yet.
  const stalled = Promise.withResolvers<void>();
  other.gate = stalled.promise;
  left.link!.abort();
  await vi.waitFor(() => expect(t.owners()).toEqual([gatewayId, other.id]), 1000);
  expect(t.shown!.items.size).toBeGreaterThan(40);
  expect([...t.shown!.owners.keys()]).toEqual([other.id]);
  stalled.resolve();
  await vi.waitFor(() => expect(t.shown!.depth === 2 && t.shown!.items.size).toBe(51));
  expect(t.work).toMatchObject({ clears: 0, connections: 1 });
});

it("says nothing when a computer that refuses this phone comes, goes or changes", async () => {
  const [shown, hidden] = [new Computer(name(0), 1), new Computer(name(1), 1)];
  hidden.refuses = true;
  const t = fleet([shown, hidden]);
  void t.dial();
  await t.listed(2);
  await pause(250);
  const sent = vi.spyOn(t.phone.session, "sendStream"), other = vi.spyOn(t.phone.session, "send");
  const { length } = t.history;
  for (const change of [() => hidden.link!.abort(), () => hidden.connect(t.bridge),
    () => { hidden.grant = 3; t.bridge.refresh(); }, () => t.reads.invalidateRemote(hidden.id)]) {
    change();
    await pause(150);
  }
  expect(hidden.reads).toBeGreaterThan(2);
  expect(sent).not.toHaveBeenCalled();
  expect(other).not.toHaveBeenCalled();
  expect(t.history).toHaveLength(length);
  expect(JSON.stringify([...t.shown!.owners])).not.toContain(hidden.id);
});

it("clears everything, for good, when the phone itself loses access", async () => {
  const t = fleet([new Computer(name(0), 2)]);
  void t.dial();
  await t.listed(3);
  t.phone.pin.scopes = 1n;
  t.phone.session.refresh();
  t.reads.refreshDashboard();
  await vi.waitFor(() => expect(t.shown).toBeUndefined());
  await pause(250);
  expect(t.shown).toBeUndefined();
});

it("still resets a phone that cannot remove one computer's rows, and still adds rows in place", async () => {
  const computer = new Computer(name(0), 2);
  const t = fleet([], 1, 5);
  void t.dial();
  await t.listed(1);
  computer.connect(t.bridge);
  await t.listed(3);
  expect(t.work.clears).toBe(0);
  computer.link!.abort();
  await t.listed(1);
  expect(t.work).toMatchObject({ clears: 1, refused: 0, connections: 1 });
});

const which = fc.nat({ max: 2 });
const step = fc.oneof(
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("link" as const), who: which }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("grant" as const), who: which }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("refuse" as const), who: which }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("change" as const), who: which, threads: fc.constantFrom(0, 1, 7, 60) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("more" as const) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("reconnect" as const) }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("wait" as const), ms: fc.constantFrom(1, 20, 130) }) },
);
type Step = typeof step extends fc.Arbitrary<infer T> ? T : never;

// The oracle knows only who may be listed and how rows sort. It shares no
// code with the gateway's merge, its cursors or the phone's reconstruction.
async function follow(threads: readonly number[], steps: readonly Step[]) {
  const t = fleet(threads.map((count, n) => new Computer(name(n), count)));
  const linked = (computer: Computer) => !!computer.link && !computer.link.signal.aborted;
  const allowed = (computer: Computer) => linked(computer) && computer.grant === 7 && !computer.refuses;
  // The gateway itself sees a link or grant change. A refusal needs a read.
  const present = (id: string) => {
    if (id === gatewayId) return true;
    const computer = t.computers.find(entry => entry.id === id)!;
    return linked(computer) && computer.grant === 7;
  };
  void t.dial();
  await vi.waitFor(() => expect(t.shown).toBeDefined(), 3000);
  let dials = 1;
  for (const action of steps) {
    if (action.kind === "wait") await pause(action.ms);
    else if (action.kind === "more") { if (t.shown?.next) void t.session.load(t.shown.next); }
    else if (action.kind === "reconnect") {
      const { session } = t.phone;
      dials++;
      void t.dial();
      session.close();
      await vi.waitFor(() => expect(t.phone.session).not.toBe(session), 3000);
    } else {
      const computer = t.computers[action.who]!;
      if (action.kind === "link") {
        if (linked(computer)) computer.link!.abort();
        else computer.connect(t.bridge);
      } else if (action.kind === "grant") {
        computer.grant = computer.grant === 7 ? 0 : 7;
        t.bridge.refresh();
      } else {
        if (action.kind === "refuse") computer.refuses = !computer.refuses;
        else { computer.version++; computer.threads = action.threads; }
        t.reads.invalidateRemote(computer.id);
      }
    }
  }
  await vi.waitFor(() => {
    const { shown } = t;
    const rows = [undefined, ...t.computers.filter(allowed)].flatMap(computer =>
      Array.from({ length: computer?.threads ?? 1 }, (_, n) => ({
        owner: computer?.id ?? gatewayId, id: String(n).padStart(3, "0"), rank: n })))
      .sort((a, b) => a.rank - b.rank || (a.owner < b.owner ? -1 : 1));
    const listed = [...shown!.items.values()].map(item => ({ owner: item.remote ?? gatewayId, id: item.id }));
    expect(listed).toEqual(rows.slice(0, listed.length).map(({ owner, id }) => ({ owner, id })));
    expect(shown!.next ? listed.length < rows.length && listed.length >= 50 : listed.length === rows.length).toBe(true);
    expect([...shown!.owners.keys()].sort()).toEqual(t.computers.filter(allowed).map(({ id }) => id).sort());
  }, { timeout: 4000, interval: 20 });
  // The list was never blank, and no change needed a new connection.
  expect(t.history.every(owners => owners.includes(gatewayId))).toBe(true);
  expect(t.work).toMatchObject({ clears: 0, refused: 0, connections: dials });
  expect(t.owners().every(present)).toBe(true);
}

it("keeps every other computer's rows while computers come, go and change", async () => {
  await fc.assert(fc.asyncProperty(fc.tuple(...Array(3).fill(fc.constantFrom(0, 1, 7, 60)) as fc.Arbitrary<number>[]),
    fc.array(step, { minLength: 1, maxLength: 10 }), follow), {
    numRuns: Number(process.env.MBT_RUNS ?? 6),
    examples: [
      [[1, 1, 1], [{ kind: "link", who: 0 }]],
      [[1, 1, 1], [{ kind: "link", who: 0 }, { kind: "link", who: 1 }, { kind: "link", who: 2 }, { kind: "link", who: 0 }]],
      // A second departure before the first one's gap in the page is filled.
      [[1, 60, 0], [{ kind: "grant", who: 0 }, { kind: "link", who: 2 }]],
    ],
  });
}, 60000);
