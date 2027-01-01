import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { factoryVerifyRecovery } from "@pwragent/shared/factory-verify-recovery";
import { automaticFixture } from "./helpers/factory-automatic-fixture";
import { createFactoryAutomaticScheduler } from "../factory-automatic-scheduler";
import { runGitCommand } from "../app-server/git-executable";
import * as branchEvidence from "../factory/factory-branch-evidence";
import { factoryProjectKeysHere } from "../factory/factory-held-work";
import type { FactoryLocalProjectPolicy } from "@pwragent/shared/factory-autopilot";
import type {
  FactoryPeerProjectsResponse,
  FactoryProjectOption,
} from "@pwragent/shared/factory-projection";
import {
  FACTORY_FEDERATION_V2_CAPABILITY,
  type FactoryPeerPoliciesResponse,
  type FactoryRefineryAssignment,
  type FactorySetPeerAutopilotModeResponse,
  type FactorySyncRefineryAssignmentRequest,
  type FactorySyncRefineryAssignmentResponse,
} from "@pwragent/shared/factory-refinery";
import {
  FACTORY_FEDERATION_CAPABILITY,
  type FactoryLocalItem,
} from "@pwragent/shared/factory-workflow";

interface MockPeerEntry {
  instanceId: string;
  label: string;
  shortLabel?: string;
  status: "connected" | "disconnected";
  capabilities: string[];
  backend: {
    listFactoryPeerProjects?: ReturnType<typeof vi.fn>;
    readFactoryPeerLocalItems?: ReturnType<typeof vi.fn>;
    advanceFactoryLocalStep?: ReturnType<typeof vi.fn>;
    readFactoryPeerPolicies?: ReturnType<typeof vi.fn>;
    setFactoryPeerAutopilotMode?: ReturnType<typeof vi.fn>;
    syncFactoryRefineryAssignment?: ReturnType<typeof vi.fn>;
  };
}

const state = vi.hoisted(() => ({
  localInstanceId: "local-host",
  peers: [] as MockPeerEntry[],
  factoryConfig: {
    tracking: {} as Record<string, boolean>,
    projectPolicies: {} as Record<string, FactoryLocalProjectPolicy>,
    refineryAssignments: {} as Record<string, FactoryRefineryAssignment>,
  },
  federationConfig: {
    memberRole: "full" as "full" | "contained",
    displayName: "Local Host",
    alwaysOn: false,
  },
  githubEnabled: true,
  writeConfigPatchTargeted: vi.fn(),
}));

vi.mock("../runtime-lease-manager", () => ({
  getExistingRuntimeLeaseManager: () => ({
    snapshot: (kind: string) => ({ leaseHeld: kind === "factory" }),
  }),
}));

vi.mock("../federation/federation-runtime", () => ({
  getExistingDesktopFederationRuntime: () => ({
    knownLocalInstanceId: () => state.localInstanceId,
    localFederationInstanceId: () => state.localInstanceId,
    connectedPeerTargets: () =>
      state.peers
        .filter((peer) => peer.status === "connected")
        .map((peer) => ({
          target: { scope: "remote" as const, instanceId: peer.instanceId },
          label: peer.label,
          shortLabel: peer.shortLabel ?? peer.label,
          capabilities: peer.capabilities,
        })),
    listVisiblePeers: () =>
      state.peers.map((peer) => ({
        instanceId: peer.instanceId,
        label: peer.shortLabel ?? peer.label,
        status: peer.status,
        capabilities: peer.capabilities,
      })),
    remoteBackend: (target: { instanceId: string }) => {
      const match = state.peers.find((peer) => peer.instanceId === target.instanceId);
      if (!match) throw new Error(`Unknown peer ${target.instanceId}`);
      return match.backend;
    },
  }),
  getDesktopFederationRuntime: () => ({
    localFederationInstanceId: () => state.localInstanceId,
  }),
}));

vi.mock("../settings/desktop-settings-singleton", () => ({
  getExistingDesktopConfigStore: () => ({
    read: (domain: string) => {
      if (domain === "factory") return state.factoryConfig;
      if (domain === "federation") return state.federationConfig;
      return {};
    },
  }),
  getDesktopConfigStore: () => ({
    read: (domain: string) => {
      if (domain === "factory") return state.factoryConfig;
      if (domain === "federation") return state.federationConfig;
      return {};
    },
  }),
  getDesktopSettingsService: () => ({
    isForgeEnabled: () => state.githubEnabled,
    writeConfigPatchTargeted: async (patch: {
      factory?: {
        projectKey?: string;
        tracked?: boolean;
        localPolicy?: FactoryLocalProjectPolicy;
        refineryAssignment?: FactoryRefineryAssignment;
      };
    }) => {
      state.writeConfigPatchTargeted(patch);
      if (patch.factory?.projectKey) {
        if (patch.factory.tracked !== undefined) {
          state.factoryConfig.tracking = {
            ...state.factoryConfig.tracking,
            [patch.factory.projectKey]: patch.factory.tracked,
          };
        }
        if (patch.factory.localPolicy) {
          state.factoryConfig.projectPolicies = {
            ...state.factoryConfig.projectPolicies,
            [patch.factory.projectKey]: patch.factory.localPolicy,
          };
        }
      }
      if (patch.factory?.refineryAssignment) {
        const key = patch.factory.refineryAssignment.repositoryKey.toLowerCase();
        state.factoryConfig.refineryAssignments = {
          ...state.factoryConfig.refineryAssignments,
          [key]: patch.factory.refineryAssignment,
        };
      }
    },
  }),
}));

