import { expect, it, onTestFinished, vi } from "vitest";
import { Pwf3ConnectVersion, WireErrorCode as E, type DetCbor } from "@pwragent/shared/contracts/pwf3";
import { encodeValue } from "@pwragent/shared/contracts/pwf3-schema";
import { turnCommand, validatePwf3Response } from "@pwragent/shared/contracts/pwf3-registry";
import { Pwf3IdentityKeyStore } from "../federation/pwf3-identity-key-store";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { record, tuple } from "@pwragent/federation/pwf3-navigation/wire";
import { createThreadDispatch } from "../../../../../packages/federation/relay/viewer";
import type { MaterializeDirectoryLaunchpadOptions } from "@pwragent/shared/contracts/agent";
import { FederationRpcEndpoint } from "@pwragent/federation/federation-rpc";
import { DesktopRemoteBackend } from "../federation/pwf3-desktop-engine";
import { createFederationAgentToolsHandler } from "../federation/federation-agent-tools-service";
import { opaqueConnectProjectKey } from "../federation/connect-actions";
import { ConnectRelay } from "../federation/connect-relay";
import { parseDesktopSettingsToml } from "../settings/desktop-config";
import { phoneRelayEntry } from "@pwragent/shared/contracts/pwf3-phone";
import { phoneRelayGrant, relayCeiling } from "../federation/connect-phone-grants";
import { ScriptedComputer } from "./helpers/connect-computer";
import { approval, desk, fakeVoice, send, talk, voiceGateway } from "./helpers/phone-voice";
import { connectPhone } from "./helpers/connect-phone";
import { gatewayId, link, ownerIds, topology } from "./helpers/connect-topology";

vi.mock("../settings/desktop-settings-singleton", () => ({
  getDesktopSettingsService: () => ({ readFederationConfig: () => ({ instanceLabel: "Laptop" }) }),
}));
vi.mock("../app-server/navigation-query-source", () => ({ loadLocalNavigationQueryIndex: async () => ({ threads: [], directories: [] }) }));
vi.mock("../app-server/backend-registry", () => ({ getDesktopBackendRegistry: () => ({}) }));
vi.mock("../storage/desktop-overlay-store", () => ({ getDesktopOverlayStore: () => ({}) }));

