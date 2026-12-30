import { expect, it, onTestFinished, vi } from "vitest";
import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import { Pwf3ConnectVersion } from "@pwragent/shared/contracts/pwf3";
import { connectFactoryBoardRow, connectFactoryMetadata, type ConnectFactoryBoardRow } from "@pwragent/shared/contracts/pwf3-registry";
import { decodeValue } from "@pwragent/shared/contracts/pwf3-schema";
import { tuple } from "@pwragent/federation/pwf3-navigation/wire";
import { ConnectRelay } from "../federation/connect-relay";
import { connectPhone } from "./helpers/connect-phone";
import { gatewayId, link, ownerIds, thread, topology } from "./helpers/connect-topology";
import { desk, fakeVoice, talk } from "./helpers/phone-voice";

vi.mock("../app-server/backend-registry", () => ({ getDesktopBackendRegistry: () => ({}) }));
vi.mock("../storage/desktop-overlay-store", () => ({ getDesktopOverlayStore: () => ({}) }));

const request = tuple(11, tuple("feed", "connect-factory-board"), undefined, 200);
const board: number = Pwf3ConnectVersion.factoryBoard;
const [m2, m5] = ownerIds;
const evidence = (id: string) => ({
  kind: "workflow", state: id === m2 ? "working" : "held", title: id === m2 ? "Run checks" : "Ship the fix",
  projectKey: "project-on-" + id, project: "App", detail: id === m2 ? "Review" : "Waiting for budget",
  updatedAt: 30, until: 90, checkedAgoMs: 40, thread: { threadId: thread.id, backend: thread.backend },
  todoId: "visible", steps: ["Investigate", "Review"], partial: false,
} satisfies Required<ConnectFactoryBoardRow>);

async function setup(version = board, phoneVersion = board, scopes = 3n) {
  const reads = vi.fn((id: string) => ({ rows: [evidence(id)], total: 1 }));
  const desks = new Map([gatewayId, ...ownerIds].map(id => [id, desk()]));
  const voice = fakeVoice();
  const federation = await topology(gatewayId, ownerIds, id => ({
    inbox: desks.get(id)!.inbox, factoryBoard: () => reads(id),
  }), { voice: voice.port, ownerName: () => "M4" }, ["M2", "M5"]);
  const owner = federation.owners[0]!;
  federation.gateway.grants.set(m2, 3);
  owner.grants.set(gatewayId, 3);
  const peer = await link(federation.gateway, owner, version);
  const phone = await connectPhone(federation.gateway, federation.reads, scopes, undefined, true, phoneVersion);
  return { ...federation, reads, voice, phone, peer, owner, desks };
}

it("delivers the same Factory fields directly and through a gateway with an unrelated laptop absent", async () => {
  const { phone, reads } = await setup();
  for (const target of [undefined, m2]) {
    const raw = await phone.viewer.read("collection.read", request, target);
    expect(decodeValue(connectFactoryMetadata, raw.get(10))).toEqual({ total: 1 });
    expect(raw.get(6)).toHaveLength(1);
    const [row] = raw.get(6) as unknown[];
    expect(decodeValue(connectFactoryBoardRow, row)).toEqual(evidence(target ?? gatewayId));
  }
  await expect(phone.viewer.read("collection.read", request, m5)).rejects.toThrow();
  expect(reads.mock.calls).toEqual([[gatewayId], [m2]]);
});

it("keeps voice useful on M4 and M2 while M5 is away, even with a read-only pairing", async () => {
  const { phone, reads, voice, owner } = await setup();
  const line = await talk(phone);
  const { ok, value } = await voice.tool("factory_status", { project: "App" });
  expect(ok).toBe(true);
  expect(value.complete).toBe(false);
  // The gateway has a name for M5, but it didn't contribute to the phone's
  // dashboard. A cold call must not confirm an unlisted computer exists.
  expect(value.visibleAnswersComplete).toBe(true);
  expect(value.scope).toContain("offline");
  expect(value.computers).toEqual([
    expect.objectContaining({ computer: "M4", status: "ok" }),
    expect.objectContaining({ computer: "M2", status: "ok" }),
  ]);
  const inbox = (await voice.tool("list_waiting")).value;
  expect(inbox).toMatchObject({ total: 0, partial: false, scope: value.scope });
  expect(JSON.stringify(inbox)).not.toContain("M5");
  const unknown = (await voice.tool("factory_status", { instanceId: m5 })).value;
  expect(unknown.computers).toMatchObject([{ computer: "Requested computer", status: "unavailable" }]);
  expect(value.items).toEqual(expect.arrayContaining([
    expect.objectContaining({ computer: "M4", state: "held", detail: "Waiting for budget" }),
    expect.objectContaining({ instanceId: m2, state: "working", threadId: thread.id }),
  ]));
  await vi.waitFor(() => expect(line.events.find(event => event.kind === "threads")?.threads).toHaveLength(2));
  expect(reads.mock.calls.map(([id]) => id).sort()).toEqual([gatewayId, m2]);
  expect(owner.created).toHaveLength(0);
  expect(owner.submitted).toHaveLength(0);
  expect(line.asks()).toEqual([]);
});

