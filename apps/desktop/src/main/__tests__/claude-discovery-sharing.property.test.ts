import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { ClaudeBackend } from "../claude/claude-backend";
import { inspectClaudeInstallation } from "../claude/claude-executable";

// The version and auth commands are shared by every overlapping caller.
// Only catalog callers wait for the slower model probe.
async function replay(catalogRequests: number, installationRequests: number) {
  const version = Promise.withResolvers<string>();
  const catalog = Promise.withResolvers<[]>();
  const catalogStarted = Promise.withResolvers<void>();
  const readVersion = vi.fn(() => version.promise);
  const readAuthStatus = vi.fn(async () => '{"loggedIn":true,"authMethod":"api_key"}');
  const discoverModels = vi.fn(() => {
    catalogStarted.resolve();
    return catalog.promise;
  });
  const backend = new ClaudeBackend({
    resolveEnv: async () => ({ PATH: "/fixture" }),
    emit: async () => {},
    request: async () => ({}),
    cancelRequest: async () => {},
    inspectInstallation: (options) => inspectClaudeInstallation({
      ...options, resolveExecutable: async () => undefined, resolveBundledExecutable: async () => "/fixture/bundled/claude",
      readVersion, readAuthStatus, readGatewayUrl: async () => undefined,
    }),
    discoverModels,
  });
  let replied = 0;
  const requests = [
    backend.discover({ models: false }),
    ...Array.from({ length: catalogRequests }, () => backend.discover()),
    ...Array.from({ length: installationRequests }, () => backend.discover({ models: false })),
  ];
  try {
    version.resolve("2.1.330 (Claude Code)");
    await catalogStarted.promise;
    const lateInstallationRead = backend.discover({ models: false }).then(() => { replied += 1; });
    await new Promise<void>((resolve) => setImmediate(resolve));
    const beforeCatalog = replied;
    catalog.resolve([]);
    await Promise.all([...requests, lateInstallationRead]);
    const observed = {
      versions: readVersion.mock.calls.length,
      auth: readAuthStatus.mock.calls.length,
      catalogs: discoverModels.mock.calls.length,
      repliedBeforeCatalog: beforeCatalog,
    };
    expect(observed).toEqual({ versions: 1, auth: 1, catalogs: 1, repliedBeforeCatalog: 1 });
  } finally {
    catalog.resolve([]);
    await Promise.allSettled(requests);
    await backend.close();
  }
}

it("upgrades an installation check to one model probe without rechecking the executable", () => replay(1, 0));

it("shares Claude discovery work across overlapping requests", async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 32 }), fc.nat({ max: 32 }), replay), {
    numRuns: Number(process.env.MBT_RUNS ?? 5),
  });
});