it("requires the sibling's own live grant for the exact device and gateway", async () => {
  const voice = fakeVoice();
  const { gateway, owners, reads } = await topology(gatewayId, ownerIds, () => ({ inbox: desk().inbox }),
    { voice: voice.port, ownerName: () => "Laptop" }, ["Studio", "Studio"], "launch");
  const hub = owners[0]!, sibling = owners[1]!;
  const version = Pwf3ConnectVersion.phoneRelay;
  for (const a of [gateway, hub, sibling]) {
    a.state.launch = true;
    for (const b of [gateway, hub, sibling]) if (a !== b) a.grants.set(b.id, 7);
  }
  const overflow = Array.from({ length: 32 }, (_, n) =>
    new ScriptedComputer("00000000-0000-3000-8000-" + String(n + 101).padStart(12, "0"), 1));
  for (const computer of overflow) computer.connect(gateway.connectBridge);
  const first = await link(gateway, hub, version);
  const last = await link(hub, sibling, version);
  gateway.routes.set(sibling.id, { via: hub.id, version, revision: "a" });
  sibling.routes.set(gateway.id, { via: hub.id, version, revision: "b" });
  const id = randomUUID();
  const pem = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const phone = await connectPhone({ id, identity: Pwf3IdentityKeyStore.fromPem(id, pem), connectBridge: gateway.connectBridge }, reads, 15n);
  const bridge = gateway.connectBridge;
  const route = () => bridge.ownerThreads(phone.session, sibling.id);
  const grant = gateway.id + "/" + phone.user.id;
  try {
    expect(phone.session.localId).not.toBe(gateway.id);
    expect(route()).toBe("offline");
    sibling.phoneGrants.set(grant, 15);
    await bridge.discover(phone.session, sibling.id);
    expect(route()).toMatchObject({ via: hub.id, grant: 15 });
    await talk(phone);
    const ids = [...overflow.map(c => c.id), hub.id, sibling.id];
    const list = () => voice.tool("list_federation_instances", {}, async () => ({
      success: true, contentItems: [{ type: "inputText", text: JSON.stringify({ instances: ids.map(instanceId => ({
        instanceId, label: "Studio", status: "connected", capabilities: ["thread_navigation", "turn_control", "launchpad_metadata"],
      })) }) }],
    }));
    const visible = async () => (await list()).value.instances.map((row: { instanceId: string }) => row.instanceId);
    expect(await visible()).toEqual(ids);
    expect(bridge.threadAccess(phone.session).has(sibling.id)).toBe(false);
    expect(bridge.threadAccess(phone.session, true).has(sibling.id)).toBe(true);
    expect(bridge.listed(phone.session, hub.id)).toBe(false);
    const relay = new ConnectRelay({
      local: () => gateway.id,
      threads: (session, owner) => bridge.ownerThreads(session, owner),
      listed: (session, owner) => bridge.listed(session, owner),
    });
    const call = (method: string, params: DetCbor) =>
      relay.request(phone.session, sibling.id, method, params, phone.session.signal, 5000);
    expect(bridge.listed(phone.session, sibling.id)).toBe(false);
    const read = bridge.summaryReader(phone.session, sibling.id)!;
    const page = await read(phone.session, 1, undefined, phone.session.signal);
    expect(page).toMatchObject({ ok: true, value: { kind: "Page" } });
    expect(page.ok && page.value.kind === "Page" && [...record(page.value.items[0]).values()]).toContain(sibling.id);
    const projects = await call("collection.read", tuple(2, tuple("roots"), undefined, 200));
    expect(projects.ok).toBe(true);
    const rows = projects.ok && record(projects.value).get(6) as DetCbor[];
    const project = record(rows && rows[1]);
    expect(project.get(2)).toContain(sibling.id);
    const history = await call("thread.history", tuple(tuple("same", "codex"), 10));
    expect(history.ok).toBe(true);
    expect(JSON.stringify(history, (_k, v) => v instanceof Map ? [...v] : typeof v === "bigint" ? String(v) : v)).toContain(sibling.id);
    const confirmed: string[] = [];
    const key = "/work/" + sibling.id;
    expect(project.get(1)).toBe(opaqueConnectProjectKey(key));
    const directory = { key, kind: "directory", label: "Project " + sibling.id, path: key, threadKeys: [] };
    const app = gateway.app;
    if (!("client" in app)) throw new Error("Expected a desktop gateway");
    const legacy = vi.fn();
    const remote = new DesktopRemoteBackend(() => app.client(sibling.id), () => [], new FederationRpcEndpoint({
      localInstanceId: gateway.id, remoteInstanceId: sibling.id, sendEnvelope: legacy,
    }), async response => response);
    let revoke = false;
    Object.assign(sibling.backend, {
      materializeDirectoryLaunchpad: async (request: { directoryKey: string }, options: MaterializeDirectoryLaunchpadOptions) => {
        if (!options.admitPhoneStart) throw new Error("Missing admission at destination");
        if (revoke) sibling.phoneGrants.delete(grant);
        await options.admitPhoneStart();
        confirmed.push(request.directoryKey);
        return { backend: "codex", threadId: "new", executionMode: "default", workMode: "local" };
      },
    });
    const check = (target: { instanceId: string }) => {
      if (target.instanceId !== sibling.id) throw new Error("Changed destination");
    };
    const runtime = {
      health: async () => ({ instanceId: gateway.id, peers: [hub, sibling].map(owner => ({
        id: owner.id, label: "Studio", status: "connected", capabilities: ["thread_navigation"],
      })) }),
      remoteBackend: (target: { instanceId: string }) => { check(target); return remote; },
      remoteNavigationQueryPage: async (target: { instanceId: string }) => {
        check(target);
        return { protocol: 2, complete: true, directories: [directory] };
      },
      remoteNavigationLaunchpadConfig: async (target: { instanceId: string }) => {
        check(target);
        return { protocol: 2, directoryKey: key, defaults: { backend: "codex", executionMode: "full-access", workMode: "local" } };
      },
      mountCreatedThreadOnTurnViewers: async () => [],
    };
    const handler = createFederationAgentToolsHandler({ runtime: () => runtime as never, collectHostInfo: async () => ({}) as never });
    const context = { backend: "codex" as const, threadId: "worker", turnId: "turn", callId: "call" };
    const grants = new Set<string>();
    const start = () => voice.tool("create_instance_thread", {
      instanceId: sibling.id, projectKey: key, input: "go",
    }, async (args, phoneStart) => {
      expect(args).toMatchObject({ instanceId: sibling.id, projectKey: key, executionMode: "default" });
      expect(phoneStart?.ref).toMatchObject({ destination: sibling.id, device: phone.user.id, gateway: gateway.id });
      grants.add(phoneStart!.ref.token);
      const response = await handler({ context, operation: "create_instance_thread", args: args as never }, { phoneStart });
      return { success: response.ok, contentItems: [{ type: "inputText", text: JSON.stringify(response.ok ? response.data : response.error) }] };
    }, context.callId);
    const accepted = await start();
    expect(accepted.ok, JSON.stringify(accepted)).toBe(true);
    // A new one-use grant must reach the original PWF3 receipt without
    // submitting another materialization to the sibling.
    expect(await start()).toEqual(accepted);
    expect(grants.size).toBe(2);
    expect(confirmed).toEqual([key]);
    expect(legacy).not.toHaveBeenCalled();
    revoke = true;
    context.callId = "second";
    expect(await start()).toMatchObject({ ok: false });
    expect(confirmed).toEqual([key]);
    expect(sibling.phoneGrants.has(grant)).toBe(false);
    sibling.phoneGrants.set(grant, 15);
    await bridge.discover(phone.session, sibling.id);
    const launch = await createThreadDispatch(sibling.id, randomUUID(), Date.now(), "codex", String(project.get(1)), undefined, "Only here");
    expect(await call("command.dispatch", launch)).toMatchObject({ ok: true });
    expect([gateway.created, hub.created, sibling.created]).toEqual([[], [], ["Only here"]]);
    // A command may have committed before withdrawal. Never claim it failed.
    sibling.owner.prepareThread = async () => async () => {
      sibling.created.push("Committed");
      sibling.phoneGrants.delete(grant);
      return { backend: "codex", threadId: "private", executionMode: "default" };
    };
    const late = await createThreadDispatch(sibling.id, randomUUID(), Date.now(), "codex", String(project.get(1)), undefined, "Delayed");
    expect(await call("command.dispatch", late)).toMatchObject({ ok: false, error: { code: E.ERR_PEER_DISCONNECTED } });
    expect(sibling.created).toEqual(["Only here", "Committed"]);
    expect(await read(phone.session, 1, undefined, phone.session.signal)).toMatchObject({ ok: false, error: { code: E.ERR_PEER_OFFLINE } });
    expect(await bridge.discover(phone.session, sibling.id)).toBe(false);
    expect(await visible()).toEqual(ids.slice(0, -1));
    expect(route()).toBe("offline");
  } finally {
    phone.close();
    first.close();
    last.close();
  }
});

