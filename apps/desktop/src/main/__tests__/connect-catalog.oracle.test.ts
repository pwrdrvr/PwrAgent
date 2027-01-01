import { generateKeyPairSync, randomUUID } from "node:crypto";
import { expect, it, onTestFinished, vi } from "vitest";
import { ConnectBridge } from "@pwragent/federation/pwf3-transport/connect-bridge";
import * as protocol from "@pwragent/shared/contracts/pwf3";
import { Pwf3ConnectVersion, WireErrorCode as E, type DetCbor } from "@pwragent/shared/contracts/pwf3";
import {
  createThreadDispatch, fields, lookupTurn, prepareTurn, projectTargets, readHistory, readPicture, readReplyFile, transcriptItems, tuple,
} from "../../../../../packages/federation/relay/viewer";
import { ConnectReads } from "../federation/connect-reads";
import { Pwf3IdentityKeyStore } from "../federation/pwf3-identity-key-store";
import { ScriptedComputer } from "./helpers/connect-computer";
import { connectPhone, phoneIdentity } from "./helpers/connect-phone";
import { gatewayId, link, ownerIds, thread, topology } from "./helpers/connect-topology";

vi.mock("../app-server/navigation-query-source", () => ({
  loadLocalNavigationQueryIndex: async () => ({
    threads: [{ id: "same", source: "codex", title: "Direct", linkedDirectories: [], inbox: { inInbox: false }, prs: [] }],
    directories: [],
  }),
}));
vi.mock("../app-server/backend-registry", () => ({ getDesktopBackendRegistry: () => ({}) }));
vi.mock("../storage/desktop-overlay-store", () => ({ getDesktopOverlayStore: () => ({}) }));

const identity = (i: number) => "00000000-0000-4000-8000-" + String(i).padStart(12, "0");
const pairing = identity(999);
const rows = (value: DetCbor | undefined) => {
  if (!Array.isArray(value)) throw new Error("Expected a page");
  return value.map(row => fields(row));
};

function fleet(size: number, computerId = identity) {
  const pem = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const bridge = new ConnectBridge();
  const gateway = { id: pairing, identity: Pwf3IdentityKeyStore.fromPem(pairing, pem), connectBridge: bridge };
  const computers = Array.from({ length: size }, (_, i) => new ScriptedComputer(computerId(i + 1), 1));
  const user = phoneIdentity();
  const reads = new ConnectReads({
    canonicalReview: async () => undefined, read: async () => ({}),
    index: async () => ({ directories: [], threads: [] }),
    gateway: {
      local: () => gatewayId, owners: phone => bridge.summaryOwners(phone),
      candidates: () => new Map(computers.map(peer => [peer.id, "Office"])),
      threads: (phone, owner) => bridge.ownerThreads(phone, owner),
      listed: (phone, owner) => bridge.listed(phone, owner),
      summaryReader: (phone, owner) => bridge.summaryReader(phone, owner),
      discover: (phone, owner) => bridge.discover(phone, owner),
    },
  });
  for (const peer of computers) peer.connect(bridge);
  onTestFinished(() => {
    reads.dispose();
    for (const peer of computers) peer.link?.abort();
  });
  const traffic = { bytes: 0, frames: 0 };
  const dial = async (version?: number) => {
    const phone = await connectPhone(gateway, reads, 15n, user, true, version, {
      deliver(_direction, bytes, receive) {
        traffic.bytes += bytes.length;
        traffic.frames++;
        queueMicrotask(() => receive(bytes));
      },
    });
    onTestFinished(phone.close);
    return phone;
  };
  return { dial, traffic, computers };
}

