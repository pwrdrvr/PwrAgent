import { describe, expect, it, vi } from "vitest";
import type { ForgeHostDiscoverySnapshot } from "@pwragent/shared/forge-hosts";
import {
  cleanGhAuthEnv,
  discoverGhHosts,
  ForgeHostRegistry,
  parseGhAllHostsStatus,
  parseGlabAllHostsStatus,
} from "../pr-status/forge-host-registry";

it("keeps a newer forge recheck in the cache when the older startup probe finishes last", async () => {
  const older = Promise.withResolvers<ForgeHostDiscoverySnapshot>();
  const newer = Promise.withResolvers<ForgeHostDiscoverySnapshot>();
  const discover = vi.fn().mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);
  const onHostsChanged = vi.fn();
  const registry = new ForgeHostRegistry({ discover, onHostsChanged });
  const startup = registry.discover("gitlab");
  const recheck = registry.discover("gitlab", { force: true });
  const current: ForgeHostDiscoverySnapshot = {
    state: "ready", hosts: [{ kind: "gitlab", host: "current.example.com", accounts: ["fixture"] }],
  };
  newer.resolve(current);
  await recheck;
  older.resolve({ state: "ready", hosts: [{ kind: "gitlab", host: "old.example.com", accounts: ["fixture"] }] });
  await startup;
  expect({ cached: await registry.discover("gitlab"), launches: discover.mock.calls.length, changes: onHostsChanged.mock.calls.length })
    .toEqual({ cached: current, launches: 2, changes: 1 });
});

it("joins superseded discovery probes and discards their results on shutdown", async () => {
  const probes = Array.from({ length: 2 }, () => Promise.withResolvers<ForgeHostDiscoverySnapshot>());
  const signals: AbortSignal[] = [];
  const registry = new ForgeHostRegistry({
    discover: (_kind, signal) => {
      const probe = probes[signals.length];
      signals.push(signal);
      return probe.promise;
    },
  });
  const older = registry.discover("gitlab");
  const newer = registry.discover("gitlab", { force: true });
  const joined = registry.discover("gitlab");
  const closing = registry.close();
  let closed = false;
  void closing.then(() => { closed = true; });
  const result: ForgeHostDiscoverySnapshot = {
    state: "ready",
    hosts: [{ kind: "gitlab", host: "forge.example.com", accounts: ["fixture"] }],
  };
  const unavailable = { state: "unavailable", hosts: [] };
  try {
    expect(signals.map(signal => signal.aborted)).toEqual([true, true]);
    expect(registry.close()).toBe(closing);
    expect(await registry.discover("gitlab", { force: true })).toEqual(unavailable);
    probes[1].resolve(result);
    expect(await newer).toEqual(unavailable);
    expect(await joined).toEqual(unavailable);
    expect(closed).toBe(false);
  } finally {
    for (const probe of probes) probe.resolve(result);
    await closing;
  }
  expect(await older).toEqual(unavailable);
  expect(registry.getDiscoveredHosts()).toEqual([]);
});

