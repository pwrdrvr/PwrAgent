import { randomUUID } from "node:crypto";
import fc from "fast-check";
import { afterEach, expect, it, vi } from "vitest";
import { FEDERATION_PROTOCOL_VERSION, type FederationProtocolEnvelope } from "@pwragent/shared/contracts/federation";
import { FederationPtyService, type FederationPtyProcess } from "../federation/federation-pty-service";
import { FederationRouter } from "../federation/federation-router";
import { DesktopFederationRuntime } from "../federation/federation-runtime";

// The rule: replacing a connected viewer's route is not a disconnect. A shell
// that is still starting survives it exactly as a running one does, because
// the open's own stream carries its reply and output. The directory notice is
// coalesced through every gateway, so it can reach the owner after the viewer
// has already opened a terminal over the new route. The PWF3 four-node oracle
// then failed with "Terminal open was not confirmed."

type Step = "replace" | "repeat" | "disconnect" | "connect";
const open = { backend: "codex" as const, threadId: "thread", cols: 80, rows: 25 };
const rawOutput = () => {};

class FakePty implements FederationPtyProcess {
  killed = false;
  private exit?: (event: { exitCode: number }) => void;
  write() {}
  resize() {}
  pause() {}
  resume() {}
  kill() {
    this.killed = true;
    this.exit?.({ exitCode: 0 });
  }
  onData() { return { dispose() {} }; }
  onExit(listener: (event: { exitCode: number }) => void) {
    this.exit = listener;
    return { dispose() {} };
  }
}

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0)) await dispose();
});

function ownerFixture() {
  const runtime = new DesktopFederationRuntime() as unknown as {
    localInstanceId: string;
    gatewayInstanceId: string;
    router: FederationRouter;
    ptyService: FederationPtyService;
    applyPeerDirectory(envelope: FederationProtocolEnvelope, source: string): boolean;
  };
  runtime.localInstanceId = "owner_one";
  runtime.gatewayInstanceId = "gateway_one";
  runtime.router = new FederationRouter({ localInstanceId: "owner_one" });
  runtime.router.registerConnection({
    peerId: "gateway_one", peerDirectoryPaging: true, peerDirectoryDelta: true,
    capabilities: ["gateway_relay"], sendEnvelope: vi.fn(),
  });
  const ptys: FakePty[] = [];
  let gate: Promise<void> | undefined;
  runtime.ptyService = new FederationPtyService({
    resolveThreadCwd: async () => "/owner",
    sendNotification: () => true,
    spawnPty: async () => {
      const pty = new FakePty();
      ptys.push(pty);
      await gate;
      return { pty, cwd: "/owner", shell: { file: "/bin/sh", args: [] } };
    },
  });
  cleanup.push(() => runtime.ptyService.disposeAll());

  let revision = 0;
  let connected = true;
  const publish = () => runtime.applyPeerDirectory({
    id: randomUUID(), kind: "notification", method: "federation.peerDirectoryPage",
    params: { generation: randomUUID(), index: 0, total: 1, entries: [{
      id: "viewer_one", label: "Viewer", role: "client", status: connected ? "connected" : "disconnected",
      capabilities: ["remote_pty"], routeRevision: "revision-" + revision,
    }] },
    protocolVersion: FEDERATION_PROTOCOL_VERSION, sourceInstanceId: "gateway_one", targetInstanceId: "owner_one", createdAt: 1,
  }, "gateway_one");
  publish();
  return {
    service: runtime.ptyService,
    ptys,
    apply(step: Step) {
      if (step === "replace") revision++;
      if (step === "disconnect") connected = false;
      if (step === "connect") connected = true;
      publish();
    },
    /** Start an open and hold its spawn until the returned release runs. */
    async starting(output?: typeof rawOutput) {
      const held = Promise.withResolvers<void>();
      gate = held.promise;
      const count = ptys.length;
      const result = runtime.ptyService.open("viewer_one", open, output);
      const settled = result.then(() => true, () => false);
      await vi.waitFor(() => expect(ptys.length).toBe(count + 1), { interval: 1 });
      return { result, settled, release: held.resolve };
    },
  };
}

it("ends a starting shell only when its viewer disconnects", async () => {
  const step = fc.constantFrom<Step>("replace", "repeat", "disconnect", "connect");
  await fc.assert(fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 6 }), async steps => {
    const owner = ownerFixture();
    const pending = await owner.starting(rawOutput);
    for (const next of steps) owner.apply(next);
    pending.release();
    const survives = !steps.includes("disconnect");
    expect(await pending.settled).toBe(survives);
    expect(owner.ptys[0]!.killed).toBe(!survives);
    expect(owner.service.sessionCountForPeer("viewer_one")).toBe(Number(survives));
    for (const dispose of cleanup.splice(0)) await dispose();
  }), { numRuns: 40 });
});

it("opens a terminal when a late route notice lands while its shell starts", async () => {
  const owner = ownerFixture();
  const pending = await owner.starting(rawOutput);
  owner.apply("replace");
  pending.release();
  await expect(pending.result).resolves.toMatchObject({ status: "running" });
});

it("still ends a starting shell whose reply has no stream of its own", async () => {
  // An envelope reply rides the replaced route. The viewer has already
  // rejected the request, so it can never learn this session's id.
  const owner = ownerFixture();
  const pending = await owner.starting();
  owner.apply("replace");
  pending.release();
  await expect(pending.result).rejects.toThrow("disconnected while the terminal was starting");
  expect(owner.ptys[0]!.killed).toBe(true);
});