async function siblingCall() {
  const rig = await voiceGateway(7, Pwf3ConnectVersion.phoneRelay);
  const { gateway, voice } = rig;
  const hub = rig.owners[0]!, sibling = rig.owners[1]!;
  for (const a of [gateway, hub, sibling]) {
    for (const b of [gateway, hub, sibling]) if (a !== b) a.grants.set(b.id, 7);
  }
  const version = Pwf3ConnectVersion.phoneRelay;
  const hop = await link(hub, sibling, version);
  onTestFinished(() => hop.close());
  gateway.routes.set(sibling.id, { via: hub.id, version, revision: "a" });
  sibling.routes.set(gateway.id, { via: hub.id, version, revision: "b" });
  const phone = await rig.dial();
  const pairing = gateway.id + "/" + phone.user.id;
  sibling.phoneGrants.set(pairing, 7);
  await talk(phone);
  return { gateway, sibling, voice, pairing, phone };
}

it.each(["send_message_to_thread", "steer_thread"])("rechecks the sibling grant before %s commits", async tool => {
  const { gateway, sibling, voice, pairing, phone } = await siblingCall();
  const desktop = vi.fn(async () => ({ success: true, contentItems: [{ type: "inputText", text: "{}" }] }));
  const args = { instanceId: sibling.id, backend: "codex", threadId: "same", prompt: "first",
    ...(tool === "steer_thread" ? { requestId: "correction-1" } : { delivery: "new_turn" }) };
  const replies = sibling.owner.replies!;
  const original = replies.submit;
  const submit = vi.spyOn(replies, "submit");
  const first = await voice.tool(tool, args, desktop);
  expect(desktop).not.toHaveBeenCalled();
  expect(first.ok, JSON.stringify(first)).toBe(true);
  expect(sibling.submitted).toEqual(["first"]);
  expect(submit.mock.calls[0]![1].request.delivery).toBe(tool === "steer_thread" ? "steer" : undefined);
  expect(submit.mock.calls[0]![0]).toContain(gateway.id);
  const route = gateway.connectBridge.ownerThreads(phone.session, sibling.id);
  if (typeof route === "string") throw new Error("Missing owner route");
  const requestId = submit.mock.calls[0]![1].clientRequest.id;
  const lookup = encodeValue(turnCommand.lookup, { tag: "turn.start", owner: sibling.id, requestId,
    target: { backend: args.backend, threadId: args.threadId } });
  const found = await route.call("command.receipt", lookup, 5000, phone.session.signal, {
    destination: sibling.id, path: [phone.user.id, gateway.id], effectiveScopeMask: 7n, delegatedCaller: "phone:" + phone.user.id,
  });
  expect(found.ok && validatePwf3Response("command.receipt", lookup, found.value))
    .toMatchObject({ tag: "turn.start", requestId, owner: sibling.id, state: "dispatched" });
  submit.mockImplementationOnce(async (...params) => {
    sibling.phoneGrants.delete(pairing);
    if (!params[3]()) throw new Error("No longer authorized");
    return original(...params);
  });
  const next = await voice.tool(tool, { ...args, prompt: "second", requestId: "correction-2" }, desktop);
  expect(next.ok).toBe(false);
  expect(submit).toHaveBeenCalledTimes(2);
  expect(sibling.submitted).toEqual(["first"]);
  expect(desktop).not.toHaveBeenCalled();
});