it.each([31, 32, 65])("reaches permitted extras without replacing the dashboard on the same device at T=%i", async count => {
  const { dial, traffic, computers } = fleet(count);
  const dashboard = tuple(1, tuple("gateway", "summary"), undefined, 50);
  // The signed phone (8cbb433a19) offers CONNECT 19 and Git 3. Limit
  // only its offer. This fixture's gateway uses the separate gateway leg.
  const offers = protocol.pwf3ProfileOffers;
  const limit = vi.spyOn(protocol, "pwf3ProfileOffers").mockImplementation((leg, supported) => {
    const profiles = offers(leg, supported);
    return leg === "services" ? profiles.set(13, 19).set(5, 3) : profiles;
  });
  const signed = await dial().finally(() => limit.mockRestore());
  expect(signed.viewer.connect).toBe(19);
  const signedHead = await signed.viewer.read("collection.read", dashboard);
  expect(rows(fields(signedHead.get(10)).get(1))).toHaveLength(32);
  signed.close();
  const old = await dial(20);
  expect(old.viewer.connect).toBe(20);
  const earlier = await old.viewer.read("collection.read", dashboard);
  expect(rows(fields(earlier.get(10)).get(1))).toHaveLength(32);
  old.close();
  const picker = await dial(Pwf3ConnectVersion.computers);
  expect(picker.viewer.connect).toBe(25);
  const pickerHead = await picker.viewer.read("collection.read", dashboard);
  expect(rows(fields(pickerHead.get(10)).get(1))).toHaveLength(32);
  picker.close();
  const { viewer, session } = await dial();
  expect(session.localId).toBe(pairing);
  expect(viewer.connect).toBe(28);
  const head = await viewer.read("collection.read", dashboard);
  expect(computers.slice(31).every(peer => peer.reads === 0)).toBe(true);
  const seen = [];
  let request = tuple("scan");
  for (let i = 0; i < 3; i++) {
    const before = { ...traffic };
    const page = await viewer.read("connect.computers", request);
    expect(traffic.frames - before.frames).toBe(4);
    expect(traffic.bytes - before.bytes).toBeLessThan(2048);
    const entries = rows(page.get(2));
    if (i === 0 && count > 31) expect(entries[0]).toEqual(tuple(identity(32), "Office", 7, 5, "B0C5AD35", false));
    seen.push(...entries.map(row => row.get(1)));
    if (!page.has(3)) {
      if (entries.length) {
        const target = entries.at(-1)!.get(1);
        const selected = await viewer.read("connect.computers", tuple("threads", page.get(1), target));
        expect(rows(selected.get(2))[0]!.get(1)).toBe("000");
      }
      break;
    }
    request = tuple("scan", page.get(1), page.get(3));
  }
  expect(seen).toEqual(computers.slice(31).map(peer => peer.id));
  expect(computers.slice(31).reduce((n, peer) => n + peer.reads, 0)).toBe(count - 31 + Number(count > 31));
  const after = await viewer.read("collection.read", dashboard);
  expect(after.get(10)).toEqual(head.get(10));
  expect(after.get(2)).toEqual(head.get(2));
});

it.each([21, 24, 28])("reads activity on the 32nd direct owner at CONNECT %i", async version => {
  const bytes = Buffer.from([1, 2, 3]);
  const { gateway, owners, reads, candidates } = await topology(gatewayId, [identity(32)], id => id === gatewayId ? {} : {
    pictures: {
      describe: async (_, messages) => messages.map(message => ({ ...message, parts: [{ type: "image", url: "fixture" }] })),
      read: async () => ({ mediaType: "image/png", bytes }),
      file: async (_, name) => Buffer.from("bytes of " + name),
    },
  });
  const remote = owners[0]!;
  remote.state.text = "Wrote [the report](</out/play test.pdf>).";
  gateway.grants.set(remote.id, 7);
  remote.grants.set(gateway.id, 7);
  const direct = Array.from({ length: 31 }, (_, i) => new ScriptedComputer(identity(i + 1), 1));
  for (const peer of direct) {
    peer.connect(gateway.connectBridge);
    candidates.set(peer.id, undefined);
  }
  const desktop = await link(gateway, remote, version);
  const pin = { ...gateway, id: pairing, identity: { ...gateway.identity, id: pairing } };
  const phone = await connectPhone(pin, reads, 15n);
  onTestFinished(() => {
    phone.close();
    desktop.close();
    for (const peer of direct) peer.link?.abort();
  });
  const { viewer } = phone;
  const page = await viewer.read("connect.computers", tuple("scan"));
  const selected = await viewer.read("connect.computers", tuple("threads", page.get(1), remote.id));
  expect(rows(selected.get(2))[0]!.get(1)).toBe(thread.id);
  const result = await readHistory(viewer, { ...thread, remote: remote.id }, undefined, "name", true, true);
  const message = transcriptItems(result.get(1))[0]!;
  expect(message.get(3)).toBe(remote.state.text);
  const ref = rows(message.get(6))[0]!.get(1) as Uint8Array;
  const picture = await readPicture(viewer, { ...thread, remote: remote.id }, { message: String(message.get(1)), ref },
    "preview", new AbortController().signal);
  expect([...picture.bytes]).toEqual([...bytes]);
  // A computer beyond the dashboard keeps to the calls up to CONNECT 20, whatever it runs.
  await expect(readReplyFile(viewer, { ...thread, remote: remote.id }, "/out/play test.pdf", new AbortController().signal))
    .rejects.toMatchObject({ code: E.ERR_PEER_OFFLINE });
  expect(rows(page.get(2))[0]!.get(6)).toBe(true);
});

