import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { cyberProgramStanding } from "@pwragent/shared/codex-daybreak";
import type { BackendModelOption } from "@pwragent/shared/contracts/backend";
import { createDesktopBackendRegistry } from "../app-server/backend-registry-wiring";
import { resolveModelSettingsFromOptions } from "../app-server/thread-model-options";
import { createCodexAppServerGenerationPool } from "../codex-app-server/app-server-generation-pool";
import type { CodexAppServerClient } from "../codex-app-server/desktop-client";
import { issueProviderDiscoveryPermit } from "../settings/provider-discovery-permit";
import { createOverlayStoreMock } from "./helpers/backend-registry-fixture";
import { dstRunCount } from "./helpers/dst-kit";

const MINUTE = 60_000;
const saved = { model: "gpt-6-astra", cyberAccessProgram: "daybreakBlue" as const };

type Account = "eligible" | "ineligible";
type Command =
  | { kind: "network"; up: boolean }
  | { kind: "login"; account: Account }
  // Codex announces a refreshed token exactly as it does a new login.
  | { kind: "tokenRefresh" }
  | { kind: "wait"; minutes: number }
  | { kind: "settingsRefresh" }
  // Discovery has the model list and still waits on the account when the
  // sign-in lands, so its own list belongs to the previous account.
  | { kind: "discoveryAcrossLogin"; account: Account }
  // The next reply is computed now and delivered at `deliver`.
  | { kind: "hold" }
  | { kind: "deliver" };
type Scenario = { online: boolean; account: Account; commands: Command[] };

const command: fc.Arbitrary<Command> = fc.oneof(
  fc.record({ kind: fc.constant("network" as const), up: fc.boolean() }),
  fc.record({ kind: fc.constant("login" as const), account: fc.constantFrom<Account>("eligible", "ineligible") }),
  fc.constant({ kind: "tokenRefresh" as const }),
  fc.record({ kind: fc.constant("wait" as const), minutes: fc.constantFrom(1, 3, 12, 61) }),
  fc.constant({ kind: "settingsRefresh" as const }),
  fc.record({ kind: fc.constant("discoveryAcrossLogin" as const), account: fc.constantFrom<Account>("eligible", "ineligible") }),
  fc.constant({ kind: "hold" as const }),
  fc.constant({ kind: "deliver" as const }),
);
const scenario: fc.Arbitrary<Scenario> = fc.record({
  online: fc.boolean(),
  account: fc.constantFrom<Account>("eligible", "ineligible"),
  commands: fc.array(command, { minLength: 1, maxLength: 14, size: "max" }),
});

/** Codex 0.180: its built-in list succeeds offline, adds gpt-5.5, and names no programs. */
function codexReply(online: boolean, account: Account): BackendModelOption[] {
  const row = { id: "gpt-6-astra", label: "GPT-6-Astra", current: true };
  if (!online) return [row, { id: "gpt-5.5", label: "GPT-5.5" }];
  return [{
    ...row,
    availableAccessPrograms: account === "eligible"
      ? { cyber: ["standard", "daybreakBlue"], daybreakAvailability: "available" }
      : { cyber: ["standard"], daybreakAvailability: "enrollmentRequired" },
  }];
}

const settle = async () => {
  for (let turn = 0; turn < 4; turn += 1) await new Promise<void>((resolve) => setImmediate(resolve));
};

/**
 * Only the signed-in account's own catalog may refuse a program a thread has
 * saved. No answer, an answer for a previous account and a late answer all
 * leave the choice in place, and a real answer is never lost to no answer.
 */
