import { expect, it } from "vitest";
import type {
  AccessTeamDomainReadFailure, ConnectRepairStep, ConnectVerificationField,
} from "@pwragent/shared/contracts/federation-cloudflare";
import { repairConnect } from "../federation/connect-repair";

const missingSets: ConnectVerificationField[][] = [[], ["audience"], ["team-domain"], ["audience", "team-domain"]];
/** What the audit does: saves every value, or leaves the team domain unread for a reason. */
const audits: ("saves" | AccessTeamDomainReadFailure | "silent")[] = ["saves", "refused", "no-organization", "unavailable", "silent"];
const abortAt: (ConnectRepairStep | "never")[] = ["never", "sign-in", "read"];

type World = {
  published: boolean; missing: ConnectVerificationField[]; connected: boolean; browser: boolean;
  reauthorize: boolean; audit: (typeof audits)[number]; linked: boolean; abort: (typeof abortAt)[number];
};

function* worlds(): Generator<World> {
  for (const published of [true, false])
    for (const missing of missingSets)
      for (const connected of [true, false])
        for (const browser of [true, false])
          for (const reauthorize of [true, false])
            for (const audit of audits)
              for (const linked of [true, false])
                for (const abort of abortAt) yield { published, missing, connected, browser, reauthorize, audit, linked, abort };
}

async function simulate(world: World) {
  const calls: string[] = [];
  const steps: ConnectRepairStep[] = [];
  const controller = new AbortController();
  let missing = [...world.missing];
  let read: AccessTeamDomainReadFailure | undefined;
  let connected = world.connected;
  let outcome: Awaited<ReturnType<typeof repairConnect>> | "aborted";
  try {
    outcome = await repairConnect({
      browserAuthorization: world.browser,
      accountConnected: async () => connected,
      authorize: async (signal) => {
        calls.push("authorize");
        if (world.abort === "sign-in") controller.abort();
        signal.throwIfAborted();
        connected = true;
      },
      verification: async () => world.published ? { missing: [...missing], ...(read && { teamDomainRead: read }) } : undefined,
      audit: async () => {
        calls.push("audit");
        if (!connected) throw new Error("audit without an account");
        if (world.abort === "read") controller.abort();
        if (world.audit === "saves") missing = [];
        else {
          missing = missing.includes("team-domain") ? missing : [...missing, "team-domain"];
          read = world.audit === "silent" ? undefined : world.audit;
        }
      },
      linked: () => world.linked,
      connect: async (action) => { calls.push(action); },
      step: (step) => { steps.push(step); },
    }, { reauthorize: world.reauthorize, signal: controller.signal });
  } catch (error) {
    if (!controller.signal.aborted) throw error;
    outcome = "aborted";
  }
  return { calls, steps, outcome };
}

it("reaches Connect only with every Access value saved, signs in only when it must, and names why it stopped", async () => {
  for (const world of worlds()) {
    const { calls, steps, outcome } = await simulate(world);
    const label = JSON.stringify(world);
    const needsValues = world.published && world.missing.length > 0;
    const needsSignIn = needsValues && (world.reauthorize || !world.connected);
    const signsIn = needsSignIn && world.browser;
    const reads = needsValues && (!needsSignIn || world.browser) && !(signsIn && world.abort === "sign-in");
    const saved = !needsValues || (reads && world.audit === "saves");
    const aborted = (signsIn && world.abort === "sign-in") || (reads && world.abort === "read");

    // Oracle: the browser opens only when values are missing and no usable authorization is held.
    expect(calls.includes("authorize"), label).toBe(signsIn);
    expect(calls.includes("audit"), label).toBe(reads);
    // Connect is never asked to start while phones still lack a value, nor after a cancel.
    const connects = calls.filter(call => call.startsWith("connect-"));
    expect(connects, label).toEqual(saved && !aborted ? [world.linked ? "connect-retry" : "connect-gateway"] : []);
    if (aborted) expect(outcome, label).toBe("aborted");
    else if (needsSignIn && !world.browser) expect(outcome, label).toBe("account-token");
    else if (!saved) expect(outcome, label).toBe(world.audit === "silent" ? "missing" : world.audit);
    else expect(outcome, label).toBeUndefined();
    // Steps are reported in order, each once, and only for work that ran.
    const order: ConnectRepairStep[] = ["sign-in", "read", "check"];
    expect(steps, label).toEqual(order.filter(step => step === "sign-in" ? signsIn : step === "read" ? reads : connects.length > 0));
  }
});

it("re-reads with the existing authorization instead of opening the browser", async () => {
  const { calls, outcome } = await simulate({
    published: true, missing: ["team-domain"], connected: true, browser: true,
    reauthorize: false, audit: "saves", linked: true, abort: "never",
  });
  expect(calls).toEqual(["audit", "connect-retry"]);
  expect(outcome).toBeUndefined();
});

it("leaves a gateway that is not a published sign-in gateway to Connect, which names its own repair", async () => {
  const { calls } = await simulate({
    published: false, missing: ["audience"], connected: false, browser: false,
    reauthorize: false, audit: "refused", linked: false, abort: "never",
  });
  expect(calls).toEqual(["connect-gateway"]);
});
