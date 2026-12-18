import fc from "fast-check";
import { expect, it } from "vitest";
import type { CodexEnvironmentSetupProgressEvent } from "@pwragent/shared/contracts/agent";
import type { FederationProtocolEnvelope } from "@pwragent/shared/contracts/federation";
import { FEDERATION_BACKEND_METHODS } from "../federation-backend-methods";
import { FederationRpcEndpoint } from "../federation-rpc";

const progress = (key: string): CodexEnvironmentSetupProgressEvent => ({
  directoryKey: key, environmentId: "node", environmentName: "Node",
  command: "pnpm install", phase: "stdout", at: 1,
});

type Step = { kind: "start" | "finish" | "abort" | "check"; key: "a" | "b" };
const step = fc.record({ kind: fc.constantFrom("start", "finish", "abort", "check"),
  key: fc.constantFrom("a", "b") }) as fc.Arbitrary<Step>;

async function replay(steps: readonly Step[]): Promise<void> {
  const sent: FederationProtocolEnvelope[] = [];
  const rpc = new FederationRpcEndpoint({ localInstanceId: "viewer", remoteInstanceId: "outpost",
    sendEnvelope: (envelope) => sent.push(envelope) });
  const live: { key: string; id: string; controller: AbortController; active: boolean }[] = [];
  try {
    for (const step of steps) {
      if (step.kind === "start") {
        const controller = new AbortController();
        const pending = rpc.request({ method: FEDERATION_BACKEND_METHODS.materializeDirectoryLaunchpad,
          params: { directoryKey: step.key }, signal: controller.signal, timeoutMs: null });
        void pending.catch(() => undefined);
        live.push({ key: step.key, id: sent.at(-1)!.id, controller, active: true });
      } else if (step.kind === "finish" || step.kind === "abort") {
        const entry = live.find((item) => item.key === step.key && item.active);
        if (entry) {
          entry.active = false;
          if (step.kind === "abort") entry.controller.abort();
          else rpc.receiveEnvelope({ id: "reply", kind: "response", requestId: entry.id,
            result: {}, protocolVersion: 1, sourceInstanceId: "outpost", targetInstanceId: "viewer", createdAt: 2 });
        }
      }
      for (const key of ["a", "b"]) {
        expect(rpc.hasDispatchedSetupProgressDemand(progress(key)))
          .toBe(live.some((item) => item.active && item.key === key));
      }
    }
  } finally {
    rpc.rejectAll(new Error("fixture closed"));
  }
}

it("tracks duplicate demands through responses, aborts, and redelivery checks", () =>
  replay([{ kind: "start", key: "a" }, { kind: "start", key: "a" },
    { kind: "finish", key: "a" }, { kind: "check", key: "a" },
    { kind: "abort", key: "a" }, { kind: "check", key: "a" }]));

it("matches the active-request oracle across generated RPC lifecycles", async () => {
  await fc.assert(fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 30, size: "max" }), replay),
    { numRuns: Number(process.env.MBT_RUNS ?? 20) });
});

it("checks progress identity once per frame as unrelated RPCs grow", () => {
  const readsBySize: number[] = [];
  for (const count of [16, 32, 64]) {
    const rpc = new FederationRpcEndpoint({ localInstanceId: "viewer", remoteInstanceId: "outpost",
      sendEnvelope: () => undefined });
    for (let index = 0; index < count; index++) {
      void rpc.request({ method: FEDERATION_BACKEND_METHODS.materializeDirectoryLaunchpad,
        params: { directoryKey: `directory:${index}` }, timeoutMs: null }).catch(() => undefined);
    }
    let reads = 0;
    const event = progress("missing");
    Object.defineProperty(event, "directoryKey", { get: () => { reads++; return "missing"; } });
    expect(rpc.hasDispatchedSetupProgressDemand(event)).toBe(false);
    readsBySize.push(reads);
    rpc.rejectAll(new Error("fixture closed"));
  }
  expect(readsBySize).toEqual([4, 4, 4]);
});
