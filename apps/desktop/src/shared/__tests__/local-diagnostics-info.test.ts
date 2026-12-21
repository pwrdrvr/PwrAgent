import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppMetadata } from "../app-metadata";
import {
  buildLocalThreadDiagnosticsInfo,
  buildStarMapDiagnosticsInfo,
  buildTroubleshootingDiagnosticsInfo,
} from "../local-diagnostics-info";

const metadata: AppMetadata = {
  applicationName: "PwrAgent",
  applicationVersion: "1.2.3",
  buildIdentity: { kind: "packaged" },
  copyright: "Copyright © 2026 PwrDrvr LLC.",
  homepage: "https://pwragent.ai",
  documentationUrl: "https://pwragent.ai/docs/",
  electronVersion: "41.2.1",
  chromeVersion: "142.0.0.0",
  nodeVersion: "24.0.0",
  mainProcessId: 4100,
  rendererProcessId: 4101,
  activeProfileName: "personal",
  logFilePath: "/Users/operator/Library/Logs/PwrAgent/profile-personal.main.log",
  codexProfilePath: "/Users/operator/.codex/profiles/personal",
};

describe("local diagnostics info", () => {
  it("identifies pending startup before a thread ID exists", () => {
    const info = buildLocalThreadDiagnosticsInfo({
      backend: "codex", title: "Submitted task", projectPath: "C:/work/repo",
      startup: { operationId: "op-1", directoryKey: "repo", targetInstanceId: "owner-1", phase: "setup",
        submittedAt: 1_000, startedAt: 2_000, cwd: "C:/work/tree" },
    }, metadata);
    expect(info).toContain("Startup operation ID: op-1");
    expect(info).toContain("Startup target instance ID: owner-1");
    expect(info).toContain("Provider/backend: codex");
    expect(info).toContain("Thread title: Submitted task");
    expect(info).toContain("Startup worktree path: C:/work/tree");
    expect(info).toContain("Owner started at (UTC): 1970-01-01T00:00:02.000Z");
    expect(info).toContain("Thread ID: Unavailable");
  });
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-14T00:30:45.123-04:00"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    ["thread", buildLocalThreadDiagnosticsInfo],
    ["Star Map", buildStarMapDiagnosticsInfo],
  ])("includes the app version in %s diagnostics", (_surface, build) => {
    expect(build({}, metadata)).toContain("PwrAgent version: 1.2.3");
  });

  it("includes the app version in Troubleshooting diagnostics", () => {
    expect(buildTroubleshootingDiagnosticsInfo(metadata)).toContain("PwrAgent version: 1.2.3");
  });

  it.each([
    ["thread", () => buildLocalThreadDiagnosticsInfo({}, metadata)],
    ["Star Map", () => buildStarMapDiagnosticsInfo({}, metadata)],
    ["Troubleshooting", () => buildTroubleshootingDiagnosticsInfo(metadata)],
  ])("refreshes the UTC collection timestamp for each %s copy", (_surface, build) => {
    expect(build().split("\n")[0]).toBe(
      "Collected at (UTC): 2026-09-14T04:30:45.123Z",
    );

    vi.setSystemTime(new Date("2026-09-14T04:35:00.000Z"));

    expect(build().split("\n")[0]).toBe(
      "Collected at (UTC): 2026-09-14T04:35:00.000Z",
    );
  });

  it("captures the Star Map intake target when no thread exists yet", () => {
    expect(
      buildStarMapDiagnosticsInfo(
        {
          intakeTarget: {
            instanceId: "peer-harold-mbp-2018",
            label: "Harold-MBP-2018",
            federationTarget: {
              scope: "remote",
              instanceId: "peer-harold-mbp-2018",
            },
          },
        },
        metadata,
      ),
    ).toBe([
      "Collected at (UTC): 2026-09-14T04:30:45.123Z",
      "Surface: Federation Star Map",
      "PwrAgent version: 1.2.3",
      "PwrAgent build: Packaged",
      "Thread creation state: Intake open; no thread created yet",
      "Target instance ID: peer-harold-mbp-2018",
      "Target instance label: Harold-MBP-2018",
      "Federation routing target: remote:peer-harold-mbp-2018",
      "PwrAgent profile: personal",
      "Main process PID: 4100",
      "Renderer process PID: 4101",
      "PwrAgent log path: /Users/operator/Library/Logs/PwrAgent/profile-personal.main.log",
      "Codex profile path: /Users/operator/.codex/profiles/personal",
    ].join("\n"));
  });

  it("keeps local thread diagnostics focused on the thread and support paths", () => {
    expect(
      buildLocalThreadDiagnosticsInfo(
        {
          backend: "codex",
          projectPath: "/Users/operator/.codex/worktrees/abc/PwrAgent",
          threadId: "019ffc54-058f-7691-9325-c8805903b37b",
          title: "Fix handoff project paths and diagnostics",
        },
        metadata,
      ),
    ).toBe([
      "Collected at (UTC): 2026-09-14T04:30:45.123Z",
      "Thread ID: 019ffc54-058f-7691-9325-c8805903b37b",
      "Project directory/worktree path: /Users/operator/.codex/worktrees/abc/PwrAgent",
      "Provider/backend: codex",
      "Thread title: Fix handoff project paths and diagnostics",
      "PwrAgent version: 1.2.3",
      "PwrAgent build: Packaged",
      "PwrAgent profile: personal",
      "Main process PID: 4100",
      "Renderer process PID: 4101",
      "PwrAgent log path: /Users/operator/Library/Logs/PwrAgent/profile-personal.main.log",
      "Codex profile path: /Users/operator/.codex/profiles/personal",
    ].join("\n"));
  });

  it("identifies a remotely mounted thread and its federation owner", () => {
    const output = buildLocalThreadDiagnosticsInfo(
      {
        backend: "codex",
        federation: {
          ref: {
            backend: "codex",
            target: {
              scope: "remote",
              instanceId: "owner-instance",
            },
            threadId: "remote-thread",
          },
          instanceLabel: "Harold-MBP-M5-Max / default",
          peerStatus: "connected",
        },
        federationHealth: {
          enabled: true,
          role: "gateway",
          status: "connected",
          instanceId: "viewer-instance",
          peers: [{
            id: "owner-instance",
            label: "Harold-MBP-M5-Max",
            role: "client",
            status: "connected",
            capabilities: ["thread_navigation", "thread_detail"],
            profileName: "default",
            host: {
              hostname: "Harold-MBP-M5-Max.local",
              machineId: "machine-m5-max",
              platform: "darwin",
              osVersion: "25.0.0",
              arch: "arm64",
            },
          }],
        },
        projectPath: "/Users/operator/.codex/worktrees/remote/PwrAgent",
        threadId: "remote-thread",
        title: "Screenshot Drift on pwrlab-m4",
      },
      metadata,
    );

    expect(output).toContain("Thread ID: remote-thread");
    expect(output).toContain(
      "Project directory/worktree path: /Users/operator/.codex/worktrees/remote/PwrAgent",
    );
    expect(output).toContain([
      "Thread/view classification: Remote Thread Mounted in Local Viewer",
      "Owner-local diagnostics: Not available from this viewer; request them from the thread-owning machine if needed",
      "Federation mount provenance: Direct",
      "Thread owner federation instance ID: owner-instance",
      "Thread owner label: Harold-MBP-M5-Max / default",
      "Thread owner hostname: Harold-MBP-M5-Max.local",
      "Thread owner profile: default",
      "Thread owner status: connected",
      "Federation routing target: remote:owner-instance",
      "Federation source backend: codex",
      "Federation source thread ID: remote-thread",
      "Viewer PwrAgent version: 1.2.3",
      "Viewer PwrAgent build: Packaged",
      "Viewer PwrAgent profile: personal",
      "Viewer main process PID: 4100",
      "Viewer renderer process PID: 4101",
      "Viewer PwrAgent log path: /Users/operator/Library/Logs/PwrAgent/profile-personal.main.log",
    ].join("\n"));
    expect(output).not.toContain("machine ID");
    expect(output).not.toContain("OS version");
    expect(output).not.toContain("architecture");
    expect(output).not.toContain("Node version");
    expect(output).not.toContain("Unavailable");
  });

  it("omits remote owner details that were not advertised", () => {
    expect(
      buildLocalThreadDiagnosticsInfo(
        {
          backend: "codex",
          federation: {
            ref: {
              backend: "codex",
              target: {
                scope: "remote",
                instanceId: "owner-instance",
              },
              threadId: "remote-thread",
            },
            instanceLabel: "Remote Mac",
            derivedFromMountedParent: true,
          },
          federationWindowTarget: {
            scope: "remote",
            instanceId: "owner-instance",
          },
          threadId: "remote-thread",
          title: "Remote thread",
        },
        metadata,
      ),
    ).toContain([
      "Thread/view classification: Remote Thread in Remote Viewer",
      "Owner-local diagnostics: Not available from this viewer; request them from the thread-owning machine if needed",
      "Federation mount provenance: Derived from mounted parent",
      "Remote viewer target instance ID: owner-instance",
      "Thread owner federation instance ID: owner-instance",
      "Thread owner label: Remote Mac",
      "Federation routing target: remote:owner-instance",
      "Federation source backend: codex",
      "Federation source thread ID: remote-thread",
    ].join("\n"));
  });

  it("uses the remote viewer as owner for an unstamped direct thread", () => {
    const output = buildLocalThreadDiagnosticsInfo(
      {
        backend: "codex",
        federationHealth: {
          enabled: true,
          role: "gateway",
          status: "connected",
          instanceId: "local-viewer-instance",
          peers: [{
            id: "remote-viewer-instance",
            label: "Remote Viewer Mac",
            role: "client",
            status: "connected",
            capabilities: ["thread_navigation", "thread_detail"],
            profileName: "work",
            host: {
              hostname: "remote-viewer.local",
              platform: "darwin",
              osVersion: "25.0.0",
              arch: "arm64",
            },
          }],
        },
        federationWindowTarget: {
          scope: "remote",
          instanceId: "remote-viewer-instance",
        },
        projectPath: "/Users/remote/.codex/worktrees/direct/PwrAgent",
        threadId: "direct-remote-thread",
        title: "Direct remote thread",
      },
      metadata,
    );

    expect(output).toContain("Thread ID: direct-remote-thread");
    expect(output).toContain(
      "Project directory/worktree path: /Users/remote/.codex/worktrees/direct/PwrAgent",
    );
    expect(output).toContain([
      "Thread/view classification: Remote Thread in Remote Viewer",
      "Owner-local diagnostics: Not available from this viewer; request them from the thread-owning machine if needed",
      "Remote viewer target instance ID: remote-viewer-instance",
      "Remote viewer target label: Remote Viewer Mac",
      "Thread owner federation instance ID: remote-viewer-instance",
      "Thread owner label: Remote Viewer Mac",
      "Thread owner hostname: remote-viewer.local",
      "Thread owner profile: work",
      "Thread owner status: connected",
      "Federation routing target: remote:remote-viewer-instance",
      "Federation source backend: codex",
      "Federation source thread ID: direct-remote-thread",
      "Viewer PwrAgent version: 1.2.3",
      "Viewer PwrAgent build: Packaged",
      "Viewer PwrAgent profile: personal",
      "Viewer main process PID: 4100",
      "Viewer renderer process PID: 4101",
      "Viewer PwrAgent log path: /Users/operator/Library/Logs/PwrAgent/profile-personal.main.log",
    ].join("\n"));
  });

  it("identifies a transitive remote thread in a remote viewer", () => {
    const output = buildLocalThreadDiagnosticsInfo(
      {
        backend: "codex",
        federation: {
          ref: {
            backend: "codex",
            target: {
              scope: "remote",
              instanceId: "thread-owner-instance",
            },
            threadId: "remote-squared-thread",
          },
          instanceLabel: "Thread Owner Mac",
          derivedFromMountedParent: true,
        },
        federationWindowLabel: "Remote Viewer Mac / work",
        federationWindowTarget: {
          scope: "remote",
          instanceId: "remote-viewer-instance",
        },
        threadId: "remote-squared-thread",
        title: "Transitive remote thread",
      },
      metadata,
    );

    expect(output).toContain(
      "Thread/view classification: Remote² Thread in Remote Viewer",
    );
    expect(output).toContain(
      "Owner-local diagnostics: Not available from this viewer; request them from the thread-owning machine if needed",
    );
    expect(output).toContain(
      "Remote viewer target instance ID: remote-viewer-instance",
    );
    expect(output).toContain(
      "Remote viewer target label: Remote Viewer Mac / work",
    );
    expect(output).toContain(
      "Thread owner federation instance ID: thread-owner-instance",
    );
    expect(output).toContain("Viewer PwrAgent profile: personal");
    expect(output).toContain("Viewer main process PID: 4100");
  });

  it("formats the Troubleshooting payload with profile, PIDs, and log path", () => {
    expect(buildTroubleshootingDiagnosticsInfo(metadata)).toBe([
      "Collected at (UTC): 2026-09-14T04:30:45.123Z",
      "PwrAgent version: 1.2.3",
      "PwrAgent build: Packaged",
      "PwrAgent profile: personal",
      "Main process PID: 4100",
      "Renderer process PID: 4101",
      "PwrAgent log path: /Users/operator/Library/Logs/PwrAgent/profile-personal.main.log",
    ].join("\n"));
  });

  it.each([
    ["thread", (value: AppMetadata) => buildLocalThreadDiagnosticsInfo({}, value)],
    ["Star Map", (value: AppMetadata) => buildStarMapDiagnosticsInfo({}, value)],
    ["Troubleshooting", buildTroubleshootingDiagnosticsInfo],
  ])("includes development startup provenance in %s diagnostics", (_surface, build) => {
    const output = build({ ...metadata, buildIdentity: {
      kind: "development", appPath: "/repo/PwrAgent/apps/desktop", checkoutPath: "/repo/PwrAgent",
      branch: "fix/composer", commitSha: "1234567890abcdef1234567890abcdef12345678",
    } });
    expect(output).toContain([
      "PwrAgent version: 1.2.3",
      "PwrAgent build: Development",
      "PwrAgent development app path: /repo/PwrAgent/apps/desktop",
      "PwrAgent development checkout path: /repo/PwrAgent",
      "PwrAgent development branch (startup): fix/composer",
      "PwrAgent development commit SHA (startup): 1234567890abcdef1234567890abcdef12345678",
    ].join("\n"));
  });

  it("labels a detached development checkout and unavailable Git identity", () => {
    const detached = buildTroubleshootingDiagnosticsInfo({ ...metadata, buildIdentity: {
      kind: "development", appPath: "/repo/apps/desktop", checkoutPath: "/repo",
      detachedHead: true, commitSha: "1234567890abcdef1234567890abcdef12345678",
    } });
    expect(detached).toContain("PwrAgent development branch (startup): Detached HEAD");
    const untracked = buildTroubleshootingDiagnosticsInfo({ ...metadata, buildIdentity: {
      kind: "development", appPath: "/source-copy/apps/desktop",
    } });
    expect(untracked).toContain("PwrAgent development checkout path: Unavailable");
    expect(untracked).toContain("PwrAgent development branch (startup): Unavailable");
    expect(untracked).toContain("PwrAgent development commit SHA (startup): Unavailable");
    expect(buildTroubleshootingDiagnosticsInfo({ ...metadata, buildIdentity: undefined }))
      .toContain("PwrAgent build: Unavailable");
  });

  it("labels development build provenance as the viewer for a remote thread", () => {
    const output = buildLocalThreadDiagnosticsInfo({ federationWindowTarget: {
      scope: "remote", instanceId: "remote-viewer",
    } }, { ...metadata, buildIdentity: {
      kind: "development", appPath: "/repo/apps/desktop", checkoutPath: "/repo",
      branch: "viewer-branch", commitSha: "1234567890abcdef1234567890abcdef12345678",
    } });
    expect(output).toContain("Viewer PwrAgent version: 1.2.3");
    expect(output).toContain("Viewer PwrAgent build: Development");
    expect(output).toContain("Viewer PwrAgent development checkout path: /repo");
    expect(output).toContain("Viewer PwrAgent development branch (startup): viewer-branch");
    expect(output).not.toMatch(/^PwrAgent development/m);
  });

  it("omits unavailable renderer PIDs and labels unavailable paths", () => {
    expect(
      buildLocalThreadDiagnosticsInfo(
        {
          backend: "acp:grok",
          threadId: "thread-1",
          title: "No workspace",
        },
        {
          ...metadata,
          rendererProcessId: undefined,
          logFilePath: undefined,
          codexProfilePath: undefined,
        },
      ),
    ).toContain([
      "Main process PID: 4100",
      "PwrAgent log path: Unavailable",
      "Codex profile path: Unavailable",
    ].join("\n"));
  });

  it("includes remote owner and remote viewer build identity without exposing remote paths", () => {
    const output = buildLocalThreadDiagnosticsInfo(
      {
        backend: "codex",
        threadId: "thread-remote",
        federationWindowTarget: { scope: "remote", instanceId: "viewer-host" },
        federation: {
          ref: {
            backend: "codex",
            target: { scope: "remote", instanceId: "owner-host" },
            threadId: "thread-remote",
          },
          instanceLabel: "Owner Mac",
          peerStatus: "connected",
        },
        federationHealth: {
          enabled: true,
          role: "dual",
          status: "listening",
          peers: [
            {
              id: "viewer-host",
              label: "Viewer Host",
              role: "gateway",
              status: "connected",
              capabilities: [],
              host: {
                appVersion: "1.6.33",
                build: { kind: "packaged" },
              },
            },
            {
              id: "owner-host",
              label: "Owner Mac",
              role: "client",
              status: "connected",
              capabilities: [],
              host: {
                appVersion: "1.6.33",
                hostname: "owner-mac.local",
                build: {
                  kind: "development",
                  commitSha: "b565dfdc1234567890abcdef1234567890abcdef",
                  branch: "feat/build-diagnostics",
                },
              },
            },
          ],
        },
      },
      metadata,
    );

    expect(output).toContain("Remote viewer target PwrAgent version: 1.6.33");
    expect(output).toContain("Remote viewer target PwrAgent build: Packaged");
    expect(output).not.toContain("Remote viewer target PwrAgent development");
    expect(output).toContain("Thread owner PwrAgent version: 1.6.33");
    expect(output).toContain("Thread owner PwrAgent build: Development");
    expect(output).toContain("Thread owner PwrAgent development branch (startup): feat/build-diagnostics");
    expect(output).toContain(
      "Thread owner PwrAgent development commit SHA (startup): b565dfdc1234567890abcdef1234567890abcdef",
    );
    expect(output).not.toContain("Thread owner PwrAgent development app path");
    expect(output).not.toContain("Thread owner PwrAgent development checkout path");
  });

  it("handles detached HEAD and older peers missing build metadata in remote thread diagnostics", () => {
    const detachedOutput = buildLocalThreadDiagnosticsInfo(
      {
        backend: "codex",
        threadId: "thread-detached",
        federation: {
          ref: {
            backend: "codex",
            target: { scope: "remote", instanceId: "detached-owner" },
            threadId: "thread-detached",
          },
          instanceLabel: "Detached Owner",
        },
        federationHealth: {
          enabled: true,
          role: "client",
          status: "connected",
          peers: [
            {
              id: "detached-owner",
              label: "Detached Owner",
              role: "gateway",
              status: "connected",
              capabilities: [],
              host: {
                appVersion: "1.6.33",
                build: {
                  kind: "development",
                  commitSha: "abcdef1234567",
                  detachedHead: true,
                },
              },
            },
          ],
        },
      },
      metadata,
    );
    expect(detachedOutput).toContain("Thread owner PwrAgent development branch (startup): Detached HEAD");
    expect(detachedOutput).toContain("Thread owner PwrAgent development commit SHA (startup): abcdef1234567");

    const olderPeerOutput = buildLocalThreadDiagnosticsInfo(
      {
        backend: "codex",
        threadId: "thread-old",
        federation: {
          ref: {
            backend: "codex",
            target: { scope: "remote", instanceId: "old-owner" },
            threadId: "thread-old",
          },
          instanceLabel: "Old Owner",
        },
        federationHealth: {
          enabled: true,
          role: "client",
          status: "connected",
          peers: [
            {
              id: "old-owner",
              label: "Old Owner",
              role: "gateway",
              status: "connected",
              capabilities: [],
              host: { appVersion: "1.6.20" },
            },
          ],
        },
      },
      metadata,
    );
    expect(olderPeerOutput).toContain("Thread owner PwrAgent version: 1.6.20");
    expect(olderPeerOutput).not.toContain("Thread owner PwrAgent build:");
  });
});
