import { expect, it, vi } from "vitest";
import { connectFactoryBoardRow, connectFactoryMetadata, type ConnectFactoryBoardRow } from "@pwragent/shared/contracts/pwf3-registry";
import { decodeValue } from "@pwragent/shared/contracts/pwf3-schema";
import { tuple } from "@pwragent/federation/pwf3-navigation/wire";
import { connectPhone } from "./helpers/connect-phone";
import { gatewayId, link, ownerIds, thread, topology } from "./helpers/connect-topology";
import { desk, fakeVoice, talk } from "./helpers/phone-voice";

vi.mock("../app-server/backend-registry", () => ({ getDesktopBackendRegistry: () => ({}) }));
vi.mock("../storage/desktop-overlay-store", () => ({ getDesktopOverlayStore: () => ({}) }));

const request = tuple(11, tuple("feed", "connect-factory-board"), undefined, 200);
const [m2, m5] = ownerIds;
const evidence = (id: string) => ({
  kind: "workflow", state: id === m2 ? "working" : "held", title: id === m2 ? "Run checks" : "Ship the fix",
  projectKey: "project-on-" + id, project: "App", detail: id === m2 ? "Review" : "Waiting for budget",
  updatedAt: 30, until: 90, checkedAgoMs: 40, thread: { threadId: thread.id, backend: thread.backend },
  todoId: "visible", steps: ["Investigate", "Review"], partial: false,
} satisfies Required<ConnectFactoryBoardRow>);

async function setup(version = 21, phoneVersion = 21) {
  const reads = vi.fn((id: string) => ({ rows: [evidence(id)], total: 1 }));
  const voice = fakeVoice();
  const federation = await topology(gatewayId, ownerIds, id => ({
    inbox: desk().inbox, factoryBoard: () => reads(id),
  }), { voice: voice.port, ownerName: () => "M4" }, ["M2", "M5"]);
  const owner = federation.owners[0]!;
  federation.gateway.grants.set(m2, 3);
  owner.grants.set(gatewayId, 3);
  const peer = await link(federation.gateway, owner, version);
  const phone = await connectPhone(federation.gateway, federation.reads, 3n, undefined, true, phoneVersion);
  return { ...federation, reads, voice, phone, peer, owner };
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
  expect(value.computers).toEqual([
    expect.objectContaining({ computer: "M4", status: "ok" }),
    expect.objectContaining({ computer: "M2", status: "ok" }),
    expect.objectContaining({ computer: "M5", status: "offline" }),
  ]);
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

it("keeps an old owner and a denied owner distinct from a successful empty read", async () => {
  const { phone, reads, voice, refresh, owner } = await setup(20);
  await talk(phone);
  expect((await voice.tool("factory_status", { instanceId: m2 })).value.computers)
    .toMatchObject([{ status: "update" }]);
  owner.grants.set(gatewayId, 0);
  refresh();
  await expect(phone.viewer.read("collection.read", request, m2)).rejects.toThrow();
  expect(reads).not.toHaveBeenCalled();
});

it("leaves an older phone on its prior set of voice tools", async () => {
  const { phone, reads, voice } = await setup(21, 20);
  await talk(phone);
  expect(voice.state.director!.spec.tools.map(tool => tool.name)).not.toContain("factory_status");
  await expect(phone.viewer.read("collection.read", request)).rejects.toThrow();
  expect(reads).not.toHaveBeenCalled();
});
