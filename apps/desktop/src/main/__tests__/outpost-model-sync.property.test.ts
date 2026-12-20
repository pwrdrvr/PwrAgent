import { suggestOutpostModelProxyId } from "@pwragent/shared/outpost-model-proxy";
import { isValidCodexModelProviderId } from "@pwragent/shared/codex-model-providers";
import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { FederationRpcEndpoint } from "@pwragent/federation/federation-rpc";
import { FederationRouter } from "@pwragent/federation/federation-router";
import { FEDERATION_PROTOCOL_VERSION } from "@pwragent/shared/contracts/federation";
import { OUTPOST_SYNC_CAPABILITY, OUTPOST_SYNC_METHOD, OutpostModelSync, registerOutpostModelSync, type ProxyDeclaration } from "../federation/outpost-model-sync";
import { mergeOutpostProviders } from "../settings/outpost-model-providers";
import { buildOpenCodeProviderConfig } from "../acp/opencode-provider-config";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const row = { id: "proxy", name: "Shared", port: 8787, placeholder: "ph_example_123456" };

it("requires the direct pinned gateway, full sender role, Outpost receiver and negotiated capability together", async () => {
  const flags = [false, true];
  for (const full of flags) for (const direct of flags) for (const granted of flags)
    for (const pinned of ["gateway", "other", undefined]) {
      const router = new FederationRouter({
        localInstanceId: "outpost",
        peerRole: () => full ? "full" : "contained",
        trustedRelayPeerId: () => "gateway",
        methodCapabilities: { [OUTPOST_SYNC_METHOD]: OUTPOST_SYNC_CAPABILITY },
      });
      router.registerConnection({ peerId: "gateway", sendEnvelope: () => undefined,
        capabilities: granted ? [OUTPOST_SYNC_CAPABILITY] : [] });
      const replace = vi.fn().mockResolvedValue("synced");
      registerOutpostModelSync(router, { pinnedGatewayOnOutpost: () => pinned, replace });
      await router.routeEnvelope({ sourcePeerId: "gateway", envelope: {
        kind: "request", id: "apply", protocolVersion: FEDERATION_PROTOCOL_VERSION, createdAt: 1,
        sourceInstanceId: direct ? "gateway" : "sibling", targetInstanceId: "outpost",
        method: OUTPOST_SYNC_METHOD, params: [row],
      } });
      expect(replace.mock.calls).toEqual(full && direct && granted && pinned === "gateway" ? [["gateway", [row]]] : []);
    }
});

it("constructs a fixed Docker endpoint, ignores extra fields and preserves unrelated providers", () => {
  const local = { id: "private", name: "Private", baseUrl: "https://local.invalid/v1", apiKeyId: "ak_refuseless_1234" };
  const { providers } = mergeOutpostProviders("host", [{ ...row, baseUrl: local.baseUrl, apiKeyId: "local" }], [local]);
  expect(providers).toEqual([local, { id: row.id, name: row.name, managedByGateway: "host",
    baseUrl: "http://pwragent-outpost-egress:8787/ph_example_123456/v1" }]);
  const { managedByGateway: _owner, ...manual } = providers[1]!;
  expect(mergeOutpostProviders("host", [row], [local, manual]).providers).toEqual(providers);
  expect(mergeOutpostProviders("other", [], providers).providers).toEqual(providers);
  expect(mergeOutpostProviders("host", [{ ...row, id: "private" }], providers)).toEqual({
    result: { conflicts: ["private"] }, providers: [local],
  });
  for (const invalid of [{ port: -1 }, { placeholder: "ph_bad/segment" }, { id: "bad id" }]) {
    expect(() => mergeOutpostProviders("host", [{ ...row, ...invalid }], providers)).toThrow();
  }
});

it("latest desired snapshot wins across failed, delayed and superseded acknowledgements", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.array(fc.record({
    peer: fc.constantFrom("a", "b"), grant: fc.boolean(), offline: fc.boolean(), fail: fc.boolean(),
  }), { minLength: 1, maxLength: 14, size: "max" }), async (scheduler, edits) => {
    const expected = new Map<string, string>();
    const sync = new OutpostModelSync(async (peer, rows) => {
      const result = rows[0]?.name === "fail" ? "failed" : "synced";
      return await scheduler.schedule(Promise.resolve(result), peer);
    }, () => {});
    for (const { peer, grant, offline, fail } of edits) {
      sync.update(peer, offline ? "offline" : grant ? [{ ...row, name: fail ? "fail" : "ok" }] : []);
      expected.set(peer, offline ? "offline" : grant && fail ? "failed" : "synced");
    }
    await drainSchedulerUntil(scheduler, () => scheduler.count() === 0
      && [...expected.keys()].every((peer) => sync.status(peer) !== "pending"));
    for (const [peer, status] of expected) expect(sync.status(peer)).toBe(status);
  }), { numRuns: dstRunCount(10) });
});