it.each([27, 28])("opens only what a reply links, on the gateway and on a computer behind it, at CONNECT %i", async version => {
  // Two pieces and a bit, so the phone joins more than one answer.
  const contents = (id: string, name: string) => Buffer.from((id + name).repeat(2_000));
  const asked: string[] = [];
  const { gateway, owners, reads } = await topology(gatewayId, [ownerIds[0]], id => ({
    pictures: {
      describe: async (_, messages) => messages,
      read: async () => { throw new Error("no picture"); },
      file: async (_, name) => {
        asked.push(name);
        return contents(id, name);
      },
    },
  }));
  const remote = owners[0]!;
  gateway.state.text = "Wrote :codex-file-citation{path=\"/out/here.pdf\" purpose=\"output\"}";
  remote.state.text = "Wrote [the report](</out/play test.pdf>). It left `/etc/hosts` alone.";
  gateway.grants.set(remote.id, 7);
  remote.grants.set(gateway.id, 7);
  const desktop = await link(gateway, remote, version);
  const phone = await connectPhone(gateway, reads, 15n);
  onTestFinished(() => {
    phone.close();
    desktop.close();
  });
  const shares: number[] = [];
  const open = (file: string, id?: string) => readReplyFile(phone.viewer, { ...thread, ...(id && { remote: id }) }, file,
    new AbortController().signal, share => shares.push(share));
  const unlinked = { code: E.ERR_RESOURCE_NOT_FOUND, detail: "Its link wasn’t found in this thread. Open it on the computer." };
  // The gateway's own thread needs nothing from the other computer.
  expect(Buffer.from(await open("/out/here.pdf")).equals(contents(gatewayId, "/out/here.pdf"))).toBe(true);
  expect(shares.length).toBeGreaterThan(1);
  expect(shares).toEqual([...shares].sort((a, b) => a - b));
  await expect(open("/out/play test.pdf")).rejects.toMatchObject(unlinked);
  if (version < 28) await expect(open("/out/play test.pdf", remote.id)).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  else {
    expect(Buffer.from(await open("/out/play test.pdf", remote.id)).equals(contents(remote.id, "/out/play test.pdf"))).toBe(true);
    for (const file of ["/etc/hosts", "/out/here.pdf", "/out/../etc/hosts"]) await expect(open(file, remote.id)).rejects.toMatchObject(unlinked);
  }
  // No path that a reply does not link reaches the disk.
  expect(new Set(asked)).toEqual(new Set(["/out/here.pdf", ...version < 28 ? [] : ["/out/play test.pdf"]]));
});

it.each([
  ["00000000-0000-4000-8000-000000000001", "11E594F4"],
  ["pwr_00000000-0000-4000-8000-000000000001", "CF6930EE"],
])("matches the Federation settings code for the literal instance ID %s", async (id, code) => {
  const { dial } = fleet(32, i => i === 32 ? id : identity(i).replace("-4000-", "-3000-"));
  const { viewer } = await dial();
  const page = await viewer.read("connect.computers", tuple("scan"));
  expect(rows(page.get(2))).toEqual([tuple(id, "Office", 7, 5, code, false)]);
});