it.each([...new Set([17, 20, board - 1])])("keeps an owner on CONNECT %d distinct from a successful empty read", async version => {
  const { phone, reads, voice } = await setup(version);
  await talk(phone);
  expect((await voice.tool("factory_status", { instanceId: m2 })).value.computers)
    .toMatchObject([{ status: "update" }]);
  await expect(phone.viewer.read("collection.read", request, m2)).rejects.toThrow();
  expect(reads).not.toHaveBeenCalled();
});

it("does not disclose a denied peer or confuse loss of permission with a version mismatch", async () => {
  const { phone, reads, voice, refresh, owner } = await setup();
  const line = await talk(phone);
  owner.grants.set(gatewayId, 0);
  refresh();
  await expect(phone.viewer.read("collection.read", request, m2)).rejects.toThrow();
  const { value } = await voice.tool("factory_status", { instanceId: m2 });
  expect(value.computers).toEqual([{ status: "denied" }]);
  expect(value.items).toEqual([]);
  expect(value.complete).toBe(false);
  expect(reads).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(line.events.some(event => event.kind === "tool" && event.state === "done")).toBe(true));
  expect(line.events.filter(event => event.kind === "tool").map(event => event.computer)).not.toContain("M2");
});

it("omits links without a dashboard grant even if the gateway still has a name and connection", async () => {
  const { phone, gateway, reads, voice, refresh } = await setup();
  gateway.grants.set(m2, 0);
  refresh();
  const line = await talk(phone);
  for (const tool of ["factory_status", "list_waiting"]) {
    const { value } = await voice.tool(tool);
    expect(value.computers).toEqual([expect.objectContaining({ computer: "M4" })]);
    expect(JSON.stringify(value)).not.toMatch(/M2|M5/);
  }
  expect(reads.mock.calls).toEqual([[gatewayId]]);
  expect(JSON.stringify(line.events)).not.toContain("M2");
});

it("follows a real laptop disconnect and return without substituting the gateway in one call", async () => {
  const { gateway, phone, reads, voice, refresh, owners } = await setup();
  const laptop = owners[1]!;
  gateway.grants.set(m5, 3);
  laptop.grants.set(gatewayId, 3);
  const peer = await link(gateway, laptop, board);
  await talk(phone);
  expect((await voice.tool("factory_status")).value).toMatchObject({ complete: false, visibleAnswersComplete: true });
  peer.close();
  refresh();
  reads.mockClear();
  const away = await voice.tool("factory_status", { instanceId: m5 });
  expect(away.value.computers).toMatchObject([{ computer: "M5", status: "offline" }]);
  expect(away.value.items).toHaveLength(0);
  expect(reads).not.toHaveBeenCalled();
  expect((await voice.tool("factory_status")).value.items).toHaveLength(2);
  await link(gateway, laptop, board);
  refresh();
  const back = await voice.tool("factory_status", { instanceId: m5 });
  expect(back.value.items).toMatchObject([{ instanceId: m5, state: "held" }]);
  expect(reads.mock.calls.map(([id]) => id).sort()).toEqual([gatewayId, m2, m5]);
});