it("delivers an authoritative empty snapshot after offline removal over the Federation RPC channel", async () => {
  const router = new FederationRouter({
    localInstanceId: "outpost",
    methodCapabilities: { [OUTPOST_SYNC_METHOD]: OUTPOST_SYNC_CAPABILITY },
  });
  const rpc = new FederationRpcEndpoint({
    localInstanceId: "gateway",
    remoteInstanceId: "outpost",
    sendEnvelope: (envelope) => { void router.routeEnvelope({ envelope, sourcePeerId: "gateway" }); },
  });
  router.registerConnection({ peerId: "gateway", capabilities: [OUTPOST_SYNC_CAPABILITY],
    sendEnvelope: (reply) => { rpc.receiveEnvelope(reply); } });
  let providers: ReturnType<typeof mergeOutpostProviders>["providers"] = [];
  registerOutpostModelSync(router, {
    pinnedGatewayOnOutpost: () => "gateway",
    replace: async (gateway, rows) => {
      const merged = mergeOutpostProviders(gateway, rows, providers);
      providers = merged.providers;
      return merged.result;
    },
  });
  let done!: () => void;
  const sync = new OutpostModelSync(async (_peer, rows) =>
    await rpc.request({ method: OUTPOST_SYNC_METHOD, params: rows }), () => done());
  const apply = (rows: typeof row[]) => new Promise<void>((resolve) => {
    done = resolve;
    sync.update("outpost", rows);
  });
  await apply([row]);
  expect(sync.snapshot("outpost")).toMatchObject({ provisioning: "synced", provisionedAt: expect.any(Number) });
  expect(providers[0]?.baseUrl).toContain(row.placeholder);
  await apply([{ ...row, port: 8910 }]);
  expect(providers[0]?.baseUrl).toContain(":8910/");
  sync.update("outpost", "offline");
  expect(sync.status("outpost")).toBe("offline");
  const local = { id: "private", name: "Private", baseUrl: "https://local.invalid/v1" };
  providers.push(local);
  await apply([row, { ...row, id: "private" }]);
  expect(sync.snapshot("outpost", row.id).provisioning).toBe("synced");
  expect(sync.snapshot("outpost", "private").provisioning).toBe("conflict");
  await apply([]);
  expect(providers).toEqual([local]);
});

it("isolates legacy reserved IDs while applying other changes and removing stale grants", () => {
  const reserved = ["openai", "azure", "google"];
  const previous = mergeOutpostProviders("host", [{ ...row, id: "stale" }], []).providers;
  const result = mergeOutpostProviders("host", [...reserved.map((id) => ({ ...row, id })), row], previous);
  expect(result.result).toEqual({ conflicts: reserved });
  expect(result.providers.map((provider) => provider.id)).toEqual([row.id]);
});

it("suggests usable Codex IDs even for reserved names", () => {
  for (const name of ["OpenAI", "Azure", "Google"]) {
    expect(isValidCodexModelProviderId(suggestOutpostModelProxyId(name, new Set()))).toBe(true);
  }
});

