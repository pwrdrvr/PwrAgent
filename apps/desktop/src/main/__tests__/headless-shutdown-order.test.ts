import { beforeEach, expect, it, vi } from "vitest";

const owner = vi.hoisted(() => ({
  events: [] as string[],
  start: undefined as undefined | PromiseWithResolvers<unknown>,
}));

vi.mock("../owner-services", () => ({
  startOwnerServices: () => owner.start!.promise,
  prepareOwnerShutdown: () => { owner.events.push("prepare"); },
  disposeOwnerServices: async () => { owner.events.push("dispose services"); },
  disposeOwnerServicesSync: () => { owner.events.push("release leases"); },
}));
vi.mock("../storage/desktop-state-lifecycle", () => ({
  isAppStateInitialized: () => !owner.events.includes("close state"),
  disposeAppState: () => { owner.events.push("close state"); },
}));
vi.mock("../profile", () => ({
  getProcessRuntimeIdentity: () => ({ instanceId: "instance" }),
  resolveActiveProfileDir: () => "/profile",
  resolveActiveProfileName: () => "t",
  resolveProfileBootDecision: () => ({ kind: "open" }),
}));
vi.mock("../bundled-git", () => ({ configureBundledGit: () => undefined }));
vi.mock("../settings/provider-discovery-permit", () => ({ issueProviderDiscoveryPermit: () => ({}) }));
vi.mock("../headless/owner-host-services", () => ({
  createHeadlessOwnerHostServices: () => ({}),
  initializeOutpostPolicyDefaults: () => undefined,
  readOutpostRuntimePolicy: () => ({}),
}));
vi.mock("../headless/outpost", () => ({ prepareOutpostProfile: vi.fn(), handleOutpostCommand: vi.fn() }));
vi.mock("../log", () => ({
  initializeMainLogger: () => undefined,
  getMainLogger: () => ({ info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }),
}));

beforeEach(() => {
  vi.resetModules();
  owner.events.length = 0;
  owner.start = Promise.withResolvers();
});

/**
 * Rule: the profile state outlives everything that uses it. A start still in
 * flight registers more owners until it sees the shutdown, so a stop closes
 * the state, and lets its caller release the owner lock, only after that
 * start has ended and its late owners were told to shut down.
 */
it.each(["rejects", "resolves"] as const)("keeps the profile state open until an interrupted start %s", async (ending) => {
  const { startHeadlessHost, shutdownHeadlessHost } = await import("../headless");
  const prewarm = vi.fn();
  const started = startHeadlessHost({ version: "1.0.0", isPackaged: false, resourcesPath: "/" } as never, { manageSignals: false });
  const startResult = expect(started).rejects.toThrow(/cancelled by shutdown/);
  const stopped = shutdownHeadlessHost("test").then(() => { owner.events.push("stopped"); });
  await new Promise((resolve) => setImmediate(resolve));
  expect(owner.events).toEqual(["prepare", "dispose services"]);

  owner.events.push("start ended");
  if (ending === "rejects") owner.start!.reject(new Error("Owner startup was cancelled by shutdown."));
  else owner.start!.resolve({ settings: { readFederationKeyAccessErrors: async () => [] }, prewarm });
  await Promise.all([startResult, stopped]);

  const closed = owner.events.indexOf("close state");
  expect(owner.events.filter((event) => event === "close state")).toHaveLength(1);
  expect(owner.events.slice(owner.events.indexOf("start ended"), closed)).toContain("prepare");
  expect(closed).toBeLessThan(owner.events.indexOf("stopped"));
  expect(prewarm).not.toHaveBeenCalled();
});
