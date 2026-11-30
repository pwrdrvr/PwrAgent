import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FederationCapability } from "@pwragent/shared/contracts/federation";

const hoisted = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, request: unknown) => Promise<unknown>>(),
  local: {} as Record<string, ReturnType<typeof vi.fn>>,
  remote: {} as Record<string, ReturnType<typeof vi.fn>>,
  remoteBackend: undefined as unknown as ReturnType<typeof vi.fn>,
  ownerCapabilities: [] as string[],
}));

vi.mock("electron", () => ({
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, request: unknown) => Promise<unknown>) => {
      hoisted.handlers.set(channel, handler);
    },
    removeHandler: (channel: string) => { hoisted.handlers.delete(channel); },
  },
}));
vi.mock("../shell/window", () => ({
  isFederationWindowWebContents: (sender: { federation?: boolean } | undefined) => sender?.federation === true,
}));
vi.mock("../app-server/backend-registry", () => ({ getDesktopBackendRegistry: () => hoisted.local }));
vi.mock("../federation/federation-runtime", () => ({
  getDesktopFederationRuntime: () => ({
    remoteTargetSupportsCapability: (_target: unknown, capability: string) => hoisted.ownerCapabilities.includes(capability),
    remoteBackend: hoisted.remoteBackend,
  }),
}));

import {
  THREAD_GIT_COMMIT_AND_PUSH_CHANNEL,
  THREAD_GIT_SWITCH_BRANCH_CHANNEL,
} from "../../shared/ipc";
import { registerThreadGitActionsIpc } from "../shell/ipc/thread-git-actions-ipc";
import { THREAD_GIT_ACTIONS_UNSUPPORTED_MESSAGE } from "../app-server/thread-git-actions-federation";

function owner() {
  return {
    switchThreadBranch: vi.fn(async (request: { branch: string }) => ({ ok: true, branch: request.branch, switched: true })),
    readThreadCommitPushPlan: vi.fn(),
    draftThreadCommitMessage: vi.fn(),
    commitAndPushThread: vi.fn(async (request: { remote: string }) => ({ ok: true, branch: "topic", remote: request.remote })),
  };
}

async function invoke(channel: string, request: unknown, sender: { federation?: boolean } = {}) {
  return await hoisted.handlers.get(channel)!({ sender }, request);
}

const peer = { scope: "remote", instanceId: "peer" } as const;

describe("thread Git action IPC", () => {
  beforeEach(() => {
    hoisted.local = owner();
    hoisted.remote = owner();
    hoisted.remoteBackend = vi.fn(() => hoisted.remote);
    hoisted.ownerCapabilities = ["thread_git_actions_v1", "turn_control"] satisfies FederationCapability[];
    registerThreadGitActionsIpc();
  });

  it("runs this instance's thread here", async () => {
    await expect(invoke(THREAD_GIT_SWITCH_BRANCH_CHANNEL, { backend: "codex", threadId: "t1", branch: "main" }))
      .resolves.toMatchObject({ ok: true });
    expect(hoisted.local.switchThreadBranch).toHaveBeenCalledExactlyOnceWith({ backend: "codex", threadId: "t1", branch: "main" });
    expect(hoisted.remoteBackend).not.toHaveBeenCalled();
  });

  it.each([[{}], [{ federation: true }]])("sends a peer's thread to its owner from window %j", async (sender) => {
    await expect(invoke(THREAD_GIT_COMMIT_AND_PUSH_CHANNEL, {
      backend: "codex", threadId: "t1", message: "feat: x", remote: "origin", federationTarget: peer, cwd: "/elsewhere",
    }, sender)).resolves.toMatchObject({ ok: true, remote: "origin" });
    expect(hoisted.remoteBackend).toHaveBeenCalledExactlyOnceWith(peer);
    // Neither the target nor anything else the renderer adds crosses.
    expect(hoisted.remote.commitAndPushThread).toHaveBeenCalledExactlyOnceWith({
      backend: "codex", threadId: "t1", message: "feat: x", remote: "origin",
    });
    expect(hoisted.local.commitAndPushThread).not.toHaveBeenCalled();
  });

  it("refuses a federation window's request that names no owner", async () => {
    await expect(invoke(THREAD_GIT_SWITCH_BRANCH_CHANNEL, { backend: "codex", threadId: "t1", branch: "main" }, { federation: true }))
      .resolves.toMatchObject({ ok: false, reason: "no_checkout" });
    expect(hoisted.local.switchThreadBranch).not.toHaveBeenCalled();
    expect(hoisted.remoteBackend).not.toHaveBeenCalled();
  });

  it("asks for an update instead of calling an owner that predates the actions", async () => {
    hoisted.ownerCapabilities = ["turn_control"];
    await expect(invoke(THREAD_GIT_SWITCH_BRANCH_CHANNEL, { backend: "codex", threadId: "t1", branch: "main", federationTarget: peer }))
      .resolves.toEqual({ ok: false, reason: "unsupported", message: THREAD_GIT_ACTIONS_UNSUPPORTED_MESSAGE });
    expect(hoisted.remoteBackend).not.toHaveBeenCalled();
  });

  it("refuses a switch that names no branch", async () => {
    await expect(invoke(THREAD_GIT_SWITCH_BRANCH_CHANNEL, { backend: "codex", threadId: "t1", branch: 4 }))
      .resolves.toMatchObject({ ok: false, reason: "invalid" });
    expect(hoisted.local.switchThreadBranch).not.toHaveBeenCalled();
  });
});