it("sends one replacement per connection, including empty snapshots, and replays on demand", async () => {
  const counts: number[] = [];
  for (const size of [4, 8, 16]) {
    const send = vi.fn(async () => "synced");
    const sync = new OutpostModelSync(send, () => {});
    const connections = Array.from({ length: size }, () => ({}));
    for (let joined = 1; joined <= size; joined++) {
      for (let i = 0; i < joined; i++) sync.update(String(i), [], connections[i]);
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    counts.push(send.mock.calls.length);
  }
  expect(counts).toEqual([4, 8, 16]);

  const send = vi.fn(async () => "synced");
  const sync = new OutpostModelSync(send, () => {});
  const connection = {};
  sync.update("a", [row], connection);
  sync.update("a", [{ ...row }], connection);
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(send).toHaveBeenCalledTimes(1);
  const replacement = {};
  sync.update("a", [row], replacement);
  expect(send).toHaveBeenCalledTimes(2);
  await new Promise<void>((resolve) => setImmediate(resolve));
  sync.retry();
  sync.update("a", [row], replacement);
  expect(send).toHaveBeenCalledTimes(3);
  await new Promise<void>((resolve) => setImmediate(resolve));
  sync.update("a", [{ ...row, discoverModels: false, models: ["manual"] }], replacement);
  expect(send).toHaveBeenCalledTimes(4);
});

it("ignores a late failure from a replaced connection", async () => {
  const old = Promise.withResolvers<string>();
  const current = Promise.withResolvers<string>();
  const send = vi.fn<() => Promise<string>>().mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
  const sync = new OutpostModelSync(send, () => {});
  sync.update("a", [row], {});
  sync.update("a", [row], {});
  current.resolve("synced");
  await new Promise<void>((resolve) => setImmediate(resolve));
  old.resolve("failed");
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(sync.snapshot("a", row.id).provisioning).toBe("synced");
});

async function replayReconcile(steps: ReadonlyArray<{ granted: boolean; delivered: boolean }>) {
  const connection = {};
  const model = "fixture-model";
  let delivered = true;
  let appliedGrant = false;
  let acknowledgedGrant: boolean | undefined;
  let providers: ReturnType<typeof mergeOutpostProviders>["providers"] = [];
  const send = vi.fn(async (_peer: string, declarations: ProxyDeclaration[]) => {
    if (!delivered) throw new Error("Temporary RPC delivery failure");
    const merged = mergeOutpostProviders("m5", declarations, providers);
    providers = merged.providers;
    return merged.result;
  });
  const sync = new OutpostModelSync(send, () => {});
  for (const [step, operation] of steps.entries()) {
    delivered = operation.delivered;
    const { granted } = operation;
    const shouldSend = granted !== acknowledgedGrant;
    if (shouldSend) {
      acknowledgedGrant = delivered ? granted : undefined;
      if (delivered) appliedGrant = granted;
    }
    send.mockClear();
    sync.update("docker", granted ? [{ ...row, models: [model], harnesses: ["opencode"] }] : [], connection);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const openCode = buildOpenCodeProviderConfig({ providers, providerKeys: {} });
    expect({
      step,
      sends: send.mock.calls.length,
      status: sync.status("docker"),
      openCodeModels: Object.keys(openCode?.config.provider?.[row.id]?.models ?? {}),
    }).toEqual({
      step,
      sends: Number(shouldSend),
      status: acknowledgedGrant === undefined ? "failed" : "synced",
      openCodeModels: appliedGrant ? [model] : [],
    });
  }
}

it("provisions OpenCode after a failed first sync when the same connection reconciles", async () => {
  await replayReconcile([{ granted: true, delivered: false }, { granted: true, delivered: true }]);
});

it("withdraws an OpenCode grant after a failed removal when the same connection reconciles", async () => {
  await replayReconcile([
    { granted: true, delivered: true },
    { granted: false, delivered: false },
    { granted: false, delivered: true },
  ]);
});

it("keeps an empty snapshot eligible after repeated delivery failures on the same connection", async () => {
  await replayReconcile([{ granted: false, delivered: false }, { granted: false, delivered: false }]);
});

it("reconciles OpenCode grants against the last delivered snapshot on the same connection", async () => {
  await fc.assert(fc.asyncProperty(fc.array(fc.record({
    granted: fc.boolean(), delivered: fc.boolean(),
  }), { minLength: 1, maxLength: 12, size: "max" }), replayReconcile), {
    numRuns: Number(process.env.MBT_RUNS ?? 5),
  });
});

it("never reports a removed or unsent grant as acknowledged", async () => {
  const sync = new OutpostModelSync(async () => "synced", () => {});
  for (const rows of [[row], []]) {
    sync.update("a", rows);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(sync.snapshot("a", "disabled").provisioning).toBeUndefined();
    expect(sync.snapshot("a", row.id).provisioning).toBe(rows.length ? "synced" : undefined);
  }
});

it("indexes requested IDs once for a full provisioning snapshot", () => {
  for (const size of [4, 8, 16]) {
    let reads = 0;
    const rows = Array.from({ length: size }, (_, i) => ({
      ...row, get id() { reads++; return String(i); },
    }));
    const sync = new OutpostModelSync(async () => "synced", () => {});
    sync.update("a", rows);
    for (let i = 0; i < size; i++) expect(sync.snapshot("a", String(i)).provisioning).toBe("pending");
    expect(sync.snapshot("a", "removed")).toEqual({});
    expect.soft(reads).toBeLessThanOrEqual(size);
  }
});

it("does not resend an acknowledged grant after a queued removal is undone", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.array(fc.boolean(), { maxLength: 12 }),
    fc.boolean(), fc.boolean(), async (scheduler, edits, failed, replay) => {
      const sends: ProxyDeclaration[][] = [];
      const sync = new OutpostModelSync((peer, rows) => {
        sends.push(rows);
        return scheduler.schedule(Promise.resolve(failed && sends.length === 1 ? "failed" : "synced"), peer);
      }, () => {});
      const connection = {};
      for (const grant of [true, false, ...edits]) {
        sync.update("a", grant ? [{ ...row }] : [], connection);
      }
      if (replay) sync.retry();
      sync.update("a", [{ ...row }], connection);
      await drainSchedulerUntil(scheduler, () => sync.status("a") !== "pending");
      expect(sync.status("a")).toBe("synced");
      expect(sends).toEqual(failed || replay ? [[row], [row]] : [[row]]);
    }), { numRuns: dstRunCount(10), examples: [[fc.schedulerFor([1, 2]), [], false, false]] });
});