import {
  appServerService,
  resetAppServerServiceForTests,
} from "../app-server/desktop-app-server-service";

const REPO_A = "github.com/pwrdrvr/pwragent";
const REPO_B = "github.com/pwrdrvr/other-repo";
const REPO_C = "github.com/pwrdrvr/confirmed-absent-repo";
const REMOTE_ONLY_REPO = "github.com/pwrdrvr/outpost-only";
const REMOTE_ONLY_KEY = `repo:${REMOTE_ONLY_REPO}`;

const V2_FULL_CAPS = [
  "thread_navigation",
  "turn_control",
  FACTORY_FEDERATION_CAPABILITY,
  FACTORY_FEDERATION_V2_CAPABILITY,
];

function makeLocalProject(
  key: string,
  owner: string,
  repository: string,
  tracked = true,
): FactoryProjectOption {
  return {
    key,
    label: repository,
    path: key.slice("directory:".length),
    tracked,
    origin: { owner, repository },
    repositoryKey: `github.com/${owner}/${repository}`.toLowerCase(),
  };
}

function makePeer(
  instanceId: string,
  label: string,
  overrides: Partial<MockPeerEntry> = {},
): MockPeerEntry {
  return {
    instanceId,
    label,
    status: "connected",
    capabilities: V2_FULL_CAPS,
    backend: {},
    ...overrides,
  };
}

type ServiceInternals = {
  listLocalFactoryProjects: (includePinned?: boolean) => Promise<FactoryProjectOption[]>;
  resolveFactoryProject: (key: string) => Promise<{ path: string; origin?: { host: string; owner: string; repo: string }; remoteOnly?: boolean } | undefined>;
  factoryPolicyReader: {
    readDefaultBranchPolicy: (dir: string) => Promise<unknown>;
  };
};