it("leaves a lost sibling message result unconfirmed after one submission", async () => {
  const { voice, sibling } = await siblingCall();
  const replies = sibling.owner.replies!;
  const submit = replies.submit;
  const attempted = vi.spyOn(replies, "submit").mockImplementation(async (...params) => {
    await submit(...params);
    throw new Error("Reply lost");
  });
  const desktop = vi.fn();
  const answer = await voice.tool("send_message_to_thread", {
    backend: "codex", threadId: "same", instanceId: sibling.id, prompt: "once",
  }, desktop);
  expect(answer).toMatchObject({ ok: false, value: { message: expect.stringContaining("unconfirmed") } });
  expect(attempted).toHaveBeenCalledTimes(1);
  expect(sibling.submitted).toEqual(["once"]);
  expect(desktop).not.toHaveBeenCalled();
});

it("does not report a complete inbox after dropping a replaced sibling reply", async () => {
  const { voice, sibling, gateway, phone } = await siblingCall();
  expect(await gateway.connectBridge.discover(phone.session, sibling.id)).toBe(true);
  sibling.state.indexed = async () => { gateway.routes.delete(sibling.id); };
  const waiting = await voice.tool("list_waiting");
  expect(waiting.value).toMatchObject({ incomplete: true });
  expect(waiting.value.total).toBeUndefined();
  expect(JSON.stringify(waiting.value)).not.toContain(sibling.id);
});

