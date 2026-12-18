import type { ForgeHostDiscoverySnapshot } from "@pwragent/shared/forge-hosts";
import type { ForgeKind } from "@pwragent/shared/forge-product";
import { describe, expect, it, vi } from "vitest";
import {
  cleanGhAuthEnv,
  discoverGhHosts,
  ForgeHostRegistry,
  parseGhAllHostsStatus,
  parseGlabAllHostsStatus,
} from "../pr-status/forge-host-registry";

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

describe("forge host discovery refreshes", () => {
  function snapshot(kind: ForgeKind, host: string): ForgeHostDiscoverySnapshot {
    return { state: "ready", hosts: [{ kind, host, accounts: ["fixture"] }] };
  }

  function controlledDiscovery() {
    const scans: PromiseWithResolvers<ForgeHostDiscoverySnapshot>[] = [];
    const onHostsChanged = vi.fn();
    const registry = new ForgeHostRegistry({
      discover: () => {
        const scan = Promise.withResolvers<ForgeHostDiscoverySnapshot>();
        scans.push(scan);
        return scan.promise;
      },
      onHostsChanged,
    });
    return { registry, scans, onHostsChanged };
  }

  it("shares concurrent rechecks for the same forge", async () => {
    const { registry, scans } = controlledDiscovery();
    const first = registry.discover("gitlab", { force: true });
    const second = registry.discover("gitlab", { force: true });
    const value = snapshot("gitlab", "forge.example.test");
    scans.forEach((scan) => scan.resolve(value));
    expect(await Promise.all([first, second])).toEqual([value, value]);
    expect(scans).toHaveLength(1);
  });

  it("keeps the newer recheck when a background scan finishes last", async () => {
    const { registry, scans, onHostsChanged } = controlledDiscovery();
    const earlier = registry.discover("gitlab");
    const recheck = registry.discover("gitlab", { force: true });
    const fresh = snapshot("gitlab", "fresh.example.test");
    scans[1]!.resolve(fresh);
    expect(await recheck).toEqual(fresh);
    scans[0]!.resolve(snapshot("gitlab", "stale.example.test"));
    expect(await earlier).toEqual(fresh);
    expect(await registry.discover("gitlab")).toEqual(fresh);
    expect(registry.getDiscoveredHosts("gitlab")).toEqual(fresh.hosts);
    expect(onHostsChanged).toHaveBeenCalledOnce();
  });

  it("ignores a background result while its superseding recheck is in flight", async () => {
    const { registry, scans } = controlledDiscovery();
    const earlier = registry.discover("github");
    const recheck = registry.discover("github", { force: true });
    const stale = snapshot("github", "stale.example.test");
    const fresh = snapshot("github", "fresh.example.test");
    scans[0]!.resolve(stale);
    await earlier;
    expect(registry.getDiscoveredHosts("github")).toEqual([]);
    const reader = registry.discover("github");
    scans[1]!.resolve(fresh);
    expect(await Promise.all([reader, recheck])).toEqual([fresh, fresh]);
    expect(scans).toHaveLength(2);
  });

  it("keeps a cleared cache empty when a superseded scan finishes", async () => {
    const { registry, scans, onHostsChanged } = controlledDiscovery();
    const earlier = registry.discover("gitlab");
    registry.clear();
    scans[0]!.resolve(snapshot("gitlab", "stale.example.test"));
    await earlier;
    expect(registry.getDiscoveredHosts("gitlab")).toEqual([]);
    expect(onHostsChanged).not.toHaveBeenCalled();
  });

  it("publishes host changes only for the forge whose discovery changed", async () => {
    const { registry, scans, onHostsChanged } = controlledDiscovery();
    const github = snapshot("github", "github.example.test");
    registry.setDiscoveredHosts("github", github.hosts);
    onHostsChanged.mockClear();
    const githubCheck = registry.discover("github", { force: true });
    const gitlabCheck = registry.discover("gitlab");
    scans[1]!.resolve(snapshot("gitlab", "gitlab.example.test"));
    await gitlabCheck;
    scans[0]!.resolve(github);
    await githubCheck;
    expect(onHostsChanged).toHaveBeenCalledTimes(1);
  });

  it("does not visit cached GitHub hosts on a GitLab refresh", async () => {
    let githubVisits = 0;
    const registry = new ForgeHostRegistry({
      discover: async () => snapshot("gitlab", "gitlab.example.test"),
    });
    registry.setDiscoveredHosts("github", [{
      kind: "github",
      get host() { githubVisits++; return "github.example.test"; },
      accounts: ["fixture"],
    }]);
    githubVisits = 0;
    await registry.discover("gitlab", { force: true });
    expect(githubVisits).toBe(0);
  });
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