describe("forge-host-registry discovery parsers and host classification", () => {
  it("parses github.com, *.ghe.com, and self-hosted GHE hosts from gh auth status --json hosts", () => {
    const stdout = JSON.stringify({
      hosts: {
        "github.com": [
          { login: "huntharo", active: true, state: "success", scopes: "gist, read:org, repo" },
          { login: "work-bot", active: false, state: "success", scopes: "repo" },
        ],
        "github.shuttercorp.net": [
          { login: "hhunt", active: true, state: "success", scopes: "gist, read:org, repo" },
        ],
        "acme.ghe.com": [
          { login: "harold", active: true, state: "success", scopes: "repo" },
        ],
      },
    });

    expect(parseGhAllHostsStatus(stdout)).toEqual([
      {
        kind: "github",
        host: "github.com",
        accounts: ["huntharo", "work-bot"],
        activeLogin: "huntharo",
        scopes: ["gist", "read:org", "repo"],
      },
      {
        kind: "github",
        host: "github.shuttercorp.net",
        accounts: ["hhunt"],
        activeLogin: "hhunt",
        scopes: ["gist", "read:org", "repo"],
      },
      {
        kind: "github",
        host: "acme.ghe.com",
        accounts: ["harold"],
        activeLogin: "harold",
        scopes: ["repo"],
      },
    ]);
  });

  it("parses multiple GitLab hosts from glab auth status --all stderr output including ANSI codes and failed hosts", () => {
    const stderr = [
      "\u001b[1mgitlab.com\u001b[0m",
      "  ✓ Logged in to gitlab.com as huntharo (/Users/huntharo/.config/glab-cli/config.yml)",
      "  ✓ Git operations for gitlab.com configured to use ssh protocol.",
      "code.corp.internal",
      "  ✓ Logged in to code.corp.internal as hhunt (keyring)",
      "broken.corp.internal",
      "  x gitlab.com: api call failed: 401 Unauthorized",
    ].join("\n");

    expect(parseGlabAllHostsStatus(stderr)).toEqual([
      {
        kind: "gitlab",
        host: "gitlab.com",
        accounts: ["huntharo"],
        activeLogin: "huntharo",
      },
      {
        kind: "gitlab",
        host: "code.corp.internal",
        accounts: ["hhunt"],
        activeLogin: "hhunt",
      },
    ]);
  });

  it("classifies discovered hosts and enforces selection mode for transcript and poll enablement", () => {
    let ghSelection: { mode: "all" | "selected"; allowedHosts: string[] } = {
      mode: "all",
      allowedHosts: [],
    };
    const registry = new ForgeHostRegistry({
      readSelection: (kind) => (kind === "github" ? ghSelection : { mode: "all", allowedHosts: [] }),
      readExtraKnownHosts: () => [],
    });

    registry.setDiscoveredHosts("github", [
      { kind: "github", host: "github.com", accounts: ["huntharo"], activeLogin: "huntharo" },
      { kind: "github", host: "github.shuttercorp.net", accounts: ["hhunt"], activeLogin: "hhunt" },
    ]);
    registry.setDiscoveredHosts("gitlab", [
      { kind: "gitlab", host: "code.corp.internal", accounts: ["hhunt"], activeLogin: "hhunt" },
    ]);

    expect(registry.resolveHostKind("github.shuttercorp.net")).toBe("github");
    expect(registry.resolveHostKind("code.corp.internal")).toBe("gitlab");
    expect(registry.resolveHostKind("unknown.example.com")).toBeUndefined();

    // Default "all" mode enables discovered hosts for both polling and transcript fetches.
    expect(registry.isHostEnabled("github", "github.shuttercorp.net")).toBe(true);
    expect(registry.isTranscriptHostAllowed("github", "github.shuttercorp.net")).toBe(true);
    expect(registry.isTranscriptHostAllowed("github", "untrusted.example.com")).toBe(false);

    // After unselecting github.shuttercorp.net, it is disabled, and a newly discovered host stays off.
    ghSelection = { mode: "selected", allowedHosts: ["github.com"] };
    registry.setDiscoveredHosts("github", [
      { kind: "github", host: "github.com", accounts: ["huntharo"], activeLogin: "huntharo" },
      { kind: "github", host: "github.shuttercorp.net", accounts: ["hhunt"], activeLogin: "hhunt" },
      { kind: "github", host: "acme.ghe.com", accounts: ["harold"], activeLogin: "harold" },
    ]);
    expect(registry.isHostEnabled("github", "github.com")).toBe(true);
    expect(registry.isHostEnabled("github", "github.shuttercorp.net")).toBe(false);
    expect(registry.isHostEnabled("github", "acme.ghe.com")).toBe(false);
    expect(registry.isTranscriptHostAllowed("github", "acme.ghe.com")).toBe(false);
  });

  it("retains healthy gh hosts when gh auth status exits non-zero and drops failed-only hosts", async () => {
    const partialStdout = JSON.stringify({
      hosts: {
        "github.com": [
          { login: "huntharo", active: true, state: "success", scopes: "repo" },
        ],
        "vpn-only.corp.net": [
          { login: "hhunt", active: true, state: "error" },
        ],
      },
    });
    expect(parseGhAllHostsStatus(partialStdout)).toEqual([
      {
        kind: "github",
        host: "github.com",
        accounts: ["huntharo"],
        activeLogin: "huntharo",
        scopes: ["repo"],
      },
    ]);

    const snapshot = await discoverGhHosts({
      discover: async () => ({
        selectedCommand: "/opt/homebrew/bin/gh",
        candidates: [{
          source: "path",
          command: "/opt/homebrew/bin/gh",
          executable: true,
          selected: true,
          version: "2.89.0",
        }],
      }),
      env: {},
      runCli: async () => {
        throw Object.assign(new Error("Command failed"), { stdout: partialStdout, stderr: "", killed: false });
      },
    });
    expect(snapshot).toEqual({
      state: "ready",
      hosts: [
        {
          kind: "github",
          host: "github.com",
          accounts: ["huntharo"],
          activeLogin: "huntharo",
          scopes: ["repo"],
        },
      ],
    });
  });

  it("discovers github.com from GH_TOKEN when no keyring login exists and strips token vars in cleanGhAuthEnv", async () => {
    const cleaned = cleanGhAuthEnv({
      PATH: "/usr/bin",
      GH_HOST: "ghe-a.corp.net",
      GH_TOKEN: "ghp_secret",
      GITHUB_TOKEN: "ghp_secret2",
      GH_ENTERPRISE_TOKEN: "ghp_ent",
      GITHUB_ENTERPRISE_TOKEN: "ghp_ent2",
    });
    expect(cleaned.GH_HOST).toBeUndefined();
    expect(cleaned.GH_TOKEN).toBeUndefined();
    expect(cleaned.GITHUB_TOKEN).toBeUndefined();
    expect(cleaned.GH_ENTERPRISE_TOKEN).toBe("");
    expect(cleaned.GITHUB_ENTERPRISE_TOKEN).toBe("");

    const snapshot = await discoverGhHosts({
      discover: async () => ({
        selectedCommand: "/opt/homebrew/bin/gh",
        candidates: [{
          source: "path",
          command: "/opt/homebrew/bin/gh",
          executable: true,
          selected: true,
          version: "2.89.0",
        }],
      }),
      env: { GH_TOKEN: "ghp_test_token" },
      runCli: async (_cmd, args, env) => {
        if (args.includes("--hostname")) {
          expect(args).toContain("github.com");
          expect(env.GH_TOKEN).toBe("ghp_test_token");
          return {
            stdout: JSON.stringify({
              hosts: {
                "github.com": [
                  { login: "ci-bot", active: true, state: "success", scopes: "repo" },
                ],
              },
            }),
            stderr: "",
          };
        }
        // Broad probe runs with clean env, returning empty keyring hosts.
        expect(env.GH_TOKEN).toBeUndefined();
        return { stdout: JSON.stringify({ hosts: {} }), stderr: "" };
      },
    });
    expect(snapshot).toEqual({
      state: "ready",
      hosts: [
        {
          kind: "github",
          host: "github.com",
          accounts: ["ci-bot"],
          activeLogin: "ci-bot",
          scopes: ["repo"],
          environmentToken: "GH_TOKEN",
        },
      ],
    });
  });
});
