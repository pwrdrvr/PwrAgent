import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import {
  McpConnectionRegistry,
  normalizeMcpServerUrl,
} from "../mcp-connections/mcp-connection-registry";

const temporaryDirectories: string[] = [];

function configPath(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-mcp-registry-"));
  temporaryDirectories.push(directory);
  return path.join(directory, "config.toml");
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { force: true, recursive: true });
  }
});

describe("McpConnectionRegistry", () => {
  it("requires a separate operator opt-in for each remote endpoint", () => {
    const file = configPath();
    const registry = new McpConnectionRegistry({ configPath: file });
    const connection = registry.create({ displayName: "SSO", serverUrl: "https://a.example/mcp" });
    expect(registry.get(connection.id)?.autoReauthorize).toBeFalsy();
    registry.update({ connectionId: connection.id, autoReauthorize: true });
    expect(registry.get(connection.id)?.autoReauthorize).toBe(true);
    const approved = fs.readFileSync(file, "utf8");
    // An older build can edit the endpoint while preserving unknown keys.
    fs.writeFileSync(file, approved.replace('server_url = "https://a.example/mcp"', 'server_url = "https://other.example/mcp"'));
    expect(registry.get(connection.id)?.autoReauthorize).toBeFalsy();
    fs.writeFileSync(file, approved);
    registry.update({ connectionId: connection.id, serverUrl: "https://b.example/mcp" });
    expect(registry.get(connection.id)?.autoReauthorize).toBeFalsy();
    registry.remove(connection.id);
    expect(registry.create({ displayName: "SSO", serverUrl: "https://a.example/mcp" }).autoReauthorize).toBeFalsy();
  });

  it("keeps project tool approvals for built-in and stored connections beside rows it cannot read", () => {
    const target = configPath();
    fs.writeFileSync(target, [
      "[[mcp_connections.project_tool_approval]]",
      'connection = "from-a-newer-build"',
      'repository = "github.com/pwrdrvr/kept"',
      'tool_approval = "approve"',
      "",
    ].join("\n"));
    const registry = new McpConnectionRegistry({ configPath: target });
    const linear = registry.create({ displayName: "Linear", serverUrl: "https://mcp.linear.app/mcp" });
    registry.setProjectToolApproval(linear.id, "https://github.com/pwrdrvr/PwrApps.git", "approve");
    registry.setProjectToolApproval("pwrgit", "github.com/pwrdrvr/PwrApps", "prompt");
    // One entry per project: a second write changes it in place.
    registry.setProjectToolApproval(linear.id, "GITHUB.COM/pwrdrvr/pwrapps", "auto");
    const reread = new McpConnectionRegistry({ configPath: target });
    expect(reread.get(linear.id)?.projectToolApprovals).toEqual([
      { repository: "github.com/pwrdrvr/pwrapps", toolApproval: "auto" },
    ]);
    expect(reread.get("pwrgit")?.projectToolApprovals).toEqual([
      { repository: "github.com/pwrdrvr/pwrapps", toolApproval: "prompt" },
    ]);
    // The connection's own mode is untouched.
    expect(reread.get(linear.id)?.toolApproval).toBe("auto");
    expect(fs.readFileSync(target, "utf8")).toContain('connection = "from-a-newer-build"');

    expect(() => registry.setProjectToolApproval(linear.id, "not a repository", "approve")).toThrow(/host\/owner\/repo/);
    expect(() => registry.setProjectToolApproval("missing", "github.com/a/b", "approve")).toThrow(/no longer exists/);

    registry.setProjectToolApproval("pwrgit", "github.com/pwrdrvr/pwrapps", null);
    expect(registry.get("pwrgit")?.projectToolApprovals).toBeUndefined();
    // Removing a connection removes its entries and nothing else.
    expect(registry.remove(linear.id)).toBe(true);
    const source = fs.readFileSync(target, "utf8");
    expect(source).not.toContain(linear.id);
    expect(source).toContain('repository = "github.com/pwrdrvr/kept"');
  });

  it("persists local HTTP URLs with native approval and preserves selection/approval across URL edits", () => {
    const target = configPath();
    const registry = new McpConnectionRegistry({ configPath: target });
    const serverUrl = process.platform === "win32" ? "pipe:///pipe/example#/mcp?x=%23" : "unix:///tmp/private/server.sock#/mcp?x=%23";
    const connection = registry.create({ displayName: "Local app", serverUrl });
    expect(connection).toMatchObject({ authMode: "none", selectForNewThreads: false });
    registry.setSelectForNewThreads(connection.id, true);
    registry.setToolApproval(connection.id, "approve");
    expect(new McpConnectionRegistry({ configPath: target }).get(connection.id)).toMatchObject({
      serverUrl, authMode: "none", selectForNewThreads: true, toolApproval: "approve",
    });
    expect(registry.update({ connectionId: connection.id, serverUrl: "https://example.com/mcp" }).connection).toMatchObject({
      authMode: "oauth", selectForNewThreads: true, toolApproval: "approve",
    });
    expect(registry.update({ connectionId: connection.id, serverUrl }).connection.authMode).toBe("none");
  });
  it("synthesizes Sandboxer with opt-in compute and persists independent profile choices", () => {
    const target = configPath();
    const registry = new McpConnectionRegistry({ configPath: target, randomId: () => "custom" });
    expect(registry.get("builtin:sandboxer")).toMatchObject({
      kind: "sandboxer", authMode: "oauth", serverUrl: "https://sandboxer.com/mcp", sandboxerRole: "compute",
      enabled: false, selectForNewThreads: false, toolApproval: "approve",
    });
    expect(registry.get("pwrsnap")?.toolApproval).toBe("auto");
    expect(registry.get("pwrgit")?.toolApproval).toBe("auto");
    registry.setEnabled("builtin:sandboxer", true);
    registry.setSelectForNewThreads("builtin:sandboxer", true);
    registry.setToolApproval("builtin:sandboxer", "auto");
    const reread = new McpConnectionRegistry({ configPath: target });
    expect(reread.get("builtin:sandboxer")).toMatchObject({ enabled: true, selectForNewThreads: true, toolApproval: "auto" });
    registry.setEnabled("builtin:sandboxer", false);
    expect(registry.get("builtin:sandboxer")?.selectForNewThreads).toBe(true);
    registry.setToolApproval("builtin:sandboxer", "prompt");
    expect(fs.readFileSync(target, "utf8")).toContain("sandboxer_tool_approval = \"prompt\"");
    expect(registry.get("builtin:sandboxer")?.toolApproval).toBe("prompt");
    registry.setToolApproval("builtin:sandboxer", "approve");
    expect(fs.readFileSync(target, "utf8")).not.toContain("sandboxer_tool_approval");
    expect(new McpConnectionRegistry({ configPath: target }).get("builtin:sandboxer")?.toolApproval).toBe("approve");
    expect(() => registry.remove("builtin:sandboxer")).toThrow("Built-in");
    expect(() => registry.update({ connectionId: "builtin:sandboxer", serverUrl: "https://example.com" })).toThrow("Built-in");
    expect(registry.create({ displayName: "Sandboxer", serverUrl: "https://example.com/mcp" }).id).toBe("sandboxer");
    expect(fs.readFileSync(target, "utf8")).not.toContain("sandboxer:compute");
  });

  it("retains legacy local transport without writing on read and switches explicitly", () => {
    const target = configPath();
    const legacy = "# Keep my comment\n[mcp_connections]\nsandboxer_enabled = true\nsandboxer_tool_approval = \"prompt\"\n";
    fs.writeFileSync(target, legacy);
    const registry = new McpConnectionRegistry({ configPath: target });
    expect(registry.get("builtin:sandboxer")).toMatchObject({ authMode: "local_cli", serverUrl: "sandboxer:compute" });
    expect(fs.readFileSync(target, "utf8")).toBe(legacy);
    registry.setSandboxerTransport("hosted");
    expect(registry.get("builtin:sandboxer")).toMatchObject({ authMode: "oauth", enabled: true, toolApproval: "prompt" });
    expect(fs.readFileSync(target, "utf8")).toContain("# Keep my comment");
    registry.setSandboxerTransport("local_cli");
    expect(registry.get("builtin:sandboxer")?.authMode).toBe("local_cli");
  });

  it("pins the fresh hosted default before saving preferences and falls back from invalid modes", () => {
    const target = configPath();
    const registry = new McpConnectionRegistry({ configPath: target });
    registry.setEnabled("builtin:sandboxer", true);
    expect(new McpConnectionRegistry({ configPath: target }).get("builtin:sandboxer")?.authMode).toBe("oauth");
    fs.writeFileSync(target, '[mcp_connections]\nsandboxer_transport = "invalid"\nsandboxer_enabled = true\n');
    expect(registry.get("builtin:sandboxer")?.authMode).toBe("local_cli");
    expect(() => registry.setSandboxerTransport("invalid" as "hosted")).toThrow("transport");
  });

  it("pins only Sandboxer saves and preserves unrelated config on mode changes", () => {
    const target = configPath();
    fs.writeFileSync(target, '# operator comment\n[mcp_connections]\npwrsnap_enabled = false\n');
    const registry = new McpConnectionRegistry({ configPath: target });
    registry.setEnabled("pwrsnap", true);
    expect(fs.readFileSync(target, "utf8")).not.toContain("sandboxer_transport");
    registry.setSandboxerTransport("hosted");
    registry.setSandboxerTransport("hosted");
    const saved = fs.readFileSync(target, "utf8");
    expect(saved).toContain("# operator comment");
    expect(saved).toContain("pwrsnap_enabled = true");
    expect(saved.match(/sandboxer_transport/g)).toHaveLength(1);
  });

  it("cleans up Sandboxer sandboxes on PR close unless the profile turns it off", () => {
    const target = configPath();
    const registry = new McpConnectionRegistry({ configPath: target });
    expect(registry.get("builtin:sandboxer")?.sandboxerCleanupOnPrClose).toBe(true);
    expect(registry.setSandboxerCleanupOnPrClose(false).sandboxerCleanupOnPrClose).toBe(false);
    expect(fs.readFileSync(target, "utf8")).toContain("sandboxer_cleanup_on_pr_close = false");
    expect(new McpConnectionRegistry({ configPath: target }).get("builtin:sandboxer")?.sandboxerCleanupOnPrClose)
      .toBe(false);
    expect(registry.setSandboxerCleanupOnPrClose(true).sandboxerCleanupOnPrClose).toBe(true);
    expect(fs.readFileSync(target, "utf8")).toContain("sandboxer_cleanup_on_pr_close = true");
    // Only Sandboxer has the setting.
    expect(registry.get("pwrgit")?.sandboxerCleanupOnPrClose).toBeUndefined();
  });

  it("synthesizes Boat off, approval-gated, and held to a policy that keeps its own invariants", () => {
    const target = configPath();
    const registry = new McpConnectionRegistry({ configPath: target });
    expect(registry.get("builtin:boat")).toMatchObject({
      kind: "boat",
      authMode: "api_key",
      enabled: false,
      toolApproval: "approve",
      boatCleanupOnPrClose: true,
      boatPolicy: {
        keepCredentialsOut: true, defaultType: "small", defaultTtlMinutes: 60, maxType: "large", maxTtlMinutes: 480,
      },
    });
    // A cap below the default pulls the default down with it.
    expect(registry.setBoatSandboxPolicy({ defaultType: "large", maxType: "default", maxTtlMinutes: 30 }).boatPolicy)
      .toMatchObject({ defaultType: "default", maxType: "default", defaultTtlMinutes: 30, maxTtlMinutes: 30 });
    expect(registry.setBoatCleanupOnPrClose(false).boatCleanupOnPrClose).toBe(false);
    const reread = new McpConnectionRegistry({ configPath: target }).get("builtin:boat");
    expect(reread?.boatPolicy).toMatchObject({ maxType: "default", maxTtlMinutes: 30 });
    expect(reread?.boatCleanupOnPrClose).toBe(false);
    // A hand-written value Boat does not offer falls back; it never widens.
    fs.writeFileSync(target, "[mcp_connections]\nboat_max_type = \"huge\"\nboat_keep_credentials_out = \"no\"\n");
    expect(new McpConnectionRegistry({ configPath: target }).get("builtin:boat")?.boatPolicy)
      .toMatchObject({ maxType: "large", keepCredentialsOut: true });
    // No key is ever written to the config file.
    expect(fs.readFileSync(target, "utf8")).not.toMatch(/api_key|boat_live/);
    // Only Boat carries the policy.
    expect(registry.get("builtin:sandboxer")?.boatPolicy).toBeUndefined();
  });

  it("marks Linear connections with the profile's pasted-image setting", () => {
    const target = configPath();
    const registry = new McpConnectionRegistry({ configPath: target, randomId: () => "id" });
    const linear = registry.create({ displayName: "Linear", serverUrl: "https://mcp.linear.app/mcp" });
    const other = registry.create({ displayName: "Other", serverUrl: "https://example.com/mcp" });
    expect(registry.get(linear.id)?.linearPasteImages).toBe(true);
    registry.setLinearPasteImages(false);
    const saved = fs.readFileSync(target, "utf8");
    expect(saved).toContain("linear_paste_images = false");
    // The flag is a scalar beside the rows, never written into one.
    expect(saved.match(/linear_paste_images/g)).toHaveLength(1);
    expect(new McpConnectionRegistry({ configPath: target }).get(linear.id)?.linearPasteImages)
      .toBe(false);
    // Only a Linear connection carries it.
    expect(registry.get(other.id)?.linearPasteImages).toBeUndefined();
    expect(registry.get("builtin:sandboxer")?.linearPasteImages).toBeUndefined();
  });

  it("reads a hand-written sandboxer_cleanup_on_pr_close = false as off", () => {
    const target = configPath();
    fs.writeFileSync(target, "[mcp_connections]\nsandboxer_cleanup_on_pr_close = false\n");
    expect(new McpConnectionRegistry({ configPath: target }).get("builtin:sandboxer")?.sandboxerCleanupOnPrClose)
      .toBe(false);
  });

  it("preserves a pre-existing sandboxer custom identity alongside the built-in", () => {
    const target = configPath();
    const legacy = `[mcp_connections]
# Existing operator configuration
[[mcp_connections.connections]]
id = "sandboxer"
display_name = "Sandboxer"
server_url = "https://legacy.example/mcp"
auth_mode = "oauth"
enabled = true
select_for_new_threads = true
tool_approval = "approve"
created_at = 123
updated_at = 456
`;
    fs.writeFileSync(target, legacy);
    const registry = new McpConnectionRegistry({ configPath: target });
    expect(registry.get("sandboxer")).toMatchObject({
      id: "sandboxer", kind: "remote", authMode: "oauth",
      serverUrl: "https://legacy.example/mcp", selectForNewThreads: true,
      toolApproval: "approve", createdAt: 123, updatedAt: 456,
    });
    expect(registry.get("builtin:sandboxer")).toMatchObject({ kind: "sandboxer", enabled: false });
    expect(fs.readFileSync(target, "utf8")).toBe(legacy);
    registry.setEnabled("builtin:sandboxer", true);
    expect(registry.get("sandboxer")?.enabled).toBe(true);
    registry.setEnabled("sandboxer", false);
    expect(registry.get("builtin:sandboxer")?.enabled).toBe(true);
    registry.update({ connectionId: "sandboxer", displayName: "Existing remote" });
    expect(new McpConnectionRegistry({ configPath: target }).get("sandboxer")).toMatchObject({
      kind: "remote", enabled: false, displayName: "Existing remote", selectForNewThreads: true,
    });
    expect(registry.remove("sandboxer")).toBe(true);
    expect(registry.get("builtin:sandboxer")).toBeDefined();
  });

  it("reserves PwrGit's routing ID when creating a custom connection", () => {
    const registry = new McpConnectionRegistry({
      configPath: configPath(),
      randomId: () => "custom",
    });
    const created = registry.create({
      displayName: "PwrGit",
      serverUrl: "https://mcp.example.com/mcp",
    });
    expect(created.id).toBe("pwrgit-custom");
    expect(registry.get(created.id)?.serverUrl).toBe("https://mcp.example.com/mcp");
  });

  it("adds a second account at an address that already has one", () => {
    // Two Atlassian sites, one MCP endpoint: each connection signs in on its
    // own, because credentials are stored per connection id.
    const registry = new McpConnectionRegistry({ configPath: configPath() });
    const acme = registry.create({
      displayName: "Atlassian Rovo - Acme",
      serverUrl: "https://mcp.atlassian.com/v2/mcp",
    });
    const globex = registry.create({
      displayName: "Atlassian Rovo - Globex",
      serverUrl: "https://mcp.atlassian.com/v2/mcp",
    });
    expect(globex.id).not.toBe(acme.id);
    expect(registry.list().filter((entry) => entry.kind === "remote").map((entry) => entry.displayName))
      .toEqual(["Atlassian Rovo - Acme", "Atlassian Rovo - Globex"]);
  });

  it("refuses the same address under the same name", () => {
    // The agent tool reaches this without a person: a model retrying a
    // `create` it never saw the answer to must not write a second row.
    const registry = new McpConnectionRegistry({ configPath: configPath() });
    registry.create({
      displayName: "Datadog",
      serverUrl: "https://mcp.example.com/mcp",
    });
    expect(() =>
      registry.create({
        displayName: "  datadog ",
        serverUrl: "https://MCP.example.com/mcp",
      }),
    ).toThrow("Datadog already uses this name for that address. Give the new connection a different name.");
    expect(registry.list().filter((entry) => entry.kind === "remote")).toHaveLength(1);
  });

  it("refuses a rename or re-point onto another connection's address and name", () => {
    const registry = new McpConnectionRegistry({ configPath: configPath() });
    registry.create({ displayName: "Work", serverUrl: "https://a.example/mcp" });
    const other = registry.create({ displayName: "Home", serverUrl: "https://a.example/mcp" });
    const moved = registry.create({ displayName: "Work", serverUrl: "https://b.example/mcp" });
    expect(() => registry.update({ connectionId: other.id, displayName: "work" }))
      .toThrow("Work already uses this name for that address.");
    expect(() => registry.update({ connectionId: moved.id, serverUrl: "https://a.example/mcp" }))
      .toThrow("Work already uses this name for that address.");
    // Renaming a connection to its own name in another case is not a clash.
    expect(registry.update({ connectionId: other.id, displayName: "HOME" }).connection.displayName).toBe("HOME");
  });

  it("allows a create exactly when no stored connection has the same address and name (model)", () => {
    // Model: a set of (normalized address, lower-cased name) pairs. Pre-fix,
    // any second create at an address threw, whatever its name.
    const urls = ["https://a.example/mcp", "https://A.example/mcp/", "https://b.example/mcp"];
    const names = ["Work", "work", "Home", " Home  "];
    fc.assert(
      fc.property(
        fc.array(fc.record({ url: fc.constantFrom(...urls), name: fc.constantFrom(...names) }), { minLength: 1, maxLength: 8 }),
        (attempts) => {
          const registry = new McpConnectionRegistry({ configPath: configPath() });
          const model = new Set<string>();
          for (const attempt of attempts) {
            const key = `${normalizeMcpServerUrl(attempt.url)}\u0000${attempt.name.trim().toLowerCase()}`;
            const create = () => registry.create({ displayName: attempt.name, serverUrl: attempt.url });
            if (model.has(key)) {
              expect(create).toThrow("already uses this name for that address");
            } else {
              create();
              model.add(key);
            }
          }
          expect(registry.list().filter((entry) => entry.kind === "remote")).toHaveLength(model.size);
        },
      ),
      { numRuns: 5 },
    );
  });

  it("refuses a connection that shadows a built-in's address", () => {
    const registry = new McpConnectionRegistry({ configPath: configPath() });
    registry.setSandboxerTransport("hosted");
    expect(() =>
      registry.create({
        displayName: "Not Sandboxer",
        serverUrl: "https://sandboxer.com/mcp",
      }),
    ).toThrow("Sandboxer is already registered for that address.");
  });

  it("refuses updating a remote connection onto a built-in server's address", () => {
    const registry = new McpConnectionRegistry({ configPath: configPath() });
    registry.setSandboxerTransport("hosted");
    const created = registry.create({
      displayName: "Custom",
      serverUrl: "https://custom.example/mcp",
    });
    expect(() =>
      registry.update({
        connectionId: created.id,
        serverUrl: "https://sandboxer.com/mcp",
      }),
    ).toThrow("Sandboxer is already registered for that address.");
    expect(registry.get(created.id)?.serverUrl).toBe("https://custom.example/mcp");
  });

  it("refuses duplicate names that differ only in repeated internal whitespace on hand-edited rows", () => {
    const target = configPath();
    fs.writeFileSync(
      target,
      [
        "[[mcp_connections.connections]]",
        'id = "atlassian-work"',
        'display_name = "Atlassian   Rovo"',
        'server_url = "https://mcp.atlassian.com/v2/mcp"',
        'auth_mode = "oauth"',
        "enabled = true",
        "created_at = 1",
        "updated_at = 1",
      ].join("\n"),
      "utf8",
    );
    const registry = new McpConnectionRegistry({ configPath: target });
    expect(() =>
      registry.create({
        displayName: "Atlassian Rovo",
        serverUrl: "https://mcp.atlassian.com/v2/mcp",
      }),
    ).toThrow("already uses this name for that address");
  });

  it("re-points a connection in place instead of forcing remove-and-retype", () => {
    // `create` persists before authorization is attempted, so a single
    // mistyped character used to leave a dead row whose only exit was Remove
    // and retype.
    const registry = new McpConnectionRegistry({
      configPath: configPath(),
      randomId: () => "custom",
    });
    const created = registry.create({
      displayName: "Datadog",
      serverUrl: "https://mcp.exmaple.com/mcp",
    });
    const { connection, serverUrlChanged } = registry.update({
      connectionId: created.id,
      serverUrl: "https://mcp.example.com/mcp",
    });
    expect(serverUrlChanged).toBe(true);
    expect(connection.serverUrl).toBe("https://mcp.example.com/mcp");
    expect(registry.get(created.id)?.serverUrl).toBe(
      "https://mcp.example.com/mcp",
    );
  });

  it("reports a rename as no change of target, so credentials survive it", () => {
    const registry = new McpConnectionRegistry({
      configPath: configPath(),
      randomId: () => "custom",
    });
    const created = registry.create({
      displayName: "Datadog",
      serverUrl: "https://mcp.example.com/mcp",
    });
    const { connection, serverUrlChanged } = registry.update({
      connectionId: created.id,
      displayName: "Datadog (prod)",
    });
    expect(serverUrlChanged).toBe(false);
    expect(connection.displayName).toBe("Datadog (prod)");
  });

  it("refuses to edit a built-in connection", () => {
    // PwrSnap and PwrGit are synthesized from fixed local endpoints; an
    // operator-supplied URL for them would point the bridge at something the
    // app does not serve.
    const registry = new McpConnectionRegistry({ configPath: configPath() });
    expect(() =>
      registry.update({
        connectionId: "pwrsnap",
        serverUrl: "https://elsewhere.example.com/mcp",
      }),
    ).toThrow(/cannot be edited/i);
  });

  it("preserves unrelated TOML while adding and removing a connection", () => {
    const target = configPath();
    fs.writeFileSync(target, [
      "# operator comment",
      "[general]",
      "theme = \"dark\"",
      "",
    ].join("\n"));
    const registry = new McpConnectionRegistry({
      configPath: target,
      now: () => 1_723_456_789_000,
    });

    const created = registry.create({
      displayName: "Atlassian Rovo",
      serverUrl: "https://mcp.atlassian.com/v1/mcp",
    });

    expect(created.id).toBe("atlassian-rovo");
    expect(registry.list()).toMatchObject([
      { id: "pwrsnap", kind: "pwrsnap" },
      { id: "pwrgit", kind: "pwrgit" },
      { id: "builtin:sandboxer", kind: "sandboxer" },
      { id: "builtin:boat", kind: "boat" },
      {
        id: "atlassian-rovo",
        kind: "remote",
        serverUrl: "https://mcp.atlassian.com/v1/mcp",
      },
    ]);
    expect(fs.readFileSync(target, "utf8")).toContain("# operator comment");

    expect(registry.remove(created.id)).toBe(true);
    expect(registry.list().map((connection) => connection.id)).toEqual([
      "pwrsnap",
      "pwrgit",
      "builtin:sandboxer",
      "builtin:boat",
    ]);
    expect(fs.readFileSync(target, "utf8")).toContain("theme = \"dark\"");
  });

  it("parks and restores a connection without discarding it", () => {
    const target = configPath();
    const registry = new McpConnectionRegistry({
      configPath: target,
      now: () => 1_723_456_789_000,
    });
    const created = registry.create({
      displayName: "Datadog",
      serverUrl: "https://mcp.datadoghq.com/mcp",
    });
    expect(created.enabled).toBe(true);

    expect(registry.setEnabled(created.id, false).enabled).toBe(false);
    // Parking withholds a connection from threads; it must not behave like
    // `remove`, which discards the record and its credentials.
    expect(registry.get(created.id)).toMatchObject({
      id: created.id,
      enabled: false,
      serverUrl: "https://mcp.datadoghq.com/mcp",
    });

    expect(registry.setEnabled(created.id, true).enabled).toBe(true);
    expect(
      new McpConnectionRegistry({ configPath: target }).get(created.id)
        ?.enabled,
    ).toBe(true);
  });

  it("parks the built-in PwrSnap connection through its own key", () => {
    const target = configPath();
    const registry = new McpConnectionRegistry({ configPath: target });

    // PwrSnap has no stored row, so its availability lives in a scalar. The
    // default has to be on: an absent key is not a decision to turn it off.
    expect(registry.get("pwrsnap")?.enabled).toBe(true);
    expect(registry.setEnabled("pwrsnap", false).enabled).toBe(false);
    expect(fs.readFileSync(target, "utf8")).toContain("pwrsnap_enabled");
    expect(
      new McpConnectionRegistry({ configPath: target }).get("pwrsnap")?.enabled,
    ).toBe(false);
  });

  it("keeps rows it cannot parse when an unrelated connection is toggled", () => {
    const target = configPath();
    fs.writeFileSync(target, [
      "[[mcp_connections.connections]]",
      "id = \"acme\"",
      "display_name = \"Acme\"",
      "server_url = \"https://mcp.acme.example/mcp\"",
      "auth_mode = \"oauth\"",
      "enabled = true",
      "created_at = 1",
      "updated_at = 1",
      "",
      "[[mcp_connections.connections]]",
      "id = \"corp-tools\"",
      "display_name = \"Corp Tools\"",
      // Plain HTTP on a non-loopback host: this build rejects the row.
      "server_url = \"http://tools.corp.example/mcp\"",
      "",
    ].join("\n"));
    const registry = new McpConnectionRegistry({
      configPath: target,
      now: () => 2,
    });

    expect(registry.list().map((connection) => connection.id))
      .toEqual(["pwrsnap", "pwrgit", "builtin:sandboxer", "builtin:boat", "acme"]);

    registry.setEnabled("acme", false);

    const written = fs.readFileSync(target, "utf8");
    expect(written).toContain("corp-tools");
    expect(written).toContain("http://tools.corp.example/mcp");
  });

  it("keeps fields it does not recognize on a row it rewrites", () => {
    const target = configPath();
    fs.writeFileSync(target, [
      "[[mcp_connections.connections]]",
      "id = \"acme\"",
      "display_name = \"Acme\"",
      "server_url = \"https://mcp.acme.example/mcp\"",
      "auth_mode = \"oauth\"",
      "enabled = true",
      "created_at = 1",
      "updated_at = 1",
      // A field a newer build wrote. Downgrading must not discard it.
      "transport = \"streamable-http\"",
      "",
    ].join("\n"));
    const registry = new McpConnectionRegistry({
      configPath: target,
      now: () => 2,
    });

    registry.setEnabled("acme", false);

    const written = fs.readFileSync(target, "utf8");
    expect(written).toContain("transport = \"streamable-http\"");
    expect(written).toContain("enabled = false");
  });

  it("does not resurrect a removed connection from a duplicate row", () => {
    const target = configPath();
    const row = (updatedAt: number): string[] => [
      "[[mcp_connections.connections]]",
      "id = \"acme\"",
      "display_name = \"Acme\"",
      "server_url = \"https://mcp.acme.example/mcp\"",
      "auth_mode = \"oauth\"",
      "enabled = true",
      "created_at = 1",
      `updated_at = ${updatedAt}`,
      "",
    ];
    fs.writeFileSync(target, [...row(1), ...row(2)].join("\n"));
    const registry = new McpConnectionRegistry({ configPath: target });

    expect(registry.remove("acme")).toBe(true);
    expect(registry.list().map((connection) => connection.id))
      .toEqual(["pwrsnap", "pwrgit", "builtin:sandboxer", "builtin:boat"]);
    expect(fs.readFileSync(target, "utf8")).not.toContain("acme");
  });

  it("selects a connection for new threads only when asked to", () => {
    const target = configPath();
    const registry = new McpConnectionRegistry({
      configPath: target,
      now: () => 1_723_456_789_000,
    });
    const created = registry.create({
      displayName: "Datadog",
      serverUrl: "https://mcp.datadoghq.com/mcp",
    });
    // Opt-in. A connection that started handing itself to every new thread
    // the moment it was added would be the thing this switch exists to avoid.
    expect(created.selectForNewThreads).toBe(false);

    expect(
      registry.setSelectForNewThreads(created.id, true).selectForNewThreads,
    ).toBe(true);
    expect(
      new McpConnectionRegistry({ configPath: target }).get(created.id),
    ).toMatchObject({ enabled: true, selectForNewThreads: true });

    // Independent of availability: parking keeps the preference, so offering
    // the connection again brings the default back without a second trip.
    registry.setEnabled(created.id, false);
    expect(registry.get(created.id)).toMatchObject({
      enabled: false,
      selectForNewThreads: true,
    });

    registry.setSelectForNewThreads(created.id, false);
    expect(registry.get(created.id)?.selectForNewThreads).toBe(false);
    expect(fs.readFileSync(target, "utf8")).not.toContain(
      "select_for_new_threads",
    );
  });

  it("stores a connection's tool approval and writes the default as no key", () => {
    const target = configPath();
    const registry = new McpConnectionRegistry({ configPath: target, now: () => 3 });
    const datadog = registry.create({ displayName: "Datadog", serverUrl: "https://mcp.datadoghq.com/mcp" });
    const acme = registry.create({ displayName: "Acme", serverUrl: "https://mcp.acme.example/mcp" });
    expect(datadog.toolApproval).toBe("auto");
    expect(fs.readFileSync(target, "utf8")).not.toContain("tool_approval");

    registry.setToolApproval(acme.id, "approve");
    expect(new McpConnectionRegistry({ configPath: target }).get(acme.id)?.toolApproval).toBe("approve");
    // One row's mode is not stamped onto the rows the rewrite passes through.
    expect(fs.readFileSync(target, "utf8").match(/tool_approval/g)).toHaveLength(1);
    expect(registry.get(datadog.id)?.toolApproval).toBe("auto");

    registry.setToolApproval(acme.id, "auto");
    expect(registry.get(acme.id)?.toolApproval).toBe("auto");
    expect(fs.readFileSync(target, "utf8")).not.toContain("tool_approval");
  });

  it("sets a built-in's tool approval through its own key", () => {
    const target = configPath();
    const registry = new McpConnectionRegistry({ configPath: target });
    expect(registry.setToolApproval("pwrgit", "prompt").toolApproval).toBe("prompt");
    expect(fs.readFileSync(target, "utf8")).toContain('pwrgit_tool_approval = "prompt"');
    expect(registry.get("pwrsnap")?.toolApproval).toBe("auto");
    registry.setToolApproval("pwrgit", "auto");
    expect(fs.readFileSync(target, "utf8")).not.toContain("pwrgit_tool_approval");
  });

  it("reads a hand-edited unknown tool approval as the default, never as allow all", () => {
    const target = configPath();
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, [
      "[mcp_connections]",
      'pwrsnap_tool_approval = "Approve"',
      "",
      "[[mcp_connections.connections]]",
      'id = "datadog"',
      'display_name = "Datadog"',
      'server_url = "https://mcp.datadoghq.com/mcp"',
      'tool_approval = "always"',
      "",
    ].join("\n"));
    const registry = new McpConnectionRegistry({ configPath: target });
    expect(registry.get("pwrsnap")?.toolApproval).toBe("auto");
    expect(registry.get("datadog")?.toolApproval).toBe("auto");
  });

  it("keeps the new-thread key off rows that never set it", () => {
    const target = configPath();
    const registry = new McpConnectionRegistry({
      configPath: target,
      now: () => 2,
    });
    registry.create({
      displayName: "Datadog",
      serverUrl: "https://mcp.datadoghq.com/mcp",
    });
    // Nor onto a row as it is created: off is the absence of the key.
    expect(fs.readFileSync(target, "utf8")).not.toContain(
      "select_for_new_threads",
    );
    const acme = registry.create({
      displayName: "Acme",
      serverUrl: "https://mcp.acme.example/mcp",
    });

    // A rewrite of the block for one connection's sake must not stamp the
    // key onto every other row it passes through.
    registry.setSelectForNewThreads(acme.id, true);

    const written = fs.readFileSync(target, "utf8");
    expect(written.match(/select_for_new_threads/g)).toHaveLength(1);
    expect(registry.get("datadog")?.selectForNewThreads).toBe(false);
  });

  it("selects a built-in for new threads through its own key", () => {
    const target = configPath();
    const registry = new McpConnectionRegistry({ configPath: target });

    expect(registry.get("pwrgit")?.selectForNewThreads).toBe(false);
    expect(
      registry.setSelectForNewThreads("pwrgit", true).selectForNewThreads,
    ).toBe(true);
    expect(fs.readFileSync(target, "utf8")).toContain(
      "pwrgit_select_for_new_threads = true",
    );
    const reread = new McpConnectionRegistry({ configPath: target });
    expect(reread.get("pwrgit")?.selectForNewThreads).toBe(true);
    // Each built-in has its own key; one does not carry the other along.
    expect(reread.get("pwrsnap")?.selectForNewThreads).toBe(false);
  });

  it("refuses to park a connection that no longer exists", () => {
    const registry = new McpConnectionRegistry({ configPath: configPath() });
    expect(() => registry.setEnabled("ghost", false))
      .toThrow("no longer exists");
  });

  it("accepts HTTPS and loopback HTTP but rejects unsafe remote URLs", () => {
    expect(normalizeMcpServerUrl("https://example.com/mcp"))
      .toBe("https://example.com/mcp");
    expect(normalizeMcpServerUrl("http://127.0.0.1:3000/mcp"))
      .toBe("http://127.0.0.1:3000/mcp");
    expect(() => normalizeMcpServerUrl("http://example.com/mcp"))
      .toThrow("must use HTTPS");
    expect(() => normalizeMcpServerUrl("https://user:secret@example.com/mcp"))
      .toThrow("cannot contain credentials");
    expect(() => normalizeMcpServerUrl("https://example.com/mcp#token"))
      .toThrow("cannot contain fragments");
  });
});

