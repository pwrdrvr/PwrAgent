import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseTomlTables } from "../settings/toml-editor";
import {
  PWRAGENT_HOME_ENV,
  PWRAGENT_PROFILE_AUTO_CREATE_ENV,
  PWRAGENT_PROFILE_ENV,
  buildDockProfileSnapshot,
  bootstrapProfileExists,
  cleanupBootstrapProfile,
  deleteProfile,
  ensureBootstrapProfileDir,
  ensureNamedProfileExists,
  findLiveProfileRuntimeMarkers,
  isProfileRuntimeIdentityLive,
  readProfileArg,
  readProfilesRegistry,
  requestProfileInstanceFocus,
  resetCachedActiveProfileNameForTests,
  resolveActiveProfileName,
  resolveBootstrapProfileDir,
  resolveBootstrapProfilePath,
  resolveDefaultProfileName,
  resolveDockProfileSnapshotPath,
  resolveProfileBootDecision,
  setActiveProfileNameForBootstrapGraduation,
  setDefaultProfileName,
  startProfileFocusRequestWatcher,
  startProfileRuntimeHeartbeat,
  writeDockProfileSnapshot,
  writeProfilesRegistry,
  normalizeProfileName,
} from "../profile";

const roots: string[] = [];

afterEach(() => {
  resetCachedActiveProfileNameForTests();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function createRoot(): { env: NodeJS.ProcessEnv; root: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-profile-"));
  roots.push(root);
  return {
    env: {
      [PWRAGENT_HOME_ENV]: root,
    } as NodeJS.ProcessEnv,
    root,
  };
}

describe("PwrAgent profiles", () => {
  it("uses the registry default only when PWRAGENT_PROFILE is not set", () => {
    const { env } = createRoot();
    ensureNamedProfileExists("dev", { env });
    setDefaultProfileName("dev", { env });

    expect(resolveDefaultProfileName({ env })).toBe("dev");
    expect(resolveActiveProfileName({ env })).toBe("dev");
    expect(
      resolveActiveProfileName({
        argv: ["PwrAgent", "--profile", "work"],
        env: {
          ...env,
          [PWRAGENT_PROFILE_ENV]: "personal",
        },
      }),
    ).toBe("work");
  });

  it("keeps the process active profile stable after the startup default changes", () => {
    const { env, root } = createRoot();
    ensureNamedProfileExists("dev", { env });
    ensureNamedProfileExists("work", { env });
    setDefaultProfileName("dev", { env });
    vi.stubEnv(PWRAGENT_HOME_ENV, root);
    vi.stubEnv(PWRAGENT_PROFILE_ENV, "");

    expect(resolveActiveProfileName()).toBe("dev");

    setDefaultProfileName("work", { env });

    expect(resolveDefaultProfileName({ env })).toBe("work");
    expect(resolveActiveProfileName()).toBe("dev");
  });

  it("writes a Dock snapshot that preserves an overridden PWRAGENT_HOME", () => {
    const { env, root } = createRoot();
    const dockHome = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-dock-home-"));
    roots.push(dockHome);
    ensureNamedProfileExists("personal", { env });
    ensureNamedProfileExists("work", { env });
    setDefaultProfileName("work", { env });

    const builtSnapshot = buildDockProfileSnapshot({ env });
    writeDockProfileSnapshot(builtSnapshot, { homeDir: dockHome });
    const snapshotPath = resolveDockProfileSnapshotPath({ homeDir: dockHome });

    const parsedSnapshot = JSON.parse(
      fs.readFileSync(snapshotPath, "utf8"),
    );
    expect(parsedSnapshot).toEqual({
      schemaVersion: 2,
      pwragentHome: root,
      defaultProfile: "work",
      ordered: true,
      profiles: [
        { name: "personal" },
        { name: "work" },
      ],
    });
    expect(snapshotPath).toBe(path.join(
      dockHome,
      "Library",
      "Caches",
      "com.pwrdrvr.pwragent",
      "dock-profiles.json",
    ));
    expect(fs.existsSync(path.join(root, "dock-profiles.json"))).toBe(false);
  });

  it("excludes the synthetic default profile during bootstrap", () => {
    const { env, root } = createRoot();
    ensureBootstrapProfileDir({ env });

    expect(buildDockProfileSnapshot({ env })).toEqual({
      schemaVersion: 2,
      pwragentHome: root,
      defaultProfile: "default",
      ordered: true,
      profiles: [],
    });
  });

  it("writes the Dock snapshot in the Profiles-menu order and marks hidden profiles", () => {
    const { env, root } = createRoot();
    ensureNamedProfileExists("work", { env });
    ensureNamedProfileExists("personal", { env });
    ensureNamedProfileExists("scratch", { env });
    ensureNamedProfileExists("alpha", { env });
    const registry = readProfilesRegistry({ env });
    // The operator moved alpha to the top and switched scratch off.
    writeProfilesRegistry(
      {
        ...registry,
        profiles: ["alpha", "work", "personal", "scratch"].map((name) => ({
          ...registry.profiles.find((entry) => entry.name === name)!,
          ...(name === "scratch" ? { show_in_menu: false } : {}),
          ...(name === "alpha" ? { display_name: "Alpha Labs" } : {}),
        })),
      },
      { env },
    );
    // A directory the registry never recorded goes after the ordered ones.
    fs.mkdirSync(path.join(root, "profiles", "legacy"), { recursive: true });

    expect(buildDockProfileSnapshot({ env }).profiles).toEqual([
      { name: "alpha", displayName: "Alpha Labs" },
      { name: "work" },
      { name: "personal" },
      { name: "scratch", showInMenu: false },
      { name: "legacy" },
    ]);
  });

  it("seeds [onboarding] completed=false in a freshly created profile's config.toml", () => {
    const { env, root } = createRoot();
    const result = ensureNamedProfileExists("scratch", { env });
    expect(result.created).toBe(true);

    const configPath = path.join(root, "profiles", "scratch", "config.toml");
    const contents = fs.readFileSync(configPath, "utf8");
    expect(contents).toContain("[onboarding]");
    expect(contents).toContain("completed = false");

    // Idempotent: calling again on an existing dir must not stomp the
    // file. The marker is only seeded when the directory is first
    // created, otherwise we would wipe out an in-flight wizard's
    // `completed = true` write between two app launches.
    fs.writeFileSync(configPath, "[onboarding]\ncompleted = true\n", "utf8");
    const secondResult = ensureNamedProfileExists("scratch", { env });
    expect(secondResult.created).toBe(false);
    expect(fs.readFileSync(configPath, "utf8")).toContain("completed = true");
  });

  it("does not overwrite an existing config.toml on a re-create of an existing dir", () => {
    const { env, root } = createRoot();
    const profileDir = path.join(root, "profiles", "preserved");
    fs.mkdirSync(path.join(profileDir, "state"), { recursive: true });
    const configPath = path.join(profileDir, "config.toml");
    fs.writeFileSync(
      configPath,
      ["[general]", "developer_mode = true", ""].join("\n"),
      "utf8",
    );

    const result = ensureNamedProfileExists("preserved", { env });
    expect(result.created).toBe(false);
    expect(fs.readFileSync(configPath, "utf8")).not.toContain("[onboarding]");
  });

  it("reads --profile arguments from argv", () => {
    expect(readProfileArg(["PwrAgent", "--profile", "work"])).toBe("work");
    expect(readProfileArg(["PwrAgent", "--profile=dev"])).toBe("dev");
    expect(() => readProfileArg(["PwrAgent", "--profile"])).toThrow(
      "--profile requires a profile name",
    );
  });

  it("normalizes arbitrary display names into canonical profile ids", () => {
    expect(normalizeProfileName("My Work Profile")).toBe("my-work-profile");
    expect(normalizeProfileName("Café Ops")).toBe("cafe-ops");
    expect(normalizeProfileName("con")).toBe("con-profile");
    expect(normalizeProfileName("!!!")).toBe("");
  });

  it("deletes inactive custom profiles and clears the startup default", () => {
    const { env, root } = createRoot();
    const activeEnv = {
      ...env,
      [PWRAGENT_PROFILE_ENV]: "dev",
    } as NodeJS.ProcessEnv;
    ensureNamedProfileExists("dev", { env: activeEnv });
    ensureNamedProfileExists("scratch", { env });
    setDefaultProfileName("scratch", { env });

    const profileDir = path.join(root, "profiles", "scratch");
    expect(fs.existsSync(path.join(profileDir, "state"))).toBe(true);

    deleteProfile("scratch", { env: activeEnv });

    expect(fs.existsSync(profileDir)).toBe(false);
    expect(resolveDefaultProfileName({ env })).toBe("default");
    expect(readProfilesRegistry({ env }).profiles).not.toContainEqual(
      expect.objectContaining({ name: "scratch" }),
    );
  });

  it("does not delete the active profile", () => {
    const { env } = createRoot();
    ensureNamedProfileExists("dev", { env });

    expect(() =>
      deleteProfile("dev", {
        env: {
          ...env,
          [PWRAGENT_PROFILE_ENV]: "dev",
        },
      }),
    ).toThrow("active profile");
  });

  it("does not delete a profile with a live runtime heartbeat", () => {
    const { env } = createRoot();
    const activeEnv = {
      ...env,
      [PWRAGENT_PROFILE_ENV]: "dev",
    } as NodeJS.ProcessEnv;
    ensureNamedProfileExists("dev", { env: activeEnv });
    ensureNamedProfileExists("scratch", { env });
    const heartbeat = startProfileRuntimeHeartbeat("scratch", {
      env,
      instanceId: "scratch-instance",
      intervalMs: 60_000,
      processId: process.pid,
    });

    expect(() => deleteProfile("scratch", { env: activeEnv })).toThrow(
      "open in another PwrAgent instance",
    );

    heartbeat.stop();
    deleteProfile("scratch", { env: activeEnv });
    expect(readProfilesRegistry({ env }).profiles).not.toContainEqual(
      expect.objectContaining({ name: "scratch" }),
    );
  });

  it("never rewrites the runtime marker after refreshing stops, and keeps it until stop", () => {
    // Shutdown stops refreshing once the runtime is marked exited. Each
    // refresh is a synchronous main-thread write, and a Windows close was
    // captured blocked in exactly that write while Electron's quit waited.
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      fc.assert(
        fc.property(
          fc.integer({ min: 0, max: 4 }),
          fc.integer({ min: 1, max: 6 }),
          (ticksBeforeStop, ticksAfterStop) => {
            const { env } = createRoot();
            ensureNamedProfileExists("scratch", { env });
            let clock = 1_000;
            const heartbeat = startProfileRuntimeHeartbeat("scratch", {
              env,
              instanceId: "refresh-owner",
              intervalMs: 10_000,
              now: () => clock,
              processId: process.pid,
            });
            const heartbeatAt = () =>
              (JSON.parse(fs.readFileSync(heartbeat.markerPath, "utf8")) as {
                heartbeatAt: number;
              }).heartbeatAt;
            try {
              for (let tick = 0; tick < ticksBeforeStop; tick += 1) {
                clock += 10_000;
                vi.advanceTimersByTime(10_000);
                expect(heartbeatAt()).toBe(clock);
              }
              heartbeat.stopRefreshing();
              const lastWrite = heartbeatAt();
              for (let tick = 0; tick < ticksAfterStop; tick += 1) {
                clock += 10_000;
                vi.advanceTimersByTime(10_000);
              }
              expect(vi.getTimerCount()).toBe(0);
              expect(heartbeatAt()).toBe(lastWrite);
            } finally {
              heartbeat.stop();
            }
            expect(fs.existsSync(heartbeat.markerPath)).toBe(false);
          },
        ),
        { numRuns: 25 },
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("matches identity-aware runtime markers by PID, instance, and start time", () => {
    const { env } = createRoot();
    ensureNamedProfileExists("scratch", { env });
    const identity = {
      instanceId: "runtime-v2-owner",
      processId: process.pid,
      startedAt: 1_000,
    };
    const heartbeat = startProfileRuntimeHeartbeat("scratch", {
      env,
      instanceId: identity.instanceId,
      intervalMs: 60_000,
      now: () => 2_000,
      processId: identity.processId,
      startedAt: identity.startedAt,
    });

    try {
      expect(isProfileRuntimeIdentityLive("scratch", identity, {
        env,
        now: 2_000,
      })).toBe(true);
      expect(isProfileRuntimeIdentityLive("scratch", {
        ...identity,
        startedAt: identity.startedAt + 1,
      }, {
        env,
        now: 2_000,
      })).toBe(false);
      expect(isProfileRuntimeIdentityLive("scratch", {
        ...identity,
        instanceId: "runtime-v2-recycled",
      }, {
        env,
        now: 2_000,
      })).toBe(false);
    } finally {
      heartbeat.stop();
    }
  });

  it("checks one identity-aware lease holder without reading sibling heartbeat files", () => {
    const { env } = createRoot();
    const identity = { instanceId: "runtime-v2-holder", processId: process.pid, startedAt: 1_000 };
    const markers = [identity.instanceId, "runtime-v2-sibling"].map(instanceId =>
      startProfileRuntimeHeartbeat("scratch", { env, ...identity, instanceId, now: () => 2_000 }));
    const read = vi.spyOn(fs, "readFileSync");
    const list = vi.spyOn(fs, "readdirSync");
    try {
      expect(isProfileRuntimeIdentityLive("scratch", identity, { env, now: 2_000 })).toBe(true);
      expect(read.mock.calls.map(([file]) => file)).toEqual([markers[0].markerPath]);
      expect(list).not.toHaveBeenCalled();
    } finally {
      read.mockRestore();
      list.mockRestore();
      for (const marker of markers) marker.stop();
    }
  });

  it("waits for a heartbeat rename before treating its process as a live profile", () => {
    const { env } = createRoot();
    const heartbeat = startProfileRuntimeHeartbeat("scratch", { env, now: () => 2_000 });
    const pending = heartbeat.markerPath + "." + process.pid + ".tmp";
    try {
      fs.renameSync(heartbeat.markerPath, pending);
      expect(findLiveProfileRuntimeMarkers("scratch", { env, now: 2_000 })).toEqual([]);
      fs.renameSync(pending, heartbeat.markerPath);
      expect(findLiveProfileRuntimeMarkers("scratch", { env, now: 2_000 })).toHaveLength(1);
    } finally {
      heartbeat.stop();
    }
  });

  it("bounds legacy PID matching by the runtime marker lifetime", () => {
    const { env } = createRoot();
    ensureNamedProfileExists("scratch", { env });
    const heartbeat = startProfileRuntimeHeartbeat("scratch", {
      env,
      instanceId: "legacy-marker-id",
      intervalMs: 60_000,
      now: () => 2_000,
      processId: process.pid,
      startedAt: 1_000,
    });
    const legacyIdentity = {
      instanceId: "unrelated-legacy-db-id",
      processId: process.pid,
      startedAt: 500,
    };

    try {
      expect(isProfileRuntimeIdentityLive("scratch", legacyIdentity, {
        env,
        now: 2_000,
      })).toBe(true);
      expect(isProfileRuntimeIdentityLive("scratch", legacyIdentity, {
        env,
        now: 47_001,
      })).toBe(false);
    } finally {
      heartbeat.stop();
    }
  });

  it("requests focus only for profiles with a live runtime heartbeat", () => {
    const { env } = createRoot();
    ensureNamedProfileExists("scratch", { env });

    expect(requestProfileInstanceFocus("scratch", { env })).toBe(false);

    const heartbeat = startProfileRuntimeHeartbeat("scratch", {
      env,
      intervalMs: 60_000,
      processId: process.pid,
    });
    try {
      expect(requestProfileInstanceFocus("scratch", { env })).toBe(true);
    } finally {
      heartbeat.stop();
    }
  });

  describe("resolveProfileBootDecision", () => {
    it("returns no-profile-configured on a brand-new PWRAGENT_HOME", () => {
      const { env } = createRoot();
      // Fresh root: no profiles.toml, no default/ dir, no env override.
      // Old behavior would silently mkdir default/ — now we return the
      // tagged union so the bootstrap can pop the wizard instead.
      const decision = resolveProfileBootDecision({ env });
      expect(decision).toEqual({ kind: "no-profile-configured" });
    });

    it("returns missing-named-profile when PWRAGENT_PROFILE names a non-existent profile", () => {
      const { env } = createRoot();
      const decision = resolveProfileBootDecision({
        env: { ...env, [PWRAGENT_PROFILE_ENV]: "Ghost Profile" },
      });
      expect(decision).toEqual({
        kind: "missing-named-profile",
        requestedName: "ghost-profile",
        source: "env",
      });
    });

    it("returns missing-named-profile (source=cli) for a --profile flag on a missing profile", () => {
      const { env } = createRoot();
      const decision = resolveProfileBootDecision({
        env,
        argv: ["PwrAgent", "--profile", "Ghost Profile"],
      });
      expect(decision).toEqual({
        kind: "missing-named-profile",
        requestedName: "ghost-profile",
        source: "cli",
      });
    });

    it("returns open when --profile names an existing profile", () => {
      const { env, root } = createRoot();
      ensureNamedProfileExists("dev", { env });
      const decision = resolveProfileBootDecision({
        env,
        argv: ["PwrAgent", "--profile", "dev"],
      });
      expect(decision).toEqual({
        kind: "open",
        profileName: "dev",
        profileDir: path.join(root, "profiles", "dev"),
        source: "cli",
      });
    });

    it("returns missing-default-profile when profiles.toml points at a deleted profile", () => {
      const { env, root } = createRoot();
      ensureNamedProfileExists("dev", { env });
      setDefaultProfileName("dev", { env });
      // Operator manually removed the profile dir, but the registry
      // still has dev as default. Old behavior would happily return
      // "dev" and try to use the missing dir; now we surface the
      // mismatch so the wizard can ask "set up dev again, or pick
      // something else?".
      fs.rmSync(path.join(root, "profiles", "dev"), { recursive: true, force: true });
      const decision = resolveProfileBootDecision({ env });
      expect(decision).toEqual({
        kind: "missing-default-profile",
        configuredName: "dev",
      });
    });

    it("honors a pre-existing default/ dir as migration (no registry entry needed)", () => {
      const { env, root } = createRoot();
      // Simulate an install that pre-dates #524: default/ exists on
      // disk, profiles.toml is either missing or has no default_profile.
      // The pre-#524 behavior was "fall back to default" — we keep
      // that on the migration path so existing operators aren't sent
      // through the wizard on upgrade.
      fs.mkdirSync(path.join(root, "profiles", "default", "state"), { recursive: true });
      const decision = resolveProfileBootDecision({ env });
      expect(decision).toEqual({
        kind: "open",
        profileName: "default",
        profileDir: path.join(root, "profiles", "default"),
        source: "migration",
      });
    });

    it("PWRAGENT_PROFILE_AUTO_CREATE=1 turns missing-named into open for E2E", () => {
      const { env, root } = createRoot();
      const decision = resolveProfileBootDecision({
        env: {
          ...env,
          [PWRAGENT_PROFILE_ENV]: "ephemeral",
          [PWRAGENT_PROFILE_AUTO_CREATE_ENV]: "1",
        },
      });
      expect(decision).toEqual({
        kind: "open",
        profileName: "ephemeral",
        profileDir: path.join(root, "profiles", "ephemeral"),
        source: "env",
      });
    });

    it("PWRAGENT_PROFILE_AUTO_CREATE=1 turns no-profile-configured into a default open", () => {
      const { env, root } = createRoot();
      const decision = resolveProfileBootDecision({
        env: { ...env, [PWRAGENT_PROFILE_AUTO_CREATE_ENV]: "1" },
      });
      expect(decision).toEqual({
        kind: "open",
        profileName: "default",
        profileDir: path.join(root, "profiles", "default"),
        source: "migration",
      });
    });

    it("CLI flag wins over env var, even when env names an existing profile", () => {
      const { env } = createRoot();
      ensureNamedProfileExists("envchoice", { env });
      const decision = resolveProfileBootDecision({
        env: { ...env, [PWRAGENT_PROFILE_ENV]: "envchoice" },
        argv: ["PwrAgent", "--profile", "clichoice"],
      });
      expect(decision).toMatchObject({
        kind: "missing-named-profile",
        requestedName: "clichoice",
        source: "cli",
      });
    });

    it("normalizes arbitrary names from CLI before deciding existence", () => {
      const { env } = createRoot();
      expect(
        resolveProfileBootDecision({
          env,
          argv: ["PwrAgent", "--profile", "Bad Name"],
        }),
      ).toMatchObject({
        kind: "missing-named-profile",
        requestedName: "bad-name",
      });
    });

    it("rejects env names that cannot normalize to a profile id", () => {
      const { env } = createRoot();
      expect(() =>
        resolveProfileBootDecision({
          env: { ...env, [PWRAGENT_PROFILE_ENV]: "!!!" },
        }),
      ).toThrow(/must contain at least one letter or number/);
    });

    it("ignores a stale .bootstrap/ dir — only profiles/ counts for decisions", () => {
      const { env } = createRoot();
      // A previous wizard session crashed without graduating; .bootstrap/
      // is left over on disk. The decision must NOT treat it as a
      // profile — otherwise a single failed wizard run would forever
      // suppress the fresh-install wizard on subsequent launches.
      ensureBootstrapProfileDir({ env });
      const decision = resolveProfileBootDecision({ env });
      expect(decision).toEqual({ kind: "no-profile-configured" });
    });
  });

  describe("bootstrap profile (.bootstrap/)", () => {
    it("resolves to a sibling of profiles/, not a child", () => {
      const { env, root } = createRoot();
      expect(resolveBootstrapProfileDir({ env })).toBe(path.join(root, ".bootstrap"));
      expect(resolveBootstrapProfilePath("config.toml", { env })).toBe(
        path.join(root, ".bootstrap", "config.toml"),
      );
    });

    it("seeds onboarding with ACP providers disabled until the operator enables them", () => {
      const { env, root } = createRoot();
      const result = ensureBootstrapProfileDir({ env });
      expect(result.created).toBe(true);
      expect(result.profileDir).toBe(path.join(root, ".bootstrap"));

      const configPath = path.join(root, ".bootstrap", "config.toml");
      const tables = parseTomlTables(fs.readFileSync(configPath, "utf8"), configPath);
      // Without the marker the wizard wouldn't fire — it gates on
      // onboarding.completed === false. Bootstrap profile MUST look
      // like a fresh real profile to the wizard's perspective.
      expect(tables.onboarding?.completed).toBe(false);
      const acpDefaults = Object.fromEntries(
        Object.entries(tables)
          .filter(([name]) => name.startsWith("acp_agents."))
          .map(([name, table]) => [name, table.enabled]),
      );
      expect(acpDefaults).toEqual({
        "acp_agents.antigravity": false,
        "acp_agents.gemini": false,
        "acp_agents.grok": false,
        "acp_agents.kimi": false,
        "acp_agents.opencode": false,
        "acp_agents.qwen": false,
      });
      expect(fs.existsSync(path.join(root, ".bootstrap", "state"))).toBe(true);
    });

    it("ensureBootstrapProfileDir is idempotent and does not stomp an in-flight config.toml", () => {
      const { env, root } = createRoot();
      ensureBootstrapProfileDir({ env });
      const configPath = path.join(root, ".bootstrap", "config.toml");
      // Wizard wrote some choices mid-flow. A second ensure call
      // (e.g. operator quit + relaunch without graduating) must
      // preserve them — the marker is only seeded on first creation.
      fs.writeFileSync(configPath, "[general]\n[appearance]\ntheme = \"dark\"\n", "utf8");
      const second = ensureBootstrapProfileDir({ env });
      expect(second.created).toBe(false);
      expect(fs.readFileSync(configPath, "utf8")).toContain('theme = "dark"');
    });

    it("backfills missing ACP defaults without overwriting existing choices", () => {
      const { env, root } = createRoot();
      const configPath = path.join(root, ".bootstrap", "config.toml");
      fs.mkdirSync(path.dirname(configPath), { recursive: true });
      fs.writeFileSync(
        configPath,
        [
          "[onboarding]",
          "completed = false",
          "",
          "[acp_agents.gemini]",
          "enabled = true",
          "",
          "[acp_agents.kimi]",
          'cli_path = "/opt/kimi"',
          "",
        ].join("\n"),
        "utf8",
      );

      ensureBootstrapProfileDir({ env });

      const contents = fs.readFileSync(configPath, "utf8");
      expect(contents).toContain("[acp_agents.gemini]\nenabled = true");
      expect(contents).toContain(
        '[acp_agents.kimi]\ncli_path = "/opt/kimi"\nenabled = false',
      );
      expect(contents).toContain("[acp_agents.grok]\nenabled = false");
      expect(contents).toContain("[acp_agents.qwen]\nenabled = false");
    });

    it("cleanupBootstrapProfile removes the dir; subsequent existence check is false", () => {
      const { env, root } = createRoot();
      ensureBootstrapProfileDir({ env });
      expect(bootstrapProfileExists({ env })).toBe(true);
      cleanupBootstrapProfile({ env });
      expect(bootstrapProfileExists({ env })).toBe(false);
      expect(fs.existsSync(path.join(root, ".bootstrap"))).toBe(false);
    });

    it("cleanupBootstrapProfile is a no-op when the dir doesn't exist", () => {
      const { env } = createRoot();
      expect(bootstrapProfileExists({ env })).toBe(false);
      // Should not throw.
      cleanupBootstrapProfile({ env });
    });

    it("bootstrap dir is NOT enumerated by profiles registry / listing", () => {
      const { env } = createRoot();
      ensureBootstrapProfileDir({ env });
      ensureNamedProfileExists("dev", { env });
      const registry = readProfilesRegistry({ env });
      // The registry tracks `profiles/`-style entries via explicit
      // writes through ensureNamedProfileExists / setDefaultProfileName.
      // `.bootstrap/` lives outside `profiles/` and is never added,
      // so a listing shows only the real profile.
      expect(registry.profiles.map((entry) => entry.name)).toEqual(["dev"]);
    });
  });

  it("consumes profile focus requests and invokes the focus callback", () => {
    const { env } = createRoot();
    ensureNamedProfileExists("scratch", { env });
    const heartbeat = startProfileRuntimeHeartbeat("scratch", {
      env,
      intervalMs: 60_000,
      processId: process.pid,
    });
    const onFocus = vi.fn();

    try {
      expect(requestProfileInstanceFocus("scratch", { env })).toBe(true);
      const watcher = startProfileFocusRequestWatcher("scratch", {
        env,
        intervalMs: 60_000,
        onFocus,
      });
      try {
        expect(onFocus).toHaveBeenCalledOnce();
      } finally {
        watcher.stop();
      }
    } finally {
      heartbeat.stop();
    }
  });

  it("updates the cached active profile name during in-process bootstrap graduation", () => {
    const { env, root } = createRoot();
    ensureNamedProfileExists("work", { env });
    vi.stubEnv(PWRAGENT_HOME_ENV, root);
    vi.stubEnv(PWRAGENT_PROFILE_ENV, "");

    expect(resolveActiveProfileName()).toBe("default");
    expect(setActiveProfileNameForBootstrapGraduation("Work")).toBe("work");
    expect(resolveActiveProfileName()).toBe("work");
    expect(process.env[PWRAGENT_PROFILE_ENV]).toBe("work");
  });

  it("stamps rendererReadyAt on the profile runtime marker when markRendererReady is called", () => {
    const { env } = createRoot();
    ensureNamedProfileExists("ready-check", { env });
    let now = 1_000_000;
    const heartbeat = startProfileRuntimeHeartbeat("ready-check", {
      env,
      intervalMs: 60_000,
      now: () => now,
      processId: process.pid,
    });
    try {
      const before = findLiveProfileRuntimeMarkers("ready-check", { env, now });
      expect(before).toHaveLength(1);
      expect(before[0]?.rendererReadyAt).toBeUndefined();

      now += 250;
      heartbeat.markRendererReady();

      const after = findLiveProfileRuntimeMarkers("ready-check", { env, now });
      expect(after).toHaveLength(1);
      expect(after[0]?.rendererReadyAt).toBe(1_000_250);
    } finally {
      heartbeat.stop();
    }
  });

  it.each([
    { recordsRendererReady: true, expected: true },
    { recordsRendererReady: false, expected: undefined },
    { recordsRendererReady: undefined, expected: undefined },
  ])(
    "round-trips recordsRendererReady=$recordsRendererReady through the runtime marker",
    ({ recordsRendererReady, expected }) => {
      const { env } = createRoot();
      ensureNamedProfileExists("records-check", { env });
      const heartbeat = startProfileRuntimeHeartbeat("records-check", {
        env,
        intervalMs: 60_000,
        processId: process.pid,
        recordsRendererReady,
      });
      try {
        const markers = findLiveProfileRuntimeMarkers("records-check", { env });
        expect(markers).toHaveLength(1);
        expect(markers[0]?.recordsRendererReady).toBe(expected);
      } finally {
        heartbeat.stop();
      }
    },
  );
});