it.each([31, 32, 65, 66])("binds a sibling's project, thread and launch to one session, then honors revocation at T=%i", async count => {
  const admitted = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const launched: string[] = [];
  const { gateway, owners, reads, candidates } = await topology(gatewayId, ownerIds, id =>
    count === 66 && id === ownerIds[1] ? {
      prepareThread: async ({ title }) => async () => {
        launched.push(title!);
        admitted.resolve();
        await release.promise;
        return { backend: "codex", threadId: "held", executionMode: "default" };
      },
    } : {}, {}, ["Studio", "Studio"]);
  const hub = owners[0]!, sibling = owners[1]!;
  const version = count === 31 ? Pwf3ConnectVersion.phoneRelay : Pwf3ConnectVersion.placement;
  for (const a of [gateway, hub, sibling]) {
    for (const b of [gateway, hub, sibling]) if (a !== b) a.grants.set(b.id, 7);
    a.carrier.profiles = new Map(a.carrier.profiles).set(13, version);
  }
  const direct = Array.from({ length: count - 2 }, (_, i) => new ScriptedComputer(identity(100 + i), 1));
  for (const peer of direct) {
    peer.connect(gateway.connectBridge);
    candidates.set(peer.id, undefined);
  }
  const first = await link(gateway, hub, version);
  const last = await link(hub, sibling, version);
  gateway.routes.set(sibling.id, { via: hub.id, version, revision: "a" });
  sibling.routes.set(gateway.id, { via: hub.id, version, revision: "b" });
  const pin = { ...gateway, id: pairing, identity: { ...gateway.identity, id: pairing } };
  const phone = await connectPhone(pin, reads, 15n);
  const { viewer } = phone;
  const other = await connectPhone(pin, reads, 15n, phone.user);
  onTestFinished(() => {
    phone.close();
    other.close();
    first.close();
    last.close();
    for (const peer of direct) peer.link?.abort();
  });
  const scan = () => viewer.read("connect.computers", tuple("scan"));
  const ids = (page: Awaited<ReturnType<typeof scan>>) => rows(page.get(2)).map(entry => entry.get(1));
  // The hub sorts before the scripted peers and occupies one dashboard slot.
  const expected = (allowed: boolean) => [sibling.id, ...direct.slice(30).map(peer => peer.id)]
    .slice(0, 16).filter(id => allowed || id !== sibling.id);
  sibling.phoneGrants.set(pairing + "/" + phone.user.id, 15);
  expect(ids(await scan())).toEqual(expected(false));
  const grant = gateway.id + "/" + phone.user.id;
  sibling.phoneGrants.set(grant, 15);
  // Independent voice use keeps this same reader live across the rescan.
  if (count === 66) expect(await gateway.connectBridge.discover(phone.session, sibling.id)).toBe(true);
  const page = await scan();
  expect(ids(page)).toEqual(expected(true));
  const request = tuple("threads", page.get(1), sibling.id);
  const offline = { code: E.ERR_PEER_OFFLINE };
  await expect(projectTargets(viewer, sibling.id)).rejects.toMatchObject(offline);
  await expect(other.viewer.read("connect.computers", request)).rejects.toMatchObject(offline);
  const selected = await viewer.read("connect.computers", request);
  expect(rows(selected.get(2))[0]!.get(4)).toContain(sibling.id);
  const changed = vi.fn();
  const focus = new AbortController();
  viewer.focusThread(focus.signal, changed, () => {}, true);
  const history = () => readHistory(viewer, { ...thread, remote: sibling.id }, undefined, "name", true, true);
  expect(transcriptItems((await history()).get(1))[0]!.get(3)).toBe(sibling.state.text);
  const textOnly = await readHistory(viewer, { ...thread, remote: sibling.id }, undefined, undefined, true, false);
  expect(transcriptItems(textOnly.get(1))[0]!.get(3)).toBe(sibling.state.text);
  sibling.state.text = "New message";
  sibling.state.changed();
  expect(transcriptItems((await history()).get(1))[0]!.get(3)).toBe("New message");
  const turn = { owner: sibling.id, target: { threadId: thread.id, backend: thread.backend }, requestId: randomUUID() };
  const send = await prepareTurn({ ...turn, created: Date.now(), text: "Please continue" });
  expect(await send(viewer, sibling.id)).toMatchObject({ state: "dispatched" });
  expect(await lookupTurn(turn, send.payloadHash)(viewer, sibling.id)).toMatchObject({ state: "dispatched" });
  expect([gateway.submitted, hub.submitted, sibling.submitted]).toEqual([[], [], ["Please continue"]]);
  const original = gateway.connectBridge.ownerThreads.bind(gateway.connectBridge);
  const forwarded = vi.fn();
  const calls = vi.spyOn(gateway.connectBridge, "ownerThreads").mockImplementation((active, id) => {
    const route = original(active, id);
    return typeof route === "string" ? route : { ...route, call: forwarded };
  });
  await expect(readPicture(viewer, { ...thread, remote: sibling.id }, { message: "first", ref: new Uint8Array(16) },
    "preview", phone.session.signal)).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  calls.mockRestore();
  expect(forwarded).not.toHaveBeenCalled();
  expect(changed).not.toHaveBeenCalled();
  focus.abort();
  await expect(projectTargets(other.viewer, sibling.id)).rejects.toMatchObject(offline);
  const projects = await projectTargets(viewer, sibling.id);
  const project = rows(projects.get(6))[1]!;
  expect(project.get(2)).toContain(sibling.id);
  const launch = () => createThreadDispatch(sibling.id, randomUUID(), Date.now(), "codex", String(project.get(1)), undefined, "Only here");
  if (count === 66) {
    const running = viewer.read("command.dispatch", await launch(), sibling.id);
    await admitted.promise;
    // Only the picker's selection changes. The same device grant, route
    // and live desktop sessions continue to authorize this same owner.
    const replacement = await scan();
    expect(ids(replacement)).toContain(sibling.id);
    await viewer.read("connect.computers", tuple("threads", replacement.get(1), sibling.id));
    release.resolve();
    await expect(running).rejects.toMatchObject({ code: E.ERR_PEER_DISCONNECTED });
    expect(launched).toEqual(["Only here"]);
    return;
  }
  await viewer.read("command.dispatch", await launch(), sibling.id);
  sibling.phoneGrants.delete(grant);
  // A grant lost during a routed mutation cannot promise non-delivery.
  await expect(viewer.read("command.dispatch", await launch(), sibling.id)).rejects.toMatchObject({ code: E.ERR_PEER_DISCONNECTED });
  await expect(projectTargets(viewer, sibling.id)).rejects.toMatchObject(offline);
  expect([gateway.created, hub.created, sibling.created]).toEqual([[], [], ["Only here"]]);
  expect(rows(page.get(2))[0]!.get(6)).toBe(false);
});