describe("McpConnectionRegistry local commands", () => {
  const launch = {
    command: "/opt/fixture/bin/npx",
    args: ["-y", "@modelcontextprotocol/server-filesystem", "/home/example/My Projects"],
    cwd: "/home/example",
    env: [
      { name: "FIXTURE_ROOT", secret: false, value: "/home/example" },
      { name: "FIXTURE_TOKEN", secret: true },
    ],
  };

  it("stores argv, folder and variables as TOML arrays, and secret names only", () => {
    const target = configPath();
    const registry = new McpConnectionRegistry({ configPath: target });
    const created = registry.createStdio({ displayName: "Project files", launch });

    const text = fs.readFileSync(target, "utf8");
    expect(text).toContain(`transport = "stdio"`);
    expect(text).toContain(`command = "/opt/fixture/bin/npx"`);
    expect(text).toContain(`"/home/example/My Projects"`);
    expect(text).toContain(`env = ["FIXTURE_ROOT=/home/example"]`);
    expect(text).toContain(`secret_env = ["FIXTURE_TOKEN"]`);
    expect(text).not.toMatch(/server_url|auth_mode/);

    const reread = new McpConnectionRegistry({ configPath: target }).get(created.id);
    expect(reread).toMatchObject({ kind: "stdio", authMode: "none", stdio: launch, enabled: true });
  });

  it("drops a removed folder and variables on edit, and refuses a URL for a command", () => {
    const target = configPath();
    const registry = new McpConnectionRegistry({ configPath: target });
    const created = registry.createStdio({ displayName: "Project files", launch });

    const result = registry.update({
      connectionId: created.id,
      launch: { command: launch.command, args: [], env: [] },
    });
    expect(result.launchChanged).toBe(true);
    const text = fs.readFileSync(target, "utf8");
    expect(text).not.toMatch(/^cwd|^env|^secret_env/m);
    expect(registry.get(created.id)?.stdio).toEqual({ command: launch.command, args: [], env: [] });
    expect(() => registry.update({ connectionId: created.id, serverUrl: "https://example.com/mcp" }))
      .toThrow();
    expect(registry.update({ connectionId: created.id, displayName: "Renamed" }).launchChanged).toBe(false);
    // The form may list a secret before a plain variable; the row cannot.
    const interleaved = {
      command: launch.command,
      args: [],
      env: [
        { name: "FIXTURE_TOKEN", secret: true },
        { name: "FIXTURE_ROOT", secret: false, value: "/home/example" },
      ],
    };
    registry.update({ connectionId: created.id, launch: interleaved });
    const reread = new McpConnectionRegistry({ configPath: target });
    expect(reread.update({ connectionId: created.id, launch: interleaved }).launchChanged).toBe(false);
  });

  it("keeps a row from a newer build that it cannot read, byte for byte, through its own writes", () => {
    const target = configPath();
    const future = `[[mcp_connections.connections]]
id = "future"
display_name = "From a newer build"
transport = "websocket"
endpoint = "wss://example.com/mcp"
`;
    fs.writeFileSync(target, future);
    const registry = new McpConnectionRegistry({ configPath: target });
    expect(registry.get("future")).toBeUndefined();
    registry.createStdio({ displayName: "Project files", launch });
    expect(fs.readFileSync(target, "utf8")).toContain(future.trim());
  });
});