describe("DesktopAppServerService factory_federation_v2 integration", () => {
  beforeEach(() => {
    resetAppServerServiceForTests();
    state.localInstanceId = "local-host";
    state.peers = [];
    state.factoryConfig = {
      tracking: {},
      projectPolicies: {},
      refineryAssignments: {},
    };
    state.federationConfig = {
      memberRole: "full",
      displayName: "Local Host",
      alwaysOn: false,
    };
    state.githubEnabled = true;
    state.writeConfigPatchTargeted.mockClear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetAppServerServiceForTests();
  });

  describe("Finding 1: fail-closed peer repository observation cache", () => {
    it("treats unqueried repos as unknown (never absent) after reconnect sync, single-repo policy reads, or truncated project lists", async () => {
      const internals = appServerService as unknown as ServiceInternals;
      vi.spyOn(internals, "listLocalFactoryProjects").mockResolvedValue([
        makeLocalProject("directory:/local/pwragent", "pwrdrvr", "PwrAgent"),
        makeLocalProject("directory:/local/other-repo", "pwrdrvr", "other-repo"),
        makeLocalProject("directory:/local/confirmed-absent-repo", "pwrdrvr", "confirmed-absent-repo"),
      ]);
      vi.spyOn(internals.factoryPolicyReader, "readDefaultBranchPolicy").mockResolvedValue(undefined);

      const syncMock = vi.fn(
        async (req: FactorySyncRefineryAssignmentRequest): Promise<FactorySyncRefineryAssignmentResponse> => ({
          ok: true,
          accepted: true,
          effectiveAssignment: req.assignment,
          authority: {
            repositoryKey: req.assignment.repositoryKey,
            authorized: false,
            role: "standby",
            reason: "pinned_remote",
            mode: req.assignment.mode,
            epoch: req.assignment.epoch,
            detail: "standby",
          },
        }),
      );
      const readPoliciesMock = vi.fn(async (): Promise<FactoryPeerPoliciesResponse> => ({
        instanceId: "peer-m2",
        instanceLabel: "M2 Max",
        refineryEligible: true,
        isAlwaysOn: false,
        // Explicitly does NOT host REPO_A, but was NEVER queried about REPO_B!
        policies: [],
      }));
      const truncatedListMock = vi.fn(async (): Promise<FactoryPeerProjectsResponse> => ({
        projects: [
          {
            repositoryKey: REPO_A,
            ownerProjectKey: "directory:/m2/pwragent",
            label: "PwrAgent",
            origin: { owner: "pwrdrvr", repository: "PwrAgent" },
            tracked: true,
          },
        ],
        truncated: true,
      }));

      const peer = makePeer("peer-m2", "M2 Max", {
        backend: {
          syncFactoryRefineryAssignment: syncMock,
          readFactoryPeerPolicies: readPoliciesMock,
          listFactoryPeerProjects: truncatedListMock,
        },
      });
      state.peers = [peer];

      // Case 1: Reconnect sync creates an observation with ONLY assignments (no repo list fetched).
      state.factoryConfig.refineryAssignments = {
        [REPO_A]: {
          repositoryKey: REPO_A,
          mode: "pinned",
          hostInstanceId: "local-host",
          epoch: 1,
          updatedAt: 1_790_000_000_000,
        },
      };
      await appServerService.syncRefineryAssignmentsToPeer("peer-m2");

      // Peer disconnects: REPO_B is in auto mode and MUST fail closed (peer_offline_in_auto), NOT standalone_local!
      peer.status = "disconnected";
      const afterSyncDisconnect = await appServerService.evaluateLocalFactoryRefineryAuthority(REPO_B);
      expect(afterSyncDisconnect.authorized).toBe(false);
      expect(afterSyncDisconnect.reason).toBe("peer_offline_in_auto");

      // Case 2: Peer reconnects and readFactoryFederationPolicies queries ONLY REPO_C (confirmed absent).
      peer.status = "connected";
      await appServerService.readFactoryFederationPolicies({ repositoryKeys: [REPO_C] });
      peer.status = "disconnected";

      // REPO_C was explicitly confirmed absent on peer-m2 -> safe to ignore offline peer-m2 for REPO_C in auto mode.
      const forConfirmedAbsent = await appServerService.evaluateLocalFactoryRefineryAuthority(REPO_C);
      expect(forConfirmedAbsent.authorized).toBe(true);
      expect(forConfirmedAbsent.reason).toBe("standalone_local");

      // REPO_B was NEVER queried -> MUST STILL fail closed when peer-m2 is offline!
      const forUnqueriedRepo = await appServerService.evaluateLocalFactoryRefineryAuthority(REPO_B);
      expect(forUnqueriedRepo.authorized).toBe(false);
      expect(forUnqueriedRepo.reason).toBe("peer_offline_in_auto");

      // Case 3: Truncated listFactoryPeerProjects MUST NOT mark unreturned REPO_B as absent!
      peer.status = "connected";
      await appServerService.listFactoryProjects(true);
      peer.status = "disconnected";
      const afterTruncatedList = await appServerService.evaluateLocalFactoryRefineryAuthority(REPO_B);
      expect(afterTruncatedList.authorized).toBe(false);
      expect(afterTruncatedList.reason).toBe("peer_offline_in_auto");

      // Case 4: Untruncated listFactoryPeerProjects DOES mark unreturned REPO_B as absent -> standalone_local!
      peer.status = "connected";
      truncatedListMock.mockResolvedValueOnce({
        projects: [
          {
            repositoryKey: REPO_A,
            ownerProjectKey: "directory:/m2/pwragent",
            label: "PwrAgent",
            origin: { owner: "pwrdrvr", repository: "PwrAgent" },
            tracked: true,
          },
        ],
      });
      await appServerService.listFactoryProjects(true);
      peer.status = "disconnected";
      const afterCompleteList = await appServerService.evaluateLocalFactoryRefineryAuthority(REPO_B);
      expect(afterCompleteList.authorized).toBe(true);
      expect(afterCompleteList.reason).toBe("standalone_local");
    });
  });

  describe("Finding 2: two-phase demote-first handoff & monotonic epoch fencing", () => {
    it("demotes all non-target peers BEFORE promoting target and fences local authority while in flight", async () => {
      const internals = appServerService as unknown as ServiceInternals;
      vi.spyOn(internals, "listLocalFactoryProjects").mockResolvedValue([
        makeLocalProject("directory:/local/pwragent", "pwrdrvr", "PwrAgent"),
      ]);

      const events: string[] = [];
      let inFlightLocalAuthorized: boolean | undefined;

      const demotePeer = makePeer("peer-old-primary", "Old Primary", {
        backend: {
          syncFactoryRefineryAssignment: vi.fn(
            async (req: FactorySyncRefineryAssignmentRequest): Promise<FactorySyncRefineryAssignmentResponse> => {
              events.push("demote:start");
              // While Phase 1 is in flight, local authority MUST fail closed!
              const mid = await appServerService.evaluateLocalFactoryRefineryAuthority(REPO_A);
              inFlightLocalAuthorized = mid.authorized;
              await Promise.resolve();
              events.push("demote:done");
              return {
                ok: true,
                accepted: true,
                effectiveAssignment: req.assignment,
                authority: {
                  repositoryKey: REPO_A,
                  authorized: false,
                  role: "standby",
                  reason: "pinned_remote",
                  mode: req.assignment.mode,
                  epoch: req.assignment.epoch,
                  detail: "standby",
                },
              };
            },
          ),
        },
      });
      const targetPeer = makePeer("peer-new-primary", "New Primary", {
        backend: {
          syncFactoryRefineryAssignment: vi.fn(
            async (req: FactorySyncRefineryAssignmentRequest): Promise<FactorySyncRefineryAssignmentResponse> => {
              events.push("promote:start");
              return {
                ok: true,
                accepted: true,
                effectiveAssignment: req.assignment,
                authority: {
                  repositoryKey: REPO_A,
                  authorized: true,
                  role: "primary",
                  reason: "pinned_local",
                  mode: req.assignment.mode,
                  epoch: req.assignment.epoch,
                  detail: "primary",
                },
              };
            },
          ),
        },
      });
      state.peers = [demotePeer, targetPeer];
      state.factoryConfig.refineryAssignments = {
        [REPO_A]: {
          repositoryKey: REPO_A,
          mode: "pinned",
          hostInstanceId: "local-host",
          epoch: 1,
          updatedAt: 1_790_000_000_000,
        },
      };

      const res = await appServerService.setFactoryRefineryHost({
        repositoryKey: REPO_A,
        mode: "pinned",
        hostInstanceId: "peer-new-primary",
      });

      expect(inFlightLocalAuthorized).toBe(false);
      expect(events).toEqual(["demote:start", "demote:done", "promote:start"]);
      expect(res.assignment.epoch).toBe(2);
      expect(res.assignment.hostInstanceId).toBe("peer-new-primary");
      expect(res.syncedPeerIds).toEqual(["peer-old-primary", "peer-new-primary"]);
      expect(res.failedPeers).toEqual([]);
      expect(res.authority.authorized).toBe(false);
      expect(res.authority.reason).toBe("pinned_remote");
    });

    it("aborts Phase 2 promotion and does not overwrite local config when a Phase 1 demotion fails", async () => {
      const internals = appServerService as unknown as ServiceInternals;
      vi.spyOn(internals, "listLocalFactoryProjects").mockResolvedValue([
        makeLocalProject("directory:/local/pwragent", "pwrdrvr", "PwrAgent"),
      ]);

      const promoteSync = vi.fn();
      state.peers = [
        makePeer("peer-old-primary", "Old Primary", {
          backend: {
            syncFactoryRefineryAssignment: vi.fn(async () => {
              throw new Error("RPC timed out");
            }),
          },
        }),
        makePeer("peer-new-primary", "New Primary", {
          backend: {
            syncFactoryRefineryAssignment: promoteSync,
          },
        }),
      ];
      const originalAssignment: FactoryRefineryAssignment = {
        repositoryKey: REPO_A,
        mode: "pinned",
        hostInstanceId: "peer-old-primary",
        epoch: 2,
        updatedAt: 1_790_000_000_000,
      };
      state.factoryConfig.refineryAssignments = { [REPO_A]: originalAssignment };

      await expect(
        appServerService.setFactoryRefineryHost({
          repositoryKey: REPO_A,
          mode: "pinned",
          hostInstanceId: "peer-new-primary",
        }),
      ).rejects.toThrow(/aborted before promotion.*Old Primary/i);

      // New primary MUST NEVER be promoted, and local config MUST NOT store the aborted pin!
      expect(promoteSync).not.toHaveBeenCalled();
      expect(state.factoryConfig.refineryAssignments[REPO_A]).toEqual(originalAssignment);
    });

    it("converges monotonically and never downgrades when a peer or concurrent sync holds a strictly higher epoch", async () => {
      const internals = appServerService as unknown as ServiceInternals;
      vi.spyOn(internals, "listLocalFactoryProjects").mockResolvedValue([
        makeLocalProject("directory:/local/pwragent", "pwrdrvr", "PwrAgent"),
      ]);

      const higherEpochAssignment: FactoryRefineryAssignment = {
        repositoryKey: REPO_A,
        mode: "pinned",
        hostInstanceId: "peer-other",
        hostLabel: "Other Host",
        epoch: 10,
        updatedAt: 1_790_000_009_000,
      };
      const promoteSync = vi.fn();
      state.peers = [
        makePeer("peer-other", "Other Host", {
          backend: {
            syncFactoryRefineryAssignment: vi.fn(async (): Promise<FactorySyncRefineryAssignmentResponse> => ({
              ok: true,
              accepted: false,
              effectiveAssignment: higherEpochAssignment,
              authority: {
                repositoryKey: REPO_A,
                authorized: true,
                role: "primary",
                reason: "pinned_local",
                mode: "pinned",
                epoch: 10,
                activeHostInstanceId: "peer-other",
                activeHostLabel: "Other Host",
                detail: "Other Host is pinned.",
              },
            })),
          },
        }),
        makePeer("peer-target", "Target Host", {
          backend: {
            syncFactoryRefineryAssignment: promoteSync,
          },
        }),
      ];
      state.factoryConfig.refineryAssignments = {
        [REPO_A]: {
          repositoryKey: REPO_A,
          mode: "pinned",
          hostInstanceId: "local-host",
          epoch: 1,
          updatedAt: 1_790_000_000_000,
        },
      };

      const res = await appServerService.setFactoryRefineryHost({
        repositoryKey: REPO_A,
        mode: "pinned",
        hostInstanceId: "peer-target",
      });

      // Must abort Phase 2, keep epoch 10 in config.toml, NOT list peer-other in syncedPeerIds!
      expect(promoteSync).not.toHaveBeenCalled();
      expect(res.assignment).toEqual(higherEpochAssignment);
      expect(state.factoryConfig.refineryAssignments[REPO_A]).toEqual(higherEpochAssignment);
      expect(res.syncedPeerIds).not.toContain("peer-other");
      expect(res.failedPeers).toHaveLength(1);

      // Concurrent incoming lower epoch via syncFactoryRefineryAssignmentForFederation is rejected.
      const staleSync = await appServerService.syncFactoryRefineryAssignmentForFederation({
        assignment: {
          repositoryKey: REPO_A,
          mode: "pinned",
          hostInstanceId: "local-host",
          epoch: 5,
          updatedAt: 1_790_000_099_000,
        },
      });
      expect(staleSync.accepted).toBe(false);
      expect(staleSync.effectiveAssignment).toEqual(higherEpochAssignment);
      expect(state.factoryConfig.refineryAssignments[REPO_A]).toEqual(higherEpochAssignment);
    });
  });

  describe("Remote-only projects & cross-machine Semi-auto policy integration", () => {
    it("preserves a Verify failure after a full earlier peer batch", async () => {
      const repos = Array.from({ length: 101 }, (_, i) => "github.com/acme/app-" + i);
      const { item, checkout, ports } = automaticFixture();
      const scheduler = createFactoryAutomaticScheduler(ports);
      const complete = ports.owner.advance;
      ports.owner.advance = async input => input.step.kind === "verify"
        ? { status: "blocked", reason: "Check failed" } : complete(input);
      scheduler.request();
      await scheduler.drain();
      scheduler.dispose();
      const current = item();
      expect(current.run?.failed?.headOid).toBe(checkout.headOid);
      const read = vi.fn(async ({ repositoryKeys }: { repositoryKeys: string[] }) => ({
        items: repositoryKeys.map((repositoryKey, i) => repositoryKey === repos[100]
          ? { ...current, repositoryKey }
          : { ...current, threadId: "ordinary-" + i, repositoryKey, run: undefined }),
      }));
      state.peers = [makePeer("studio", "Studio", {
        capabilities: [...V2_FULL_CAPS, "pending_request_control", "factory_verify_retry"],
        backend: { readFactoryPeerLocalItems: read },
      })];
      const rows = await appServerService.readFactoryLocalItems({ projectKeys: [], recoveryRepositories: repos });
      expect(read.mock.calls.map(([request]) => request.repositoryKeys.length)).toEqual([100, 1]);
      expect(rows.map(row => row.repositoryKey)).toEqual([repos[100]]);
      expect(rows[0]!.disposition.pillKind).toBe("blocked");
      expect(factoryVerifyRecovery(rows[0]!)?.retry).toBeDefined();
    });

    it("discovers, tracks, resolves, and reads local items for remote-only repo: projects without local checkouts", async () => {
      const internals = appServerService as unknown as ServiceInternals;
      vi.spyOn(internals, "listLocalFactoryProjects").mockResolvedValue([]);

      const remoteItem: FactoryLocalItem = {
        key: "thread:codex:thr-remote-1",
        projectKey: "directory:/srv/outpost-only",
        projectLabel: "outpost-only",
        repositoryKey: REMOTE_ONLY_REPO,
        ownerProjectKey: "directory:/srv/outpost-only",
        backend: "codex",
        threadId: "thr-remote-1",
        threadRef: "pwragent://thread/thr-remote-1?backend=codex",
        title: "Outpost task",
        detached: false,
        branch: "feat/outpost-task",
        baseBranch: "main",
        headOid: "a".repeat(40),
        agentRunning: false,
        lastActivityAt: 1_790_000_000_000,
        git: {
          dirtyFiles: 0,
          dirtyAdditions: 0,
          dirtyDeletions: 0,
          untrackedFiles: 0,
          unpushedCommits: 1,
          baseAheadCommitCount: 1,
        },
        review: { status: "clean", open: 0, rounds: 1, headOid: "a".repeat(40) },
        workflowId: "pr-late",
        workflowName: "PR Late",
        prMode: "late",
        plan: [],
        disposition: {
          lane: "needs_you",
          reasonRank: 2,
          pill: "Open PR",
          pillKind: "decision",
          reasonLine: "Ready",
          auto: false,
        },
        badges: [],
      };

      const peer = makePeer("outpost-1", "Linux Outpost", {
        backend: {
          listFactoryPeerProjects: vi.fn(async (): Promise<FactoryPeerProjectsResponse> => ({
            projects: [
              {
                repositoryKey: REMOTE_ONLY_REPO,
                ownerProjectKey: "directory:/srv/outpost-only",
                label: "outpost-only",
                origin: { owner: "pwrdrvr", repository: "outpost-only" },
                tracked: true,
              },
            ],
          })),
          readFactoryPeerLocalItems: vi.fn(async () => ({ items: [remoteItem] })),
        },
      });
      state.peers = [peer];

      // Discover remote-only repo via listFactoryProjects.
      const discovered = await appServerService.listFactoryProjects(true);
      expect(discovered).toHaveLength(1);
      expect(discovered[0]).toMatchObject({
        key: REMOTE_ONLY_KEY,
        path: "",
        remoteOnly: true,
        tracked: false,
        repositoryKey: REMOTE_ONLY_REPO,
      });

      // Untracked remote-only repo does not resolve until tracked.
      expect(await internals.resolveFactoryProject(REMOTE_ONLY_KEY)).toBeUndefined();

      const ref = { backend: remoteItem.backend, threadId: remoteItem.threadId };
      const verifyThread = { ...ref, instanceId: peer.instanceId, repositoryKey: REMOTE_ONLY_REPO };
      const verifyRetry = { headOid: remoteItem.headOid!, baseOid: "b".repeat(40), policyKey: "c".repeat(64), failedAt: 1 };
      const request = { ...ref, verifyRetry, instanceId: peer.instanceId, projectKey: REMOTE_ONLY_KEY,
        ownerProjectKey: remoteItem.projectKey, stepId: "verify" };
      peer.backend.advanceFactoryLocalStep = vi.fn(async () => ({ ok: true, action: "verifying" }));
      await expect(appServerService.advanceFactoryLocalStep(request)).rejects.toThrow("View only");
      peer.capabilities = [...V2_FULL_CAPS, "pending_request_control", "factory_verify_retry"];
      const selected = await appServerService.readFactoryLocalItems({ projectKeys: [], verifyThread });
      expect(selected[0]).toMatchObject({ ...ref, projectKey: REMOTE_ONLY_KEY, ownerProjectKey: remoteItem.projectKey });
      expect(peer.backend.readFactoryPeerLocalItems).toHaveBeenLastCalledWith({
        repositoryKeys: [REMOTE_ONLY_REPO], verifyThread: ref,
      }, expect.anything());
      await appServerService.advanceFactoryLocalStep(request);
      expect(peer.backend.advanceFactoryLocalStep).toHaveBeenCalledOnce();
      expect(peer.backend.advanceFactoryLocalStep).toHaveBeenCalledWith({
        ...ref, stepId: "verify", verifyRetry, projectKey: remoteItem.projectKey, ownerProjectKey: remoteItem.projectKey,
      });
      expect(state.factoryConfig.tracking).toEqual({});

      // Track the remote-only repo -> resolves with path: "" & remoteOnly: true.
      state.factoryConfig.tracking = { [REMOTE_ONLY_KEY]: true };
      const resolved = await internals.resolveFactoryProject(REMOTE_ONLY_KEY);
      expect(resolved).toEqual({
        path: "",
        origin: { host: "github.com", owner: "pwrdrvr", repo: "outpost-only" },
        remoteOnly: true,
      });

      // readFactoryLocalItems remaps peer items onto the viewer's repo: key.
      const items = await appServerService.readFactoryLocalItems({ projectKeys: [REMOTE_ONLY_KEY] });
      expect(items).toHaveLength(1);
      expect(items[0]?.projectKey).toBe(REMOTE_ONLY_KEY);
      expect(items[0]?.peer?.instanceId).toBe("outpost-1");
      expect(items[0]?.threadRef).toContain("instanceId=outpost-1");

      // Tracked remote-only repo stays visible even when peer goes offline.
      peer.status = "disconnected";
      const offlineList = await appServerService.listFactoryProjects(true);
      expect(offlineList).toHaveLength(1);
      expect(offlineList[0]).toMatchObject({
        key: REMOTE_ONLY_KEY,
        tracked: true,
        remoteOnly: true,
        path: "",
      });
    });

    it.each([
      ["with a checkout here", [{ key: "directory:/srv/orchard", repositoryKey: REMOTE_ONLY_REPO }]],
      ["without a checkout here", []],
    ])("names a repository's own project keys %s without asking any machine", async (_label, local) => {
      const internals = appServerService as unknown as ServiceInternals;
      vi.spyOn(internals, "listLocalFactoryProjects").mockResolvedValue(local as never);
      const listFactoryPeerProjects = vi.fn(async (): Promise<FactoryPeerProjectsResponse> => ({
        projects: [{
          repositoryKey: REMOTE_ONLY_REPO, ownerProjectKey: "directory:/srv/outpost-only", label: "outpost-only",
          origin: { owner: "pwrdrvr", repository: "outpost-only" }, tracked: true,
        }],
      }));
      state.peers = ["a", "b", "c"].map((id) => makePeer(id, id, { backend: { listFactoryPeerProjects } }));

      const keys = (await factoryProjectKeysHere(appServerService, [REMOTE_ONLY_REPO])).map((entry) => entry.projectKey);
      expect(listFactoryPeerProjects).not.toHaveBeenCalled();

      // The Projects list does ask, once for each machine.
      const everyMachine = (await appServerService.listFactoryProjects(true))
        .filter((project) => project.repositoryKey === REMOTE_ONLY_REPO)
        .map((project) => project.key);
      expect(listFactoryPeerProjects).toHaveBeenCalledTimes(3);
      expect(everyMachine).not.toEqual([]);
      expect(keys).toEqual(expect.arrayContaining(everyMachine));
    });

    it.each([
      ["disconnected", V2_FULL_CAPS, /offline/],
      ["connected", ["turn_control"], /update/],
      ["connected", [FACTORY_FEDERATION_V2_CAPABILITY], /turn control/],
    ] as const)("never redirects a denied mode change to another owner (%s, %j)", async (status, caps, message) => {
      const setFactoryPeerAutopilotMode = vi.fn();
      state.peers = [
        makePeer("other", "Other", { backend: { setFactoryPeerAutopilotMode } }),
        makePeer("target", "Target", { status, capabilities: [...caps], backend: { setFactoryPeerAutopilotMode } }),
      ];
      await expect(appServerService.setFactoryPeerAutopilotMode({
        instanceId: "target", repositoryKey: REPO_A, ownerProjectKey: "directory:/target/project", mode: "off",
      })).rejects.toThrow(message);
      expect(setFactoryPeerAutopilotMode).not.toHaveBeenCalled();
      expect(state.writeConfigPatchTargeted).not.toHaveBeenCalled();
    });

    it("checks an untracked checkout's delivery HEAD even when local main has no policy", async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "factory-peer-policy-"));
      const git = (...args: string[]) => runGitCommand(dir, [
        "-c", "user.name=Factory", "-c", "user.email=factory@example.com", ...args,
      ], { timeout: 10_000 });
      try {
        await git("init", "-b", "main");
        await git("commit", "--allow-empty", "-m", "No policy");
        await git("remote", "add", "delivery", "https://github.com/pwrdrvr/PwrAgent.git");
        await git("checkout", "-b", "release");
        await mkdir(path.join(dir, ".pwragent"));
        await writeFile(path.join(dir, ".pwragent/FACTORY.md"), "---\nautopilot:\n  mode: off\n---\n");
        await git("add", ".pwragent/FACTORY.md");
        await git("commit", "-m", "Restrict delivery");
        await git("update-ref", "refs/remotes/delivery/release", "HEAD");
        await git("symbolic-ref", "refs/remotes/delivery/HEAD", "refs/remotes/delivery/release");
        await git("checkout", "main");

        const project = makeLocalProject(`directory:${dir}`, "pwrdrvr", "PwrAgent", false);
        const internals = appServerService as unknown as ServiceInternals;
        vi.spyOn(internals, "listLocalFactoryProjects").mockResolvedValue([project]);
        vi.spyOn(internals, "resolveFactoryProject").mockResolvedValue(undefined);
        const set = () => appServerService.setFactoryPeerAutopilotModeForFederation({
          repositoryKey: REPO_A, ownerProjectKey: project.key, mode: "semi_auto",
        });
        await expect(set()).rejects.toThrow(/repository policy/i);
        const status = await appServerService.readFactoryPeerPoliciesForFederation({ repositoryKeys: [REPO_A] });
        expect(status.policies).toMatchObject([{ tracked: false, repoPolicyFound: true, effectiveMode: "off" }]);
        await git("remote", "remove", "delivery");
        await expect(set()).rejects.toThrow(/repository policy/i);
        expect(state.writeConfigPatchTargeted).not.toHaveBeenCalled();

        // A verified, policy-free delivery branch permits the same request.
        await git("remote", "add", "delivery", "https://github.com/pwrdrvr/PwrAgent.git");
        await git("update-ref", "refs/remotes/delivery/main", "HEAD");
        await git("symbolic-ref", "refs/remotes/delivery/HEAD", "refs/remotes/delivery/main");
        await expect(set()).resolves.toMatchObject({ ok: true });
        expect(state.writeConfigPatchTargeted).toHaveBeenCalledExactlyOnceWith({
          factory: { projectPolicy: { projectKey: project.key, patch: { autopilotMode: "semi_auto" } } },
        });
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("refuses stale checkout keys and repository-controlled peer writes on the receiving owner", async () => {
      const internals = appServerService as unknown as ServiceInternals;
      const project = makeLocalProject("directory:/local/pwragent", "pwrdrvr", "PwrAgent");
      vi.spyOn(internals, "listLocalFactoryProjects").mockResolvedValue([project]);
      vi.spyOn(branchEvidence, "readFactoryDeliveryRemote").mockResolvedValue({
        host: "github.com", owner: "pwrdrvr", repo: "PwrAgent",
      });
      vi.spyOn(internals.factoryPolicyReader, "readDefaultBranchPolicy").mockResolvedValue({
        policy: { source: { found: true, commitOid: "a".repeat(40) }, autopilot: { mode: "observe" } },
      });
      const set = (ownerProjectKey: string) => appServerService.setFactoryPeerAutopilotModeForFederation({
        repositoryKey: REPO_A, ownerProjectKey, mode: "off",
      });
      await expect(set("directory:/gone")).rejects.toThrow(/checkout/);
      await expect(set(project.key)).rejects.toThrow(/repository policy/i);
      expect(state.writeConfigPatchTargeted).not.toHaveBeenCalled();
    });

    it("reads cross-machine Semi-auto policies, marks repoPolicyFound peers non-toggleable, and routes toggles to peers", async () => {
      const internals = appServerService as unknown as ServiceInternals;
      vi.spyOn(internals, "listLocalFactoryProjects").mockResolvedValue([
        makeLocalProject("directory:/local/pwragent", "pwrdrvr", "PwrAgent"),
      ]);
      vi.spyOn(internals.factoryPolicyReader, "readDefaultBranchPolicy").mockResolvedValue(undefined);

      const setPeerModeMock = vi.fn(async (): Promise<FactorySetPeerAutopilotModeResponse> => ({
        ok: true,
        policy: {
          repositoryKey: REPO_A,
          ownerProjectKey: "directory:/m2/pwragent",
          projectLabel: "PwrAgent",
          tracked: true,
          effectiveMode: "semi_auto",
          localMode: "semi_auto",
          policySource: "local",
          repoPolicyFound: false,
        },
      }));

      state.peers = [
        makePeer("peer-m2", "M2 Max", {
          backend: {
            readFactoryPeerPolicies: vi.fn(async (): Promise<FactoryPeerPoliciesResponse> => ({
              instanceId: "peer-m2",
              instanceLabel: "M2 Max",
              refineryEligible: true,
              isAlwaysOn: false,
              policies: [
                {
                  repositoryKey: REPO_A,
                  ownerProjectKey: "directory:/m2/pwragent",
                  projectLabel: "PwrAgent",
                  tracked: true,
                  effectiveMode: "enforce",
                  localMode: "observe",
                  policySource: "repo",
                  repoPolicyFound: true,
                },
              ],
            })),
            setFactoryPeerAutopilotMode: setPeerModeMock,
          },
        }),
      ];

      const summary = await appServerService.readFactoryFederationPolicies({
        repositoryKeys: [REPO_A],
      });
      const repoSummary = summary.repositories[REPO_A];
      expect(repoSummary).toBeDefined();
      const peerHost = repoSummary?.hosts.find((host) => host.instanceId === "peer-m2");
      expect(peerHost?.repoPolicyFound).toBe(true);
      expect(peerHost?.canTogglePolicy).toBe(false);

      const res = await appServerService.setFactoryPeerAutopilotMode({
        instanceId: "peer-m2",
        repositoryKey: REPO_A,
        mode: "semi_auto",
        ownerProjectKey: "directory:/m2/pwragent",
      });
      expect(setPeerModeMock).toHaveBeenCalledWith({
        repositoryKey: REPO_A,
        mode: "semi_auto",
        ownerProjectKey: "directory:/m2/pwragent",
      });
      expect(res.policy.effectiveMode).toBe("semi_auto");
    });
  });
});