it("cannot undo a later exclusion across an allow lookup", async () => {
  const rig = await voiceGateway(7, Pwf3ConnectVersion.phoneRelay);
  await talk(await rig.dial());
  const gate = Promise.withResolvers<boolean>();
  const probe = vi.spyOn(rig.gateway.connectBridge, "discover").mockImplementationOnce(() => gate.promise);
  const toggle = (use: string) => rig.voice.tool("set_computer_use", { instanceId: rig.remote, use });
  const pending = toggle("allow");
  expect(probe).toHaveBeenCalled();
  expect((await toggle("exclude")).ok).toBe(true);
  gate.resolve(true);
  expect((await pending).ok).toBe(false);
});

it("withholds sibling approvals and never asks for a spoken answer it cannot deliver", async () => {
  const version = Pwf3ConnectVersion.phoneRelay;
  const rig = await voiceGateway(7, version);
  const { gateway, voice } = rig;
  const hub = rig.owners[0]!, sibling = rig.owners[1]!;
  for (const a of [gateway, hub, sibling]) {
    for (const b of [gateway, hub, sibling]) if (a !== b) a.grants.set(b.id, 7);
  }
  const far = await link(hub, sibling, version);
  onTestFinished(() => far.close());
  gateway.routes.set(sibling.id, { via: hub.id, version, revision: "a" });
  sibling.routes.set(gateway.id, { via: hub.id, version, revision: "b" });
  const phone = await rig.dial();
  sibling.phoneGrants.set(gateway.id + "/" + phone.user.id, 15);
  const { state, answer, respond } = rig.desks.get(sibling.id)!;
  state.serverRequests.push(approval("withheld"));
  state.questions.push({ backend: "codex", threadId: "same", messageId: "ask", createdAt: 1,
    questions: [{ title: "Which release?", options: ["Beta", "Stable"] }] });
  await talk(phone);
  const waiting = await voice.tool("list_waiting");
  expect(waiting.value.items).toMatchObject([{ kind: "question", instanceId: sibling.id }]);
  const args = { key: waiting.value.items[0].key, instanceId: sibling.id };
  expect((await voice.tool("read_waiting", args)).value.how).toContain("parked");
  expect((await voice.tool("ask_for_approval", args)).value).toMatchObject({ needsTap: true });
  const reply = await voice.tool("answer_question", { ...args, answers: [{ id: "0", values: ["Beta"] }] });
  expect(reply).toMatchObject({ ok: false, value: { message: expect.stringContaining("parked") } });
  expect(answer).not.toHaveBeenCalled();
  expect(respond).not.toHaveBeenCalled();
});

it("reports an incomplete inbox without exposing unvisited identities", async () => {
  const voice = fakeVoice();
  const ids = Array.from({ length: 5 }, () => randomUUID());
  const { gateway, owners, reads } = await topology(gatewayId, ids, () => ({ inbox: desk().inbox }),
    { voice: voice.port, ownerName: () => "Laptop" }, ids.map((_, i) => "Studio " + i), "launch");
  for (const owner of owners) {
    gateway.grants.set(owner.id, 7);
    owner.grants.set(gateway.id, 7);
    const peer = await link(gateway, owner, Pwf3ConnectVersion.phoneRelay);
    onTestFinished(() => peer.close());
  }
  const phone = await connectPhone(gateway, reads, 15n);
  await talk(phone);
  vi.useFakeTimers({ toFake: ["performance"] });
  try {
    for (const owner of [gateway, ...owners]) owner.state.indexed = async () => { vi.advanceTimersByTime(5_001); };
    const waiting = await voice.tool("list_waiting");
    expect(waiting.ok).toBe(true);
    expect(waiting.value).toMatchObject({ incomplete: true });
    expect(waiting.value.total).toBeUndefined();
    expect(JSON.stringify(waiting.value)).not.toContain("Studio 4");
  } finally {
    vi.useRealTimers();
  }
});

