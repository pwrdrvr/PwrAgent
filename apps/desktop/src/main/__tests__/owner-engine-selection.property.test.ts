import fc from "fast-check";
import { expect, it, vi } from "vitest";
import type { ResolveThreadRequest } from "@pwragent/shared/contracts/normalized-app-server";
import type { FederationProtocolEngine } from "../federation/federation-coordinator";
import { DesktopRemoteBackend } from "../federation/pwf3-desktop-engine";
import { FederationRpcEndpoint } from "../federation/federation-rpc";
import { FederationRouter } from "../federation/federation-router";
import {
  FEDERATION_BACKEND_METHOD_CAPABILITIES,
  FederationRemoteBackendClient,
  registerFederationBackendHandlers,
  type FederationBackendOperations,
} from "../federation/federation-backend-bridge";

const thread = { backend: "codex", threadId: "t" } as const;
const unexpected = (): never => { throw new Error("Unexpected dispatch"); };

async function replay(steps: readonly ("accept" | "deny" | "cancel" | "replace")[]) {
  let generation = 0;
  const effects: string[] = [];
  const resolve = vi.fn((): FederationProtocolEngine => {
    const selected = generation;
    return {
      history: unexpected, sidebar: unexpected, selectedDetail: unexpected,
      turns: { start: unexpected, submit: unexpected, get: unexpected },
      async queue(_request, options) {
        options?.signal?.throwIfAborted();
        return unexpected();
      },
      async renameThread({ name, expectedName }) {
        if (expectedName !== effects.at(-1)) throw new Error("stale");
        effects.push(name);
        return { ...thread, renamedAt: selected };
      },
    };
  });
  const native = vi.fn(unexpected);
  const rpc = new FederationRpcEndpoint({ localInstanceId: "viewer", remoteInstanceId: "owner", sendEnvelope: unexpected });
  const client = new DesktopRemoteBackend(native, () => [], rpc, undefined, undefined, undefined, resolve);
  const expected: string[] = [];
  let calls = 0;
  for (const step of steps) {
    if (step === "replace") {
      generation++;
      continue;
    }
    const name = String(++calls);
    if (step === "cancel") {
      const reason = new Error("closed");
      await expect(client.getNavigationQueueProjection({ protocol: 2, ref: thread }, { signal: AbortSignal.abort(reason) })).rejects.toBe(reason);
    } else if (step === "deny") {
      await expect(client.renameThread({ ...thread, name, expectedName: "stale" })).rejects.toThrow("stale");
    } else {
      expect(await client.renameThread({ ...thread, name, expectedName: expected.at(-1) })).toEqual({ ...thread, renamedAt: generation });
      expected.push(name);
    }
    expect(resolve).toHaveBeenCalledTimes(calls);
    expect(native).not.toHaveBeenCalled();
    expect(effects).toEqual(expected);
  }
}

it("selects the installed engine before consulting a native session", () => replay(["accept"]));

it("binds a third engine once per operation, including after replacement and refusal", () =>
  replay(["accept", "replace", "deny", "cancel", "accept"]));

it("matches the selected owner's effects without retrying another engine", async () => {
  await fc.assert(fc.asyncProperty(fc.array(fc.constantFrom("accept", "deny", "cancel", "replace"),
    { minLength: 1, maxLength: 8 }), replay), { numRuns: 5 });
});

it("preserves an additive request field and keeps cancellation local to the viewer", async () => {
  // Model the next revision of the shared request without shipping a new field.
  type NextRequest = ResolveThreadRequest & { includeSummary?: boolean };
  const request: NextRequest = { ...thread, includeSummary: false };
  const resolveThread = vi.fn(async (_request: NextRequest) => ({}));
  const router = new FederationRouter({ localInstanceId: "owner", methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES });
  const rpc = new FederationRpcEndpoint({ localInstanceId: "viewer", remoteInstanceId: "owner",
    sendEnvelope(envelope) {
      void router.routeEnvelope({ envelope: JSON.parse(JSON.stringify(envelope)), sourcePeerId: "viewer" });
    } });
  router.registerConnection({ peerId: "viewer", capabilities: ["thread_navigation"],
    sendEnvelope: envelope => { rpc.receiveEnvelope(envelope); } });
  registerFederationBackendHandlers({ router, backend: { resolveThread } as unknown as FederationBackendOperations });
  const client = new FederationRemoteBackendClient(rpc);
  const reason = new Error("cancelled");
  await expect(client.resolveThread(request, { signal: AbortSignal.abort(reason) })).rejects.toBe(reason);
  await client.resolveThread(request, { signal: new AbortController().signal });
  expect(resolveThread).toHaveBeenCalledExactlyOnceWith(request);
});
