import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, it, vi } from "vitest";
import { readDelta } from "@pwragent/federation/pwf3-navigation/directory";
import { body } from "@pwragent/federation/pwf3-navigation/wire";
import { pwf3Operations } from "@pwragent/shared/contracts/pwf3-registry";
import { pushFederationFile } from "../federation/federation-file-push";
import { network } from "./helpers/pwf3-desktop-network";

const root = resolve(import.meta.dirname, "../../../../..");
const forbidden = [
  /federation\.envelope|EnvelopeLink|pwf3-envelope/,
  /federationEnvelopeCodec|federation-frame-codec|FEDERATION_BACKEND_METHODS|federation-backend-methods/,
  /["'`]backend\.[A-Za-z]+|FederationProtocolEnvelope/,
  /blob_chunk|FederationBlobChunkEnvelope/,
  /FEDERATION_CAPABILITIES|\blegacy\s*\??\s*:\s*(?:boolean|!!|true|false)/,
  /\/v3\/fed\/lite|pwf3_lite|liteMethods|liteMethodTable/i,
];

it("enforces RFC 11.5 on production modules and transport registrations", () => {
  const problems: string[] = [];
  const directories = ["apps/desktop/src/main", "packages/shared/src", "packages/owner-core/src", "packages/federation/src"];
  for (const directory of directories) {
    const base = join(root, directory);
    const files = readdirSync(base, { recursive: true, encoding: "utf8" }).map(name => name.replaceAll("\\", "/"))
      .filter(name => /(^|\/)pwf3[./-]/.test(name) && /\.[cm]?[jt]s$/.test(name) && !/(__tests__|\.test\.|\.spec\.)/.test(name));
    expect(files.length, directory).toBeGreaterThan(0);
    for (const file of files) {
      const source = readFileSync(join(base, file), "utf8");
      for (const pattern of forbidden) {
        const match = pattern.exec(source);
        if (match) problems.push(directory + "/" + file + " contains " + match[0]);
      }
    }
  }
  expect(problems).toEqual([]);
});

it("forbids embedded methods in the generated registry", () => {
  expect(pwf3Operations.length).toBeGreaterThan(0);
  for (const operation of pwf3Operations) {
    for (const key of [operation.method, operation.variant]) {
      if (typeof key === "string") expect(key).not.toMatch(/^(?:backend\.|federation\.|services\.v[12]\.|blob_chunk|lite\.)/);
    }
  }
});

it("keeps server control native and CONNECT v8 confined to verified phone ingress", () => {
  const source = readFileSync(join(root, "apps/desktop/src/main/federation/federation-runtime.ts"), "utf8");
  const service = source.slice(source.indexOf("private serviceTransport("), source.indexOf("  receiverPermissions(", source.indexOf("private serviceTransport(")));
  expect(service).toContain("if (native) return { native, rpc: undefined }");
  expect(service).toContain("?.wireVersion === 3");
  expect(service.match(/this\.rpcFor\(/g)).toHaveLength(1);
  expect(service.match(/this\.serviceTransport\(instanceId\)/g)).toHaveLength(2);
  expect(service).toContain("listNativeThreadServers(native,");
  expect(service).toContain("stopNativeThreadServer(native,");
  expect(service).toContain("declareNativeThreadService(native,");
  expect(service).not.toMatch(/sendEnvelope|federation\.envelope|services\.v1\.(?:list_servers|stop_server|declare_link)/);
  const links = pwf3Operations.filter(op => op.method === "connect.link");
  expect(links.map(op => op.variant)).toEqual(["open", "pull", "push", "close"]);
  for (const op of links) expect(op).toMatchObject({
    lane: 2, profileId: 13, profileVersion: 8, requiredGrantScopes: 7n, requiresConnectIngress: true,
  });
});

it("does not send replacement pages to a peer already served by the native publisher", () => {
  const source = readFileSync(join(root, "apps/desktop/src/main/federation/federation-runtime.ts"), "utf8");
  const subscribers = source.match(/private \*directorySubscribers\([\s\S]*?\n {2}\}/)?.[0];
  expect(subscribers).toContain("if (connection.wireVersion === 3 && !port) continue;");
  expect(subscribers).toContain("yield FederationCoordinator.directory(");
  const broadcast = source.match(/private broadcastPeerDirectory\([\s\S]*?\n {2}\}/)?.[0];
  expect(broadcast).toContain("this.directory.invalidate(");
  expect(broadcast).not.toMatch(/replacementPages|sendEnvelope|application\??\.update/);
  expect(source).not.toContain("announceSelfDirectoryEntry(");
  const role = source.match(/async setPeerRole\([\s\S]*?\n {2}\}/)?.[0];
  expect(role).toContain("if (connection && connection.wireVersion !== 3) this.sendEnvelopeToTarget(");
});

it.each([false, true])("checks decoded desktop directory, history and raw resource frames (gateway %s)", async routed => {
  const chunks = new Map<string, Buffer[]>();
  const offsets = new Map<string, bigint>();
  const upserts: string[] = [];
  const requests: string[] = [];
  const invalid: string[] = [];
  const { viewer, owner, gateway, backend, client, legacy } = await network(routed, false, undefined, (to, from, frame) => {
    const { lane, frameType, payload } = frame;
    if (lane === 1 && frameType === 8) {
      for (const row of readDelta(payload).upserts) upserts.push([from, to, row.peerId].join("/"));
    } else if (lane === 2 && frameType === 1) {
      const method = String(body(payload).get(1));
      requests.push(method);
      if (/^(?:backend\.|federation\.|services\.v[12]\.|blob_chunk|lite\.)/.test(method)) invalid.push(method);
    } else if (lane === 5) {
      if (frameType === 1) invalid.push("unbound bulk begin");
      if (frameType !== 2) return;
      const path = from + "/" + to;
      const current = chunks.get(path) ?? [];
      const raw = Buffer.from(payload);
      const expected = offsets.get(path) ?? 0n;
      if (raw.readBigUInt64BE() !== expected) invalid.push(path);
      offsets.set(path, expected + BigInt(raw.length - 8));
      current.push(raw.subarray(8));
      chunks.set(path, current);
    }
  });
  const peers = [{ id: "owner", label: "Desktop", role: "client" as const, status: "connected" as const, capabilities: [] }];
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    for (let i = 0; i < 2; i++) {
      owner.engine.update(gateway ? "gateway" : "viewer", peers);
      gateway?.engine.update("viewer", peers);
      if (!i) await vi.advanceTimersByTimeAsync(99);
    }
    expect(upserts).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(viewer.engine.navigation(gateway ? "gateway" : "owner")?.directory?.peers.has("owner")).toBe(true);
  } finally {
    vi.useRealTimers();
  }
  owner.permissions.filePush = true;
  const data = Buffer.alloc(524297);
  for (let i = 0; i < data.length; i++) data[i] = i % 256;
  const saved = await pushFederationFile(client, data, "verified.bin");
  expect(readFileSync(saved.path).equals(data)).toBe(true);
  await backend.readThread({ backend: "codex", threadId: "t" });
  expect(requests).toEqual(expect.arrayContaining(["thread.history", "resource.prepare", "resource.open", "resource.commit", "command.dispatch"]));
  expect(upserts.sort()).toEqual(routed ? ["gateway/viewer/owner", "owner/gateway/owner"] : ["owner/viewer/owner"]);
  expect([...chunks.keys()].sort()).toEqual(routed ? ["gateway/owner", "viewer/gateway"] : ["viewer/owner"]);
  for (const parts of chunks.values()) expect(Buffer.concat(parts).equals(data)).toBe(true);
  expect(invalid).toEqual([]);
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("publishes the latest directory every 100 ms under continuous churn (gateway %s)", async routed => {
  const upserts = new Map<string, string[]>();
  const { viewer, owner, gateway, legacy } = await network(routed, false, undefined, (to, from, frame) => {
    if (frame.lane !== 1 || frame.frameType !== 8) return;
    for (const row of readDelta(frame.payload).upserts) {
      const path = from + "/" + to;
      const seen = upserts.get(path) ?? [];
      seen.push(row.displayName);
      upserts.set(path, seen);
    }
  });
  const hop = gateway ? "gateway" : "owner";
  const expected: string[] = [];
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    for (let ms = 0; ms < 500; ms += 10) {
      const label = "Owner " + ms;
      const peers = [{ id: "owner", label, role: "client" as const, status: "connected" as const, capabilities: [] }];
      owner.engine.update(gateway ? "gateway" : "viewer", peers);
      gateway?.engine.update("viewer", peers);
      await vi.advanceTimersByTimeAsync(10);
      if (ms % 100 === 90) expected.push(label);
      expect(upserts.get(hop + "/viewer") ?? []).toEqual(expected);
      if (gateway) expect(upserts.get("owner/gateway") ?? []).toEqual(expected);
    }
    expect(viewer.engine.navigation(hop)?.directory?.peers.get("owner")?.displayName).toBe("Owner 490");
    expect(upserts.size).toBe(routed ? 2 : 1);
    expect(legacy).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});