it("suppresses placement when even the last grant probe times out", async () => {
  const rig = await voiceGateway(7, Pwf3ConnectVersion.phoneRelay);
  await talk(await rig.dial());
  vi.spyOn(rig.gateway.connectBridge, "discover").mockRejectedValueOnce(new Error("Busy"));
  const result = await rig.voice.tool("list_federation_instances", {}, async () => ({
    success: true, contentItems: [{ type: "inputText", text: JSON.stringify({ instances: [
      { instanceId: "target", label: "Studio", status: "connected", capabilities: ["thread_navigation"] },
    ], totalCount: 1 }) }],
  }));
  expect(result.value).toMatchObject({ instances: [], placementIncomplete: true, suggestedInstanceIds: [] });
  expect(result.value.totalCount).toBeUndefined();
});

it("withholds a final count and recommendations when slow probes leave candidates unvisited", async () => {
  const rig = await voiceGateway(7, Pwf3ConnectVersion.phoneRelay);
  await talk(await rig.dial());
  vi.useFakeTimers({ toFake: ["performance"] });
  try {
    const scan = vi.spyOn(rig.gateway.connectBridge, "discover").mockImplementation(async () => {
      vi.advanceTimersByTime(5_001);
      return false;
    });
    const instances = Array.from({ length: 8 }, (_, i) => ({ instanceId: "target-" + i,
      label: "Studio", status: "connected", capabilities: ["thread_navigation", "turn_control"] }));
    const result = await rig.voice.tool("list_federation_instances", {}, async () => ({
      success: true, contentItems: [{ type: "inputText", text: JSON.stringify({ instances, totalCount: 8 }) }],
    }));
    expect(scan.mock.calls.length).toBeGreaterThan(0);
    expect(scan.mock.calls.length).toBeLessThan(8);
    expect(result.value).toMatchObject({ instances: [], placementIncomplete: true, suggestedInstanceIds: [] });
    expect(result.value.totalCount).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
});

it.each(["lock", "reconnect", "reject"])("never carries an unfinished phone lookup through %s", async change => {
  const rig = await voiceGateway(7, Pwf3ConnectVersion.phoneRelay);
  const phone = await rig.dial();
  const line = await talk(phone);
  const waiting = Promise.withResolvers<boolean>();
  const probe = vi.spyOn(rig.gateway.connectBridge, "discover").mockImplementationOnce(() => waiting.promise);
  const forward = vi.fn(async () => ({ success: true }));
  const attempt = rig.voice.tool("create_instance_thread", { instanceId: rig.remote, projectKey: "/work", input: "start" }, forward);
  expect(probe).toHaveBeenCalledOnce();
  if (change === "lock") {
    await line.say({ visible: false });
    await line.say({ visible: true });
  } else if (change === "reconnect") {
    line.on = false;
    phone.close();
    const next = await rig.dial(15n, phone.user);
    onTestFinished(() => next.close());
    await send(next, { tag: "push", call: line.call, line: 2, visible: true });
  }
  if (change === "reject") waiting.reject(new Error("Do not expose this computer"));
  else waiting.resolve(true);
  const result = await attempt;
  expect(result.ok).toBe(false);
  expect(JSON.stringify(result)).not.toMatch(/Studio|Do not expose/);
  expect(forward).not.toHaveBeenCalled();
  if (change === "reject") {
    await line.say({ hearing: true });
    await line.say({ hearing: false });
    rig.voice.said("user", "End the call.");
    expect(await rig.voice.tool("end_call", { summary: "Nothing started." })).toMatchObject({ ok: true });
  }
});

it.each([[22, 23], [23, 22], [23, 23]])("revalidates both negotiated desktop legs %i and %i", async (near, far) => {
  const { gateway, owners: [hub, sibling], reads } = await topology();
  const first = await link(gateway, hub!, near);
  const last = await link(hub!, sibling!, far);
  const phone = await connectPhone(gateway, reads, 15n, undefined, true, 20);
  const bridge = gateway.connectBridge;
  const address = sibling!.id;
  try {
    for (const a of [gateway, hub!, sibling!]) {
      for (const b of [gateway, hub!, sibling!]) if (a !== b) a.grants.set(b.id, 7);
    }
    gateway.routes.set(address, { via: hub!.id, version: far, revision: "a" });
    sibling!.routes.set(gateway.id, { via: hub!.id, version: near, revision: "b" });
    sibling!.phoneGrants.set(gateway.id + "/" + phone.user.id, 3);
    const probe = () => bridge.discover(phone.session, address);
    expect(await bridge.discover(phone.session, hub!.id)).toBe(true);
    expect(await probe()).toBe(near === 23 && far === 23);
    if (near < 23 || far < 23) {
      expect(bridge.ownerThreads(phone.session, address)).toBe("offline");
      return;
    }
    const initial = bridge.ownerThreads(phone.session, address);
    expect(initial).toMatchObject({ grant: 3, ownerVersion: 23, version: 20 });
    const reader = bridge.summaryReader(phone.session, address);
    expect(await probe()).toBe(true);
    expect(bridge.summaryReader(phone.session, address)).toBe(reader);
    gateway.routes.set(address, { via: hub!.id, version: far, revision: "replacement" });
    expect(bridge.ownerThreads(phone.session, address)).toBe("offline");
    expect(await probe()).toBe(true);
    expect(bridge.summaryReader(phone.session, address)).not.toBe(reader);
    expect(typeof initial === "object" && initial.currentGrant?.()).toBe(0);
    const paused = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    sibling!.state.indexed = () => { paused.resolve(); return release.promise; };
    const page = bridge.summaryReader(phone.session, address)!(phone.session, 1, undefined, phone.session.signal);
    await paused.promise;
    sibling!.phoneGrants.clear();
    release.resolve();
    expect(await page).toMatchObject({ ok: false, error: { code: E.ERR_PEER_OFFLINE } });
    expect(await probe()).toBe(false);
  } finally {
    phone.close();
    first.close();
    last.close();
  }
});

it("round-trips the exact copied public reference into read-only owner policy", () => {
  const key = "A".repeat(43);
  const entry = phoneRelayEntry(gatewayId, key);
  const config = parseDesktopSettingsToml("[federation]\nphone_relay_grants = [" + entry + "]", "/fixture/config.toml");
  const entries = config.federation?.phoneRelayGrants;
  expect(phoneRelayGrant(entries, gatewayId, "device-" + key)).toBe(3);
  expect(phoneRelayGrant(entries, ownerIds[0], "device-" + key)).toBe(0);
  expect(phoneRelayEntry("gateway/other", key)).toBeUndefined();
  expect(phoneRelayEntry(gatewayId, key.slice(1))).toBeUndefined();
});

it("intersects explicit pairing modes with each subset of desktop capabilities", () => {
  const device = "device-" + "a".repeat(43);
  const key = gatewayId + "/" + device + "/";
  const caps = ["thread_navigation", "thread_detail", "gateway_relay", "turn_control"] as const;
  for (let bits = 0; bits < 16; bits++) {
    const ceiling = relayCeiling(caps.filter((_, n) => bits & 1 << n));
    for (const [mode, mask] of [["read", 3], ["send", 7], ["manage", 15], ["*", 0]] as const) {
      const grant = phoneRelayGrant([key + mode], gatewayId, device);
      expect(grant & ceiling).toBe(bits === 15 ? mask : bits === 7 ? mask & 3 : 0);
      expect(phoneRelayGrant([key + mode, key + "read"], gatewayId, device)).toBe(0);
      expect(phoneRelayGrant([key + mode], ownerIds[0], device)).toBe(0);
      expect(phoneRelayGrant([key + mode], gatewayId, device.replace("a", "b"))).toBe(0);
    }
  }
});
