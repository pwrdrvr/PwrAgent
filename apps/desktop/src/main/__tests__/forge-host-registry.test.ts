import { describe, expect, it } from "vitest";
import {
  ForgeHostRegistry,
  parseGhAllHostsStatus,
  parseGlabAllHostsStatus,
} from "../pr-status/forge-host-registry";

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
});
