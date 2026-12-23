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
  /** The held authorization has expired: Cloudflare refuses the first read with it. */
  expired: boolean;
  /** The validator token is due: Cloudflare extends it, does not, does not though the token still works, someone already refreshed it there, or another check fails. */
  renewal: "none" | "extends" | "fails" | "early" | "already" | "blocked";
};
const renewals: World["renewal"][] = ["none", "extends", "fails", "early", "already", "blocked"];

function* worlds(): Generator<World> {
  for (const published of [true, false])
    for (const missing of missingSets)
      for (const connected of [true, false])
        for (const browser of [true, false])
          for (const reauthorize of [true, false])
            for (const audit of audits)
              for (const linked of [true, false])
                for (const abort of abortAt)
                  for (const expired of [false, true])
                    for (const renewal of renewals)
                      yield { published, missing, connected, browser, reauthorize, audit, linked, abort, expired, renewal };
}

async function simulate(world: World) {
  const calls: string[] = [];
  const steps: ConnectRepairStep[] = [];
  const controller = new AbortController();
  let missing = [...world.missing];
  let read: AccessTeamDomainReadFailure | undefined;
  let connected = world.connected;
  let rejected = world.connected && world.expired;
  let renewBy = world.renewal === "none" ? undefined : world.renewal === "early" ? "2999-01-01T00:00:00.000Z" : "2020-01-01T00:00:00.000Z";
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
        rejected = false;
      },
      verification: async () => world.published ? { missing: [...missing], ...(read && { teamDomainRead: read }), ...(renewBy && { renewBy }) } : undefined,
      audit: async () => {
        calls.push("audit");
        if (!connected) throw new Error("audit without an account");
        // Like the setup service: a refused authorization is dropped, so the account reads as signed out.
        if (rejected) {
          connected = false;
          rejected = false;
          throw new Error("Cloudflare authorization expired or was refused. Connect your account again.");
        }
        if (world.abort === "read") controller.abort();
        if (world.renewal === "already") renewBy = undefined;
        if (world.audit === "saves") missing = [];
        else {
          missing = missing.includes("team-domain") ? missing : [...missing, "team-domain"];
          read = world.audit === "silent" ? undefined : world.audit;
        }
      },
      validate: async () => {
        calls.push("validate");
        return world.renewal === "fails" || world.renewal === "early" ? "renewal" : world.renewal === "blocked" ? "checks" : undefined;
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
    // An audit runs for a lapsing token too, since only a proven policy is worth renewing.
    const needsValues = world.published && (world.missing.length > 0 || world.renewal !== "none");
    const needsSignIn = needsValues && (world.reauthorize || !world.connected);
    // A held authorization Cloudflare no longer accepts is found only by the read.
    const expiredRead = needsValues && !needsSignIn && world.expired;
    const signsIn = (needsSignIn || expiredRead) && world.browser;
    const reads = needsValues && (!needsSignIn || world.browser) && !(needsSignIn && signsIn && world.abort === "sign-in");
    const rereads = expiredRead && world.browser && world.abort !== "sign-in";
    const authorized = !expiredRead || rereads;
    const read = !needsValues || (reads && authorized && world.audit === "saves");
    const aborted = (signsIn && world.abort === "sign-in") || (reads && authorized && world.abort === "read");

    const validates = read && !aborted && world.published && world.renewal !== "none";
    // A token that still works never holds back values the repair restored.
    const saved = read && !(validates && (world.renewal === "fails" || world.renewal === "blocked"
      || (world.renewal === "early" && !world.missing.length)));
    // Oracle: the full check runs once, only for a token that was due and only after the audit.
    expect(calls.filter(call => call === "validate").length, label).toBe(validates ? 1 : 0);
    // Oracle: the browser opens only when values are missing and no usable authorization is held.
    expect(calls.includes("authorize"), label).toBe(signsIn);
    expect(calls.filter(call => call === "audit").length, label).toBe(reads ? rereads ? 2 : 1 : 0);
    // Connect is never asked to start while phones still lack a value, nor after a cancel.
    const connects = calls.filter(call => call.startsWith("connect-"));
    expect(connects, label).toEqual(saved && !aborted ? [world.linked ? "connect-retry" : "connect-gateway"] : []);
    if (aborted) expect(outcome, label).toBe("aborted");
    else if ((needsSignIn || expiredRead) && !world.browser) expect(outcome, label).toBe("account-token");
    else if (read && !saved) expect(outcome, label).toBe(world.renewal === "blocked" ? "checks" : "renewal");
    else if (!saved) expect(outcome, label).toBe(world.audit === "silent" ? "missing" : world.audit);
    else expect(outcome, label).toBeUndefined();
    // Steps are reported in order, and only for work that ran; an expired
    // authorization signs in again between two reads.
    const order: ConnectRepairStep[] = ["sign-in", "read", "check"];
    const expected = order.filter(step => step === "sign-in" ? signsIn && !expiredRead : step === "read" ? reads : connects.length > 0);
    if (expiredRead && signsIn) expected.splice(1, 0, "sign-in", ...rereads ? ["read" as const] : []);
    expect(steps, label).toEqual(expected);
  }
});

it("re-reads with the existing authorization instead of opening the browser", async () => {
  const { calls, outcome } = await simulate({
    published: true, missing: ["team-domain"], connected: true, browser: true,
    reauthorize: false, audit: "saves", linked: true, abort: "never", expired: false, renewal: "none",
  });
  expect(calls).toEqual(["audit", "connect-retry"]);
  expect(outcome).toBeUndefined();
});

it("leaves a gateway that is not a published sign-in gateway to Connect, which names its own repair", async () => {
  const { calls } = await simulate({
    published: false, missing: ["audience"], connected: false, browser: false,
    reauthorize: false, audit: "refused", linked: false, abort: "never", expired: false, renewal: "none",
  });
  expect(calls).toEqual(["connect-gateway"]);
});

// Caught in review: an account authorization held past its lifetime made the
// read fail, and the one click ended in a connection error instead of a sign-in.
it("signs in again when Cloudflare refuses the held authorization, then reads and checks Connect", async () => {
  const { calls, steps, outcome } = await simulate({
    published: true, missing: ["team-domain"], connected: true, browser: true,
    reauthorize: false, audit: "saves", linked: false, abort: "never", expired: true, renewal: "none",
  });
  expect(calls).toEqual(["audit", "authorize", "audit", "connect-gateway"]);
  expect(steps).toEqual(["read", "sign-in", "read", "check"]);
  expect(outcome).toBeUndefined();
});