async function replay({ online: startOnline, account: startAccount, commands }: Scenario) {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "performance"] });
  let online = startOnline;
  let account = startAccount;
  let holding = false;
  let release: Array<() => void> = [];
  let accountGate: PromiseWithResolvers<void> | undefined;
  let notify: ((notification: unknown) => unknown) | undefined;
  let reads = 0;
  let minutes = 0;
  let announcements = 0;
  const reply = async () => {
    reads += 1;
    const models = codexReply(online, account);
    if (holding) await new Promise<void>((resolve) => { release.push(resolve); });
    return models;
  };
  const pool = createCodexAppServerGenerationPool(() => ({
    getInitializeResult: async () => ({ userAgent: "codex_cli_rs/0.180.0 (fixture)", methods: ["model/list"] }),
    listModels: reply,
    listModelsIfRunning: reply,
    hasAppServerProcess: () => true,
    readAccount: async () => {
      if (accountGate) await accountGate.promise;
      return { type: "chatgpt", planType: "pro" };
    },
    readRateLimits: async () => [],
    listThreads: async () => [],
    close: async () => undefined,
    onNotification: (listener: (notification: unknown) => unknown) => {
      notify = listener;
      return () => undefined;
    },
    onRequest: () => () => undefined,
    onAppServerUnexpectedExit: () => () => undefined,
  }) as unknown as CodexAppServerClient, {
    isThreadBusy: () => false,
    isThreadPinned: () => false,
    onLiveTick: async (): Promise<void> => registry.revalidateLiveCodexModelCatalog(),
  });
  const registry = createDesktopBackendRegistry({
    codexClient: pool,
    overlayStore: createOverlayStoreMock(),
    discoverLocalAcpAgents: async () => [],
    resolveCodexModelProviders: () => [],
    resolveCodexModelProviderKeys: async () => ({}),
    isBootstrapMode: () => false,
    isCodexBootstrapDeferred: () => false,
    resolveCodexDiscoveryPending: () => false,
    resolveCodexRuntimeCommand: async () => ({ command: "codex", version: "0.180.0" }),
  });
  const deliver = async () => {
    holding = false;
    for (const resolve of release.splice(0)) resolve();
    release = [];
    await settle();
  };
  const published = async () => cyberProgramStanding(
    saved.cyberAccessProgram,
    (await registry.listBackends({ includeUnavailable: true })).backends.find(({ kind }) => kind === "codex")
      ?.launchpadOptions?.models?.find(({ id }) => id === saved.model),
  );
  // Whether this account's own catalog has reached the owner since login.
  let confirmed = startOnline;
  const truth = () => account === "eligible" ? "offered" : "denied";
  const announce = async () => {
    announcements += 1;
    confirmed = false;
    await notify?.({ method: "account/updated", params: { authMode: "chatgpt", planType: "pro" } });
    await settle();
  };
  const check = async (label: string) => {
    const options = await registry.constructionPorts().getBackendLaunchpadOptions("codex", "thread-admission");
    let admitted = true;
    try {
      expect(resolveModelSettingsFromOptions("codex", options, saved).cyberAccessProgram).toBe("daybreakBlue");
    } catch (error) {
      if (!/Cyber access option/.test(String(error))) throw error;
      admitted = false;
    }
    const picker = await published();
    if (truth() === "offered") expect({ label, admitted, picker }).toMatchObject({ label, admitted: true });
    if (truth() === "offered") expect({ label, picker }).not.toEqual({ label, picker: "denied" });
    // Retention: an outage after a real answer changes nothing.
    if (confirmed) expect({ label, picker }).toEqual({ label, picker: truth() });
  };
  try {
    await registry.refreshProvidersAtStartup(issueProviderDiscoveryPermit("startup"));
    await check("start");
    for (const [step, next] of commands.entries()) {
      if (next.kind === "network") online = next.up;
      else if (next.kind === "login" || next.kind === "tokenRefresh") {
        if (next.kind === "login") account = next.account;
        await announce();
      } else if (next.kind === "discoveryAcrossLogin") {
        await deliver();
        accountGate = Promise.withResolvers<void>();
        const discovery = registry.listBackends({ refreshModels: "codex" }, issueProviderDiscoveryPermit("settings-user-action"));
        await settle();
        account = next.account;
        await announce();
        accountGate.resolve();
        accountGate = undefined;
        await discovery;
        await settle();
      } else if (next.kind === "wait") {
        for (let minute = 0; minute < next.minutes; minute += 1) {
          minutes += 1;
          await vi.advanceTimersByTimeAsync(MINUTE);
        }
        await settle();
      } else if (next.kind === "settingsRefresh") {
        // Settings waits for its reply, so a held one is delivered first.
        await deliver();
        await registry.listBackends({ refreshModels: "codex" }, issueProviderDiscoveryPermit("settings-user-action"));
        if (online) confirmed = true;
      } else if (next.kind === "hold") holding = true;
      else await deliver();
      if (!holding) await check(`${step}: ${next.kind}`);
      // Windows act on what is published even while the next read is pending.
      else if (truth() === "offered") {
        const label = `${step}: ${next.kind}, reply held`;
        expect({ label, picker: await published() }).not.toEqual({ label, picker: "denied" });
      }
    }
    // Recovery: the network is back, and nobody opens Settings.
    await deliver();
    online = true;
    for (let minute = 0; minute < 61; minute += 1) {
      minutes += 1;
      await vi.advanceTimersByTimeAsync(MINUTE);
      await settle();
      if (minute === 10) expect({ label: "recovered", picker: await published() }).toEqual({ label: "recovered", picker: truth() });
    }
    confirmed = true;
    await check("recovered");
    // Cost: at most one read a minute, plus one for each announcement.
    expect(reads).toBeLessThanOrEqual(1 + minutes + announcements + 2 * commands.length);
  } finally {
    await deliver();
    await registry.close();
    vi.useRealTimers();
  }
}

it("recovers Daybreak within a minute of a start with no network", () => replay({
  online: false, account: "eligible", commands: [{ kind: "network", up: true }, { kind: "wait", minutes: 1 }],
}));

it("does not hold the old account's refusal against a new login", () => replay({
  online: true, account: "ineligible", commands: [{ kind: "login", account: "eligible" }],
}));

// Shrunk from the property: the read floor deferred the new account's answer,
// and windows kept the old refusal until the next heartbeat.
it("drops the old account's refusal when a token refresh came just before the login", () => replay({
  online: true, account: "ineligible", commands: [{ kind: "tokenRefresh" }, { kind: "login", account: "eligible" }],
}));

it("drops the old account's refusal before the new account's catalog arrives", () => replay({
  online: true, account: "ineligible", commands: [{ kind: "hold" }, { kind: "login", account: "eligible" }],
}));

it("does not republish the old account's refusal from a discovery that spans the login", () => replay({
  online: true, account: "ineligible", commands: [{ kind: "discoveryAcrossLogin", account: "eligible" }],
}));

it("keeps the account's catalog when the hourly read finds no network", () => replay({
  online: true, account: "eligible", commands: [{ kind: "network", up: false }, { kind: "wait", minutes: 61 }],
}));

it("keeps the account's catalog when a Settings refresh finds no network", () => replay({
  online: true, account: "eligible", commands: [{ kind: "network", up: false }, { kind: "settingsRefresh" }],
}));

it("lets only the signed-in account's own catalog refuse a saved program", async () => {
  await fc.assert(fc.asyncProperty(scenario, replay), { numRuns: dstRunCount(5) });
});
