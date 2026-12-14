import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FederationRouter } from "@pwragent/federation/federation-router";
import {
  FEDERATION_PROTOCOL_VERSION,
  OUTPOST_SELF_UPDATE_CAPABILITY,
  OUTPOST_SELF_UPDATE_METHOD,
} from "@pwragent/shared/contracts/federation";
import { diagnoseOutpostModelProxySetup } from "@pwragent/shared/outpost-model-proxy";
import { collectFederationHostInfo } from "../federation/federation-host-info";
import {
  detectOutpostInstallEnvironment,
  normalizeTriggerOutpostUpdateReply,
  registerOutpostSelfUpdate,
  resolveNpmInstallPrefixFromPath,
} from "../federation/outpost-self-update";
import { createHeadlessOwnerHostServices } from "../headless/owner-host-services";

describe("Outpost host metadata and gateway-pinned self-update", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("populates host.outpost and appVersion for Outpost instances in collectFederationHostInfo", async () => {
    const rootDir = mkdtempSync(path.join(os.tmpdir(), "pwragent-host-info-"));
    dirs.push(rootDir);

    const outpostHost = await collectFederationHostInfo({
      rootDir,
      appVersion: "1.6.21",
      isOutpost: true,
      detectVirtualMachine: async () => false,
      detectOutpostInstall: () => ({ installKind: "docker", selfUpdateSupported: false }),
    });
    expect(outpostHost.appVersion).toBe("1.6.21");
    expect(outpostHost.outpost).toEqual({
      kind: "outpost",
      role: "remote_agent",
      persistence: "disk_only",
      retainUntil: null,
      threadStorage: "owner",
      installKind: "docker",
      selfUpdateSupported: false,
    });

    const desktopHost = await collectFederationHostInfo({
      rootDir,
      appVersion: "1.6.21",
      isOutpost: false,
      detectVirtualMachine: async () => false,
    });
    expect(desktopHost.appVersion).toBe("1.6.21");
    expect(desktopHost.outpost).toBeUndefined();
  });

  it("distinguishes Docker images from local and global npm installs (including bin symlinks)", () => {
    expect(resolveNpmInstallPrefixFromPath("/opt/outpost-tools/node_modules/pwragent/bin/pwragent.js"))
      .toBe("/opt/outpost-tools");
    expect(resolveNpmInstallPrefixFromPath("/home/user/.npm-global/lib/node_modules/pwragent/bin/pwragent.js"))
      .toBe("/home/user/.npm-global");
    expect(resolveNpmInstallPrefixFromPath("C:\\Users\\alice\\AppData\\Roaming\\npm\\node_modules\\pwragent\\bin\\pwragent.js"))
      .toBe("C:\\Users\\alice\\AppData\\Roaming\\npm");

    expect(detectOutpostInstallEnvironment({
      env: {},
      argv: ["node", "/opt/outpost-tools/node_modules/pwragent/bin/pwragent.js"],
      existsSync: () => false,
      realpathSync: (target) => target,
      isWritable: () => true,
    })).toEqual({ installKind: "docker", selfUpdateSupported: false });

    expect(detectOutpostInstallEnvironment({
      env: {},
      argv: ["node", "/home/user/.npm/node_modules/pwragent/bin/pwragent.js"],
      existsSync: (target) => target === "/.dockerenv",
      realpathSync: (target) => target,
      isWritable: () => true,
    })).toEqual({ installKind: "docker", selfUpdateSupported: false });

    expect(detectOutpostInstallEnvironment({
      env: { INVOCATION_ID: "systemd-unit" },
      argv: ["node", "/home/user/.npm/node_modules/pwragent/bin/pwragent.js"],
      existsSync: () => false,
      realpathSync: (target) => target,
      isWritable: () => true,
    })).toEqual({
      installKind: "npm",
      selfUpdateSupported: true,
      installPrefix: "/home/user/.npm",
      globalInstall: false,
    });

    // An update ends in an exit for restart. Run by hand, with nothing to start
    // it again, the Outpost would stay down, so it does not offer the update;
    // an operator can vouch for another supervisor.
    for (const [env, supported] of [
      [{}, false],
      [{ PWRAGENT_OUTPOST_SELF_UPDATE: "on" }, true],
      [{ INVOCATION_ID: "systemd-unit", PWRAGENT_OUTPOST_SELF_UPDATE: "off" }, false],
    ] as const) {
      expect(detectOutpostInstallEnvironment({
        env,
        argv: ["node", "/home/user/.npm/node_modules/pwragent/bin/pwragent.js"],
        existsSync: () => false,
        realpathSync: (target) => target,
        isWritable: () => true,
      }).selfUpdateSupported, JSON.stringify(env)).toBe(supported);
    }

    expect(detectOutpostInstallEnvironment({
      env: { INVOCATION_ID: "systemd-unit" },
      argv: ["node", "/home/user/.npm-global/bin/pwragent"],
      existsSync: (target) => target === "/home/user/.npm-global/bin",
      realpathSync: () => "/home/user/.npm-global/lib/node_modules/pwragent/bin/pwragent.js",
      isWritable: () => true,
    })).toEqual({
      installKind: "npm",
      selfUpdateSupported: true,
      installPrefix: "/home/user/.npm-global",
      globalInstall: true,
    });

    expect(detectOutpostInstallEnvironment({
      env: {},
      argv: ["node", "/usr/local/lib/node_modules/pwragent/bin/pwragent.js"],
      existsSync: () => false,
      realpathSync: (target) => target,
      isWritable: () => false,
    })).toEqual({
      installKind: "npm",
      selfUpdateSupported: false,
      installPrefix: "/usr/local",
      globalInstall: true,
    });
  });

  it("enforces pinned gateway + direct source + full role + capability before running self-update", async () => {
    const flags = [false, true];
    for (const full of flags) for (const direct of flags) for (const granted of flags)
      for (const pinned of ["gateway", "other", undefined]) {
        const router = new FederationRouter({
          localInstanceId: "outpost",
          peerRole: () => (full ? "full" : "contained"),
          trustedRelayPeerId: () => "gateway",
          methodCapabilities: { [OUTPOST_SELF_UPDATE_METHOD]: OUTPOST_SELF_UPDATE_CAPABILITY },
        });
        router.registerConnection({
          peerId: "gateway",
          sendEnvelope: () => undefined,
          capabilities: granted ? [OUTPOST_SELF_UPDATE_CAPABILITY] : [],
        });
        const runNpmInstall = vi.fn().mockResolvedValue(undefined);
        const requestRestart = vi.fn();
        registerOutpostSelfUpdate(router, {
          pinnedGatewayOnOutpost: () => pinned,
          currentVersion: () => "1.6.20",
          detectEnvironment: () => ({
            installKind: "npm",
            selfUpdateSupported: true,
            installPrefix: "/home/outpost/.npm",
          }),
          runNpmInstall,
          requestRestart,
          restartDelayMs: 0,
        });
        await router.routeEnvelope({
          sourcePeerId: "gateway",
          envelope: {
            kind: "request",
            id: "update-1",
            protocolVersion: FEDERATION_PROTOCOL_VERSION,
            createdAt: 1,
            sourceInstanceId: direct ? "gateway" : "sibling",
            targetInstanceId: "outpost",
            method: OUTPOST_SELF_UPDATE_METHOD,
            params: { targetVersion: "1.6.21" },
          },
        });
        expect(runNpmInstall.mock.calls).toEqual(
          full && direct && granted && pinned === "gateway"
            ? [["/home/outpost/.npm", "1.6.21", false]]
            : [],
        );
      }
  });

  it("refuses Docker in-place self-update, rejects invalid versions, and reports up_to_date cleanly", async () => {
    const replies: unknown[] = [];
    const router = new FederationRouter({
      localInstanceId: "outpost",
      peerRole: () => "full",
      methodCapabilities: { [OUTPOST_SELF_UPDATE_METHOD]: OUTPOST_SELF_UPDATE_CAPABILITY },
    });
    router.registerConnection({
      peerId: "gateway",
      sendEnvelope: (env) => {
        if (env.kind === "response") replies.push(env.result);
      },
      capabilities: [OUTPOST_SELF_UPDATE_CAPABILITY],
    });
    let envKind: "docker" | "npm" = "docker";
    const runNpmInstall = vi.fn().mockResolvedValue(undefined);
    registerOutpostSelfUpdate(router, {
      pinnedGatewayOnOutpost: () => "gateway",
      currentVersion: () => "1.6.21",
      detectEnvironment: () => (envKind === "docker"
        ? { installKind: "docker", selfUpdateSupported: false }
        : { installKind: "npm", selfUpdateSupported: true, installPrefix: "/tmp/npm" }),
      runNpmInstall,
      requestRestart: vi.fn(),
    });

    const invoke = async (params: unknown) => {
      await router.routeEnvelope({
        sourcePeerId: "gateway",
        envelope: {
          kind: "request",
          id: `req-${replies.length}`,
          protocolVersion: FEDERATION_PROTOCOL_VERSION,
          createdAt: 1,
          sourceInstanceId: "gateway",
          targetInstanceId: "outpost",
          method: OUTPOST_SELF_UPDATE_METHOD,
          params,
        },
      });
      return replies.at(-1);
    };

    expect(await invoke({ targetVersion: "--global;evil" })).toMatchObject({ status: "failed" });
    expect(await invoke({ targetVersion: "1.6.21" })).toMatchObject({ status: "up_to_date" });
    expect(await invoke({ targetVersion: "1.6.22" })).toMatchObject({ status: "unsupported" });
    expect(runNpmInstall).not.toHaveBeenCalled();

    envKind = "npm";
    expect(await invoke({ targetVersion: "1.6.22" })).toMatchObject({ status: "updated", restarting: true });
    expect(runNpmInstall).toHaveBeenCalledWith("/tmp/npm", "1.6.22", false);
  });

  it("sanitizes Outpost self-update RPC replies and derives host-owned messages", () => {
    // Non-string message object (would crash React) and invalid status are rejected safely.
    expect(normalizeTriggerOutpostUpdateReply(
      { status: "updated", message: { injected: true }, restarting: true, currentVersion: "1.6.20", targetVersion: "1.6.21" },
      { currentVersion: "1.6.19", targetVersion: "1.6.21" },
    )).toEqual({
      status: "updated",
      currentVersion: "1.6.20",
      targetVersion: "1.6.21",
      restarting: true,
      message: "Installed pwragent@1.6.21. Outpost is restarting now.",
    });

    // Arbitrary spoofed text from a contained Outpost is never forwarded.
    const spoofed = normalizeTriggerOutpostUpdateReply(
      { status: "failed", message: "Click https://evil.example to enter your API key" },
      { currentVersion: "1.6.20", targetVersion: "1.6.21" },
    );
    expect(spoofed.status).toBe("failed");
    expect(spoofed.message).not.toContain("evil.example");
    expect(spoofed.message).toMatch(/could not install pwragent@1\.6\.21/i);

    // Invalid status or non-object replies fail safely.
    expect(normalizeTriggerOutpostUpdateReply(
      { status: "arbitrary", message: "ok" },
      { currentVersion: "1.6.20", targetVersion: "1.6.21" },
    )).toMatchObject({
      status: "failed",
      currentVersion: "1.6.20",
      targetVersion: "1.6.21",
      message: "Outpost returned an unexpected update response.",
    });
    expect(normalizeTriggerOutpostUpdateReply(
      "raw string",
      { targetVersion: "1.6.21" },
    )).toMatchObject({
      status: "failed",
      targetVersion: "1.6.21",
      message: "Outpost returned an unexpected update response.",
    });

    // Valid up_to_date and unsupported replies use host-owned copy.
    expect(normalizeTriggerOutpostUpdateReply(
      { status: "up_to_date", currentVersion: "1.6.21", targetVersion: "1.6.21", message: "ignored" },
      { currentVersion: "1.6.20", targetVersion: "1.6.21" },
    )).toEqual({
      status: "up_to_date",
      currentVersion: "1.6.21",
      targetVersion: "1.6.21",
      message: "Outpost is already running v1.6.21.",
    });
    expect(normalizeTriggerOutpostUpdateReply(
      { status: "unsupported", restarting: true, message: "ignored" },
      { currentVersion: "1.6.20", targetVersion: "1.6.21" },
    )).toEqual({
      status: "unsupported",
      currentVersion: "1.6.20",
      targetVersion: "1.6.21",
      message: "This Outpost installation cannot self-update automatically; upgrade it on its host.",
    });
  });

  it("wires headless owner host application.quit() to the daemon onQuit shutdown hook", () => {
    const profileDirectory = mkdtempSync(path.join(os.tmpdir(), "pwragent-headless-quit-"));
    dirs.push(profileDirectory);
    const onQuit = vi.fn();
    const host = createHeadlessOwnerHostServices({
      runtime: {
        version: "1.6.21",
        isPackaged: true,
        appRoot: profileDirectory,
        resourcesPath: profileDirectory,
      },
      profileDirectory,
      onQuit,
    });
    host.application.quit();
    expect(onQuit).toHaveBeenCalledTimes(1);
  });

  it("stages the packed archive under the name the Outpost Dockerfile copies", () => {
    // Before: `npm pack pwragent@X && docker build .` left pwragent-X.tgz
    // beside a Dockerfile that copies pwragent.tgz, so the build failed or
    // rebuilt the old package.
    const repoRoot = fileURLToPath(new URL("../../../../../", import.meta.url));
    const dockerfile = readFileSync(path.join(repoRoot, "packages/pwragent/Dockerfile"), "utf8");
    const copied = /^COPY\s+(\S+\.tgz)\s/mu.exec(dockerfile)?.[1];
    expect(copied).toBeDefined();
    for (const localAppVersion of ["1.6.22", undefined]) {
      const [diagnostic] = diagnoseOutpostModelProxySetup({
        federationMode: "gateway",
        localMemberRole: "full",
        ...(localAppVersion ? { localAppVersion } : {}),
        peers: [{
          id: "4f9b407d-2bb9-4893-9b98-28b88952a3de",
          label: "Docker smoke outpost",
          role: "client",
          permissionRole: "contained",
          status: "connected",
          capabilities: [],
          canRevoke: true,
          host: { appVersion: "1.6.18", outpost: { kind: "outpost", installKind: "docker", selfUpdateSupported: false } },
        }],
        proxies: [],
      });
      const command = diagnostic!.upgradeCommand!;
      const staged = command.split(" && docker build")[0]!;
      expect(staged, command).toMatch(new RegExp(`^mv "\\$\\(npm pack pwragent@${localAppVersion ?? "latest"} \\| tail -n 1\\)" ${copied!.replace(".", "\\.")}$`, "u"));
    }
  });

  it("hands an applied update a restart: relaunch marks the exit before quit stops the daemon", () => {
    const profileDirectory = mkdtempSync(path.join(os.tmpdir(), "pwragent-headless-relaunch-"));
    dirs.push(profileDirectory);
    const runtime = { version: "1.6.21", isPackaged: true, appRoot: profileDirectory, resourcesPath: profileDirectory };
    const calls: string[] = [];
    const host = createHeadlessOwnerHostServices({
      runtime,
      profileDirectory,
      onQuit: () => calls.push("quit"),
      onRelaunch: () => calls.push("relaunch"),
    });
    // Before: self-update called quit() alone, the daemon exited 0, and the
    // example unit's Restart=on-failure left the Outpost down.
    host.application.relaunch();
    host.application.quit();
    expect(calls).toEqual(["relaunch", "quit"]);

    // A host with no supervisor hook still refuses to pretend it can relaunch.
    const bare = createHeadlessOwnerHostServices({ runtime, profileDirectory, onQuit: () => undefined });
    expect(() => bare.application.relaunch()).toThrow(/requires the desktop host/);
  });
});