it("retires a relayed board answer if that owner's route is replaced before the other Macs finish", async () => {
  const { gateway, phone, voice, owners } = await setup();
  const hub = owners[0]!, laptop = owners[1]!;
  const computers = [gateway, hub, laptop];
  for (const node of computers) {
    for (const other of computers) if (node !== other) node.grants.set(other.id, 7);
  }
  const far = await link(hub, laptop, board);
  laptop.routes.set(gatewayId, { via: m2, version: board, revision: "return" });
  laptop.phoneGrants.set(gatewayId + "/" + phone.user.id, 3);
  const discover = async (revision: string) => {
    gateway.routes.set(m5, { via: m2, version: board, revision });
    expect(await gateway.connectBridge.discover(phone.session, m5)).toBe(true);
  };
  gateway.routes.set(m5, { via: m2, version: board, revision: "outbound" });
  await talk(phone);
  // A new call hasn't opened the Inbox or the computer picker first.
  const cold = (await voice.tool("factory_status")).value;
  expect(cold.items.map((item: { instanceId: string }) => item.instanceId).sort()).toEqual([gatewayId, m2, m5]);
  const latest = async () => (await voice.tool("factory_status", { instanceId: m5 })).value;
  expect((await latest()).items).toMatchObject([{ instanceId: m5, state: "held" }]);

  // Hold one answer until M5 has replied over its original route. The new
  // route uses the very same connection to M2, but has its own permission.
  const hold = Promise.withResolvers<void>();
  gateway.state.indexed = () => hold.promise;
  const relay = vi.spyOn(ConnectRelay.prototype, "request");
  onTestFinished(() => { relay.mockRestore(); });
  const pending = voice.tool("factory_status");
  try {
    const index = () => relay.mock.calls.findIndex(([, owner, method]) => owner === m5 && method === "collection.read");
    await vi.waitFor(() => expect(index()).toBeGreaterThanOrEqual(0));
    expect(await relay.mock.results[index()]!.value).toMatchObject({ ok: true });
    await discover("replacement");
  } finally {
    hold.resolve();
  }
  const { value } = await pending;
  expect(value.items.map((item: { instanceId: string }) => item.instanceId).sort()).toEqual([gatewayId, m2]);
  expect(value.visibleAnswersComplete).toBe(false);
  expect((await latest()).items).toMatchObject([{ instanceId: m5, state: "held" }]);
  far.close();
  gateway.routes.delete(m5);
  expect((await latest()).items).toEqual([]);
  expect((await voice.tool("factory_status", { instanceId: m2 })).value.items).toMatchObject([{ instanceId: m2 }]);
});

it("reopens the exact native Factory card, reads the prompt and waits for fresh spoken consent", async () => {
  vi.useFakeTimers({ toFake: ["performance"] });
  onTestFinished(() => { vi.useRealTimers(); });
  const { gateway, phone, voice, desks, owner } = await setup(board, board, 15n);
  for (const id of [gatewayId, m2]) desks.get(id)!.state.todos = [{
    id: "visible", backend: thread.backend, threadId: thread.id, title: "Check the run", kind: "handoff",
    status: "open", createdAt: 1, updatedAt: 1, action: {
      type: "start_thread", prompt: id === m2 ? "Remote only." : "Check the failing test.", executionMode: "default",
    },
  } as ThreadTodo];
  const start = vi.spyOn(gateway.owner.todos!, "runAction");
  const remote = vi.spyOn(owner.owner.todos!, "runAction");
  const line = await talk(phone);
  const { value } = await voice.tool("factory_status", { instanceId: gatewayId });
  const args = { key: value.items[0].inboxKey, instanceId: value.items[0].instanceId };
  expect(args).toMatchObject({ key: expect.any(String), instanceId: gatewayId });
  expect((await voice.tool("ask_for_approval", args)).value.message).toContain("Read this card");
  expect((await voice.tool("read_waiting", args)).value.prompt).toBe("Check the failing test.");
  line.dials++;
  await line.say({ visible: true });
  await line.say({ approvals: true });
  await line.say({ muted: false });
  expect((await voice.tool("ask_for_approval", args)).value.message).toContain("Read this card");
  expect((await voice.tool("read_waiting", args)).value.prompt).toBe("Check the failing test.");
  const question = await voice.tool("ask_for_approval", args);
  expect(start).not.toHaveBeenCalled();
  await line.say({ speaking: true });
  voice.said("assistant", question.value.say);
  vi.advanceTimersByTime(9_000);
  await line.say({ speaking: false });
  await vi.waitFor(() => expect(line.state()).toBe("listening"));
  await line.say({ hearing: true });
  vi.advanceTimersByTime(400);
  await line.say({ hearing: false });
  voice.said("user", "Go ahead and approve it.");
  await vi.waitFor(() => expect(line.state()).toBe("allowed"));
  expect(start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    id: "visible", actionId: "start_thread", start: expect.objectContaining({ executionMode: "default" }),
  }));
  expect(remote).not.toHaveBeenCalled();
});

it.each([...new Set([17, 20, board - 1])])("leaves a phone on CONNECT %d on its prior set of voice tools", async version => {
  const { phone, reads, voice } = await setup(board, version);
  await talk(phone);
  expect(voice.state.director!.spec.tools.map(tool => tool.name)).not.toContain("factory_status");
  await expect(phone.viewer.read("collection.read", request)).rejects.toThrow();
  expect(reads).not.toHaveBeenCalled();
});
