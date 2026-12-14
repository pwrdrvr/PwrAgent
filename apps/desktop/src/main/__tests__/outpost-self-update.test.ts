import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FederationRouter } from "@pwragent/federation/federation-router";
import {
  FEDERATION_PROTOCOL_VERSION,
  OUTPOST_SELF_UPDATE_CAPABILITY,
  OUTPOST_SELF_UPDATE_METHOD,
} from "@pwragent/shared/contracts/federation";
import { collectFederationHostInfo } from "../federation/federation-host-info";
import {
  detectOutpostInstallEnvironment,
  registerOutpostSelfUpdate,
  resolveNpmInstallPrefixFromPath,
} from "../federation/outpost-self-update";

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
      env: {},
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

    expect(detectOutpostInstallEnvironment({
      env: {},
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
});