describe("McpConnectionRegistry GitHub connections", () => {
  const github = {
    account: "gh_cli" as const,
    server: "hosted" as const,
    toolsets: ["context", "repos", "issues", "users"] as Array<"context" | "repos" | "issues" | "users">,
    readOnly: false,
    skills: true,
  };

  it("stores a GitHub row with no URL and no token, and reads it back as written", () => {
    const target = configPath();
    const registry = new McpConnectionRegistry({ configPath: target, now: () => 7 });
    const created = registry.createGithub({ displayName: "GitHub", github });
    expect(created).toMatchObject({ id: "github", kind: "github", authMode: "none", serverUrl: "github:github", enabled: true });
    const source = fs.readFileSync(target, "utf8");
    expect(source).toContain('transport = "github"');
    expect(source).toContain('account = "gh_cli"');
    expect(source).toContain('toolsets = ["context", "repos", "issues", "users"]');
    // An older build reads a row with no server_url as unreadable, skips it
    // and keeps it; writing one would make it a broken remote connection.
    expect(source).not.toContain("server_url");
    expect(source).not.toContain("read_only");
    expect(new McpConnectionRegistry({ configPath: target }).get("github")).toEqual(created);
  });

  it("rewrites optional keys off, and keeps a local server's resolved path", () => {
    const target = configPath();
    const registry = new McpConnectionRegistry({ configPath: target });
    const created = registry.createGithub({
      displayName: "GitHub local",
      github: { ...github, server: "local", command: "/opt/homebrew/bin/github-mcp-server", readOnly: true },
    });
    expect(fs.readFileSync(target, "utf8")).toContain('command = "/opt/homebrew/bin/github-mcp-server"');
    const { connection, launchChanged } = registry.update({ connectionId: created.id, github });
    expect(launchChanged).toBe(true);
    const source = fs.readFileSync(target, "utf8");
    expect(source).not.toContain("command =");
    expect(source).not.toContain("read_only");
    expect(new McpConnectionRegistry({ configPath: target }).get(created.id)).toEqual(connection);
    expect(registry.update({ connectionId: created.id, displayName: "Renamed" }).launchChanged).toBe(false);
    expect(() => registry.update({ connectionId: created.id, serverUrl: "https://example.com/mcp" })).toThrow(/no URL/);
  });

  it("skips a hand-written GitHub row it cannot trust, and keeps it on rewrite", () => {
    const target = configPath();
    fs.writeFileSync(target, [
      "[[mcp_connections.connections]]",
      'id = "no-toolsets"',
      'display_name = "Empty"',
      'transport = "github"',
      'account = "gh_cli"',
      'server = "hosted"',
      "toolsets = []",
      "",
      "[[mcp_connections.connections]]",
      'id = "relative"',
      'display_name = "Relative"',
      'transport = "github"',
      'account = "token"',
      'server = "local"',
      'command = "bin/github-mcp-server"',
      'toolsets = ["repos"]',
      "",
    ].join("\n"));
    const registry = new McpConnectionRegistry({ configPath: target });
    // An empty list would be GitHub's defaults, not "none"; a relative
    // program is relative to nothing PwrAgent knows.
    expect(registry.get("no-toolsets")).toBeUndefined();
    expect(registry.get("relative")).toBeUndefined();
    registry.createGithub({ displayName: "GitHub", github });
    const source = fs.readFileSync(target, "utf8");
    expect(source).toContain('id = "no-toolsets"');
    expect(source).toContain('id = "relative"');
  });

  it("reads skills as on unless a row turns them off", () => {
    const target = configPath();
    fs.writeFileSync(target, [
      "[[mcp_connections.connections]]",
      'id = "gh"',
      'display_name = "GitHub"',
      'transport = "github"',
      'account = "gh_cli"',
      'server = "hosted"',
      'toolsets = ["repos", "nonsense", "repos"]',
      "",
    ].join("\n"));
    expect(new McpConnectionRegistry({ configPath: target }).get("gh")?.github)
      .toEqual({ account: "gh_cli", server: "hosted", toolsets: ["repos"], readOnly: false, skills: true });
  });

  it("persists remote HTTP headers (plain + secret names only) and custom OAuth client config in config.toml", () => {
    const target = configPath();
    const registry = new McpConnectionRegistry({ configPath: target, randomId: () => "remote1" });
    const created = registry.create({
      displayName: "Google Workspace",
      serverUrl: "https://mcp.workspace.example/mcp",
      authMode: "oauth",
      headers: [
        { name: "X-Tenant", secret: false, value: "${TENANT_ID:-default}" },
        { name: "X-Api-Key", secret: true },
      ],
      oauthClient: {
        clientId: "client-abc",
        hasClientSecret: true,
        issuer: "https://accounts.google.com",
        tokenEndpoint: "https://oauth2.googleapis.com/token",
      },
    });

    const reread = new McpConnectionRegistry({ configPath: target }).get(created.id);
    expect(reread?.headers).toEqual([
      { name: "X-Tenant", secret: false, value: "${TENANT_ID:-default}" },
      { name: "X-Api-Key", secret: true },
    ]);
    expect(reread?.oauthClient).toEqual({
      clientId: "client-abc",
      hasClientSecret: true,
      issuer: "https://accounts.google.com",
      tokenEndpoint: "https://oauth2.googleapis.com/token",
    });

    // Clearing headers and oauthClient removes those TOML keys cleanly.
    const updated = registry.update({
      connectionId: created.id,
      headers: [],
      oauthClient: null,
      authMode: "none",
    });
    expect(updated.headersChanged).toBe(true);
    expect(updated.oauthClientChanged).toBe(true);
    expect(updated.authModeChanged).toBe(true);
    const afterClear = new McpConnectionRegistry({ configPath: target }).get(created.id);
    expect(afterClear?.headers).toBeUndefined();
    expect(afterClear?.oauthClient).toBeUndefined();
    expect(afterClear?.authMode).toBe("none");
  });
});
