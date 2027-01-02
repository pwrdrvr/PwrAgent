import fs from "node:fs/promises";
import fc from "fast-check";
import { installTestOwnerHost } from "../shell/testing/owner-host-fixture";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import { buildAgentMemoryContext } from "@pwragent/shared/contracts/agent-memory";
import {
  buildProviderResponseBlockEntry,
  readProviderResponseBlockNotification,
} from "@pwragent/shared/provider-response-block";
import { buildThreadPricingSnapshotEstimate } from "@pwragent/shared/thread-pricing-display";
import { classifyFactoryCodingSubscription } from "@pwragent/shared/factory-budget";
import type {
  AppServerNotification,
  AppServerPendingRequestNotification,
  AppServerThreadEntry,
  AppServerThreadSummary,
  AppServerTurnInputItem,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { DesktopHelperModelSettings, HelperModelId } from "@pwragent/shared/helper-models";
import type { JsonRpcTransport } from "@pwrdrvr/agent-transport";
import { pullRequestReviewPrompt, pullRequestReviewUrl } from "../../shared/__tests__/fixtures/pull-request-review";
import { readProcessFanoutBudget } from "./fixtures/process-fanout-budget";
import navigationListingBudgets from "./fixtures/navigation-listing-budgets.json";
import contentFilterCapture from "./fixtures/codex-content-filter-block.json";
import { nativeCodexMcpApprovalFixture } from "./fixtures/native-codex-mcp-approval";
import { buildAutomationMcpConsent } from "../mcp-connections/mcp-approval-consent";
import { getOwnerHostServices, installOwnerHostServices } from "../owner-host";
import { createOutpostRuntimePolicy } from "../owner-runtime-policy";
import { materializeFederationThreadRead, projectFederationThreadRead } from "../federation/federation-thread-read";
import { assistantDeltaForBackendEvent, assistantTextForBackendEvent } from "../messaging/core/messaging-backend-event-helpers";
import { createCodexAppServerGenerationPool } from "../codex-app-server/app-server-generation-pool";
import {
  buildLiveToolDetails,
  summarizeLiveActivity,
} from "../../renderer/src/features/thread-detail/live-transcript-activity";
import type { InitializeResponse } from "@pwrdrvr/codex-app-server-protocol";
import type {
  ConfigWriteResponse,
  DynamicToolSpec,
  ItemStartedNotification,
  Model,
  ModelListResponse,
  ThreadArchiveResponse,
  ThreadSetNameResponse,
  ThreadSettingsUpdateResponse,
  ThreadItem,
  TurnInterruptResponse,
} from "@pwrdrvr/codex-app-server-protocol/v2";

const codexClientLogError = vi.hoisted(() => vi.fn());
const codexClientLogDebug = vi.hoisted(() => vi.fn());
const codexClientLogInfo = vi.hoisted(() => vi.fn());
const codexClientLogWarn = vi.hoisted(() => vi.fn());

async function createBundledToolsDirectory(): Promise<string> {
  const directory = await fs.mkdtemp(
    path.join(os.tmpdir(), "pwragent-codex-bundled-tools-"),
  );
  const executable = path.join(
    directory,
    process.platform === "win32" ? "rg.exe" : "rg",
  );
  await fs.writeFile(executable, "#!/bin/sh\nexit 0\n");
  if (process.platform !== "win32") {
    await fs.chmod(executable, 0o755);
  }
  return directory;
}

vi.mock("../log", () => ({
  getMainLogger: vi.fn(() => ({
    debug: codexClientLogDebug,
    error: codexClientLogError,
    info: codexClientLogInfo,
    warn: codexClientLogWarn,
  })),
}));

function createCodexModel(
  overrides: Pick<Model, "id"> & Partial<Model>,
): Model {
  const {
    id,
    modelSpecialty = null,
    multiAgentVersion = null,
    ...modelOverrides
  } = overrides;
  return {
    id,
    model: id,
    upgrade: null,
    upgradeInfo: null,
    availabilityNux: null,
    displayName: overrides.id,
    description: "",
    modelSpecialty,
    hidden: false,
    supportedReasoningEfforts: [
      { reasoningEffort: "medium", description: "Balanced" },
    ],
    defaultReasoningEffort: "medium",
    inputModalities: ["text", "image"],
    supportsPersonality: false,
    multiAgentVersion,
    additionalSpeedTiers: [],
    serviceTiers: [],
    defaultServiceTier: null,
    availableAccessPrograms: null,
    isDefault: false,
    ...modelOverrides,
  };
}

function createModelListResponse(models: Model[]): ModelListResponse {
  return {
    data: models,
    nextCursor: null,
  };
}

class MockTransport implements JsonRpcTransport {
  static instances: MockTransport[] = [];
  static backgroundTerminalPages = new Map<string, unknown>();
  static backgroundTerminalError: { code: number; message: string } | undefined;
  static serverVersion = "1.0.0";
  static requireLoadedThreads = false;
  static codexHome = "/Users/fixture-user/.codex";
  static readThreadErrorByThreadId = new Map<string, { code: number; message: string }>();
  static readThreadTransientErrorsByThreadId = new Map<
    string,
    Array<{ code: number; message: string }>
  >();
  static readThreadResultByThreadId = new Map<string, unknown>();
  static threadTurnsListResultByRequest = new Map<string, unknown>();
  static threadTurnsListTransientErrorsByRequest = new Map<
    string,
    Array<{ code: number; message: string }>
  >();
  static threadItemsListResultByRequest = new Map<string, unknown>();
  static threadItemsReadResult: unknown = { data: [] };
  static threadItemsReadError: { code: number; message: string } | undefined;
  static threadItemsListTransientErrorsByRequest = new Map<
    string,
    Array<{ code: number; message: string }>
  >();
  static threadStartErrors: Array<{ code: number; message: string }> = [];
  static threadStartResult: unknown = {
    thread: {
      id: "thread-3",
      cwd: "/Users/fixture-user/.pwragent/projects/2026-04-16-ab12cd"
    },
    model: "gpt-5.4"
  };
  static threadForkResult: unknown = {
    thread: {
      id: "thread-fork",
      forkedFromId: "thread-2",
      cwd: "/Users/fixture-user/pwrdrvr/PwrAgent",
    },
    model: "gpt-5.4",
    cwd: "/Users/fixture-user/pwrdrvr/PwrAgent",
  };
  static threadResumeResult: unknown = {
    threadId: "thread-2",
    threadName: "Ship desktop shell",
    cwd: "/Users/fixture-user/pwrdrvr/PwrAgent"
  };
  static turnStartResult: unknown = {
    thread: {
      id: "thread-2"
    },
    turn: {
      id: "turn-1"
    }
  };
  static turnStartPreResponseNotification: unknown | null = null;
  static preResponseNotificationsByMethod = new Map<string, unknown[]>();
  static turnInterruptResult: TurnInterruptResponse = {};
  static reviewStartResult: unknown = {
    reviewThreadId: "thread-2",
    turn: {
      id: "turn-review-1",
      status: "inProgress"
    }
  };
  static threadArchiveResult: ThreadArchiveResponse = {};
  static threadUnarchiveResult: unknown = {
    thread: {
      id: "thread-2"
    }
  };
  static threadNameSetResult: ThreadSetNameResponse = {};
  static threadNameSetTransientErrorsByName = new Map<
    string,
    Array<{ code: number; message: string }>
  >();
  static modelListResult: unknown = createModelListResponse([]);
  static configValueWriteResult: ConfigWriteResponse = {
    status: "ok",
    version: "1",
    filePath: "/Users/fixture-user/.codex/config.toml",
    overriddenMetadata: null,
  };
  static configReadResult: unknown = {
    config: {
      mcp_servers: {
        context7: {
          command: "npx",
          env: { SECRET: "never-forward-me" },
        },
        github: {
          command: "github-mcp-server",
        },
      },
    },
  };
  static configReadError: { code?: number; message: string } | undefined;
  static serverCapabilitiesResult: unknown = {
    codeModeOutputReducer: {
      protocolVersion: 1,
    },
  };
  static threadMcpServerStatusResult: unknown = {
    data: [],
    nextCursor: null,
  };
  static mcpServerStatusError: { code?: number; message: string } | undefined;
  static deferMcpServerStatus = false;
  static mcpServerStatusThreadError:
    | { code?: number; message: string }
    | undefined;
  static lastConfigValueWritePayload: unknown;
  static rateLimitsResult: unknown = {
    rateLimitsByLimitId: {}
  };
  static accountUsageResult: unknown = {
    summary: {},
    dailyUsageBuckets: [],
  };
  static accountResult: unknown = { account: null, workspaceRouting: null };
  static unfilteredThreadListResult: unknown[] | undefined;
  static threadListNextCursor: string | undefined;
  static threadListResultBySearchTerm = new Map<string, unknown[]>();
  static turnInterruptResponseMode: "success" | "timeout" = "success";
  static threadStatusByThreadId = new Map<string, { type: string }>();
  static threadLoadedListUnsupported = false;
  static threadResumeError:
    | { code?: number; message: string }
    | undefined = undefined;
  static accountUsageError: { code: number; message: string } | undefined;
  static threadSettingsUpdateError: string | undefined;

  readonly sentMessages: string[] = [];
  readonly itemResponseBytes: number[] = [];
  captureHistoryResponses = false;
  readonly historyResponses: Array<{ method: string; bytes: number }> = [];
  mcpServerStatusResponse?: () => void;
  respond?: (method: string, params: Record<string, unknown>) => object | undefined;
  readonly options?: unknown;
  closeCount = 0;
  connectCount = 0;
  processInfo: { pid: number; startedAt: number } | undefined = { pid: 4242, startedAt: 0 };
  stopReport: { descendants: number; orphansReaped: number } | undefined;
  readonly loadedThreads = new Set<string>();
  private messageHandler: (message: string) => void = () => undefined;
  private closeHandler: (error?: Error) => void = () => undefined;

  constructor(options?: unknown) {
    this.options = options;
    MockTransport.instances.push(this);
  }

  notify(method: string, params: unknown): void {
    this.messageHandler(JSON.stringify({ method, params }));
  }

  async connect(): Promise<void> {
    this.connectCount += 1;
  }

  async close(): Promise<void> {
    this.closeCount += 1;
    this.loadedThreads.clear();
    this.closeHandler();
  }

  getProcessInfo(): { pid: number; startedAt: number } | undefined {
    return this.processInfo;
  }

  takeLastStopReport(): { descendants: number; orphansReaped: number } | undefined {
    const report = this.stopReport;
    this.stopReport = undefined;
    return report;
  }

  /** What the stdio transport does when the process ends without close(). */
  exitUnexpectedly(exit: { code: number | null; signal: NodeJS.Signals | null } = {
    code: 1,
    signal: null,
  }): void {
    this.loadedThreads.clear();
    this.closeHandler();
    (this.options as {
      onUnexpectedExit: (exit: { code: number | null; signal: NodeJS.Signals | null; stderrPreview: string[] }) => void;
    }).onUnexpectedExit({ ...exit, stderrPreview: [] });
  }

  send(message: string): void {
    this.sentMessages.push(message);

    const payload = JSON.parse(message) as {
      id?: string;
      method?: string;
      params?: Record<string, unknown>;
    };

    const fixtureResponse = this.respond?.(payload.method ?? "", payload.params ?? {});
    if (fixtureResponse) {
      this.messageHandler(JSON.stringify({ id: payload.id, ...fixtureResponse }));
      return;
    }

    for (const notification of MockTransport.preResponseNotificationsByMethod.get(payload.method ?? "") ?? []) {
      this.messageHandler(JSON.stringify(notification));
    }

    if (payload.method?.startsWith("thread/realtime/")) {
      this.messageHandler(JSON.stringify({ id: payload.id, result: {} }));
      return;
    }

    if (MockTransport.requireLoadedThreads
      && ["review/start", "turn/start", "turn/steer", "turn/interrupt", "thread/compact/start", "thread/settings/update"]
        .includes(payload.method ?? "")
      && !this.loadedThreads.has(String(payload.params?.threadId))) {
      this.messageHandler(JSON.stringify({
        jsonrpc: "2.0",
        id: payload.id,
        error: { code: -32000, message: "thread not loaded" },
      }));
      return;
    }

    if (payload.method === "initialize") {
      const result: InitializeResponse = {
        userAgent:
          `codex_cli_rs/${MockTransport.serverVersion} (Mac OS 26.0; arm64)`,
        codexHome: MockTransport.codexHome,
        platformFamily: "unix",
        platformOs: "macos",
      };
      this.messageHandler(
        JSON.stringify({
          jsonrpc: "2.0",
          id: payload.id,
          result,
        })
      );
      return;
    }

    if (payload.method === "thread/backgroundTerminals/list") {
      this.messageHandler(JSON.stringify({
        jsonrpc: "2.0", id: payload.id,
        ...(MockTransport.backgroundTerminalError
          ? { error: MockTransport.backgroundTerminalError }
          : { result: MockTransport.backgroundTerminalPages.get(String(payload.params?.cursor ?? ""))
            ?? { data: [], nextCursor: null } }),
      }));
      return;
    }
    if (payload.method === "thread/backgroundTerminals/terminate") {
      this.messageHandler(JSON.stringify({ jsonrpc: "2.0", id: payload.id, result: { terminated: true } }));
      return;
    }

    if (payload.method === "thread/list") {
      const params = JSON.parse(message) as {
        params?: {
          archived?: boolean;
          limit?: number;
          searchTerm?: string;
          query?: string;
          filter?: string;
          cursor?: string;
          sortKey?: string;
          sourceKinds?: string[];
          useStateDbOnly?: boolean;
        };
      };
      const searchTerm =
        params.params?.searchTerm ?? params.params?.query ?? params.params?.filter;
      const threadListOverride = searchTerm
        ? MockTransport.threadListResultBySearchTerm.get(searchTerm)
        : undefined;
      if (threadListOverride) {
        this.messageHandler(
          JSON.stringify({
            jsonrpc: "2.0",
            id: payload.id,
            result: {
              data: params.params?.archived ? [] : threadListOverride,
              nextCursor: MockTransport.threadListNextCursor,
            },
          }),
        );
        return;
      }

      if (!searchTerm && MockTransport.unfilteredThreadListResult) {
        this.messageHandler(
          JSON.stringify({
            jsonrpc: "2.0",
            id: payload.id,
            result: {
              data: params.params?.archived
                ? []
                : MockTransport.unfilteredThreadListResult,
            },
          }),
        );
        return;
      }

      if (searchTerm === "missing-worktree") {
        this.messageHandler(
          JSON.stringify({
            jsonrpc: "2.0",
            id: payload.id,
            result: {
              data: params.params?.archived
                ? []
                : [
                    {
                      id: "thread-missing-worktree",
                      name: "Investigate chunk file errors",
                      updatedAt: 1_776_000_000,
                      cwd: "/Users/fixture-user/.codex/worktrees/0cb4/web-app",
                    }
                  ]
            }
          })
        );
        return;
      }

      if (searchTerm === "forked-worktree") {
        this.messageHandler(
          JSON.stringify({
            jsonrpc: "2.0",
            id: payload.id,
            result: {
              data: params.params?.archived
                ? []
                : [
                    {
                      id: "thread-forked-worktree",
                      name: "Plan Slidev theme extraction",
                      updatedAt: 1_776_100_000,
                      cwd: "/Users/example/.codex/worktrees/tree-epsilon/catalog-portal",
                      path: "/tmp/forked-worktree-rollout.jsonl",
                    }
                  ]
            }
          })
        );
        return;
      }

      if (searchTerm === "updated-at-sort") {
        this.messageHandler(
          JSON.stringify({
            jsonrpc: "2.0",
            id: payload.id,
            result: {
              data: params.params?.archived
                ? []
                : params.params?.sortKey === "updated_at"
                  ? [
                      {
                        id: "thread-recent",
                        name: "Recent catalog-portal thread",
                        updatedAt: 1_776_200_000,
                        cwd: "/Users/example/Projects/catalog-portal",
                      },
                      {
                        id: "thread-borderline",
                        name: "Borderline catalog-portal thread",
                        updatedAt: 1_772_510_658,
                        cwd: "/Users/example/Projects/catalog-portal",
                      },
                    ]
                  : [
                      {
                        id: "thread-recent",
                        name: "Recent catalog-portal thread",
                        updatedAt: 1_776_200_000,
                        cwd: "/Users/example/Projects/catalog-portal",
                      },
                      {
                        id: "thread-stale-created-order",
                        name: "Stale created-order thread",
                        updatedAt: 1_772_251_018,
                        cwd: "/Users/example/Projects/catalog-portal",
                      },
                    ]
            }
          })
        );
        return;
      }

      if (searchTerm === "jsonl-mtime-repair") {
        this.messageHandler(
          JSON.stringify({
            jsonrpc: "2.0",
            id: payload.id,
            result: {
              data: params.params?.archived
                ? []
                : [
                    {
                      id: "thread-jsonl-mtime",
                      name: "Automation - Review Approach",
                      updatedAt: params.params?.useStateDbOnly
                        ? 1_779_507_033
                        : 1_779_552_074,
                      cwd: "/Users/fixture-user/pwrdrvr/PwrAgent",
                    },
                  ],
            },
          }),
        );
        return;
      }

      if (searchTerm === "memory-preview") {
        const snapshot = buildAgentMemoryContext("PRIVATE-THREAD-INDEX");
        this.messageHandler(JSON.stringify({
          jsonrpc: "2.0", id: payload.id,
          result: { data: [
            { id: "thread-memory-mirror", name: "Untitled thread", preview: `Run the integration suite\n${snapshot}` },
            { id: "thread-truncated-memory-mirror", name: "Untitled thread", preview: snapshot.slice(0, -10) },
          ] },
        }));
        return;
      }

      if (searchTerm === "placeholder-title") {
        this.messageHandler(
          JSON.stringify({
            jsonrpc: "2.0",
            id: payload.id,
            result: {
              data: params.params?.archived
                ? []
                : [
                    {
                      id: "thread-placeholder-title",
                      name: "Untitled thread",
                      preview: "Why do all the worktree-hashes start with `moi`?",
                      updatedAt: 1_777_401_255,
                      cwd: "/Users/fixture-user/pwrdrvr/PwrAgent",
                    },
                  ],
            },
          }),
        );
        return;
      }

      if (searchTerm === "prompt-placeholder-title") {
        this.messageHandler(
          JSON.stringify({
            jsonrpc: "2.0",
            id: payload.id,
            result: {
              data: params.params?.archived
                ? []
                : [
                    {
                      id: "thread-prompt-placeholder-title",
                      name: "Let's make a button with an animated jaguar sipping tea. Just for grins.",
                      preview:
                        "Let's make a button with an animated jaguar sipping tea. Just for grins.",
                      updatedAt: 1_777_401_256,
                      cwd: "/Users/fixture-user/pwrdrvr/PwrAgent",
                    },
                  ],
            },
          }),
        );
        return;
      }

      if (searchTerm === "paginated-archive") {
        this.messageHandler(
          JSON.stringify({
            jsonrpc: "2.0",
            id: payload.id,
            result: {
              data:
                params.params?.archived && params.params?.cursor === "archive-page-2"
                  ? [
                      {
                        id: "thread-archived-page-2",
                        name: "Archived page two",
                        updatedAt: 1_776_300_000,
                        cwd: "/Users/fixture-user/pwrdrvr/PwrAgent",
                      },
                    ]
                  : params.params?.archived
                    ? [
                        {
                          id: "thread-archived-page-1",
                          name: "Archived page one",
                          updatedAt: 1_776_400_000,
                          cwd: "/Users/fixture-user/pwrdrvr/PwrAgent",
                        },
                      ]
                    : [],
              nextCursor:
                params.params?.archived && params.params?.cursor !== "archive-page-2"
                  ? "archive-page-2"
                  : null,
            },
          }),
        );
        return;
      }

      if (searchTerm === "catalog-portal-parity") {
        const matchesCodexWindow =
          params.params?.limit === 50 &&
          params.params?.sortKey === "updated_at" &&
          JSON.stringify(params.params?.sourceKinds) ===
          JSON.stringify(["cli", "vscode"]);

        this.messageHandler(
          JSON.stringify({
            jsonrpc: "2.0",
            id: payload.id,
            result: {
              data: params.params?.archived
                ? []
                : matchesCodexWindow
                  ? [
                      {
                        id: "thread-projmgr",
                        name: "catalog-portal ProjMgr",
                        updatedAt: 1_776_298_236,
                        cwd: "/Users/example/Projects/catalog-portal",
                        gitInfo: {
                          branch: "main",
                          originUrl: "git@github.com:ExampleOrg/catalog-portal.git",
                        },
                      },
                      {
                        id: "019d88a2-0e0b-77f0-bfce-130ae8e37d8f",
                        name: "Plan Slidev theme extraction",
                        updatedAt: 1_776_179_110,
                        cwd: "/Users/example/.codex/worktrees/tree-epsilon/catalog-portal",
                        path: "/tmp/missing-worktree-rollout.jsonl",
                        gitInfo: {
                          branch: "codex/plan-slidev-theme-extraction",
                          originUrl: "git@github.com:ExampleOrg/catalog-portal.git",
                        },
                      },
                      {
                        id: "thread-deck",
                        name: "Create Project Manager deck",
                        updatedAt: 1_776_019_529,
                        cwd: "/Users/example/Projects/catalog-portal",
                        gitInfo: {
                          branch: "main",
                          originUrl: "git@github.com:ExampleOrg/catalog-portal.git",
                        },
                      },
                    ]
                  : [
                      {
                        id: "thread-projmgr",
                        name: "catalog-portal ProjMgr",
                        updatedAt: 1_776_298_236,
                        cwd: "/Users/example/Projects/catalog-portal",
                        gitInfo: {
                          branch: "main",
                          originUrl: "git@github.com:ExampleOrg/catalog-portal.git",
                        },
                      },
                      {
                        id: "019d88a2-0e0b-77f0-bfce-130ae8e37d8f",
                        name: "Plan Slidev theme extraction",
                        updatedAt: 1_776_179_110,
                        cwd: "/Users/example/.codex/worktrees/tree-epsilon/catalog-portal",
                        path: "/tmp/missing-worktree-rollout.jsonl",
                        gitInfo: {
                          branch: "codex/plan-slidev-theme-extraction",
                          originUrl: "git@github.com:ExampleOrg/catalog-portal.git",
                        },
                      },
                      {
                        id: "thread-deck",
                        name: "Create Project Manager deck",
                        updatedAt: 1_776_019_529,
                        cwd: "/Users/example/Projects/catalog-portal",
                        gitInfo: {
                          branch: "main",
                          originUrl: "git@github.com:ExampleOrg/catalog-portal.git",
                        },
                      },
                      {
                        id: "019cb1de-230c-71f1-a833-8880f2ea1a4a",
                        name: "is this thing on?",
                        updatedAt: 1_772_510_658,
                        cwd: "/Users/example/Projects/catalog-portal",
                        gitInfo: {
                          branch: "main",
                          originUrl: "git@github.com:ExampleOrg/catalog-portal.git",
                        },
                      },
                      {
                        id: "019c9cc2-6ea3-7d40-817d-9590d9118bbd",
                        name: "Gather Reddit feedback screenshots",
                        updatedAt: 1_772_391_226,
                        cwd: "/Users/example/Projects/catalog-portal",
                        gitInfo: {
                          branch: "main",
                          originUrl: "git@github.com:ExampleOrg/catalog-portal.git",
                        },
                      },
                    ]
            }
          })
        );
        return;
      }

      if (params.params?.archived === true) {
        this.messageHandler(
          JSON.stringify({
            jsonrpc: "2.0",
            id: payload.id,
            result: {
              data: [
                {
                  id: "thread-renamed",
                  name: "Spud up the thread",
                  preview:
                    "Name this thread something funny and spunky. Something about potatoes.",
                  updatedAt: 1_763_500_500,
                  cwd: "/Users/fixture-user/pwrdrvr/PwrAgent",
                },
                {
                  id: "thread-archive",
                  name: "Retired archived thread",
                  preview: "This one should not appear in the active navigation list.",
                  updatedAt: 1_763_500_250,
                  cwd: "/Users/fixture-user/pwrdrvr/PwrAgent",
                }
              ]
            }
          })
        );
        return;
      }

      this.messageHandler(
        JSON.stringify({
          jsonrpc: "2.0",
          id: payload.id,
          result: {
            threads: [
              {
                id: "thread-2",
                title: "Ship desktop shell",
                summary: "Hook up Electron and the sidebar",
                status: { type: "active", activeFlags: [] },
                updatedAt: 1_763_500_000,
                session: {
                  cwd: "/Users/fixture-user/pwrdrvr/PwrAgent"
                }
              },
              {
                id: "thread-1",
                preview:
                  "I need a bedtime story about Nvidia and building AI through programmable shaders as an accident.",
                text: "Do not leak this planning prompt into the thread browser",
                updatedAt: 1_763_400_000,
                session: {
                  cwd: "/Users/fixture-user/pwrdrvr/openclaw-codex-app-server"
                }
              },
              {
                id: "thread-renamed",
                preview:
                  "Name this thread something funny and spunky. Something about potatoes.",
                updatedAt: 1_763_500_100,
                session: {
                  cwd: "/Users/fixture-user/pwrdrvr/PwrAgent"
                }
              },
              {
                id: "thread-placeholder",
                name: "Untitled thread",
                preview: "Investigate why new Codex threads keep showing as untitled",
                updatedAt: 1_763_500_050,
                session: {
                  cwd: "/Users/fixture-user/pwrdrvr/PwrAgent"
                }
              }
            ]
          }
        })
      );
      return;
    }

    if (payload.method === "server/capabilities/read") {
      this.messageHandler(
        JSON.stringify({
          jsonrpc: "2.0",
          id: payload.id,
          result: MockTransport.serverCapabilitiesResult,
        }),
      );
      return;
    }

    if (payload.method === "model/list") {
      this.messageHandler(
        JSON.stringify({
          jsonrpc: "2.0",
          id: payload.id,
          result: MockTransport.modelListResult,
        })
      );
      return;
    }

    if (payload.method === "config/value/write") {
      MockTransport.lastConfigValueWritePayload = JSON.parse(message).params;
      this.messageHandler(
        JSON.stringify({
          jsonrpc: "2.0",
          id: payload.id,
          result: MockTransport.configValueWriteResult,
        })
      );
      return;
    }

    if (payload.method === "config/read") {
      if (MockTransport.configReadError) {
        this.messageHandler(
          JSON.stringify({
            jsonrpc: "2.0",
            id: payload.id,
            error: {
              code: MockTransport.configReadError.code ?? -32000,
              message: MockTransport.configReadError.message,
            },
          }),
        );
        return;
      }
      this.messageHandler(
        JSON.stringify({
          jsonrpc: "2.0",
          id: payload.id,
          result: MockTransport.configReadResult,
        }),
      );
      return;
    }

    if (payload.method === "mcpServerStatus/list") {
      if (MockTransport.deferMcpServerStatus) {
        this.mcpServerStatusResponse = () => this.messageHandler(JSON.stringify({
          jsonrpc: "2.0",
          id: payload.id,
          result: MockTransport.threadMcpServerStatusResult,
        }));
        return;
      }
      const error = payload.params?.threadId
        ? MockTransport.mcpServerStatusThreadError
          ?? MockTransport.mcpServerStatusError
        : MockTransport.mcpServerStatusError;
      if (error) {
        this.messageHandler(
          JSON.stringify({
            jsonrpc: "2.0",
            id: payload.id,
            error: {
              code: error.code ?? -32000,
              message: error.message,
            },
          }),
        );
        return;
      }
      this.messageHandler(
        JSON.stringify({
          jsonrpc: "2.0",
          id: payload.id,
          result: MockTransport.threadMcpServerStatusResult,
        }),
      );
      return;
    }

    if (payload.method === "config/mcpServer/reload") {
      this.messageHandler(
        JSON.stringify({
          jsonrpc: "2.0",
          id: payload.id,
          result: {},
        }),
      );
      return;
    }

    if (payload.method === "mcpServer/oauth/login") {
      this.messageHandler(
        JSON.stringify({
          jsonrpc: "2.0",
          id: payload.id,
          result: {
            authorizationUrl: "https://example.test/oauth",
            ...(payload.params?.threadId ? { loginId: "attempt-1" } : {}),
          },
        }),
      );
      return;
    }

    if (payload.method === "account/read") {
      this.messageHandler(JSON.stringify({ jsonrpc: "2.0", id: payload.id, result: MockTransport.accountResult }));
      return;
    }
    if (payload.method === "account/rateLimits/read") {
      this.messageHandler(
        JSON.stringify({
          jsonrpc: "2.0",
          id: payload.id,
          result: MockTransport.rateLimitsResult,
        })
      );
      return;
    }

    if (payload.method === "account/usage/read") {
      if (MockTransport.accountUsageError) {
        this.messageHandler(JSON.stringify({ id: payload.id, error: MockTransport.accountUsageError }));
        return;
      }
      this.messageHandler(
        JSON.stringify({
          jsonrpc: "2.0",
          id: payload.id,
          result: MockTransport.accountUsageResult,
        }),
      );
      return;
    }

    if (payload.method === "thread/turns/list") {
      const threadId = String(payload.params?.threadId ?? "");
      const cursor = String(payload.params?.cursor ?? "");
      const transientError =
        MockTransport.threadTurnsListTransientErrorsByRequest
          .get(`${threadId}:${cursor}`)
          ?.shift();
      if (transientError) {
        this.messageHandler(
          JSON.stringify({
            jsonrpc: "2.0",
            id: payload.id,
            error: transientError,
          }),
        );
        return;
      }
      this.messageHandler(
        JSON.stringify({
          jsonrpc: "2.0",
          id: payload.id,
          result:
            MockTransport.threadTurnsListResultByRequest.get(`${threadId}:${cursor}:${payload.params?.itemsView}`) ??
            MockTransport.threadTurnsListResultByRequest.get(
              `${threadId}:${cursor}`,
            ) ?? { data: [], nextCursor: null, backwardsCursor: null },
        }),
      );
      return;
    }

    if (payload.method === "thread/items/read") {
      const response = JSON.stringify({ jsonrpc: "2.0", id: payload.id,
        ...(MockTransport.threadItemsReadError ? { error: MockTransport.threadItemsReadError }
          : { result: MockTransport.threadItemsReadResult }),
      });
      this.itemResponseBytes.push(Buffer.byteLength(response));
      this.messageHandler(response);
      return;
    }

    if (
      payload.method === "thread/items/list"
      || payload.method === "thread/turns/items/list"
    ) {
      const threadId = String(payload.params?.threadId ?? "");
      const turnId = String(payload.params?.turnId ?? "");
      const cursor = String(payload.params?.cursor ?? "");
      const transientError =
        MockTransport.threadItemsListTransientErrorsByRequest
          .get(`${threadId}:${turnId}:${cursor}`)
          ?.shift();
      if (transientError) {
        this.messageHandler(
          JSON.stringify({
            jsonrpc: "2.0",
            id: payload.id,
            error: transientError,
          }),
        );
        return;
      }
      const response = JSON.stringify({
        jsonrpc: "2.0",
        id: payload.id,
        result:
          MockTransport.threadItemsListResultByRequest.get(
            `${threadId}:${turnId}:${cursor}`,
          ) ?? { data: [], nextCursor: null, backwardsCursor: null },
      });
      this.itemResponseBytes.push(Buffer.byteLength(response));
      this.messageHandler(response);
      return;
    }

    if (payload.method === "thread/loaded/list") {
      this.messageHandler(JSON.stringify(MockTransport.threadLoadedListUnsupported
        ? { jsonrpc: "2.0", id: payload.id, error: { code: -32601, message: "Method not found" } }
        : { jsonrpc: "2.0", id: payload.id, result: { data: [...this.loadedThreads], nextCursor: null } }));
      return;
    }

    if (payload.method === "thread/read"
      && MockTransport.threadStatusByThreadId.has(String(payload.params?.threadId))) {
      const threadId = String(payload.params?.threadId);
      this.messageHandler(JSON.stringify({
        jsonrpc: "2.0",
        id: payload.id,
        result: { thread: { id: threadId, status: MockTransport.threadStatusByThreadId.get(threadId) } },
      }));
      return;
    }

    if (payload.method === "fs/readFile") {
      this.messageHandler(JSON.stringify({ jsonrpc: "2.0", id: payload.id, result: { dataBase64: Buffer.from("opaque handoff fixture").toString("base64") } }));
      return;
    }
    if (payload.method === "thread/read") {
      const threadId = (JSON.parse(message) as { params?: { threadId?: string } }).params?.threadId;
      const transientErrors = threadId
        ? MockTransport.readThreadTransientErrorsByThreadId.get(threadId)
        : undefined;
      const readThreadError =
        transientErrors?.shift()
        ?? (threadId
          ? MockTransport.readThreadErrorByThreadId.get(threadId)
          : undefined);
      const readThreadResult = threadId
        ? MockTransport.readThreadResultByThreadId.get(threadId)
        : undefined;
      if (readThreadError) {
        this.messageHandler(
          JSON.stringify({
            jsonrpc: "2.0",
            id: payload.id,
            error: readThreadError
          })
        );
        return;
      }

      if (readThreadResult) {
        this.messageHandler(
          JSON.stringify({
            jsonrpc: "2.0",
            id: payload.id,
            result: readThreadResult
          })
        );
        return;
      }

      if (threadId === "thread-images") {
        this.messageHandler(
          JSON.stringify({
            jsonrpc: "2.0",
            id: payload.id,
            result: {
              thread: {
                turns: [
                  {
                    id: "turn-images",
                    startedAt: 1_763_500_150,
                    items: [
                      {
                        type: "userMessage",
                        id: "item-image-1",
                        content: [
                          {
                            type: "input_text",
                            text: "Describe this image"
                          },
                          {
                            type: "input_image",
                            image_url: "data:image/png;base64,aGVsbG8="
                          }
                        ]
                      },
                      {
                        type: "userMessage",
                        id: "item-image-2",
                        content: [
                          {
                            type: "input_image",
                            image_url: "https://example.com/thread-image.png",
                            alt: "Thread image"
                          }
                        ]
                      }
                    ]
                  }
                ]
              }
            }
          })
        );
        return;
      }

      this.messageHandler(
        JSON.stringify({
          jsonrpc: "2.0",
          id: payload.id,
          result: {
            thread: {
              turns: [
                {
                  id: "turn-1",
                  startedAt: 1_763_500_100,
                  items: [
                    {
                      type: "userMessage",
                      id: "item-1",
                      content: [
                        {
                          type: "text",
                          text: "Show me the current desktop thread shell"
                        }
                      ]
                    },
                    {
                      type: "agentMessage",
                      id: "item-2",
                      phase: "commentary",
                      text: "I’m tracing the transcript scroll container."
                    },
                    {
                      type: "commandExecution",
                      id: "item-3",
                      status: "completed",
                      command: "/bin/zsh -lc 'sed -n 1,220p TranscriptList.tsx'",
                      commandActions: [
                        {
                          type: "read",
                          path: "/repo/apps/desktop/src/renderer/src/features/thread-detail/TranscriptList.tsx"
                        }
                      ]
                    },
                    {
                      type: "commandExecution",
                      id: "item-4",
                      status: "completed",
                      command: "/bin/zsh -lc 'pwd && rg --files'",
                      commandActions: [
                        {
                          type: "unknown"
                        }
                      ]
                    },
                    {
                      type: "fileChange",
                      id: "item-5",
                      status: "completed",
                      changes: [
                        {
                          path: "/repo/apps/desktop/src/renderer/src/features/thread-detail/TranscriptList.tsx",
                          kind: {
                            type: "update"
                          },
                          diff: [
                            "--- a/apps/desktop/src/renderer/src/features/thread-detail/TranscriptList.tsx",
                            "+++ b/apps/desktop/src/renderer/src/features/thread-detail/TranscriptList.tsx",
                            "@@ -1,3 +1,4 @@",
                            " import { useCallback } from \"react\";",
                            "-import { TranscriptMessage } from \"./TranscriptMessage\";",
                            "+import { TranscriptActivity } from \"./TranscriptActivity\";",
                            "+import { TranscriptMessage } from \"./TranscriptMessage\";"
                          ].join("\n")
                        }
                      ]
                    },
                    {
                      type: "agentMessage",
                      id: "item-6",
                      phase: "final_answer",
                      text: "The desktop shell is live and listing Codex threads."
                    }
                  ]
                }
              ]
            }
          }
        })
      );
      return;
    }

    if (payload.method === "thread/start") {
      const error = MockTransport.threadStartErrors.shift();
      if (error) {
        this.messageHandler(JSON.stringify({ jsonrpc: "2.0", id: payload.id, error }));
        return;
      }
      const result = MockTransport.threadStartResult as { thread?: { id?: string } };
      if (result.thread?.id) {
        this.loadedThreads.add(result.thread.id);
      }
      this.messageHandler(
        JSON.stringify({
          jsonrpc: "2.0",
          id: payload.id,
          result: MockTransport.threadStartResult
        })
      );
      return;
    }

    if (payload.method === "thread/fork") {
      this.messageHandler(
        JSON.stringify({
          jsonrpc: "2.0",
          id: payload.id,
          result: MockTransport.threadForkResult
        })
      );
      return;
    }

    if (payload.method === "thread/resume") {
      if (MockTransport.threadResumeError) {
        this.messageHandler(
          JSON.stringify({
            jsonrpc: "2.0",
            id: payload.id,
            error: {
              code: MockTransport.threadResumeError.code ?? -32000,
              message: MockTransport.threadResumeError.message,
            },
          })
        );
        return;
      }
      this.loadedThreads.add(String(payload.params?.threadId));
      this.messageHandler(
        JSON.stringify({
          jsonrpc: "2.0",
          id: payload.id,
          result: MockTransport.threadResumeResult
        })
      );
      return;
    }

    if (payload.method === "thread/delete") {
      this.messageHandler(JSON.stringify({ jsonrpc: "2.0", id: payload.id, result: {} }));
      return;
    }

    if (payload.method === "thread/archive") {
      this.messageHandler(
        JSON.stringify({
          jsonrpc: "2.0",
          id: payload.id,
          result: MockTransport.threadArchiveResult
        })
      );
      return;
    }

    if (payload.method === "thread/unarchive") {
      this.messageHandler(
        JSON.stringify({
          jsonrpc: "2.0",
          id: payload.id,
          result: MockTransport.threadUnarchiveResult
        })
      );
      return;
    }

    if (payload.method === "thread/name/set") {
      const name = typeof payload.params?.name === "string"
        ? payload.params.name
        : undefined;
      const threadNameSetError = name
        ? MockTransport.threadNameSetTransientErrorsByName.get(name)?.shift()
        : undefined;
      if (threadNameSetError) {
        this.messageHandler(
          JSON.stringify({
            jsonrpc: "2.0",
            id: payload.id,
            error: threadNameSetError,
          }),
        );
        return;
      }
      this.messageHandler(
        JSON.stringify({
          jsonrpc: "2.0",
          id: payload.id,
          result: MockTransport.threadNameSetResult
        })
      );
      return;
    }

    if (payload.method === "thread/backgroundTerminals/clean") {
      this.messageHandler(
        JSON.stringify({
          jsonrpc: "2.0",
          id: payload.id,
          result: {},
        }),
      );
      return;
    }

    if (payload.method === "thread/unsubscribe") {
      // Codex unloads an idle thread once its last subscriber leaves.
      this.loadedThreads.delete(String(payload.params?.threadId));
      this.messageHandler(
        JSON.stringify({
          jsonrpc: "2.0",
          id: payload.id,
          result: {},
        }),
      );
      return;
    }

    if (payload.method === "turn/settings/update") {
      this.messageHandler(JSON.stringify({ id: payload.id, result: { status: "applied" } }));
      return;
    }

    if (payload.method === "thread/settings/update") {
      if (MockTransport.threadSettingsUpdateError) {
        this.messageHandler(JSON.stringify({ id: payload.id, error: { code: -32000, message: MockTransport.threadSettingsUpdateError } }));
        return;
      }
      const result: ThreadSettingsUpdateResponse = {};
      this.messageHandler(
        JSON.stringify({
          jsonrpc: "2.0",
          id: payload.id,
          result,
        })
      );
      return;
    }

    if (payload.method === "turn/start") {
      if (MockTransport.turnStartPreResponseNotification) {
        this.messageHandler(JSON.stringify(MockTransport.turnStartPreResponseNotification));
      }
      this.messageHandler(
        JSON.stringify({
          jsonrpc: "2.0",
          id: payload.id,
          result: MockTransport.turnStartResult
        })
      );
      return;
    }

    if (payload.method === "thread/revert") {
      this.messageHandler(JSON.stringify({
        jsonrpc: "2.0",
        id: payload.id,
        result: { turnsBackwardsCursor: null, itemsBackwardsCursor: null },
      }));
      return;
    }

    if (payload.method === "turn/steer" || payload.method === "thread/compact/start") {
      this.messageHandler(JSON.stringify({
        jsonrpc: "2.0",
        id: payload.id,
        result: { turnId: "turn-1" },
      }));
      return;
    }

    if (payload.method === "review/start") {
      this.messageHandler(
        JSON.stringify({
          jsonrpc: "2.0",
          id: payload.id,
          result: MockTransport.reviewStartResult
        })
      );
      return;
    }

    if (payload.method === "turn/interrupt") {
      if (MockTransport.turnInterruptResponseMode === "timeout") {
        return;
      }

      this.messageHandler(
        JSON.stringify({
          jsonrpc: "2.0",
          id: payload.id,
          result: MockTransport.turnInterruptResult
        })
      );
      return;
    }

    if (payload.method === "skills/list") {
      this.messageHandler(
        JSON.stringify({
          jsonrpc: "2.0",
          id: payload.id,
          result: {
            data: [
              {
                cwd: "/Users/fixture-user/pwrdrvr/PwrAgent",
                skills: [
                  {
                    name: "frontend-design",
                    description: "Design and verify renderer UI work.",
                    shortDescription: "Renderer UI design workflow.",
                    path: "/Users/fixture-user/.codex/skills/frontend-design/SKILL.md",
                    scope: "user",
                    enabled: true,
                  },
                  {
                    name: "documents:documents",
                    description: "Create, edit, and review Word documents and Google Docs in depth.",
                    shortDescription: "Legacy SKILL.md summary.",
                    interface: {
                      displayName: "Documents",
                      shortDescription: "Create and edit Word and Google Docs files",
                      iconSmallUrl: null,
                      iconLargeUrl: null,
                    },
                    path: "/Users/fixture-user/.codex/plugins/cache/openai-primary-runtime/documents/26.904.11930/skills/documents/SKILL.md",
                    scope: "user",
                    enabled: true,
                    pluginId: "documents@openai-primary-runtime",
                  },
                ],
                commands: [
                  {
                    name: "resume",
                    description: "Resume the active task.",
                    aliases: ["continue"],
                  },
                ],
                errors: [],
              },
            ],
          },
        })
      );
    }
  }

  setMessageHandler(handler: (message: string) => void): void {
    this.messageHandler = (message) => {
      if (this.captureHistoryResponses) {
        const response = JSON.parse(message);
        const request = this.sentMessages.map((sent) => JSON.parse(sent)).findLast((sent) => sent.id === response.id);
        if (["thread/read", "thread/turns/list", "thread/items/list", "thread/items/read", "thread/turns/items/list"].includes(request?.method)) {
          this.historyResponses.push({ method: request.method, bytes: Buffer.byteLength(message) });
        }
      }
      handler(message);
    };
  }

  setCloseHandler(handler: (error?: Error) => void): void {
    this.closeHandler = handler;
  }

  emitInbound(payload: unknown): void {
    this.messageHandler(JSON.stringify(payload));
  }
}

vi.mock("../codex-app-server/stdio-transport", () => {
  class MockStdioJsonRpcTransport extends MockTransport {
    constructor(options?: unknown) {
      super(options);
    }
  }

  return {
    StdioJsonRpcTransport: MockStdioJsonRpcTransport
  };
});

// Load the registry's desktop dependency graph during collection, after the
// transport mock's base class is initialized. Its cold transform/import cost
// must not consume the listing workload test's five-second execution budget.
const { createDesktopBackendRegistry } = await import("../app-server/backend-registry-wiring");

async function waitForLatestTransportRequest(
  method: string,
  timeoutMs = 1_000
): Promise<MockTransport> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const transport = MockTransport.instances.at(-1);
    if (
      transport?.sentMessages.some((message) => {
        const payload = JSON.parse(message) as { method?: string };
        return payload.method === method;
      })
    ) {
      return transport;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Timed out waiting for ${method} request`);
}

describe("CodexAppServerClient", () => {
  it("rechecks portable discovery on one transport without rewriting the thread's MCP servers", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    let portableDiscovery = false;
    const client = new CodexAppServerClient({ portableDiscovery: () => portableDiscovery });
    const mcpServers = { owner_tools: { url: "http://127.0.0.1:9876/mcp", enabled: true } };
    const start = () => client.startThread({ config: { mcp_servers: mcpServers } });
    try {
      await start();
      portableDiscovery = true;
      await start();

      const configs = MockTransport.instances.at(-1)?.sentMessages
        .map((message) => JSON.parse(message))
        .filter(({ method }) => method === "thread/start")
        .map(({ params }) => params.config);
      expect(configs?.map(({ features }) => features?.code_mode_only)).toEqual([undefined, true]);
      expect(configs?.map(({ mcp_servers }) => mcp_servers)).toEqual([mcpServers, mcpServers]);
    } finally {
      await client.close();
    }
  });

  // An unsubscribed thread stays resident. A resume with overrides replaces it
  // only when it has no subscribers and no live turn. Check the effective
  // session at each accepted turn, including the initial untouched worker.
  it.each([false, true])("reuses one Factory worker and restores ordinary tools (fresh: %s)", async (fresh) => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const host = getOwnerHostServices();
    const runtimePolicy = createOutpostRuntimePolicy({ PWRAGENT_OUTPOST_FEDERATION_ROLE: "full" });
    installOwnerHostServices({ ...host, runtimePolicy });
    const flushDiagnostics = Promise.withResolvers<void>();
    const client = createCodexAppServerGenerationPool(() => new CodexAppServerClient({
      connectionObserver: { onMessage: ({ envelope }) => envelope.method === "thread/status/changed" ? flushDiagnostics.promise : undefined },
    }), {
      isThreadBusy: () => false, isThreadPinned: () => false, checkIntervalMs: 0,
    });
    const threadId = "thread-3";
    const cwd = path.join(os.tmpdir(), "pwragent-factory-fixture", "worktree");
    const permissionProfile = "pwragent-outpost-workspace-write";
    const input = [{ type: "text" as const, text: "Run local tests." }];
    const tool = { type: "function" as const, name: "operator_tool", description: "Operator tool", inputSchema: {}, deferLoading: false };
    const factory = { threadId, cwd, permissionProfile, input, onBeforeStart: async () => true };
    const manual = { threadId, cwd, input, approvalPolicy: "on-request", sandbox: "read-only", dynamicTools: [tool] };
    let saved = !fresh;
    let subscribed = true;
    let active: string | undefined;
    let serial = 0;
    let session: Record<string, unknown> = { permissions: "pwragent-outpost-read-only", dynamicTools: [tool] };
    let otherSubscriber = false;
    let malformedRelease = false;
    let unknownStart = false;
    let unrelatedTurn: string | undefined;
    const snapshots: Array<Record<string, unknown>> = [];
    const transport = MockTransport.instances.at(-1)!;
    transport.respond = (method, params) => {
      const metadata = { id: threadId, status: { type: active ? "active" : "idle" }, historyMode: "paginated", ephemeral: false };
      if (method === "thread/start") return { result: { thread: metadata } };
      if (method === "server/capabilities/read") return { result: { codeModeOutputReducer: { protocolVersion: 1, dynamicToolsResumeField: "dynamicTools" } } };
      if (method === "config/read") return { result: { config: { mcp_servers: { local: {} } } } };
      if (params.threadId === "other-worker" && method === "turn/start") {
        unrelatedTurn = "other-turn";
        transport.notify("turn/started", { threadId: "other-worker", turn: { id: unrelatedTurn, status: "inProgress" } });
        return { result: { turn: { id: unrelatedTurn } } };
      }
      if (params.threadId !== threadId) return;
      if (method === "thread/read") {
        if (params.includeTurns) saved = true;
        return { result: { thread: { ...metadata, turns: [] } } };
      }
      if (method === "thread/unsubscribe") {
        if (malformedRelease) return { result: {} };
        const status = subscribed ? "unsubscribed" : "notSubscribed";
        if (otherSubscriber) transport.notify("thread/status/changed", { threadId, status: { type: "notLoaded" } });
        subscribed = false;
        return { result: { status } };
      }
      if (method === "thread/resume") {
        if (!saved) return { error: { code: -32600, message: "no rollout found" } };
        if (!subscribed && !otherSubscriber && !active && (params.config || params.permissions)) {
          transport.notify("thread/status/changed", { threadId, status: { type: "notLoaded" } });
          session = params;
        }
        subscribed = true;
        return { result: { ...session, thread: { ...metadata, environments: [] }, activePermissionProfile: { id: session.permissions } } };
      }
      if (method === "mcpServerStatus/list") return { result: { data: [], nextCursor: null } };
      if (method === "turn/start") {
        expect(active).toBeUndefined();
        snapshots.push(session);
        active = `worker-turn-${++serial}`;
        transport.notify("turn/started", { threadId, turn: { id: active, status: "inProgress" } });
        return { result: unknownStart ? { turn: {} } : { turn: { id: active } } };
      }
    };
    const complete = async () => {
      const finished = Promise.withResolvers<void>();
      const stop = client.onNotification((event) => { if (event.method === "turn/completed") finished.resolve(); });
      transport.notify("turn/completed", { threadId, turn: { id: active, status: "completed" } });
      active = undefined;
      await finished.promise;
      stop();
    };
    try {
      if (fresh) await client.startThread({ cwd, dynamicTools: [tool] });
      const ready = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<boolean>();
      const first = client.startFactoryBuilderTurn({ ...factory, onBeforeStart: () => {
        ready.resolve();
        return gate.promise;
      } });
      await Promise.race([ready.promise, first]);
      try {
        await expect(client.startTurn(manual)).rejects.toThrow("already has a turn starting");
        await expect(client.startFactoryBuilderTurn(factory)).rejects.toThrow("request_start_refused");
        await expect(client.startTurn({ ...manual, threadId: "other-worker" })).resolves.toMatchObject({ turnId: "other-turn" });
      } finally {
        gate.resolve(true);
        await first;
      }
      await expect(client.startFactoryBuilderTurn(factory)).rejects.toThrow("request_start_refused");
      await complete();
      malformedRelease = true;
      await expect(client.startFactoryBuilderTurn(factory)).rejects.toThrow("request_start_refused");
      malformedRelease = false;
      otherSubscriber = true;
      await expect(client.startFactoryBuilderTurn(factory)).rejects.toThrow("request_start_refused");
      await expect(client.startTurn(manual)).rejects.toThrow("did not confirm");
      otherSubscriber = false;
      expect(snapshots).toHaveLength(1);
      await expect(client.startFactoryBuilderTurn(factory)).resolves.toMatchObject({ turnId: "worker-turn-2" });
      await complete();
      unknownStart = true;
      await expect(client.startFactoryBuilderTurn(factory)).rejects.toThrow("turn identity is unknown");
      await expect(client.startTurn(manual)).rejects.toThrow("is not idle");
      await expect(client.startFactoryBuilderTurn(factory)).rejects.toThrow("request_start_refused");
      await complete();
      unknownStart = false;
      await expect(client.startTurn(manual)).resolves.toMatchObject({ turnId: "worker-turn-4" });
      expect(snapshots.slice(0, 3)).toEqual(Array.from({ length: 3 }, () => expect.objectContaining({
        approvalPolicy: "never", permissions: permissionProfile, dynamicTools: [],
        config: expect.objectContaining({ mcp_servers: { local: { enabled: false } } }),
      })));
      expect(snapshots[3]).toMatchObject({ approvalPolicy: "on-request", permissions: "pwragent-outpost-read-only", dynamicTools: [tool] });
      expect(snapshots[3]?.config).toBeUndefined();
      expect(client.threadDependsOnAppServer("other-worker")).toBe(true);
      expect(unrelatedTurn).toBe("other-turn");
      expect(transport.sentMessages.map((message) => JSON.parse(message))
        .filter(({ method, params }) => method === "thread/read" && params.includeTurns)).toHaveLength(fresh ? 1 : 0);
      expect(transport.closeCount).toBe(0);
    } finally {
      flushDiagnostics.resolve();
      await client.close();
      installOwnerHostServices(host);
    }
  });

  it.each(["allowed", "MCP server", "wrong profile", "resident session", "remote environment", "revoked", "unsupported"])(
    "requires workspace-only provider proof before sending Factory input (%s)", async (scenario) => {
      const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
      const client = new CodexAppServerClient();
      const threadId = "thread-2";
      const cwd = "/fixture/worktree";
      const permissionProfile = "pwragent-outpost-workspace-write";
      const input = [{ type: "text" as const, text: "Run local tests." }];
      MockTransport.configReadResult = { config: { mcp_servers: { "inherited-forge": {}, "pwragent_tools": {} } } };
      MockTransport.serverCapabilitiesResult = scenario === "unsupported" ? {} : {
        codeModeOutputReducer: { protocolVersion: 1, dynamicToolsResumeField: "dynamicTools" },
      };
      MockTransport.instances.at(-1)!.respond = (method) => method === "thread/unsubscribe"
        ? { result: { status: scenario === "resident session" ? "unsubscribed" : "notLoaded" } } : undefined;
      MockTransport.threadStatusByThreadId.set(threadId, { type: scenario === "resident session" ? "idle" : "notLoaded" });
      MockTransport.threadResumeResult = {
        thread: { id: threadId, status: { type: "idle" }, environments: scenario === "remote environment" ? [{ environmentId: "remote" }] : [] },
        cwd, runtimeWorkspaceRoots: [cwd], modelProvider: "openai", approvalPolicy: "never",
        activePermissionProfile: { id: scenario === "wrong profile" ? ":workspace" : permissionProfile },
      };
      MockTransport.threadMcpServerStatusResult = { data: scenario === "MCP server" ? [{ name: "inherited-forge", tools: {} }] : [], nextCursor: null };
      const getRequests = () => MockTransport.instances.flatMap(({ sentMessages }) => sentMessages)
        .map((message) => JSON.parse(message) as { method: string; params: object });
      try {
        const started = client.startFactoryBuilderTurn({ threadId, cwd, input, permissionProfile,
          onBeforeStart: async () => scenario !== "revoked" });
        if (scenario !== "allowed") {
          await expect(started).rejects.toThrow("request_start_refused");
          expect(getRequests().filter(({ method }) => method === "turn/start")).toHaveLength(0);
          return;
        }
        await expect(started).resolves.toEqual({ threadId, turnId: "turn-1" });
        const proof = getRequests();
        expect(proof.find(({ method }) => method === "thread/resume")?.params).toMatchObject({
          cwd, runtimeWorkspaceRoots: [cwd], modelProvider: "openai", approvalsReviewer: "user", dynamicTools: [],
          config: { web_search: "disabled", notify: [], features: { hooks: false, apps: false, plugins: false, multi_agent: false },
            mcp_servers: { "inherited-forge": { enabled: false }, pwragent_tools: { enabled: false } } },
        });
        expect(proof.find(({ method }) => method === "turn/start")?.params).toMatchObject({
          cwd, runtimeWorkspaceRoots: [cwd], approvalPolicy: "never", permissions: permissionProfile, input,
        });
      } finally {
        await client.close();
      }
    },
  );

  it("keeps protocol browsing passive and admits every mutating request before dispatch", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    let allowed = false;
    const client = new CodexAppServerClient({ assertOwnerAdmission: () => {
      if (!allowed) throw new Error("fixture profile owner");
    } });
    try {
      await client.listThreads();
      await client.readThread({ threadId: "fixture" });
      const methods = () => MockTransport.instances.flatMap(transport => transport.sentMessages)
        .map(message => (JSON.parse(message) as { method?: string }).method);
      expect(methods()).toContain("initialize");
      expect(methods()).toContain("thread/list");
      expect(methods()).toContain("thread/read");
      const before = methods();
      await expect(client.startThread({ cwd: "/fixture" })).rejects.toThrow("fixture profile owner");
      await expect(client.startTurn({ threadId: "fixture", input: [{ type: "text", text: "fixture" }] })).rejects.toThrow("fixture profile owner");
      const connection = (client as unknown as { connection: { request(method: string): Promise<unknown> } }).connection;
      for (const method of ["thread/resume", "thread/settings/update", "config/value/write", "turn/steer", "future/mutation"]) {
        await expect(connection.request(method)).rejects.toThrow("fixture profile owner");
      }
      expect(methods()).toEqual(before);
      allowed = true;
      await client.startThread({ cwd: "/fixture" });
      expect(methods()).toContain("thread/start");
    } finally { await client.close(); }
  });

  it.each([
    { version: "0.164.0", parentTurnId: "parent", rootTurnId: "root", expected: { parentTurnId: "parent", rootTurnId: "root" } },
    { version: "0.164.0", parentTurnId: "parent", expected: { parentTurnId: "parent" } },
    { version: "0.164.0", expected: {} },
    { version: "0.163.0", parentTurnId: "parent", rootTurnId: "root", expected: {} },
    { version: "unknown", parentTurnId: "parent", rootTurnId: "root", expected: {} },
  ])("serializes delegation attribution for $version: $expected", async ({ version, parentTurnId, rootTurnId, expected }) => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.serverVersion = version;
    const client = new CodexAppServerClient({ command: "codex" });
    try {
      await client.startTurn({ threadId: "child", input: [{ type: "text", text: "Work" }], parentTurnId, rootTurnId });
      const request = MockTransport.instances.flatMap((transport) => transport.sentMessages.map((message) => JSON.parse(message)))
        .findLast((message) => message.method === "turn/start");
      expect(Object.fromEntries(Object.entries(request.params).filter(([key]) => ["parentTurnId", "rootTurnId"].includes(key))))
        .toEqual(expected);
    } finally { await client.close(); }
  });

  it.each(["standard", "daybreakBlue", "daybreakRed", undefined] as const)(
    "separates the Daybreak thread preference from the explicit turn program %s",
    async (cyberAccessProgram) => {
      const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
      MockTransport.serverVersion = "0.177.4";
      const client = new CodexAppServerClient({ command: "codex" });
      try {
        const model = "gpt-6-sol";
        const { threadId } = await client.startThread({ model, cyberAccessProgram });
        await client.startTurn({ threadId, model, cyberAccessProgram, input: [{ type: "text", text: "Work" }] });
        const requests = MockTransport.instances.flatMap((transport) => transport.sentMessages.map((message) => JSON.parse(message)));
        const start = requests.findLast((message) => message.method === "thread/start").params;
        const turn = requests.findLast((message) => message.method === "turn/start").params;
        expect(start.daybreakEnabled).toBe(cyberAccessProgram === undefined ? undefined : cyberAccessProgram !== "standard");
        expect(start).not.toHaveProperty("cyberAccessProgram");
        expect(turn.model).toBe(model);
        expect(turn.cyberAccessProgram).toBe(cyberAccessProgram);
        expect(turn).not.toHaveProperty("daybreakEnabled");
      } finally {
        await client.close();
      }
    },
  );

  it("refuses a Daybreak turn on a Codex that would silently ignore the program", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.serverVersion = "0.150.0";
    const client = new CodexAppServerClient({ command: "codex" });
    const input = [{ type: "text" as const, text: "Work" }];
    try {
      await expect(client.startTurn({ threadId: "old", input, cyberAccessProgram: "daybreakBlue" }))
        .rejects.toThrow("This Codex version cannot run Daybreak Blue.");
      const sent = () => MockTransport.instances.flatMap((transport) => transport.sentMessages.map((message) => JSON.parse(message)))
        .filter((message) => message.method === "turn/start");
      expect(sent()).toHaveLength(0);
      await client.startTurn({ threadId: "old", input, cyberAccessProgram: "standard" });
      expect(sent()).toHaveLength(1);
    } finally {
      await client.close();
    }
  });

  it.each(["root", null, undefined])("reads the exact parent root from metadata pages: %s", async (rootTurnId) => {
    const { CodexAppServerClient, extractThreadReplayFromReadResult } = await import("../codex-app-server/desktop-client");
    MockTransport.threadTurnsListResultByRequest.set("source:", {
      data: [{ id: "unrelated", rootTurnId: "wrong-root" }], nextCursor: "older",
    });
    MockTransport.threadTurnsListResultByRequest.set("source:older", {
      data: [{ id: "parent", rootTurnId }], nextCursor: null,
    });
    const client = new CodexAppServerClient({ command: "codex" });
    try {
      expect(await client.readTurnRoot({ threadId: "source", turnId: "parent" })).toBe(rootTurnId ?? undefined);
      const requests = MockTransport.instances.flatMap((transport) => transport.sentMessages.map((message) => JSON.parse(message)));
      expect(requests.filter((request) => request.method === "thread/turns/list").map((request) => request.params.itemsView))
        .toEqual(["notLoaded", "notLoaded"]);
      expect(requests.some((request) => request.method === "thread/items/list")).toBe(false);
      const replay = extractThreadReplayFromReadResult({ thread: { turns: [{
        id: "parent", rootTurnId, items: [{ type: "userMessage", id: "user", content: [{ type: "text", text: "Work" }] }],
      }] } });
      expect(replay.entries[0]?.turn?.rootTurnId).toBe(rootTurnId);
    } finally { await client.close(); }
  });

  it("keeps exact ancestry from live turns without a history lookup", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({ command: "codex" });
    try {
      await client.getInitializeResult();
      const transport = MockTransport.instances.at(-1)!;
      const observed = new Promise<void>((resolve) => client.onNotification((event) => {
        if (event.method === "turn/started") resolve();
      }));
      transport.emitInbound({ method: "turn/started", params: {
        threadId: "source", turn: { id: "parent", rootTurnId: "original-root" },
      } });
      await observed;
      expect(await client.readTurnRoot({ threadId: "source", turnId: "parent" })).toBe("original-root");
      const methods = MockTransport.instances.flatMap((transport) => transport.sentMessages.map((message) => JSON.parse(message).method));
      expect(methods).not.toContain("thread/turns/list");
    } finally { await client.close(); }
  });

  it("does not read ancestry from older servers", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.serverVersion = "0.163.0";
    const client = new CodexAppServerClient({ command: "codex" });
    try {
      expect(await client.readTurnRoot({ threadId: "source", turnId: "parent" })).toBeUndefined();
      const methods = MockTransport.instances.flatMap((transport) => transport.sentMessages.map((message) => JSON.parse(message).method));
      expect(methods).not.toContain("thread/turns/list");
    } finally { await client.close(); }
  });

  it.each(["compact", "rewind"] as const)("restores scoped MCP during the first resume for %s", async (operation) => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const threadId = "thread-2";
    const config = { mcp_servers: { pwragent_apps_test: { required: true, url: "http://127.0.0.1:8765/mcp" } } };
    const client = new CodexAppServerClient({
      resolveThreadResumeConfig: async (id) => id === threadId ? config : undefined,
    });
    try {
      if (operation === "compact") await client.compactThread({ threadId });
      else await client.revertThread({ threadId, beforeTurnId: "turn-2" });
      const requests = MockTransport.instances.at(-1)!.sentMessages.map((message) => JSON.parse(message));
      expect(requests.find((request) => request.method === "thread/resume")?.params).toMatchObject({ threadId, config });
    } finally {
      await client.close();
    }
  });

  it.each([false, true])("applies the compaction model before compacting (already loaded: %s)", async (alreadyLoaded) => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient();
    try {
      if (alreadyLoaded) {
        await client.setThreadPermissions({ threadId: "thread-2", model: "gpt-5.5" });
        MockTransport.threadResumeResult = { threadId: "thread-2", model: "gpt-5.5" };
      }
      const transport = MockTransport.instances.at(-1);
      const before = transport?.sentMessages.length ?? 0;
      const selected = { threadId: "thread-2", model: "gpt-6.1-sol", reasoningEffort: "high" };
      await client.compactThread(selected);
      const requests = MockTransport.instances.at(-1)!.sentMessages.slice(before).map((message) => JSON.parse(message));
      expect(requests.find((request) => request.method === "thread/resume")?.params).toMatchObject({
        threadId: "thread-2", model: "gpt-6.1-sol",
      });
      expect(requests.find((request) => request.method === "thread/settings/update")?.params).toMatchObject({
        threadId: "thread-2", model: "gpt-6.1-sol", effort: "high",
      });
      const methods = requests.map((request) => request.method);
      expect(methods.indexOf("thread/settings/update")).toBeLessThan(methods.indexOf("thread/compact/start"));
      expect(methods).not.toContain("turn/start");
    } finally {
      await client.close();
    }
  });

  it("reverts a thread to before a turn after rejoining it", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient();
    try {
      await client.revertThread({ threadId: "thread-2", beforeTurnId: "turn-7" });
      const requests = MockTransport.instances.at(-1)!.sentMessages.map((message) => JSON.parse(message));
      const methods = requests.map((request) => request.method);
      expect(methods.indexOf("thread/resume")).toBeLessThan(methods.indexOf("thread/revert"));
      expect(requests.find((request) => request.method === "thread/revert")?.params).toEqual({
        threadId: "thread-2", beforeTurnId: "turn-7",
      });
    } finally {
      await client.close();
    }
  });

  it("refuses to revert on Codex releases without thread/revert", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.serverVersion = "0.144.0";
    const client = new CodexAppServerClient();
    try {
      await expect(client.revertThread({ threadId: "thread-2", beforeTurnId: "turn-7" }))
        .rejects.toThrow("Update Codex to rewind threads");
      const requests = MockTransport.instances.flatMap((transport) =>
        transport.sentMessages.map((message) => JSON.parse(message)));
      expect(requests.some((request) => request.method === "thread/revert")).toBe(false);
    } finally {
      MockTransport.serverVersion = "1.0.0";
      await client.close();
    }
  });

  it.each([
    ["hide", { version: 1, mode: "hide", replacement: { kind: "wellbeingPromptHelpline" } }, /helpline/i],
    ["protection", { version: 1, mode: "block", reason: { kind: "protection", protectionType: "omnimod" } }, /safety/i],
    ["cyber", { version: 1, mode: "block", reason: { kind: "cyber", trustedAccess: false } }, /cybersecurity/i],
    ["restricted fallback", null, /withheld/i],
    ["unsupported version", { version: 2, mode: "show", trustedContacts: "skip" }, /withheld/i],
    ["unknown mode", { version: 1, mode: "future" }, /withheld/i],
    ["unknown annotation", { version: 1, mode: "show", trustedContacts: "skip", annotation: { kind: "future" } }, /withheld/i],
  ] as const)("keeps a %s answer body out of both replay views and the latest snippet", async (_label, display, expected) => {
    const { extractThreadReplayFromReadResult } = await import("../codex-app-server/desktop-client");
    const body = "BLUE PAPER MARKER";
    const item = {
      type: "agentMessage", id: "answer", text: body, phase: "final_answer",
      parts: [{ type: "text", text: body }], delivery: "async", questions: [{ title: body, options: null }],
      startedAtMs: 100, completedAtMs: 200,
      memoryCitation: { entries: [{ path: "MEMORY.md", lineStart: 1, lineEnd: 1, note: body }], threadIds: [] },
      moderation: { moderated: true, display },
    };
    const replay = extractThreadReplayFromReadResult({ thread: { turns: [{ id: "turn", items: [item] }] } });
    expect(JSON.stringify(replay)).not.toContain(body);
    expect(replay.lastAssistantMessage).toMatch(expected);
    expect(replay.messages[0].text).toBe(replay.lastAssistantMessage);
    for (const answer of [replay.messages[0], replay.entries[0]]) {
      expect(answer).toMatchObject({ id: "answer", text: replay.lastAssistantMessage, startedAtMs: 100, completedAtMs: 200 });
      expect(answer).not.toHaveProperty("memoryCitation");
    }
    const projected = projectFederationThreadRead({ backend: "codex", threadId: "t", fetchedAt: 1, replay });
    expect(JSON.stringify(projected)).not.toContain(body);
    expect(materializeFederationThreadRead(projected).replay).toEqual(replay);
  });

  it.each([false, true])("keeps a withheld native review copy off the wire (review first: %s)", async (reviewFirst) => {
    const { extractThreadReplayFromReadResult } = await import("../codex-app-server/desktop-client");
    const text = "Blue paper review marker";
    const answer = { type: "agentMessage", id: "answer", text, moderation: { moderated: true } };
    const review = { type: "event_msg", id: "review", payload: { type: "exited_review_mode", review: text } };
    const items = reviewFirst ? [review, answer] : [answer, review];
    const replay = extractThreadReplayFromReadResult({ thread: { turns: [{ id: "turn", items }] } });
    expect(JSON.stringify(replay)).not.toContain(text);
    expect(JSON.stringify(projectFederationThreadRead({ backend: "codex", threadId: "t", fetchedAt: 1, replay })))
      .not.toContain(text);
    expect(replay.entries.find((entry) => entry.type === "review")).toMatchObject({ id: "review", review: "Codex withheld this answer." });
  });

  it.each([false, true])("prefers the typed answer to ID-less replay mirrors (mirrors first: %s)", async (mirrorsFirst) => {
    const { extractThreadReplayFromReadResult } = await import("../codex-app-server/desktop-client");
    const text = "Blue paper mirror marker";
    const answer = { type: "agentMessage", id: "answer", text, moderation: { moderated: true } };
    const events = [
      { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text }] } },
      { type: "event_msg", payload: { type: "agent_message", message: text } },
      { type: "agent_message", message: text },
    ];
    const turn = { id: "turn", items: [answer] };
    const records = mirrorsFirst ? [...events, answer] : [answer, ...events];
    for (const source of [
      { thread: { turns: [{ ...turn, items: records }] } },
      { thread: { turns: [turn] }, events },
    ]) {
      const replay = extractThreadReplayFromReadResult(source);
      expect(JSON.stringify(replay)).not.toContain(text);
      expect(replay.messages.map((message) => message.id)).toEqual(["answer"]);
      expect(replay.lastAssistantMessage).toBe("Codex withheld this answer.");
    }
    expect(extractThreadReplayFromReadResult({ events }).lastAssistantMessage).toBe(text);
  });

  it.each([false, true])("discards keyed answer mirrors before reading their parts (mirror first: %s)", async (mirrorFirst) => {
    const { extractThreadReplayFromReadResult } = await import("../codex-app-server/desktop-client");
    const text = "Blue paper keyed copy";
    const readText = vi.fn(() => text);
    const mirror = { type: "agent_message", itemId: "answer", parts: [{ type: "text", get text() { return readText(); } }] };
    const answer = { type: "agentMessage", id: "answer", text, moderation: { moderated: true } };
    const items = mirrorFirst ? [mirror, answer] : [answer, mirror];
    const replay = extractThreadReplayFromReadResult({ thread: { turns: [{ id: "turn", items }] } });
    expect(JSON.stringify(replay)).not.toContain(text);
    expect(replay.entries.map((entry) => entry.id)).toEqual(["answer"]);
    expect(replay.messages.map((message) => message.text)).toEqual(["Codex withheld this answer."]);
    expect(readText).not.toHaveBeenCalled();
  });

  it.each([false, true])("applies a split review answer decision only within its root (inner first: %s)", async (innerFirst) => {
    const { extractThreadReplayFromReadResult } = await import("../codex-app-server/desktop-client");
    const text = "Blue paper split review";
    const exit = { type: "exitedReviewMode", id: "exit", review: text };
    const outer = { id: "root", items: [exit] };
    const inner = { id: "child", rootTurnId: "root", items: [
      { type: "agentMessage", id: "answer", text, moderation: { moderated: true } },
    ] };
    const unrelated = { id: "other", items: [{ ...exit, id: "other-exit" }] };
    const turns = [...(innerFirst ? [inner, outer] : [outer, inner]), unrelated];
    const replay = extractThreadReplayFromReadResult({ thread: { turns } });
    expect(replay.entries.find((entry) => entry.id === "exit")).toMatchObject({ review: "Codex withheld this answer." });
    expect(replay.entries.find((entry) => entry.id === "other-exit")).toMatchObject({ review: text });
  });

  it.each([
    { restricted: false, answerFirst: false },
    { restricted: true, answerFirst: false },
    { restricted: true, answerFirst: true },
  ])("settles a live native review exit with its completed answer ($restricted, answer first: $answerFirst)", async ({ restricted, answerFirst }) => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const text = "Blue paper live review";
    const client = new CodexAppServerClient();
    const notifications: AppServerNotification[] = [];
    client.onNotification((event) => { notifications.push(event); });
    try {
      await client.readRateLimits();
      const transport = MockTransport.instances.at(-1)!;
      const ids = { threadId: "thread", turnId: "turn" };
      const review = { type: "exitedReviewMode", id: "exit", review: text };
      const answer = { type: "agentMessage", id: "answer", text, moderation: restricted ? { moderated: true } : null };
      const completeAnswer = () => transport.emitInbound({ method: "item/completed", params: { ...ids, item: answer } });
      if (answerFirst) completeAnswer();
      for (const method of ["item/started", "item/completed"]) {
        transport.emitInbound({ method, params: { ...ids, item: review } });
      }
      if (!answerFirst) completeAnswer();
      // The native review capture omitted the exit from the terminal turn snapshot.
      transport.emitInbound({ method: "turn/completed", params: { threadId: ids.threadId, turn: {
        id: ids.turnId, status: "completed", items: answerFirst ? [review] : [answer],
      } } });
      await vi.waitFor(() => expect(notifications.at(-1)?.method).toBe("turn/completed"));
      const firstCompletion = notifications.findIndex((event) => event.method === "item/completed");
      expect(JSON.stringify(notifications.slice(0, firstCompletion))).not.toContain(text);
      expect(JSON.stringify(notifications).includes(text)).toBe(!restricted);
      expect(notifications.filter((event) => event.method === "item/completed")).toMatchObject([
        { params: { item: { id: answer.id } } },
        { params: { item: { id: review.id, review: restricted ? "Codex withheld this answer." : text } } },
      ]);
    } finally {
      await client.close();
    }
  });

  it("reconciles keyed copies and split native reviews in a live thread snapshot", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const text = "Blue paper snapshot";
    const client = new CodexAppServerClient();
    const notifications: AppServerNotification[] = [];
    client.onNotification((event) => { notifications.push(event); });
    try {
      await client.readRateLimits();
      MockTransport.instances.at(-1)!.emitInbound({ method: "thread/started", params: { thread: {
        id: "thread", turns: [
          { id: "outer", output: text, items: [{ type: "exitedReviewMode", id: "review", review: text }] },
          { id: "inner", rootTurnId: "outer", items: [
            { type: "agent_message", id: "answer", message: text },
            { type: "agentMessage", id: "answer", text, moderation: { moderated: true } },
          ] },
        ],
      } } });
      await vi.waitFor(() => expect(notifications.some((event) => event.method === "thread/started")).toBe(true));
      expect(JSON.stringify(notifications)).toContain("Codex withheld this answer.");
      expect(JSON.stringify(notifications)).not.toContain(text);
    } finally {
      await client.close();
    }
  });

  it("keeps legacy answers in their own turn when a different turn has a display decision", async () => {
    const { extractThreadReplayFromReadResult } = await import("../codex-app-server/desktop-client");
    const legacy = { type: "event_msg", payload: { type: "agent_message", message: "Earlier answer" } };
    const answer = { type: "agentMessage", id: "answer", text: "Blue paper", moderation: { moderated: true } };
    const replay = extractThreadReplayFromReadResult({ thread: { turns: [
      { id: "old", items: [legacy] }, { id: "new", items: [answer] },
    ] } });
    expect(replay.messages.map((message) => message.text)).toEqual(["Earlier answer", "Codex withheld this answer."]);
  });

  it("withholds a native review's shorter summary and structured output together", async () => {
    const { extractThreadReplayFromReadResult } = await import("../codex-app-server/desktop-client");
    const summary = "Blue paper review marker";
    const text = `${summary}\n\nFull review comments:\n\n- [P2] Blue paper finding — /paper.ts:1\nBlue paper detail.`;
    const items = [
      { type: "agentMessage", id: "answer", text, moderation: { moderated: true } },
      { type: "exitedReviewMode", id: "exit", review: summary, data: {
        reviewOutput: { overall_explanation: summary, findings: [] },
      } },
    ];
    const replay = extractThreadReplayFromReadResult({ thread: { turns: [{ id: "turn", items }] } });
    expect(JSON.stringify(replay)).not.toContain("Blue paper");
    expect(replay.entries.find((entry) => entry.id === "exit")).not.toHaveProperty("output");
  });

  it.each(["parts", "content"])("keeps the show annotation in structured %s and the snippet", async (field) => {
    const { extractThreadReplayFromReadResult } = await import("../codex-app-server/desktop-client");
    const item = {
      type: "agentMessage", id: "answer", text: "Plain fallback",
      [field]: [{ type: "text", text: "Structured blue paper" }, { type: "image", url: "https://example.com/paper.png" }],
      moderation: { moderated: true, display: { version: 1, mode: "show", trustedContacts: "skip",
        annotation: { kind: "wellbeingHelpline", subject: "answer" } } },
    };
    const replay = extractThreadReplayFromReadResult({ thread: { turns: [{ id: "turn", items: [item] }] } });
    const message = replay.messages[0];
    expect(message.text).toContain("Structured blue paper");
    expect(message.text).not.toContain("Plain fallback");
    expect(message.text.match(/Find a helpline/g)).toHaveLength(1);
    expect(message.parts?.filter((part) => part.type === "text").map((part) => part.text).join("\n\n")).toBe(message.text);
    expect(message.parts).toContainEqual({ type: "image", url: "https://example.com/paper.png" });
    expect(replay.entries[0]).toMatchObject({ text: message.text, parts: message.parts });
    expect(replay.lastAssistantMessage).toBe(message.text);
  });

  it("keeps distinct withheld answers across an ordinary reply and discards their legacy mirrors", async () => {
    const { extractThreadReplayFromReadResult } = await import("../codex-app-server/desktop-client");
    const item = { type: "agentMessage", id: "first", text: "BLUE PAPER MARKER", moderation: { moderated: true } };
    const last = { ...item, id: "last" };
    const replay = extractThreadReplayFromReadResult({ thread: {
      turns: [{ id: "turn", items: [item, { type: "agentMessage", id: "middle", text: "Ordinary" }, last] }],
      messages: [{ role: "assistant", messageId: last.id, text: last.text }],
    } });
    expect(replay.messages.map((message) => message.id)).toEqual(["first", "middle", "last"]);
    expect(replay.lastAssistantMessage).toBe(replay.messages[0].text);
    expect(JSON.stringify(replay)).not.toContain(item.text);
  });

  it.each([
    [undefined, /^Blue paper$/],
    [{ moderated: false, display: null }, /^Blue paper$/],
    [{ moderated: true, display: { mode: "show", version: 1, trustedContacts: "skip" } }, /^Blue paper$/],
    ...(["prompt", "answer"] as const).map((subject) => [
      { moderated: true, display: { mode: "show", version: 1, trustedContacts: "check", extension: "ok",
        annotation: { kind: "wellbeingHelpline", subject } } },
      new RegExp(`^Blue paper.*${subject === "prompt" ? "your message" : "this answer"}.*helpline`, "is"),
    ] as const),
  ] as const)("preserves the allowed body and applies its show annotation once (%j)", async (moderation, expected) => {
    const { extractThreadReplayFromReadResult } = await import("../codex-app-server/desktop-client");
    const replay = extractThreadReplayFromReadResult({ thread: { turns: [{ id: "turn", items: [{
      id: "answer", type: "agentMessage", text: "Blue paper", moderation,
    }] }] } });
    expect(replay.lastAssistantMessage).toMatch(expected);
    expect(replay.entries[0]).toMatchObject({ text: replay.lastAssistantMessage });
    expect(replay.messages[0].text).toBe(replay.lastAssistantMessage);
  });

  it.each([
    ["hide", { moderated: true, display: { version: 1, mode: "hide", replacement: { kind: "wellbeingPromptHelpline" } } }],
    ["annotated", { moderated: true, display: { version: 1, mode: "show", trustedContacts: "check",
      annotation: { kind: "wellbeingHelpline", subject: "prompt" } } }],
    ["ordinary", null],
  ] as const)("releases the completed %s display text on 0.174, even after a provisional delta", async (kind, moderation) => {
    const { CodexAppServerClient, extractThreadReplayFromReadResult } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient();
    const notifications: AppServerNotification[] = [];
    client.onNotification((event) => { notifications.push(event); });
    try {
      await client.readRateLimits();
      const transport = MockTransport.instances.at(-1)!;
      const ids = { threadId: "blue-thread", turnId: "paper-turn" };
      const body = "BLUE PAPER MARKER";
      const item = { type: "agentMessage", id: "blue", text: body, phase: "final_answer", moderation: null };
      // Codex can synthesize a populated start, or send a delta before the decision.
      transport.emitInbound({ method: "item/started", params: { ...ids, item } });
      transport.emitInbound({ method: "item/agentMessage/delta", params: { ...ids, itemId: item.id, delta: body } });
      if (moderation) transport.emitInbound({ method: "turn/moderationMetadata", params: { ...ids, metadata: {
        final_answer_moderation: { item_id: item.id, ...moderation }, generation: { private: "GREY PAPER MARKER" },
      } } });
      transport.emitInbound({ method: "rawResponseItem/completed", params: { ...ids,
        item: { type: "message", role: "assistant", content: [{ type: "output_text", text: body }] } } });
      transport.emitInbound({ method: "rawResponse/completed", params: { ...ids,
        responseId: "paper-response", usage: null, usageMetadata: null } });
      const completed = {
        ...item, moderation,
        ...(kind === "annotated" ? { content: [{ type: "output_text", text: "Structured blue paper" }] } : {}),
      };
      transport.emitInbound({ method: "item/completed", params: { ...ids, item: completed } });
      transport.emitInbound({ method: "turn/completed", params: { ...ids,
        turn: { id: ids.turnId, status: "completed", items: [completed] } } });
      await vi.waitFor(() => expect(notifications.at(-1)?.method).toBe("turn/completed"));
      expect(JSON.stringify(notifications)).not.toContain("GREY PAPER MARKER");
      const completion = notifications.findIndex((event) => event.method === "item/completed");
      expect(completion).toBeGreaterThan(0);
      expect(JSON.stringify(notifications.slice(0, completion))).not.toContain(body);
      expect(JSON.stringify(notifications).includes(body)).toBe(kind === "ordinary");
      const expected = kind === "ordinary" ? body : expect.stringMatching(/helpline/i);
      const events = notifications.map((notification) => ({ backend: "codex" as const, notification }));
      expect(events.map(assistantDeltaForBackendEvent).filter(Boolean)).toEqual([]);
      const replay = extractThreadReplayFromReadResult({ thread: { turns: [{ id: ids.turnId, items: [completed] }] } });
      expect(events.map(assistantTextForBackendEvent).filter(Boolean)).toEqual([replay.lastAssistantMessage]);
      expect(notifications.find((event) => event.method === "item/completed")).toMatchObject({
        params: { item: { id: item.id, text: expected } },
      });
    } finally {
      await client.close();
    }
  });

  it("filters injected Agent memory from live and replayed user items while preserving quoted markers", async () => {
    const { CodexAppServerClient, extractThreadReplayFromReadResult } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient();
    const notifications: AppServerNotification[] = [];
    client.onNotification((notification) => { notifications.push(notification); });
    try {
      await client.readRateLimits();
      const transport = MockTransport.instances.at(-1)!;
      const ids = { threadId: "memory-thread", turnId: "memory-turn" };
      const quoted = "What is <pwragent-agent-memory> used for?";
      const content = [{ type: "text", text: quoted }];
      const user = { id: "user", type: "userMessage", content: [...content, { type: "text", text: buildAgentMemoryContext("private progress") }] };
      const assistant = { id: "assistant", type: "agentMessage", text: quoted };
      for (const method of ["item/started", "item/completed"]) {
        transport.emitInbound({ method, params: { ...ids, item: user } });
      }
      const turn = { id: ids.turnId, status: "completed", items: [user, assistant] };
      transport.emitInbound({ method: "turn/completed", params: { ...ids, turn } });
      await vi.waitFor(() => expect(notifications).toHaveLength(3));
      expect(notifications[0]).toMatchObject({ method: "item/started", params: { item: { content } } });
      expect(notifications[1]).toMatchObject({ method: "item/completed", params: { item: { content } } });
      expect(JSON.stringify(notifications)).not.toContain("private progress");
      const replay = extractThreadReplayFromReadResult({ thread: { turns: [turn] } });
      expect(replay.messages.map((message) => message.text)).toEqual([quoted, quoted]);
    } finally {
      await client.close();
    }
  });

  it("carries pre-0.174 partial-answer phases from item start to phase-less deltas until turn completion", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.serverVersion = "0.173.0";
    const client = new CodexAppServerClient();
    const notifications: AppServerNotification[] = [];
    client.onNotification((notification) => { notifications.push(notification); });
    try {
      await client.readRateLimits();
      const transport = MockTransport.instances.at(-1)!;
      const ids = { threadId: "phase-thread", turnId: "phase-turn" };
      transport.emitInbound({ method: "item/started", params: {
        ...ids, startedAtMs: 1234, item: { id: "partial", type: "agentMessage", phase: "partial_answer", text: "" },
      } });
      transport.emitInbound({ method: "item/agentMessage/delta", params: {
        ...ids, itemId: "partial", delta: "Initial result.",
      } });
      transport.emitInbound({ method: "item/completed", params: {
        ...ids, completedAtMs: 1280, item: { id: "partial", type: "agentMessage", phase: "partial_answer", text: "Initial result." },
      } });
      transport.emitInbound({ method: "item/started", params: {
        ...ids, item: { id: "final", type: "agentMessage", phase: "final_answer", text: "" },
      } });
      transport.emitInbound({ method: "item/agentMessage/delta", params: {
        ...ids, itemId: "final", delta: "Complete result.",
      } });
      transport.emitInbound({ method: "turn/completed", params: {
        ...ids, turn: { id: ids.turnId, status: "completed", items: [] },
      } });
      // Reusing fixture IDs after the boundary must retain legacy unknown phase.
      transport.emitInbound({ method: "item/agentMessage/delta", params: {
        ...ids, itemId: "partial", delta: "Older unphased output.",
      } });
      await vi.waitFor(() => expect(notifications).toHaveLength(7));
      expect(notifications[0]).toMatchObject({ params: { item: { phase: "partial" } } });
      expect(notifications[1]).toMatchObject({ params: { startedAtMs: 1234 } });
      expect(notifications[2]).toMatchObject({ params: { item: { phase: "partial", startedAtMs: 1234, completedAtMs: 1280 } } });
      expect(notifications[6]?.params).not.toHaveProperty("startedAtMs");
      expect(notifications.filter((event) => event.method === "item/agentMessage/delta")
        .map((event) => (event.params as { phase?: string }).phase))
        .toEqual(["partial", "final", undefined]);
    } finally {
      MockTransport.serverVersion = "1.0.0";
      await client.close();
    }
  });

  it("retains each tool start across redelivery and completion after turn end", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient();
    const notifications: AppServerNotification[] = [];
    client.onNotification((event) => { notifications.push(event); });
    try {
      await client.readRateLimits();
      const transport = MockTransport.instances.at(-1)!;
      const ids = { threadId: "thread", turnId: "turn" };
      const search = { id: "s", type: "webSearch", query: "codex" };
      const command = { id: "c", type: "commandExecution", command: "pwd" };
      const started = new Map([[search.id, 0], [command.id, 10]]);
      for (const item of [search, command]) {
        transport.emitInbound({ method: "item/started", params: { ...ids, item, startedAtMs: started.get(item.id) } });
      }
      const complete = (item: typeof search | typeof command, completedAtMs: number) => {
        transport.emitInbound({ method: "item/completed", params: { ...ids, item, completedAtMs } });
      };
      complete(search, 20);
      complete(search, 20);
      transport.emitInbound({ method: "turn/completed", params: {
        ...ids, turn: { id: ids.turnId, status: "completed", items: [] },
      } });
      complete(command, 30);
      await vi.waitFor(() => expect(notifications).toHaveLength(6));
      const completions = notifications.filter((event) => event.method === "item/completed");
      expect(completions).toMatchObject(
        [search, search, command].map((item) => ({ params: { item: { id: item.id, startedAtMs: started.get(item.id) } } })),
      );
    } finally {
      await client.close();
    }
  });

  it("reports a Codex thread/reverted as a provider-neutral rewind", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient();
    const notifications: AppServerNotification[] = [];
    client.onNotification((notification) => { notifications.push(notification); });
    try {
      await client.readRateLimits();
      MockTransport.instances.at(-1)!.emitInbound({
        method: "thread/reverted", params: { threadId: "thread-2" },
      });
      await vi.waitFor(() => expect(notifications.some((n) => n.method === "thread/rewound")).toBe(true));
      expect(notifications.find((n) => n.method === "thread/rewound")).toEqual({
        method: "thread/rewound",
        params: { threadId: "thread-2", updatedAt: expect.any(Number) },
      });
    } finally {
      await client.close();
    }
  });

  it.each(["resume", "settings"])("does not compact with stale settings when %s fails", async (failure) => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient();
    if (failure === "resume") MockTransport.threadResumeError = { message: "model resume rejected" };
    else MockTransport.threadSettingsUpdateError = "model settings rejected";
    try {
      const selected = { threadId: "thread-2", model: "gpt-6.1-sol" };
      await expect(client.compactThread(selected)).rejects.toThrow("rejected");
      const requests = MockTransport.instances.at(-1)!.sentMessages.map((message) => JSON.parse(message));
      expect(requests.some((request) => request.method === "thread/compact/start")).toBe(false);
    } finally {
      await client.close();
    }
  });

  it("lists and terminates background terminals through Codex session handles", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient();
    MockTransport.backgroundTerminalPages.set("", {
      data: [{ itemId: "command-1", processId: "session-27", command: "pnpm dev", cwd: "/fixture/project",
        osPid: 123, cpuPercent: 1.2, rssKb: 8192 }], nextCursor: "page-2",
    });
    MockTransport.backgroundTerminalPages.set("page-2", {
      data: [{ itemId: "command-2", processId: "session-28", command: "pnpm watch", cwd: "/fixture/project",
        osPid: null, cpuPercent: null, rssKb: null }], nextCursor: null,
    });
    expect(await client.listBackgroundTerminals("thread-1")).toEqual({
      supported: true,
      terminals: [
        { itemId: "command-1", processId: "session-27", command: "pnpm dev", cwd: "/fixture/project",
          osPid: 123, cpuPercent: 1.2, memoryKb: 8192 },
        { itemId: "command-2", processId: "session-28", command: "pnpm watch", cwd: "/fixture/project" },
      ],
    });
    expect(await client.terminateBackgroundTerminal("thread-1", "session-27")).toBe(true);
    const messages = MockTransport.instances.at(-1)!.sentMessages.map((text) => JSON.parse(text));
    expect(messages).toContainEqual(expect.objectContaining({
      method: "thread/backgroundTerminals/terminate", params: { threadId: "thread-1", processId: "session-27" },
    }));
    expect(messages.some((message) => message.method === "turn/interrupt")).toBe(false);
    await client.close();
  });

  it("reports unsupported terminal listing without hiding other protocol errors", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient();
    MockTransport.backgroundTerminalError = { code: -32601, message: "Method not found" };
    expect(await client.listBackgroundTerminals("thread-1")).toEqual({ supported: false, terminals: [] });
    MockTransport.backgroundTerminalError = { code: -32600, message: "thread not found: thread-1" };
    expect(await client.listBackgroundTerminals("thread-1")).toEqual({ supported: true, terminals: [] });
    MockTransport.backgroundTerminalError = { code: -32000, message: "thread not loaded" };
    expect(await client.listBackgroundTerminals("thread-1")).toEqual({ supported: true, terminals: [] });
    MockTransport.backgroundTerminalError = { code: -32000, message: "permission denied" };
    await expect(client.listBackgroundTerminals("thread-1")).rejects.toThrow("permission denied");
    await client.close();
  });

  it("reads a worker's model settings without its turns", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
    try {
      MockTransport.readThreadResultByThreadId.set("worker-settings", {
        thread: { id: "worker-settings", model: "gpt-6.1-sol", reasoningEffort: "high", status: { type: "notLoaded" } },
      });
      MockTransport.readThreadResultByThreadId.set("worker-unknown", {
        thread: { id: "worker-unknown", model: null, reasoningEffort: null, status: { type: "notLoaded" } },
      });
      expect(await client.readThreadModelSettings({ threadId: "worker-settings" }))
        .toEqual({ model: "gpt-6.1-sol", reasoningEffort: "high" });
      expect(await client.readThreadModelSettings({ threadId: "worker-unknown" })).toBeUndefined();
      const reads = MockTransport.instances
        .flatMap((transport) => transport.sentMessages.map((message) => JSON.parse(message)))
        .filter((request) => request.method === "thread/read");
      expect(reads.map((request) => request.params)).toEqual([
        { threadId: "worker-settings", includeTurns: false },
        { threadId: "worker-unknown", includeTurns: false },
      ]);
    } finally {
      await client.close();
    }
  });

  it("exports handoff bytes through the protocol-provided path without opening private storage", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
    MockTransport.readThreadResultByThreadId.set("handoff-source", {
      thread: { id: "handoff-source", path: "/private/codex/history.jsonl", cwd: "/fixture/workspace", name: "Source title", status: { type: "idle" }, turns: [] },
    });
    const result = await client.exportThreadForHandoff("handoff-source");
    expect(result).toMatchObject({ title: "Source title", cwd: "/fixture/workspace", rolloutBase64: Buffer.from("opaque handoff fixture").toString("base64") });
    const requests = MockTransport.instances.flatMap((transport) => transport.sentMessages.map((message) => JSON.parse(message)));
    expect(requests.find((request) => request.method === "fs/readFile")?.params).toEqual({ path: "/private/codex/history.jsonl" });
    await client.close();
  });

  it("rejects handoff of an active provider thread before reading its file", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
    MockTransport.readThreadResultByThreadId.set("handoff-active", {
      thread: { id: "handoff-active", path: "/private/codex/history.jsonl", status: { type: "active", activeFlags: [] }, turns: [] },
    });
    await expect(client.exportThreadForHandoff("handoff-active")).rejects.toThrow("source turn");
    const requests = MockTransport.instances.flatMap((transport) => transport.sentMessages.map((message) => JSON.parse(message)));
    expect(requests.some((request) => request.method === "fs/readFile")).toBe(false);
    await client.close();
  });

  it("uses the owner's selected audio capability for ordinary turns and steering", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.modelListResult = createModelListResponse([
      createCodexModel({ id: "audio-model", inputModalities: ["text", "audio"] }),
      createCodexModel({ id: "other-model", inputModalities: ["text"] }),
    ]);
    MockTransport.threadResumeResult = { threadId: "thread-2", model: "audio-model" };
    const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
    const clip = { type: "localFile" as const, path: "/owner/clip.wav", name: "clip.wav" };
    try {
      await client.startTurn({ threadId: "thread-2", model: "other-model", input: [clip] });
      await client.startTurn({ threadId: "thread-2", input: [clip] });
      for (const [model, override] of [["audio-model", "other-model"], ["other-model", "audio-model"]]) {
        await client.startTurn({ threadId: "thread-2", model, input: [clip],
          collaborationMode: { mode: "plan", settings: { model: override } } });
      }
      await client.steerTurn({ threadId: "thread-2", expectedTurnId: "turn-1", input: [clip] });
      const requests = MockTransport.instances.flatMap((transport) => transport.sentMessages.map((message) => JSON.parse(message)));
      const turns = requests.filter((request) => request.method === "turn/start" || request.method === "turn/steer");
      expect(turns.slice(2, 4).map((turn) => turn.params.model)).toEqual(["other-model", "audio-model"]);
      expect(turns.map((turn) => turn.params.input)).toEqual([
        [expect.objectContaining({ type: "text" }), { type: "mention", name: clip.name, path: clip.path }],
        [{ type: "localAudio", path: clip.path }],
        [expect.objectContaining({ type: "text" }), { type: "mention", name: clip.name, path: clip.path }],
        [{ type: "localAudio", path: clip.path }],
        [{ type: "localAudio", path: clip.path }],
      ]);
      expect(requests.filter((request) => request.method === "model/list")).toHaveLength(1);
    } finally {
      await client.close();
    }
  });

  it("forwards Auto through create, resume, fork, turn start, and live updates", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.serverVersion = "0.153.4";
    const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
    const permissions = { approvalPolicy: "on-request", sandbox: "workspace-write", approvalsReviewer: "auto_review" as const };
    await client.startThread(permissions);
    await client.forkThread({ threadId: "thread-2", ...permissions });
    await client.startTurn({ threadId: "thread-2", input: [{ type: "text", text: "Inspect the project" }], ...permissions });
    await expect(client.setTurnApprovalReviewer({ threadId: "thread-2", turnId: "turn-1", approvalsReviewer: "user" })).resolves.toEqual({ status: "applied" });
    const requests = MockTransport.instances.flatMap((transport) => transport.sentMessages.map((message) => JSON.parse(message)));
    for (const method of ["thread/start", "thread/fork", "thread/resume", "turn/start"]) {
      expect(requests.find((request) => request.method === method)?.params).toMatchObject({ approvalsReviewer: "auto_review", approvalPolicy: "on-request" });
    }
    expect(requests.find((request) => request.method === "turn/start")?.params.sandboxPolicy.type).toBe("workspaceWrite");
    expect(requests.find((request) => request.method === "turn/settings/update")?.params).toEqual({ threadId: "thread-2", turnId: "turn-1", approvalsReviewer: "user" });
    await client.close();
  });

  it("selects Auto before a new thread has a rollout", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
    const thread = await client.startThread({ approvalsReviewer: "user", approvalPolicy: "on-request", sandbox: "workspace-write" });
    MockTransport.threadResumeError = { code: -32000, message: "No rollout yet" };
    await expect(client.setThreadPermissions({ threadId: thread.threadId, approvalsReviewer: "auto_review", approvalPolicy: "on-request", sandbox: "workspace-write" })).resolves.toEqual(thread);
    const requests = MockTransport.instances.flatMap((transport) => transport.sentMessages.map((message) => JSON.parse(message)));
    expect(requests.some((request) => request.method === "thread/resume")).toBe(false);
    expect(requests.find((request) => request.method === "thread/settings/update")?.params).toMatchObject({
      approvalsReviewer: "auto_review", approvalPolicy: "on-request", sandboxPolicy: { type: "workspaceWrite" },
    });
    await client.close();
  });

  it("rejects Auto on older servers instead of stripping the reviewer", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.serverVersion = "0.152.0";
    const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
    await expect(client.startThread({ approvalsReviewer: "auto_review", approvalPolicy: "on-request", sandbox: "workspace-write" })).rejects.toThrow("0.153.0");
    expect(MockTransport.instances.flatMap((transport) => transport.sentMessages.map((message) => JSON.parse(message))).some((request) => request.method === "thread/start")).toBe(false);
    await client.close();
  });

  it.each([
    { approvalPolicy: "never", sandbox: "workspace-write" },
    { approvalPolicy: "on-request", sandbox: "danger-full-access" },
  ])("rejects Auto with incompatible overrides: %j", async (permissions) => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
    await expect(client.startThread({ ...permissions, approvalsReviewer: "auto_review" })).rejects.toThrow("requires on-request");
    await client.close();
  });

  it("fails the turns an app server was running when it exits on its own", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient();
    const notifications: AppServerNotification[] = [];
    client.onNotification((notification) => { notifications.push(notification); });
    await client.readRateLimits();
    const transport = MockTransport.instances.at(-1)!;
    transport.emitInbound({ method: "turn/started", params: {
      threadId: "running-thread", turn: { id: "running-turn", status: "inProgress" },
    } });
    transport.emitInbound({ method: "turn/started", params: {
      threadId: "finished-thread", turn: { id: "finished-turn", status: "inProgress" },
    } });
    transport.emitInbound({ method: "turn/completed", params: {
      threadId: "finished-thread", turn: { id: "finished-turn", status: "completed" },
    } });
    await vi.waitFor(() => expect(notifications.some((n) => n.method === "turn/completed")).toBe(true));
    const exitedAt = Date.now();

    transport.exitUnexpectedly();

    await vi.waitFor(() => expect(notifications.some((n) => n.method === "turn/failed")).toBe(true));
    const failures = notifications.filter((n) => n.method === "turn/failed");
    expect(failures).toEqual([{
      method: "turn/failed",
      params: {
        threadId: "running-thread",
        turnId: "running-turn",
        turn: {
          id: "running-turn",
          status: "failed",
          completedAt: expect.any(Number),
          error: { message: "The Codex app server stopped before this turn finished." },
        },
      },
    }]);
    expect((failures[0]!.params as { turn: { completedAt: number } }).turn.completedAt)
      .toBeGreaterThanOrEqual(exitedAt);
    await client.close();
  });

  it("restarts the app server after an unexpected exit once the backoff passes", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({ appServerRestartPolicy: { random: () => 0 } });
    const unexpectedExit = vi.fn();
    const stopWatchingUnexpectedExit = client.onAppServerUnexpectedExit(unexpectedExit);
    const notifications: AppServerNotification[] = [];
    client.onNotification((notification) => { notifications.push(notification); });
    await client.readRateLimits();
    const transport = MockTransport.instances.at(-1)!;
    const initializeCount = () => transport.sentMessages
      .filter((message) => JSON.parse(message).method === "initialize").length;
    transport.emitInbound({ method: "turn/started", params: {
      threadId: "running-thread", turn: { id: "running-turn", status: "inProgress" },
    } });
    vi.useFakeTimers();
    try {
      transport.exitUnexpectedly({ code: null, signal: "SIGSEGV" });
      expect(unexpectedExit).toHaveBeenCalledOnce();
      expect(codexClientLogWarn).toHaveBeenCalledWith(
        "Codex app server exited unexpectedly",
        expect.objectContaining({ signal: "SIGSEGV", restartAttempt: 1, restartDelayMs: 1_000 }),
      );

      let settled = false;
      const request = client.readRateLimits();
      void request.finally(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(999);
      expect(settled).toBe(false);
      expect(transport.connectCount).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      await expect(request).resolves.toBeDefined();
      expect(transport.connectCount).toBe(2);
      expect(initializeCount()).toBe(2);

      // The new process runs no turn, so nothing fails a second time.
      stopWatchingUnexpectedExit();
      transport.exitUnexpectedly();
      expect(unexpectedExit).toHaveBeenCalledOnce();
      const second = client.readRateLimits();
      await vi.advanceTimersByTimeAsync(2_000);
      await expect(second).resolves.toBeDefined();
      expect(transport.connectCount).toBe(3);
      expect(notifications.filter((n) => n.method === "turn/failed")).toEqual([
        expect.objectContaining({
          params: expect.objectContaining({ threadId: "running-thread", turnId: "running-turn" }),
        }),
      ]);
    } finally {
      await client.close();
      vi.useRealTimers();
    }
  });

  it("resumes the thread on a restarted app server before starting a turn", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.requireLoadedThreads = true;
    const client = new CodexAppServerClient({ appServerRestartPolicy: { random: () => 0 } });
    const turn = { threadId: "thread-2", input: [{ type: "text" as const, text: "Continue" }] };
    await client.startTurn(turn);
    const transport = MockTransport.instances.at(-1)!;
    vi.useFakeTimers();
    try {
      transport.exitUnexpectedly();
      const restarted = client.startTurn(turn);
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(restarted).resolves.toMatchObject({ threadId: "thread-2" });
      const methods = transport.sentMessages.map((message) => JSON.parse(message).method);
      const secondInitialize = methods.lastIndexOf("initialize");
      expect(methods.slice(secondInitialize)).toEqual(
        expect.arrayContaining(["initialize", "thread/resume", "turn/start"]),
      );
      expect(methods.slice(secondInitialize).indexOf("thread/resume"))
        .toBeLessThan(methods.slice(secondInitialize).indexOf("turn/start"));
    } finally {
      await client.close();
      vi.useRealTimers();
    }
  });

  it("stops restarting a crash-looping app server until the operator asks", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({ appServerRestartPolicy: { random: () => 0 } });
    const statuses: unknown[] = [];
    client.onAppServerRestartStatusChanged((status) => { statuses.push(status); });
    await client.readRateLimits();
    const transport = MockTransport.instances.at(-1)!;
    vi.useFakeTimers();
    try {
      // Four exits restart after 1, 2, 4, and 8 seconds.
      for (const delayMs of [1_000, 2_000, 4_000, 8_000]) {
        transport.exitUnexpectedly();
        const request = client.readRateLimits();
        await vi.advanceTimersByTimeAsync(delayMs);
        await expect(request).resolves.toBeDefined();
      }
      expect(transport.connectCount).toBe(5);
      expect(statuses).toEqual([]);

      transport.exitUnexpectedly({ code: 101, signal: null });
      expect(statuses).toEqual([{
        stopped: true,
        stoppedAt: expect.any(Number),
        exits: 5,
        windowMs: 600_000,
        lastExit: { code: 101, signal: null },
      }]);
      expect(client.getAppServerRestartStatus()).toMatchObject({ stopped: true });
      await expect(client.readRateLimits()).rejects.toThrow(
        "Codex stopped unexpectedly 5 times in 10 minutes, so PwrAgent stopped restarting it.",
      );
      await vi.advanceTimersByTimeAsync(3_600_000);
      await expect(client.readRateLimits()).rejects.toThrow("stopped restarting it");
      expect(transport.connectCount).toBe(5);

      await client.restartAppServer();
      expect(transport.connectCount).toBe(6);
      expect(statuses.at(-1)).toEqual({ stopped: false });
      await expect(client.readRateLimits()).resolves.toBeDefined();

      // The exit history is gone: the next exit backs off from one second.
      transport.exitUnexpectedly();
      const afterRestart = client.readRateLimits();
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(afterRestart).resolves.toBeDefined();
      expect(transport.connectCount).toBe(7);
    } finally {
      await client.close();
      vi.useRealTimers();
    }
  });

  it("clears an open breaker for a new Codex version without starting it", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({
      appServerRestartPolicy: { random: () => 0, breakerExitCount: 1 },
    });
    const statuses: unknown[] = [];
    client.onAppServerRestartStatusChanged((status) => { statuses.push(status); });
    await client.readRateLimits();
    const transport = MockTransport.instances.at(-1)!;
    transport.exitUnexpectedly();
    await expect(client.readRateLimits()).rejects.toThrow("stopped restarting it");

    await client.close();
    client.resetAppServerRestarts("Codex runtime changed");
    expect(statuses.at(-1)).toEqual({ stopped: false });
    expect(client.getAppServerRestartStatus()).toEqual({ stopped: false });
    // The switch only clears the history; the next request starts Codex.
    expect(transport.connectCount).toBe(1);
    await expect(client.readRateLimits()).resolves.toBeDefined();
    expect(transport.connectCount).toBe(2);
    await client.close();
  });

  it("starts a waiting restart at once when the operator asks", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({ appServerRestartPolicy: { random: () => 0 } });
    await client.readRateLimits();
    const transport = MockTransport.instances.at(-1)!;
    vi.useFakeTimers();
    try {
      transport.exitUnexpectedly();
      const waiting = client.readRateLimits();
      await vi.advanceTimersByTimeAsync(100);
      await client.restartAppServer();
      await expect(waiting).resolves.toBeDefined();
      expect(transport.connectCount).toBe(2);
    } finally {
      await client.close();
      vi.useRealTimers();
    }
  });

  it("gives up a pending restart when the client is closed", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({ appServerRestartPolicy: { random: () => 0 } });
    await client.readRateLimits();
    const transport = MockTransport.instances.at(-1)!;
    vi.useFakeTimers();
    try {
      transport.exitUnexpectedly();
      const waiting = client.readRateLimits();
      const failure = expect(waiting).rejects.toThrow("codex app server client closed");
      // close() must not wait out the backoff.
      await client.close();
      await failure;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(transport.connectCount).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails active turns and blocks probes until the rejected profile is verified", async () => {
    const { codexAuthState } = await import("../codex-auth-state");
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const home = "/fixture/client-auth";
    const client = new CodexAppServerClient();
    const notifications: AppServerNotification[] = [];
    client.onNotification((notification) => { notifications.push(notification); });
    await client.readRateLimits();
    const transport = MockTransport.instances.at(-1)!;
    transport.emitInbound({ method: "turn/started", params: {
      threadId: "auth-thread", turn: { id: "auth-turn", status: "inProgress" },
    } });
    await vi.waitFor(() => expect(notifications.some((n) => n.method === "turn/started")).toBe(true));
    codexAuthState.reject(home);
    (transport.options as { onAuthenticationRejected: (home: string) => void })
      .onAuthenticationRejected(home);
    await vi.waitFor(() => expect(notifications.some((n) => n.method === "turn/failed")).toBe(true));
    expect(client.isAuthenticationRequired()).toBe(true);
    await expect(client.readRateLimits()).rejects.toThrow("sign in");
    codexAuthState.verified(home);
    await expect(client.readRateLimits()).resolves.toBeDefined();
    expect(client.isAuthenticationRequired()).toBe(false);
    await client.close();
  });

  beforeEach(() => {
    MockTransport.backgroundTerminalPages.clear();
    MockTransport.backgroundTerminalError = undefined;
    codexClientLogError.mockClear();
    codexClientLogInfo.mockClear();
    codexClientLogWarn.mockClear();
    MockTransport.instances.length = 0;
    MockTransport.serverVersion = "1.0.0";
    MockTransport.requireLoadedThreads = false;
    MockTransport.threadStatusByThreadId.clear();
    MockTransport.threadLoadedListUnsupported = false;
    MockTransport.codexHome = "/Users/fixture-user/.codex";
    MockTransport.readThreadErrorByThreadId.clear();
    MockTransport.readThreadTransientErrorsByThreadId.clear();
    MockTransport.readThreadResultByThreadId.clear();
    MockTransport.threadTurnsListResultByRequest.clear();
    MockTransport.threadTurnsListTransientErrorsByRequest.clear();
    MockTransport.threadItemsListResultByRequest.clear();
    MockTransport.threadItemsReadResult = { data: [] };
    MockTransport.threadItemsReadError = undefined;
    MockTransport.threadItemsListTransientErrorsByRequest.clear();
    MockTransport.threadStartErrors = [];
    MockTransport.threadStartResult = {
      thread: {
        id: "thread-3",
        cwd: "/Users/fixture-user/.pwragent/projects/2026-04-16-ab12cd"
      },
      model: "gpt-5.4"
    };
    MockTransport.threadForkResult = {
      thread: {
        id: "thread-fork",
        forkedFromId: "thread-2",
        cwd: "/Users/fixture-user/pwrdrvr/PwrAgent",
      },
      model: "gpt-5.4",
      cwd: "/Users/fixture-user/pwrdrvr/PwrAgent",
    };
    MockTransport.threadResumeResult = {
      threadId: "thread-2",
      threadName: "Ship desktop shell",
      cwd: "/Users/fixture-user/pwrdrvr/PwrAgent"
    };
    MockTransport.turnStartResult = {
      thread: {
        id: "thread-2"
      },
      turn: {
        id: "turn-1"
      }
    };
    MockTransport.turnStartPreResponseNotification = null;
    MockTransport.preResponseNotificationsByMethod.clear();
    MockTransport.reviewStartResult = {
      reviewThreadId: "thread-2",
      turn: {
        id: "turn-review-1",
        status: "inProgress"
      }
    };
    MockTransport.turnInterruptResult = {};
    MockTransport.threadArchiveResult = {};
    MockTransport.threadNameSetResult = {};
    MockTransport.threadNameSetTransientErrorsByName.clear();
    MockTransport.modelListResult = createModelListResponse([createCodexModel({
      id: "gpt-5.6-luna",
      defaultReasoningEffort: "low",
      supportedReasoningEfforts: [{ reasoningEffort: "low", description: "Low" }],
    })]);
    MockTransport.configValueWriteResult = {
      status: "ok",
      version: "1",
      filePath: "/Users/fixture-user/.codex/config.toml",
      overriddenMetadata: null,
    };
    MockTransport.configReadResult = {
      config: {
        mcp_servers: {
          context7: {
            command: "npx",
            env: { SECRET: "never-forward-me" },
          },
          github: {
            command: "github-mcp-server",
          },
        },
      },
    };
    MockTransport.configReadError = undefined;
    MockTransport.serverCapabilitiesResult = {
      codeModeOutputReducer: {
        protocolVersion: 1,
      },
    };
    MockTransport.mcpServerStatusError = undefined;
    MockTransport.deferMcpServerStatus = false;
    MockTransport.mcpServerStatusThreadError = undefined;
    MockTransport.threadMcpServerStatusResult = {
      data: [],
      nextCursor: null,
    };
    MockTransport.lastConfigValueWritePayload = undefined;
    MockTransport.rateLimitsResult = {
      rateLimitsByLimitId: {}
    };
    MockTransport.accountUsageResult = {
      summary: {},
      dailyUsageBuckets: [],
    };
    MockTransport.accountResult = { account: null, workspaceRouting: null };
    MockTransport.unfilteredThreadListResult = undefined;
    MockTransport.threadListNextCursor = undefined;
    MockTransport.threadListResultBySearchTerm.clear();
    MockTransport.turnInterruptResponseMode = "success";
    MockTransport.threadResumeError = undefined;
    MockTransport.accountUsageError = undefined;
    MockTransport.threadSettingsUpdateError = undefined;
  });

  it("retains the provider workspace ID independently of email and rate limits", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.accountResult = {
      account: { type: "chatgpt", email: null, planType: "team" },
      workspaceRouting: { chatgptAccountId: "fixture-workspace", backendOrigin: "https://example.test" },
      requiresOpenaiAuth: true,
    };
    const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
    const account = await client.readAccount();
    expect(account).toMatchObject({ type: "chatgpt", accountId: "fixture-workspace", requiresOpenaiAuth: true });
    expect(classifyFactoryCodingSubscription({
      kind: "codex", available: true, account, rateLimits: [{ name: "Weekly", usedPercent: 20 }],
    }))
      .toEqual({ eligible: true, plan: "team" });
    expect(MockTransport.instances.flatMap((transport) => transport.sentMessages.map((message) => JSON.parse(message)))
      .filter((request) => request.method === "account/rateLimits/read")).toHaveLength(0);
    await client.close();
  });

  it("passes hydrated env into dynamic launch args", async () => {
    const resolveEnv = vi.fn(async () => ({
      PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin",
    }));
    const resolveArgs = vi.fn((env: NodeJS.ProcessEnv) => [
      "-c",
      `shell_environment_policy.set.PATH=${JSON.stringify(env.PATH)}`,
    ]);

    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    new CodexAppServerClient({
      args: [
        "-c",
        'shell_environment_policy.set.PATH="/usr/bin"',
      ],
      resolveArgs,
      resolveEnv,
    });

    const transport = MockTransport.instances.at(-1);
    const options = transport?.options as
      | {
          resolveArgs?: (env: NodeJS.ProcessEnv) => Promise<string[]> | string[];
          resolveEnv?: () => Promise<NodeJS.ProcessEnv>;
        }
      | undefined;
    const hydratedEnv = await options?.resolveEnv?.();
    const args = await options?.resolveArgs?.(hydratedEnv ?? {});

    expect(resolveEnv).toHaveBeenCalledTimes(1);
    expect(resolveArgs).toHaveBeenCalledWith({
      PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin",
    });
    expect(args).toContain(
      'shell_environment_policy.set.PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin"',
    );
  });

  it("negotiates the exact managed Token Miser initialize capability", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const nonce = "A".repeat(43);
    const client = new CodexAppServerClient({
      clientVersion: "1.2.3",
      resolvePwrdrvrTokenMiserActivationNonce: () => nonce,
    });

    await client.getInitializeResult();

    const initialize = MockTransport.instances.at(-1)!.sentMessages
      .map((message) => JSON.parse(message) as {
        method: string;
        params: Record<string, unknown>;
      })
      .find((request) => request.method === "initialize");
    expect(initialize?.params).toMatchObject({
      clientInfo: {
        name: "pwragent-desktop",
        version: "1.2.3",
      },
      capabilities: {
        pwrdrvrTokenMiser: {
          version: 1,
          activationNonce: nonce,
        },
      },
    });
  });

  it("retains Token Miser negotiation until close without re-reading its setting", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    let enabled = true;
    const resolveNonce = vi.fn(() => enabled ? "A".repeat(43) : undefined);
    const client = new CodexAppServerClient({
      resolvePwrdrvrTokenMiserActivationNonce: resolveNonce,
    });
    try {
      await client.getInitializeResult();
      enabled = false;
      for (let i = 0; i < 3; i += 1) {
        expect(client.isTokenMiserActivationNegotiated()).toBe(true);
      }
      expect(resolveNonce).toHaveBeenCalledOnce();
      await client.close();
      expect(client.isTokenMiserActivationNegotiated()).toBe(false);
      await client.getInitializeResult();
      expect(client.isTokenMiserActivationNegotiated()).toBe(false);
      expect(resolveNonce).toHaveBeenCalledTimes(2);
    } finally {
      await client.close();
    }
  });

  it("reads the code-mode output reducer capability from the server", async () => {
    MockTransport.serverCapabilitiesResult = {
      pwrdrvrTokenMiser: {
        version: 1,
        identity: "pwrdrvr.pwragent.token-miser",
        initializeCapabilityField: "pwrdrvrTokenMiser",
        threadStartField: "pwrdrvrTokenMiser",
        threadResumeField: "pwrdrvrTokenMiser",
        descriptorEnvironmentVariable:
          "PWRAGENT_TOKEN_MISER_BRIDGE_DESCRIPTOR_PATH",
        descriptorVersion: 1,
        codeModeNestedPostToolUse: false,
      },
      codeModeOutputReducer: {
        actionableState: {
          version: 1,
          reducerRequestField: "actionable_state",
          reducerResponseField: "actionable_state",
          modelOutputTag: "codex_actionable_state",
        },
        continuationGuidanceVersion: 1,
        deferredCompletion: {
          version: 1,
          terminalOnly: true,
          preservesOriginalCallId: true,
          preservesCellId: true,
          waitToolName: "wait",
        },
        dynamicToolsResumeField: "dynamicTools",
        intentContextVersion: 1,
        modelGuidance: {
          version: 1,
          toolDescriptionConfigKey:
            "features.code_mode.output_reducer.tool_description_guidance",
          continuationConfigKey:
            "features.code_mode.output_reducer.continuation_guidance",
          modelVisibleOverheadRequestField:
            "model_visible_overhead_characters",
        },
        postToolUseField: "parent_intent",
        postToolUseGrouping: {
          versionField: "token_miser_grouping_version",
          version: 1,
          cellIdField: "code_mode_cell_id",
          toolCallIdField: "code_mode_tool_call_id",
        },
        postToolUseExactOutput: {
          version: 1,
          versionField: "token_miser_exact_tool_response_version",
          responseField: "token_miser_exact_tool_response",
        },
        protocolVersion: 1,
        reducerRequestField: "parent_intent",
      },
    };
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({ command: "codex" });

    await expect(client.readServerCapabilities()).resolves.toEqual({
      pwrdrvrTokenMiser: {
        version: 1,
        identity: "pwrdrvr.pwragent.token-miser",
        initializeCapabilityField: "pwrdrvrTokenMiser",
        threadStartField: "pwrdrvrTokenMiser",
        threadResumeField: "pwrdrvrTokenMiser",
        descriptorEnvironmentVariable:
          "PWRAGENT_TOKEN_MISER_BRIDGE_DESCRIPTOR_PATH",
        descriptorVersion: 1,
        codeModeNestedPostToolUse: false,
      },
      codeModeOutputReducer: {
        actionableState: {
          version: 1,
          reducerRequestField: "actionable_state",
          reducerResponseField: "actionable_state",
          modelOutputTag: "codex_actionable_state",
        },
        continuationGuidanceVersion: 1,
        deferredCompletion: {
          version: 1,
          terminalOnly: true,
          preservesOriginalCallId: true,
          preservesCellId: true,
          waitToolName: "wait",
        },
        dynamicToolsResumeField: "dynamicTools",
        intentContextVersion: 1,
        modelGuidance: {
          version: 1,
          toolDescriptionConfigKey:
            "features.code_mode.output_reducer.tool_description_guidance",
          continuationConfigKey:
            "features.code_mode.output_reducer.continuation_guidance",
          modelVisibleOverheadRequestField:
            "model_visible_overhead_characters",
        },
        postToolUseField: "parent_intent",
        postToolUseGrouping: {
          versionField: "token_miser_grouping_version",
          version: 1,
          cellIdField: "code_mode_cell_id",
          toolCallIdField: "code_mode_tool_call_id",
        },
        postToolUseExactOutput: {
          version: 1,
          versionField: "token_miser_exact_tool_response_version",
          responseField: "token_miser_exact_tool_response",
        },
        protocolVersion: 1,
        reducerRequestField: "parent_intent",
      },
    });

    MockTransport.serverCapabilitiesResult = {
      codeModeOutputReducer: {
        protocolVersion: "2",
      },
    };
    await expect(client.readServerCapabilities()).resolves.toEqual({});

    MockTransport.serverCapabilitiesResult = {
      codeModeOutputReducer: {
        dynamicToolsResumeField: "tools",
        intentContextVersion: 1,
        postToolUseField: "wrong_field",
        protocolVersion: 1,
        reducerRequestField: "parent_intent",
      },
    };
    await expect(client.readServerCapabilities()).resolves.toEqual({
      codeModeOutputReducer: {
        protocolVersion: 1,
      },
    });

    MockTransport.serverCapabilitiesResult = {
      pwrdrvrTokenMiser: {
        version: 1,
        identity: "pwrdrvr.pwragent.token-miser",
        initializeCapabilityField: "pwrdrvrTokenMiser",
        threadStartField: "pwrdrvrTokenMiser",
        threadResumeField: "pwrdrvrTokenMiser",
        descriptorEnvironmentVariable:
          "PWRAGENT_TOKEN_MISER_BRIDGE_DESCRIPTOR_PATH",
        descriptorVersion: 1,
      },
      codeModeOutputReducer: {
        deferredCompletion: {
          version: 1,
          terminalOnly: true,
          preservesOriginalCallId: true,
          preservesCellId: true,
          waitToolName: "wait",
        },
        protocolVersion: 1,
      },
    };
    await expect(client.readServerCapabilities()).resolves.toEqual({
      pwrdrvrTokenMiser: {
        version: 1,
        identity: "pwrdrvr.pwragent.token-miser",
        initializeCapabilityField: "pwrdrvrTokenMiser",
        threadStartField: "pwrdrvrTokenMiser",
        threadResumeField: "pwrdrvrTokenMiser",
        descriptorEnvironmentVariable:
          "PWRAGENT_TOKEN_MISER_BRIDGE_DESCRIPTOR_PATH",
        descriptorVersion: 1,
      },
      codeModeOutputReducer: {
        deferredCompletion: {
          version: 1,
          terminalOnly: true,
          preservesOriginalCallId: true,
          preservesCellId: true,
          waitToolName: "wait",
        },
        protocolVersion: 1,
      },
    });

    MockTransport.serverCapabilitiesResult = {
      pwrdrvrTokenMiser: {
        version: 1,
        identity: "pwrdrvr.pwragent.token-miser",
        initializeCapabilityField: "pwrdrvrTokenMiser",
        threadStartField: "pwrdrvrTokenMiser",
        threadResumeField: "pwrdrvrTokenMiser",
        descriptorEnvironmentVariable:
          "PWRAGENT_TOKEN_MISER_BRIDGE_DESCRIPTOR_PATH",
        descriptorVersion: 1,
        codeModeNestedPostToolUse: false,
      },
      codeModeOutputReducer: {
        deferredCompletion: {
          version: 1,
          terminalOnly: false,
          preservesOriginalCallId: true,
          preservesCellId: true,
          waitToolName: "wait",
        },
        protocolVersion: 1,
      },
    };
    await expect(client.readServerCapabilities()).resolves.toEqual({
      pwrdrvrTokenMiser: {
        version: 1,
        identity: "pwrdrvr.pwragent.token-miser",
        initializeCapabilityField: "pwrdrvrTokenMiser",
        threadStartField: "pwrdrvrTokenMiser",
        threadResumeField: "pwrdrvrTokenMiser",
        descriptorEnvironmentVariable:
          "PWRAGENT_TOKEN_MISER_BRIDGE_DESCRIPTOR_PATH",
        descriptorVersion: 1,
        codeModeNestedPostToolUse: false,
      },
      codeModeOutputReducer: {
        protocolVersion: 1,
      },
    });

    const requests = MockTransport.instances.at(-1)!.sentMessages.map(
      (message) => JSON.parse(message) as { method?: string; params?: unknown },
    );
    expect(requests).toContainEqual(expect.objectContaining({
      method: "server/capabilities/read",
      params: {},
    }));

    await client.close();
  });

  it("reads only effective MCP server names for connection setup", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const observedMessages: string[] = [];
    const client = new CodexAppServerClient({
      command: "codex",
      connectionObserver: {
        onMessage: async (event) => {
          observedMessages.push(event.raw);
        },
      },
    });

    await expect(
      client.readConfiguredMcpServerNames({
        cwd: "/Users/fixture-user/pwrdrvr/PwrAgent",
      }),
    ).resolves.toEqual(["context7", "github"]);

    const requests = MockTransport.instances.at(-1)!.sentMessages.map(
      (message) => JSON.parse(message) as { method?: string; params?: unknown },
    );
    expect(requests).toContainEqual(expect.objectContaining({
      method: "config/read",
      params: {
        includeLayers: false,
        cwd: "/Users/fixture-user/pwrdrvr/PwrAgent",
      },
    }));
    expect(observedMessages.join("\n")).not.toContain("never-forward-me");
    expect(observedMessages.join("\n")).not.toContain("github-mcp-server");
    expect(observedMessages.join("\n")).toContain('"context7":{}');
    expect(observedMessages.join("\n")).toContain('"github":{}');

    await client.close();
  });

  it("initializes once and normalizes thread/list results", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async (projectKey) =>
        projectKey
          ? [
              {
                id: "/Users/fixture-user/pwrdrvr/PwrAgent",
                label: "PwrAgent",
                path: "/Users/fixture-user/pwrdrvr/PwrAgent",
                worktreePath: "/Users/fixture-user/.codex/worktrees/0f38/PwrAgent",
                kind: "worktree"
              }
            ]
          : []
    });

    const threads = await client.listThreads();
    const primaryThread = threads.find((thread) => thread.id === "thread-2");
    const derivedThread = threads.find((thread) => thread.id === "thread-1");
    const placeholderThread = threads.find((thread) => thread.id === "thread-placeholder");
    const renamedThread = threads.find((thread) => thread.id === "thread-renamed");
    const archivedThread = threads.find((thread) => thread.id === "thread-archive");

    expect(threads).toHaveLength(4);
    expect(primaryThread).toMatchObject({
      id: "thread-2",
      title: "Ship desktop shell",
      titleSource: "explicit",
      threadStatus: "active",
      source: "codex",
      linkedDirectories: [
        {
          id: "/Users/fixture-user/pwrdrvr/PwrAgent",
          label: "PwrAgent",
          path: "/Users/fixture-user/pwrdrvr/PwrAgent",
          worktreePath: "/Users/fixture-user/.codex/worktrees/0f38/PwrAgent",
          kind: "worktree"
        }
      ]
    });
    expect(derivedThread?.title).toBe(
      "A bedtime story about Nvidia and building AI through programmable...",
    );
    expect(derivedThread?.titleSource).toBe("derived");
    expect(derivedThread?.summary).toBeUndefined();
    expect(placeholderThread).toMatchObject({
      id: "thread-placeholder",
      title: "Investigate why new Codex threads keep showing as untitled",
      titleSource: "derived",
    });
    expect(renamedThread).toMatchObject({
      id: "thread-renamed",
      title: "Name this thread something funny and spunky. Something about potatoes",
      titleSource: "derived",
    });
    expect(archivedThread).toBeUndefined();

    const transport = MockTransport.instances.at(-1);
    expect(transport).toBeDefined();

    const threadListRequests = transport!.sentMessages
      .map((message) => JSON.parse(message) as { method?: string; params?: unknown })
      .filter((payload) => payload.method === "thread/list");

    expect(threadListRequests).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          params: {
            archived: false,
            limit: 50,
            sortKey: "updated_at",
            sourceKinds: ["cli", "vscode"],
            useStateDbOnly: true,
          }
        }),
      ])
    );

    await client.close();
  });

  it("can list cheap thread summaries without directory enrichment", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const threadDirectoryEnricher = vi.fn(async () => ({
      linkedDirectories: [
        {
          id: "/Users/fixture-user/pwrdrvr/PwrAgent",
          label: "PwrAgent",
          path: "/Users/fixture-user/pwrdrvr/PwrAgent",
          kind: "local" as const,
        },
      ],
    }));

    const client = new CodexAppServerClient({
      command: "codex",
      threadDirectoryEnricher,
    });

    const threads = await client.listThreads({ enrichDirectories: false });
    const primaryThread = threads.find((thread) => thread.id === "thread-2");

    expect(threadDirectoryEnricher).not.toHaveBeenCalled();
    expect(primaryThread).toMatchObject({
      id: "thread-2",
      projectKey: "/Users/fixture-user/pwrdrvr/PwrAgent",
      linkedDirectories: [
        {
          id: "/Users/fixture-user/pwrdrvr/PwrAgent",
          label: "PwrAgent",
          path: "/Users/fixture-user/pwrdrvr/PwrAgent",
          kind: "local",
        },
      ],
      source: "codex",
    });

    threadDirectoryEnricher.mockResolvedValueOnce({ linkedDirectories: [{
      id: primaryThread!.projectKey!, path: primaryThread!.projectKey!, label: "Refreshed", kind: "local",
    }] });
    await client.enrichThreadDirectories([primaryThread!], "selected-thread");
    threadDirectoryEnricher.mockClear();
    const later = await client.listThreads({ enrichDirectories: false });
    expect(later.find((thread) => thread.id === "thread-2")?.linkedDirectories)
      .toEqual([expect.objectContaining({ label: "Refreshed" })]);
    expect(threadDirectoryEnricher).not.toHaveBeenCalled();

    await client.close();
  });

  it("keeps a bounded startup list on the summary protocol surface", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    await client.listThreads({
      enrichDirectories: false,
      limit: 50,
      maxPages: 1,
      skipArchivedMetadataRefresh: true,
    });

    const transport = MockTransport.instances.at(-1);
    const requests = transport!.sentMessages.map((message) =>
      JSON.parse(message) as {
        method?: string;
        params?: Record<string, unknown>;
      },
    );
    expect(requests.filter((request) => request.method === "thread/list"))
      .toEqual([
        expect.objectContaining({
          params: {
            archived: false,
            limit: 50,
            sortKey: "updated_at",
            sourceKinds: ["cli", "vscode"],
            useStateDbOnly: true,
          },
        }),
      ]);
    expect(requests.some((request) => request.method === "thread/read")).toBe(false);

    await client.close();
  });

  it("keeps spawned agents out of navigation and exposes them for parent disclosure", async () => {
    MockTransport.threadListNextCursor = "older-native-subagents";
    MockTransport.threadListResultBySearchTerm.set("native-subagent-source", [
      {
        id: "thread-parent",
        preview: "Parent thread",
        threadSource: "cli",
        updatedAt: 1_777_500_000,
        cwd: "/repo/app",
      },
      {
        id: "thread-child",
        preview: "Investigate the child task",
        threadSource: "subagent",
        parentThreadId: "thread-parent",
        agentNickname: "route-scout",
        agentRole: "explorer",
        source: {
          subAgent: {
            thread_spawn: {
              parent_thread_id: "thread-parent",
              depth: 1,
              agent_path: "/root/route_scout",
              agent_nickname: "route-scout",
              agent_role: "explorer",
            },
          },
        },
        updatedAt: 1_777_500_100,
        cwd: "/repo/app",
      },
      {
        id: "thread-review-helper",
        preview: "Review helper",
        threadSource: "subAgentReview",
        parentThreadId: "thread-parent",
        source: { subAgent: "review" },
        updatedAt: 1_777_500_200,
        cwd: "/repo/app",
      },
      {
        id: "thread-managed-monitor",
        preview: "You are a lightweight PwrAgent monitor subagent",
        threadSource: "subagent",
        updatedAt: 1_777_500_300,
        cwd: "/repo/app",
      },
      {
        id: "thread-guardian-marker",
        threadSource: "guardian_review",
        updatedAt: 1_777_500_400,
        cwd: "/repo/app",
      },
      {
        id: "thread-guardian-source",
        source: { subAgent: { other: "guardian" } },
        updatedAt: 1_777_500_500,
        cwd: "/repo/app",
      },
    ]);
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    const threads = await client.listThreads({ filter: "native-subagent-source" });
    const nativeSubAgentThreads = await client.listNativeSubAgentThreads({
      ancestorThreadId: "thread-parent",
      filter: "native-subagent-source",
      limit: 1_000,
    });

    expect(threads.map((thread) => thread.id)).toEqual(["thread-parent"]);
    expect(nativeSubAgentThreads).toEqual([
      expect.objectContaining({
        id: "thread-child",
        codexNativeSubAgent: {
          parentThreadId: "thread-parent",
          depth: 1,
          agentPath: "/root/route_scout",
          agentNickname: "route-scout",
          agentRole: "explorer",
        },
      }),
    ]);

    const transport = MockTransport.instances.at(-1);
    const threadListRequests = transport!.sentMessages
      .map((message) => JSON.parse(message) as {
        method?: string;
        params?: {
          limit?: number;
          sortKey?: string;
          sourceKinds?: string[];
          useStateDbOnly?: boolean;
        };
      })
      .filter((message) => message.method === "thread/list");
    expect(threadListRequests).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          params: expect.objectContaining({
            limit: 100,
            sortKey: "updated_at",
            sourceKinds: ["subAgent", "subAgentThreadSpawn"],
            ancestorThreadId: "thread-parent",
            useStateDbOnly: true,
          }),
        }),
      ]),
    );
    expect(threadListRequests.filter(
      (request) => request.params?.sourceKinds?.includes("subAgentThreadSpawn"),
    )).toHaveLength(1);

    const internalSubAgentThreads = await client.listNativeSubAgentThreads({
      ancestorThreadId: "thread-parent",
      filter: "native-subagent-source",
      includeInternalSubAgents: true,
    });
    expect(internalSubAgentThreads).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "thread-child",
          codexNativeSubAgent: expect.objectContaining({ parentThreadId: "thread-parent" }),
        }),
        expect.objectContaining({
          id: "thread-guardian-marker",
          codexInternalSubAgent: { kind: "guardian_review" },
        }),
        expect.objectContaining({
          id: "thread-guardian-source",
          codexInternalSubAgent: { kind: "guardian_review" },
        }),
      ]),
    );
    const internalRequest = transport!.sentMessages
      .map((message) => JSON.parse(message) as {
        method?: string;
        params?: { sourceKinds?: string[]; ancestorThreadId?: string };
      })
      .filter((message) => message.method === "thread/list")
      .at(-1);
    expect(internalRequest?.params?.sourceKinds).toEqual([
      "subAgent",
      "subAgentThreadSpawn",
      "subAgentReview",
      "subAgentOther",
    ]);

    await client.close();
  });

  it("fails closed on incomplete descendant discovery for archive housekeeping", async () => {
    MockTransport.threadListNextCursor = "repeated-native-cursor";
    MockTransport.threadListResultBySearchTerm.set("incomplete-archive", []);
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
    try {
      await expect(client.listNativeSubAgentThreads({ all: true, filter: "incomplete-archive" })).rejects.toThrow("archive eligibility is incomplete");
      const requests = MockTransport.instances.at(-1)!.sentMessages
        .map((message) => JSON.parse(message) as { method?: string; params?: { cursor?: string; sourceKinds?: string[] } })
        .filter((message) => message.method === "thread/list" && message.params?.sourceKinds?.includes("subAgentThreadSpawn"));
      expect(requests).toHaveLength(2);
      expect(requests[1]?.params?.cursor).toBe("repeated-native-cursor");
      await expect(client.listThreads({ requireComplete: true, filter: "incomplete-archive", skipArchivedMetadataRefresh: true })).rejects.toThrow("archive eligibility is incomplete");
    } finally { await client.close(); }
  });

  it("filters app-originated Codex sessions from protocol metadata", async () => {
    MockTransport.threadListResultBySearchTerm.set("originator-filter", [
      {
        id: "thread-pwrsnap",
        name: "PwrSnap sizzle reel",
        originator: "pwrsnap",
        updatedAt: 1_777_500_000,
        cwd: "/Users/fixture-user/Documents/PwrSnap/Chats/2026-05-30-004-chat-2026-05-30",
        path: "/Users/fixture-user/.codex/sessions/never-read-pwrsnap.jsonl",
      },
      {
        id: "thread-pwragent",
        name: "PwrAgent workspace chat",
        originator: "pwragent-desktop",
        updatedAt: 1_777_400_000,
        cwd: "/Users/fixture-user/.pwragent/profiles/default/projects/2026-05-30-ab12cd",
        path: "/Users/fixture-user/.codex/sessions/never-read-pwragent.jsonl",
      },
    ]);
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const threadDirectoryEnricher = vi.fn(async (projectKey?: string) => ({
      linkedDirectories: projectKey
        ? [
            {
              id: projectKey,
              label: path.basename(projectKey),
              path: projectKey,
              kind: "local" as const,
            },
          ]
        : [],
    }));

    const client = new CodexAppServerClient({
      command: "codex",
      threadDirectoryEnricher,
    });

    const threads = await client.listThreads({ filter: "originator-filter" });

    expect(threads.map((thread) => thread.id)).toEqual(["thread-pwragent"]);
    expect(threadDirectoryEnricher).toHaveBeenCalledTimes(1);
    expect(threadDirectoryEnricher).toHaveBeenCalledWith(
      "/Users/fixture-user/.pwragent/profiles/default/projects/2026-05-30-ab12cd",
      "thread-list",
    );

    await client.close();
  });

  it("uses protocol originator when Codex exposes it directly", async () => {
    MockTransport.threadListResultBySearchTerm.set("protocol-originator-filter", [
      {
        id: "thread-external-app",
        name: "External app chat",
        originator: "another-app",
        updatedAt: 1_777_500_000,
        cwd: "/Users/fixture-user/Documents/OtherApp/Chats/one",
      },
      {
        id: "thread-codex-desktop",
        name: "Codex Desktop thread",
        originator: "Codex Desktop",
        updatedAt: 1_777_400_000,
        cwd: "/Users/fixture-user/github/PwrAgent",
      },
    ]);
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async (projectKey) =>
        projectKey
          ? [
              {
                id: projectKey,
                label: path.basename(projectKey),
                path: projectKey,
                kind: "local",
              },
            ]
          : [],
    });

    const threads = await client.listThreads({ filter: "protocol-originator-filter" });

    expect(threads.map((thread) => thread.id)).toEqual(["thread-codex-desktop"]);

    await client.close();
  });

  it("filters PwrSnap-generated Codex threads when Codex reports them as normal vscode sessions", async () => {
    MockTransport.threadListResultBySearchTerm.set("pwrsnap-workspace-filter", [
      {
        id: "thread-pwrsnap-library-chat",
        preview:
          '<runtime_context source="pwrsnap" note="runtime-generated, not user-authored">...',
        updatedAt: 1_780_282_928,
        cwd: "/Users/fixture-user/Documents/PwrSnap/Chats/2026-06-01-001-chat-2026-05-31",
        source: "vscode",
      },
      {
        id: "thread-pwrsnap-metadata",
        name: "PwrSnap Capture Metadata Worker",
        preview: "Capture metadata:\n- Source application name: Electron",
        updatedAt: 1_780_272_250,
        cwd: "/Users/fixture-user/Documents/PwrSnap/Chats/.capture-metadata",
        source: "vscode",
      },
      {
        id: "thread-pwrsnap-repo-work",
        name: "Fix PwrSnap export",
        preview: "Work on the product codebase.",
        updatedAt: 1_780_200_000,
        cwd: "/Users/fixture-user/github/PwrSnap",
        source: "vscode",
      },
      {
        id: "thread-pwragent",
        name: "PwrAgent workspace chat",
        preview: "Normal Codex thread",
        updatedAt: 1_780_100_000,
        cwd: "/Users/fixture-user/github/PwrAgnt",
        source: "vscode",
      },
    ]);
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const threadDirectoryEnricher = vi.fn(async (projectKey?: string) => ({
      linkedDirectories: projectKey
        ? [
            {
              id: projectKey,
              label: path.basename(projectKey),
              path: projectKey,
              kind: "local" as const,
            },
          ]
        : [],
    }));

    const client = new CodexAppServerClient({
      command: "codex",
      threadDirectoryEnricher,
    });

    const threads = await client.listThreads({ filter: "pwrsnap-workspace-filter" });

    expect(threads.map((thread) => thread.id)).toEqual([
      "thread-pwrsnap-repo-work",
      "thread-pwragent",
    ]);
    expect(threadDirectoryEnricher).toHaveBeenCalledTimes(2);
    expect(threadDirectoryEnricher).toHaveBeenCalledWith("/Users/fixture-user/github/PwrSnap", "thread-list");
    expect(threadDirectoryEnricher).toHaveBeenCalledWith("/Users/fixture-user/github/PwrAgnt", "thread-list");

    await client.close();
  });

  it.each([
    [10, 1], [100, 1], [1_000, 1], [1_000, 200],
  ])("reuses unchanged text for %i fresh provider rows with preview multiplier %i while updating metadata", async (count, previewMultiplier) => {
    const shared = await import("@pwragent/shared/thread-titles");
    const normalize = vi.spyOn(shared, "shortenDerivedThreadTitle");
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const rows = Array.from({ length: count }, (_, index) => ({
      id: `text-${index}`, name: `Title ${index}`, preview: `Please investigate fixture ${index}`.repeat(previewMultiplier),
      summary: `Summary ${index}`, source: "vscode", updatedAt: 100,
    }));
    MockTransport.threadListResultBySearchTerm.set("text-work", rows);
    const client = new CodexAppServerClient({ command: "codex" });
    const params = { filter: "text-work", enrichDirectories: false, skipArchivedMetadataRefresh: true };
    try {
      for (let refresh = 0; refresh < 4; refresh++) await client.listThreads(params);
      expect(normalize).toHaveBeenCalledTimes(count);
      rows[0]!.updatedAt = 200;
      const updated = await client.listThreads(params);
      expect(updated.find((row) => row.id === "text-0")?.updatedAt).toBe(200_000);
      expect(normalize).toHaveBeenCalledTimes(count);
      rows[0]!.name = "External rename";
      rows[1]!.summary = "External summary";
      rows[2]!.preview = "External preview";
      const changed = await client.listThreads(params);
      expect(changed.find((row) => row.id === "text-0")?.title).toBe("External rename");
      expect(changed.find((row) => row.id === "text-1")?.summary).toBe("External summary");
      expect(normalize).toHaveBeenCalledTimes(count + 3);
      const transport = MockTransport.instances.at(-1)!;
      expect(transport.sentMessages.map((message) => JSON.parse(message))
        .filter((message) => message.method === "thread/list")).toHaveLength(6);
    } finally {
      normalize.mockRestore();
      await client.close();
    }
  });

  it("shares provider scans and enrichment across concurrent listing consumers", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    // Other fixtures reset the module registry. Observe the same singleton
    // generation as this client rather than retaining the file's first import.
    const { listingDiagnostics } = await import("../diagnostics/listing-diagnostics");
    listingDiagnostics.setEnabled(true);
    const diagnosticStart = listingDiagnostics.snapshot().recorded;
    MockTransport.threadListResultBySearchTerm.set("shared-list", Array.from(
      { length: 500 }, (_, index) => ({
        id: `shared-${index}`, name: `Thread ${index}`, source: "vscode",
        cwd: `/repo/shared-${index % 25}`,
      }),
    ));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const enrich = vi.fn(async () => { await gate; return { linkedDirectories: [] }; });
    const client = new CodexAppServerClient({ command: "codex", threadDirectoryEnricher: enrich });
    const params = { filter: "shared-list", skipArchivedMetadataRefresh: true };
    const countLists = () => MockTransport.instances.at(-1)!.sentMessages
      .map((message) => JSON.parse(message)).filter((message) => message.method === "thread/list").length;
    try {
      let listingScopeId!: number;
      const reads = listingDiagnostics.trace("workflow", {}, () => {
        // trace records the scope synchronously before invoking its operation.
        listingScopeId = listingDiagnostics.snapshot().events.at(-1)!.id;
        return Promise.all(Array.from({ length: 8 }, (_, index) => client.listThreads(params, {
          callerReason: `consumer-${index}`,
        })));
      });
      await vi.waitFor(() => expect(enrich).toHaveBeenCalled());
      expect(countLists()).toBe(1);
      release();
      const results = await reads;
      expect(results.every((rows) => rows.length === 500)).toBe(true);
      expect(enrich).toHaveBeenCalledTimes(25);
      const snapshot = listingDiagnostics.snapshot();
      const captured = snapshot.events.slice(-(snapshot.recorded - diagnosticStart));
      // Earlier fixtures can still settle background archive work. Select the
      // provider owned by these consumers, not the first scan in this interval.
      const physical = captured.find((event) => event.stage === "provider" && event.phase === "start"
        && event.parentId === listingScopeId)!;
      expect(physical).toBeDefined();
      const rpcIds = new Set(captured.filter((event) => event.parentId === physical.id).map((event) => event.id));
      const events = captured.filter((event) => event.id === physical.id || event.targetId === physical.id || rpcIds.has(event.id));
      expect(events.filter((event) => event.stage === "provider" && event.phase === "coalesced")).toHaveLength(7);
      expect(events.filter((event) => event.phase === "coalesced").every((event) => event.targetId === physical.id)).toBe(true);
      expect(events.filter((event) => event.stage === "provider-rpc" && event.phase === "start")).toEqual([
        expect.objectContaining({ parentId: physical.id }),
      ]);
      expect(events).toHaveLength(11); // 500 rows, eight readers, one RPC; never per-row diagnostics.
      expect(JSON.stringify(events)).not.toContain("shared-list");
      await client.listThreads(params);
      expect(countLists()).toBe(2);
      expect(enrich).toHaveBeenCalledTimes(50);
    } finally {
      listingDiagnostics.setEnabled(false);
      release();
      await client.close();
    }
  });

  it("budgets registry listing overlay rows, history parses and targeted metadata RPCs", async () => {
    const budget = navigationListingBudgets["codex-registry-listing-projection"];
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const { SqliteOverlayStore } = await import("../state/overlay-store-sqlite");
    const { openInMemoryStateDb } = await import("./sqlite-test-utils");
    const db = openInMemoryStateDb();
    const store = new SqliteOverlayStore(db);
    const client = new CodexAppServerClient({ command: "codex" });
    const registry = createDesktopBackendRegistry({ codexClient: client, overlayStore: store, threadTitleGenerationService: null });
    await registry["subAgentStartupReconciliation"];
    await client.listThreads({ enrichDirectories: false, skipArchivedMetadataRefresh: true, maxPages: 1 });
    const ids = Array.from({ length: 120 }, (_, index) => `overlay-budget-${index}`);
    db.raw.transaction(() => {
      for (const id of ids) db.raw.prepare("INSERT INTO threads(thread_id, payload) VALUES (?, ?)").run(`codex:${id}`, JSON.stringify({
        backend: "codex", threadId: id, model: "fixture-model", extraLinkedDirectories: [],
        managedReviewEntries: [{ text: "contrived history ".repeat(1_000) }],
      }));
    })();
    const transport = MockTransport.instances.at(-1)!;
    const send = transport.send.bind(transport);
    let pages = 0;
    let metadataReads = 0;
    let title = "Fixture title";
    const rpc = vi.spyOn(transport, "send").mockImplementation((message) => {
      const request = JSON.parse(message);
      if (request.method === "thread/read") {
        metadataReads++;
        expect(request.params).toEqual({ threadId: ids[0], includeTurns: false });
        transport["messageHandler"](JSON.stringify({ id: request.id, result: { thread: { id: ids[0], name: title, source: "vscode" } } }));
        return;
      }
      if (request.method !== "thread/list") { send(message); return; }
      pages++;
      const page = Number(request.params.cursor ?? 0);
      MockTransport.threadListResultBySearchTerm.set("overlay-budget", ids.slice(page * 40, (page + 1) * 40)
        .map((id) => ({ id, name: "Fixture title", source: "vscode" })));
      const previous = MockTransport.threadListNextCursor;
      MockTransport.threadListNextCursor = page < 2 ? String(page + 1) : undefined;
      try { send(message); } finally { MockTransport.threadListNextCursor = previous; }
    });
    const prepare = db.raw.prepare.bind(db.raw);
    let overlayRows = 0;
    let overlayBytes = 0;
    const sql = vi.spyOn(db.raw, "prepare").mockImplementation((query) => {
      const statement = prepare(query);
      if (query.includes("threads.payload") && query.includes("json_each(?)")) {
        const all = statement.all.bind(statement);
        vi.spyOn(statement, "all").mockImplementation((...params: unknown[]) => {
          const rows = all(...params) as Array<{ payload: string | null }>;
          overlayRows += rows.length;
          overlayBytes += rows.reduce((sum, row) => sum + Buffer.byteLength(row.payload ?? ""), 0);
          return rows;
        });
      }
      return statement;
    });
    const parse = vi.spyOn(JSON, "parse");
    try {
      for (let refresh = 0; refresh < budget.refreshes; refresh++) {
        const rows = await registry["listCodexThreads"]({ filter: "overlay-budget", enrichDirectories: false, skipArchivedMetadataRefresh: true });
        expect(rows).toHaveLength(120);
        expect(rows.every((row) => row.model === "fixture-model")).toBe(true);
      }
      expect(pages).toBe(budget.physicalPages); // three legitimate three-page inventories
      expect(overlayRows).toBe(budget.overlayRows);
      expect(overlayBytes).toBe(budget.overlayBytes);
      const overlayParses = parse.mock.calls.filter(([payload]) => payload.startsWith('{"backend":"codex","threadId":"overlay-budget-'));
      expect(overlayParses).toHaveLength(budget.overlayParses);
      expect(overlayParses.filter(([payload]) => payload.includes("contrived history"))).toHaveLength(budget.historyParses);
      const lookup = () => registry["findThreadForTitleGeneration"]({ backend: "codex", threadId: ids[0]! });
      expect(await lookup()).toMatchObject({ title: "Fixture title" });
      title = "Operator rename";
      expect(await lookup()).toMatchObject({ title: "Operator rename" });
      expect(metadataReads).toBe(budget.targetedMetadataReads);
      expect(pages).toBe(budget.physicalPagesAfterTitleReads);
    } finally {
      parse.mockRestore(); sql.mockRestore(); rpc.mockRestore();
      await registry.close(); db.close();
    }
  });

  it("keeps an announced turn's Inbox ordering in sync with the provider's activity timestamps", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const { SqliteOverlayStore } = await import("../state/overlay-store-sqlite");
    const { openInMemoryStateDb } = await import("./sqlite-test-utils");
    const db = openInMemoryStateDb();
    const store = new SqliteOverlayStore(db);
    const client = new CodexAppServerClient({ command: "codex" });
    const registry = createDesktopBackendRegistry({ codexClient: client, overlayStore: store, threadTitleGenerationService: null });
    const request = { backend: "codex", filter: "turn-echo", callerReason: "renderer-navigation-query",
      enrichDirectories: false, skipArchivedMetadataRefresh: true } as const;
    await registry["subAgentStartupReconciliation"];
    await client.listThreads({ maxPages: 1, enrichDirectories: false, skipArchivedMetadataRefresh: true });
    const transport = MockTransport.instances.at(-1)!;
    const send = transport.send.bind(transport);
    let pages = 0;
    const pageSize = 100;
    const pageCount = 8;
    const primary = "turn-echo-0";
    let updatedAt = 1_777_400_001;
    const siblingUpdatedAt = 1_777_400_002;
    const metadata = vi.spyOn(store, "getThreadListingOverlayStates");
    const rpc = vi.spyOn(transport, "send").mockImplementation((message) => {
      const request = JSON.parse(message);
      if (request.method !== "thread/list" || request.params.searchTerm !== "turn-echo") { send(message); return; }
      pages++;
      const page = Number(request.params.cursor ?? 0);
      MockTransport.threadListResultBySearchTerm.set("turn-echo", Array.from({ length: pageSize }, (_, index) => ({
        id: `turn-echo-${page * pageSize + index}`, name: "Fixture turn", source: "vscode",
        status: { type: "idle" }, updatedAt: page === 0 && index === 0 ? updatedAt : siblingUpdatedAt,
      })));
      const cursor = MockTransport.threadListNextCursor;
      MockTransport.threadListNextCursor = page + 1 < pageCount ? String(page + 1) : undefined;
      try { send(message); } finally { MockTransport.threadListNextCursor = cursor; }
    });
    try {
      await registry.publishLocalEvent({ backend: "codex", notification: { method: "turn/started", params: {
        threadId: primary, turnId: "active-turn", turn: { id: "active-turn", status: "inProgress" },
      } } });
      const beforeEcho = await registry.listThreads(request);
      expect(beforeEcho).toHaveLength(pageSize * pageCount);
      expect(beforeEcho.find(({ id }) => id === primary)?.threadStatus).toBe("active");
      expect(beforeEcho[0]?.id).not.toBe(primary);
      updatedAt = siblingUpdatedAt + 1;
      await registry.publishLocalEvent({ backend: "codex", notification: { method: "thread/status/changed", params: {
        threadId: primary, status: { type: "active" },
      } } });
      // Refreshes of the same generation share one provider observation.
      const refreshed = await Promise.all(Array.from({ length: 3 }, () => registry.listThreads(request)));
      for (const rows of refreshed) {
        expect(rows[0]).toMatchObject({ id: primary, updatedAt: updatedAt * 1_000, threadStatus: "active" });
      }
      expect({ pages, listingOverlayReads: metadata.mock.calls.length }).toEqual({ pages: 16, listingOverlayReads: 4 });

      // A status without a matching announced turn still owns discovery.
      await registry.publishLocalEvent({ backend: "codex", notification: { method: "thread/status/changed", params: {
        threadId: "turn-echo-1", status: { type: "active" },
      } } });
      const changed = await registry.listThreads(request);
      expect(changed.find(({ id }) => id === "turn-echo-1")?.threadStatus).toBe("active");
      expect(pages).toBe(pageCount * 3);
    } finally {
      rpc.mockRestore();
      metadata.mockRestore();
      await registry.close();
      db.close();
    }
  });

  it("budgets physical pages across a create, pin, name and turn burst with mixed enrichment", async () => {
    const budget = navigationListingBudgets["codex-create-pin-name-turn-burst"];
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({ command: "codex" });
    await client.listThreads({ enrichDirectories: false, skipArchivedMetadataRefresh: true, maxPages: 1 });
    MockTransport.threadListResultBySearchTerm.set("burst-budget", Array.from({ length: 200 }, (_, index) => ({
      id: `burst-${index}`, name: `Fixture ${index}`, source: "vscode",
    })));
    const transport = MockTransport.instances.at(-1)!;
    const send = transport.send.bind(transport);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let pages = 0;
    const rpc = vi.spyOn(transport, "send").mockImplementation((message) => {
      const request = JSON.parse(message);
      if (request.method !== "thread/list") { send(message); return; }
      pages++;
      void gate.then(() => {
        const previous = MockTransport.threadListNextCursor;
        const page = Number(request.params.cursor ?? 0);
        MockTransport.threadListNextCursor = page < 2 ? String(page + 1) : undefined;
        try { send(message); } finally { MockTransport.threadListNextCursor = previous; }
      });
    });
    const reads: Array<Promise<AppServerThreadSummary[]>> = [];
    const read = async () => {
      reads.push(client.listThreads({ filter: "burst-budget", enrichDirectories: false, skipArchivedMetadataRefresh: true }));
      reads.push(client.listThreads({ filter: "burst-budget", enrichDirectories: true, skipArchivedMetadataRefresh: true }));
      await new Promise((resolve) => setImmediate(resolve));
    };
    try {
      await read();
      for (const method of ["thread/started", "thread/pin/added", "thread/name/updated", "thread/name/updated",
        "thread/name/updated", "turn/started", "thread/status/changed", "navigation/thread/seen", "thread/subAgents/updated"]) {
        transport.notify(method, { threadId: "target", threadName: "New name", status: { type: "active" }, turn: { id: "turn" } });
        await read();
      }
      release();
      await Promise.all(reads);
      // Seven provider generations, three pages each; overlay-only events
      // and enrichment choices must not cause additional physical scans.
      expect(reads).toHaveLength(budget.logicalRequests);
      expect(pages).toBe(budget.physicalPages);
      const originalTitle = (await reads[1]!)[0]?.title;
      const first = await reads[0]!;
      if (first[0]) first[0].title = "Caller mutation";
      expect((await reads[1]!)[0]?.title).toBe(originalTitle);
      // Completed inventories are never retained: external changes remain visible.
      await client.listThreads({ filter: "burst-budget", enrichDirectories: false, skipArchivedMetadataRefresh: true });
      expect(pages).toBe(budget.physicalPagesAfterLaterRead);
    } finally {
      release();
      await Promise.allSettled(reads);
      rpc.mockRestore();
      await client.close();
    }
  });

  it.each([
    ["turn/started", 1], ["thread/status/changed", 1], ["thread/pin/added", 1], ["navigation/thread/seen", 1],
    ["thread/archived", 2], ["thread/unarchived", 2], ["thread/name/updated", 2],
  ] as const)(
    "budgets archived scans across %s at %i generations", async (method, generations) => {
      const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
      MockTransport.threadListResultBySearchTerm.set("archive-generation-budget", []);

      const client = new CodexAppServerClient({ command: "codex" });
      await client.listThreads({ enrichDirectories: false, skipArchivedMetadataRefresh: true, maxPages: 1 });
      const transport = MockTransport.instances.at(-1)!;
      const originalSend = transport.send.bind(transport);
      const send = (message: string) => {
        const request = JSON.parse(message);
        const previousCursor = MockTransport.threadListNextCursor;
        if (request.method === "thread/list") MockTransport.threadListNextCursor = request.params.cursor ? undefined : "last-page";
        try { originalSend(message); } finally { MockTransport.threadListNextCursor = previousCursor; }
      };
      let release!: () => void;
      let held = false;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const rpc = vi.spyOn(transport, "send").mockImplementation((message) => {
        const request = JSON.parse(message);
        if (request.method === "thread/list" && request.params.archived && !held) {
          held = true;
          void gate.then(() => send(message));
        } else send(message);
      });
      const params = { archived: true, filter: "archive-generation-budget", enrichDirectories: false,
        skipArchivedMetadataRefresh: true };
      try {
        const first = client.listThreads(params);
        await vi.waitFor(() => expect(held).toBe(true));
        transport.notify(method, { threadId: "active", threadName: "Renamed", status: { type: "active" }, turn: { id: "turn" } });
        const second = client.listThreads(params);
        await new Promise((resolve) => setImmediate(resolve));
        release();
        await Promise.all([first, second]);
        const requests = () => rpc.mock.calls.filter(([message]) => JSON.parse(message).method === "thread/list");
        expect(requests()).toHaveLength(generations * 2); // two cursor pages per affected generation
        // A later explicit read still reaches the provider; no completed cache.
        await client.listThreads(params);
        expect(requests()).toHaveLength((generations + 1) * 2);
      } finally {
        release();
        rpc.mockRestore();
        await client.close();
      }
    },
  );

  it("schedules one archived metadata page sequence for concurrent active listings", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const budget = navigationListingBudgets["archived-metadata-per-filter"];
    MockTransport.threadListResultBySearchTerm.set("archive-schedule", [{
      id: "active-thread", name: "Active", source: "vscode",
    }]);
    MockTransport.threadListNextCursor = "repeated-cursor";
    const client = new CodexAppServerClient({ command: "codex" });
    const requests = () => MockTransport.instances.at(-1)!.sentMessages
      .map((message) => JSON.parse(message) as { method?: string; params?: { archived?: boolean } })
      .filter((message) => message.method === "thread/list");
    try {
      const limits = [50, 75, 100];
      const results = await Promise.all(limits.map((limit) => client.listThreads({
        filter: "archive-schedule", limit, maxPages: 1, enrichDirectories: false,
      })));
      expect(results).toHaveLength(budget.activeListingRequests);
      expect(requests().filter((request) => request.params?.archived === false)).toHaveLength(budget.activeListingRequests);
      await vi.waitFor(() => expect(requests().filter((request) => request.params?.archived === true).length)
        .toBeGreaterThanOrEqual(budget.archivedPageRpcs));
      // Drain every queued zero-delay callback, including one that would start
      // an obsolete second scan after the first page sequence has completed.
      await new Promise((resolve) => setTimeout(resolve, 0));
      const archivedRequests = requests().filter((request) => request.params?.archived === true);
      expect(archivedRequests).toHaveLength(budget.archivedPageRpcs);
      expect(archivedRequests.length / budget.pagesPerArchivedScan).toBe(budget.archivedListingScans);

      await client.listThreads({ filter: "archive-schedule", limit: 125, maxPages: 1, enrichDirectories: false });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(requests().filter((request) => request.params?.archived === true)).toHaveLength(budget.archivedPageRpcs);

      const later = Date.now() + 60_001;
      const now = vi.spyOn(Date, "now").mockReturnValue(later);
      try {
        await client.listThreads({ filter: "archive-schedule", limit: 150, maxPages: 1, enrichDirectories: false });
        await vi.waitFor(() => expect(requests().filter((request) => request.params?.archived === true))
          .toHaveLength(budget.archivedPageRpcsAfterLaterRefresh));
      } finally {
        now.mockRestore();
      }

      MockTransport.threadListResultBySearchTerm.set("independent-filter", [{
        id: "other-thread", name: "Other", source: "vscode",
      }]);
      await client.listThreads({ filter: "independent-filter", limit: 50, maxPages: 1, enrichDirectories: false });
      await vi.waitFor(() => expect(requests().filter((request) => request.params?.archived === true))
        .toHaveLength(budget.archivedPageRpcsAfterIndependentFilter));
    } finally {
      await client.close();
    }
  });

  it("starts a new listing after a row event without losing the newer pending owner", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.threadListResultBySearchTerm.set("changed-list", [{
      id: "changed-thread", name: "Thread", source: "vscode", cwd: "/repo/changed",
    }]);
    const releases: Array<() => void> = [];
    const enrich = vi.fn(async () => {
      await new Promise<void>((resolve) => { releases.push(resolve); });
      return { linkedDirectories: [] };
    });
    const client = new CodexAppServerClient({ command: "codex", threadDirectoryEnricher: enrich });
    const params = { filter: "changed-list", skipArchivedMetadataRefresh: true };
    try {
      const first = client.listThreads(params);
      await vi.waitFor(() => expect(releases).toHaveLength(1));
      const transport = MockTransport.instances.at(-1)!;
      transport.emitInbound({ jsonrpc: "2.0", method: "thread/status/changed",
        params: { threadId: "changed-thread", status: { type: "active" } } });
      const second = client.listThreads(params);
      await vi.waitFor(() => expect(releases).toHaveLength(2));
      releases[0]();
      await first;
      const third = client.listThreads(params);
      // Streamed deltas do not invalidate membership or multiply scans.
      transport.emitInbound({ jsonrpc: "2.0", method: "item/agentMessage/delta",
        params: { threadId: "changed-thread", delta: "text" } });
      const fourth = client.listThreads(params);
      releases[1]();
      await Promise.all([second, third, fourth]);
      expect(enrich).toHaveBeenCalledTimes(2);
      expect(transport.sentMessages.map((message) => JSON.parse(message))
        .filter((message) => message.method === "thread/list")).toHaveLength(2);
    } finally {
      for (const release of releases) release();
      await client.close();
    }
  });

  it("validates each directory once per listing even across mapper batches", async () => {
    const directoryEnrichmentBudget = readProcessFanoutBudget("directory-enrichment-100x");
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const threadDirectoryEnricher = vi.fn(async () => ({ linkedDirectories: [] }));
    const client = new CodexAppServerClient({ command: "codex", threadDirectoryEnricher });
    const threads: AppServerThreadSummary[] = Array.from(
      { length: 100 },
      (_, index) => ({
        id: `thread-${index}`,
        title: `Thread ${index}`,
        titleSource: "explicit",
        source: "codex",
        projectKey: index % 2 ? "/repo/first" : "/repo/second",
        linkedDirectories: [],
      }),
    );
    try {
      expect((await client.enrichThreadDirectories(threads)).map((thread) => thread.id))
        .toEqual(threads.map((thread) => thread.id));
      expect(threadDirectoryEnricher).toHaveBeenCalledTimes(
        directoryEnrichmentBudget.listingEnricherCalls,
      );
      await client.enrichThreadDirectories(threads);
      // A new listing must validate directories again to detect external changes.
      expect(threadDirectoryEnricher).toHaveBeenCalledTimes(
        2 * directoryEnrichmentBudget.listingEnricherCalls,
      );
    } finally {
      await client.close();
    }
  });

  it("shares one checkout observation across concurrent rows in each verified directory listing", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const cwd = "/repo/shared";
    const leadingCwd = "/repo/leading";
    const filter = "shared-checkout";
    // Fill the mapper with one pending checkout. When it settles, multiple
    // workers take rows for the next checkout together.
    const rows = Array.from({ length: 10 }, (_, index) => ({
      id: `thread-${index}`, cwd: index < 8 ? leadingCwd : cwd, name: `Thread ${index}`, source: "vscode",
    }));
    MockTransport.threadListResultBySearchTerm.set(filter, rows);
    let branch = "before";
    const observeCheckout = vi.fn(async (requestedCwd?: string) => {
      if (requestedCwd === leadingCwd) await new Promise<void>((resolve) => setImmediate(resolve));
      return { linkedDirectories: [], observedGitBranch: branch };
    });
    const client = new CodexAppServerClient({ command: "codex", threadDirectoryEnricher: observeCheckout });
    const params = { filter, revalidateDirectories: true, skipArchivedMetadataRefresh: true };
    try {
      for (const observedBranch of ["before", "after"]) {
        branch = observedBranch;
        observeCheckout.mockClear();
        const threads = await client.listThreads(params);
        expect(threads.map((thread) => [thread.id, thread.observedGitBranch]))
          .toEqual(rows.map((row) => [row.id, branch]));
        expect(observeCheckout.mock.calls).toEqual([
          [leadingCwd, "verified-directory-list"], [cwd, "verified-directory-list"],
        ]);
      }
    } finally {
      await client.close();
    }
  });

  it("preserves thread order while enriching directories concurrently", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const threadDirectoryEnricher = vi.fn(async (projectKey?: string) => {
      if (projectKey?.includes("slow")) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }

      return {
        linkedDirectories: [
          {
            id: projectKey ?? "missing",
            label: path.basename(projectKey ?? "missing"),
            path: projectKey ?? "missing",
            kind: "local" as const,
          },
        ],
      };
    });

    const client = new CodexAppServerClient({
      command: "codex",
      threadDirectoryEnricher,
    });
    const threads: AppServerThreadSummary[] = [
      {
        id: "slow-thread",
        title: "Slow thread",
        titleSource: "explicit",
        source: "codex",
        projectKey: "/repo/slow",
        linkedDirectories: [],
      },
      {
        id: "fast-thread",
        title: "Fast thread",
        titleSource: "explicit",
        source: "codex",
        projectKey: "/repo/fast",
        linkedDirectories: [],
      },
    ];

    const enriched = await client.enrichThreadDirectories(threads);

    expect(enriched.map((thread) => thread.id)).toEqual([
      "slow-thread",
      "fast-thread",
    ]);

    await client.close();
  });

  it("contains a directory enrichment failure to the affected thread", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const managedWorktree = "/Users/example/.codex/worktrees/tree-zeta/catalog-service";
    const localDirectory = "/Users/vitaliy/projects/healthy";
    const threadDirectoryEnricher = vi.fn(async (projectKey?: string) => {
      if (projectKey === managedWorktree) {
        throw Object.assign(new Error("spawn git EACCES"), { code: "EACCES" });
      }
      return {
        linkedDirectories: [
          {
            id: projectKey ?? "missing",
            label: path.basename(projectKey ?? "missing"),
            path: projectKey ?? "missing",
            kind: "local" as const,
          },
        ],
      };
    });
    const client = new CodexAppServerClient({
      command: "codex",
      threadDirectoryEnricher,
    });
    const threads: AppServerThreadSummary[] = [
      {
        id: "broken-worktree-thread",
        title: "Broken worktree",
        titleSource: "explicit",
        source: "codex",
        projectKey: managedWorktree,
        linkedDirectories: [],
      },
      {
        id: "healthy-thread",
        title: "Healthy thread",
        titleSource: "explicit",
        source: "codex",
        projectKey: localDirectory,
        linkedDirectories: [],
      },
    ];

    await expect(client.enrichThreadDirectories(threads)).resolves.toEqual([
      expect.objectContaining({
        id: "broken-worktree-thread",
        linkedDirectories: [
          {
            id: managedWorktree,
            label: "catalog-service",
            path: managedWorktree,
            worktreePath: managedWorktree,
            kind: "worktree",
          },
        ],
      }),
      expect.objectContaining({
        id: "healthy-thread",
        linkedDirectories: [
          expect.objectContaining({
            path: localDirectory,
            kind: "local",
          }),
        ],
      }),
    ]);
    expect(codexClientLogWarn).toHaveBeenCalledWith(
      "thread directory enrichment failed",
      expect.objectContaining({
        threadId: "broken-worktree-thread",
        projectKey: managedWorktree,
        error: "spawn git EACCES",
      }),
    );

    await client.close();
  });

  it("keeps cheap thread summaries from rendering managed worktrees as local", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const threadDirectoryEnricher = vi.fn(async () => ({
      linkedDirectories: [],
    }));

    const client = new CodexAppServerClient({
      command: "codex",
      threadDirectoryEnricher,
    });

    const threads = await client.listThreads({
      enrichDirectories: false,
      filter: "missing-worktree",
    });

    expect(threadDirectoryEnricher).not.toHaveBeenCalled();
    expect(threads).toEqual([
      expect.objectContaining({
        id: "thread-missing-worktree",
        projectKey: "/Users/fixture-user/.codex/worktrees/0cb4/web-app",
        linkedDirectories: [
          {
            id: "/Users/fixture-user/.codex/worktrees/0cb4/web-app",
            label: "web-app",
            path: "/Users/fixture-user/.codex/worktrees/0cb4/web-app",
            worktreePath: "/Users/fixture-user/.codex/worktrees/0cb4/web-app",
            kind: "worktree",
          },
        ],
      }),
    ]);

    await client.close();
  });

  it("excludes raw and truncated Agent memory from provider-derived navigation text", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
    try {
      const threads = await client.listThreads({ filter: "memory-preview" });
      expect(threads.map(({ title }) => title)).toEqual(["Run the integration suite", "Untitled thread"]);
      expect(JSON.stringify(threads)).not.toContain("PRIVATE-THREAD-INDEX");
    } finally {
      await client.close();
    }
  });

  it("derives a title from preview when Codex returns the placeholder name", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    const threads = await client.listThreads({ filter: "placeholder-title" });

    expect(threads).toEqual([
      expect.objectContaining({
        id: "thread-placeholder-title",
        title: "Why do all the worktree-hashes start with `moi`?",
        titleSource: "derived",
      }),
    ]);

    await client.close();
  });

  it("treats Codex prompt titles as derived placeholders", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    const threads = await client.listThreads({ filter: "prompt-placeholder-title" });

    expect(threads).toEqual([
      expect.objectContaining({
        id: "thread-prompt-placeholder-title",
        title: "Make a button with an animated jaguar sipping tea. Just for grins",
        titleSource: "derived",
      }),
    ]);

    await client.close();
  });

  it("orders familiar Codex models without hiding server-advertised models", async () => {
    MockTransport.serverVersion = "0.143.0";
    MockTransport.modelListResult = {
      data: [
        {
          id: "gpt-6-astra",
          displayName: "GPT-6 Astra",
          supportsReasoning: true,
        },
        {
          id: "gpt-5.6-terra",
          displayName: "GPT-5.6-Terra",
          defaultReasoningEffort: "medium",
          supportedReasoningEfforts: [
            { reasoningEffort: "low", description: "Fast responses" },
            { reasoningEffort: "medium", description: "Balanced" },
            { reasoningEffort: "high", description: "Deep reasoning" },
            { reasoningEffort: "xhigh", description: "Extra high" },
            { reasoningEffort: "max", description: "Maximum reasoning" },
            { reasoningEffort: "ultra", description: "Maximum with delegation" },
          ],
          supportsReasoning: true,
        },
        {
          id: "gpt-5.2",
          displayName: "gpt-5.2",
          supportsReasoning: true,
        },
        {
          id: "gpt-5.5",
          displayName: "gpt-5.5",
          supportsReasoning: true,
        },
        {
          id: "gpt-5.6-luna",
          displayName: "GPT-5.6-Luna",
          supportsReasoning: true,
        },
        {
          id: "gpt-5.3-codex",
          displayName: "gpt-5.3-codex",
          supportsReasoning: true,
        },
        {
          id: "gpt-5.5-pro",
          displayName: "GPT-5.5-Pro",
          supportsReasoning: true,
        },
        {
          id: "gpt-5.4-mini",
          displayName: "GPT-5.4-Mini",
          supportsReasoning: true,
        },
        {
          id: "gpt-5.3-codex-spark",
          displayName: "GPT-5.3-Codex-Spark",
          supportsReasoning: true,
        },
        {
          id: "gpt-5.4",
          displayName: "GPT-5.4",
          supportsReasoning: true,
        },
        {
          id: "gpt-5.6-sol",
          displayName: "GPT-5.6-Sol",
          isDefault: true,
          supportsReasoning: true,
        },
        {
          id: "gpt-5.1-codex-max",
          displayName: "gpt-5.1-codex-max",
          supportsReasoning: true,
        },
      ],
    };

    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");

    const client = new CodexAppServerClient({
      command: "codex",
    });

    await expect(client.listModels()).resolves.toEqual([
      {
        id: "gpt-6-astra",
        label: "GPT-6-Astra",
        current: undefined,
        supportsReasoning: true,
      },
      {
        id: "gpt-5.6-sol",
        label: "GPT-5.6-Sol",
        current: true,
        supportsReasoning: true,
      },
      {
        id: "gpt-5.6-terra",
        label: "GPT-5.6-Terra",
        current: undefined,
        defaultReasoningEffort: "medium",
        reasoningEfforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
        supportsReasoning: true,
      },
      {
        id: "gpt-5.6-luna",
        label: "GPT-5.6-Luna",
        current: undefined,
        supportsReasoning: true,
      },
      {
        id: "gpt-5.5",
        label: "GPT-5.5",
        current: undefined,
        supportsReasoning: true,
      },
      {
        id: "gpt-5.4",
        label: "GPT-5.4",
        current: undefined,
        supportsReasoning: true,
      },
      {
        id: "gpt-5.4-mini",
        label: "GPT-5.4-Mini",
        current: undefined,
        supportsReasoning: true,
      },
      {
        id: "gpt-5.3-codex-spark",
        label: "GPT-5.3-Codex-Spark",
        current: undefined,
        supportsReasoning: true,
        supportsImage: false,
      },
      {
        id: "gpt-5.2",
        label: "GPT-5.2",
        current: undefined,
        supportsReasoning: true,
      },
      {
        id: "gpt-5.3-codex",
        label: "GPT-5.3-Codex",
        current: undefined,
        supportsReasoning: true,
      },
      {
        id: "gpt-5.5-pro",
        label: "GPT-5.5-Pro",
        current: undefined,
        supportsReasoning: true,
      },
      {
        id: "gpt-5.1-codex-max",
        label: "GPT-5.1-Codex-Max",
        current: undefined,
        supportsReasoning: true,
      },
    ]);
  });

  it("keeps custom models with provider labels and explicit capability limits", async () => {
    const id = "/models/bonsai.gguf";
    MockTransport.modelListResult = createModelListResponse([
      createCodexModel({
        id,
        displayName: "PrismML Bonsai 2 27B",
        isDefault: true,
        defaultReasoningEffort: "none",
        supportedReasoningEfforts: [],
        inputModalities: ["text"],
      }),
      createCodexModel({ id: "hidden-local-model", hidden: true }),
    ]);
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({ command: "codex" });

    await expect(client.listModels()).resolves.toEqual([{
      id,
      label: "PrismML Bonsai 2 27B",
      current: true,
      defaultReasoningEffort: "none",
      reasoningEfforts: [],
      supportsReasoning: false,
      supportsFast: false,
      serviceTiers: [],
      supportsImage: false,
    }]);
    await client.close();
  });

  it("preserves empty capabilities and custom labels from legacy model lists", async () => {
    MockTransport.serverVersion = "0.143.0";
    MockTransport.modelListResult = { data: [
      {
        id: "local-model",
        display_name: "Local model",
        supported_reasoning_efforts: [],
        service_tiers: [],
        input_modalities: ["text"],
      },
      { id: "hidden-model", hidden: true },
    ] };
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({ command: "codex" });

    await expect(client.listModels()).resolves.toEqual([expect.objectContaining({
      id: "local-model",
      label: "Local model",
      reasoningEfforts: [],
      supportsReasoning: false,
      supportsFast: false,
      supportsImage: false,
    })]);
    await client.close();
  });

  it("keeps available Spark models image-disabled and honors an explicit image-support protocol flag", async () => {
    MockTransport.serverVersion = "0.143.0";
    MockTransport.modelListResult = {
      data: [
        { id: "gpt-5.5", supportsReasoning: true },
        { id: "gpt-5.3-codex-spark", supportsReasoning: true },
        // An explicit protocol flag wins over the name-based image fallback.
        { id: "gpt-5.4", supportsReasoning: true, supports_image: false },
      ],
    };

    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({ command: "codex" });

    const models = await client.listModels();
    const byId = new Map(models.map((model) => [model.id, model]));

    // Non-Spark default leaves the flag unset ("assume supported").
    expect(byId.get("gpt-5.5")?.supportsImage).toBeUndefined();
    // Spark is available only when Codex advertises it, and remains image-disabled.
    expect(byId.get("gpt-5.3-codex-spark")?.supportsImage).toBe(false);
    // Explicit protocol flag is honored.
    expect(byId.get("gpt-5.4")?.supportsImage).toBe(false);
  });

  it.each(["0.143.0", "0.144.0"])(
    "refreshes newly released and unknown visible models on Codex %s",
    async (version) => {
      MockTransport.serverVersion = version;
      MockTransport.modelListResult = createModelListResponse([
        createCodexModel({ id: "gpt-6-astra" }),
      ]);
      const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
      const client = new CodexAppServerClient({ command: "codex" });
      expect((await client.listModels()).map((model) => model.id)).toEqual(["gpt-6-astra"]);

      MockTransport.modelListResult = createModelListResponse([
        createCodexModel({ id: "future-model", isDefault: true }),
        createCodexModel({ id: "gpt-6-luna", additionalSpeedTiers: ["fast"] }),
        createCodexModel({ id: "gpt-6.1-terra", additionalSpeedTiers: ["fast"] }),
        createCodexModel({ id: "hidden-model", hidden: true }),
        createCodexModel({ id: "gpt-6-sol", additionalSpeedTiers: ["fast"] }),
        createCodexModel({ id: "gpt-6.1-sol", additionalSpeedTiers: ["fast"] }),
        createCodexModel({ id: "gpt-6-astra" }),
      ]);
      const refreshed = await client.listModels();
      expect(refreshed.map((model) => model.id)).toEqual([
        "gpt-6-astra", "gpt-6.1-sol", "gpt-6-sol", "gpt-6.1-terra", "gpt-6-luna", "future-model",
      ]);
      expect(refreshed.find((model) => model.id === "gpt-6.1-sol")).toMatchObject({
        label: "GPT-6.1-Sol", supportsFast: true,
      });
      expect(refreshed.find((model) => model.id === "gpt-6-sol")).toMatchObject({
        label: "GPT-6-Sol", supportsFast: true,
      });
      expect(refreshed.find((model) => model.id === "gpt-6.1-terra")).toMatchObject({
        label: "GPT-6.1-Terra", supportsFast: true,
      });
      expect(refreshed.find((model) => model.id === "gpt-6-luna")).toMatchObject({
        label: "GPT-6-Luna", supportsFast: true,
      });
      expect(refreshed.find((model) => model.id === "future-model")?.current).toBe(true);
      await client.close();
    },
  );

  it("reads a synthetic Astra catalog row only on a running app server", async () => {
    MockTransport.serverVersion = "0.177.0";
    MockTransport.modelListResult = createModelListResponse([
      createCodexModel({
        id: "gpt-6.3-astra",
        displayName: "GPT-6.3 Astra",
        defaultReasoningEffort: "high",
        supportedReasoningEfforts: [
          { reasoningEffort: "high", description: "High" },
          { reasoningEffort: "max", description: "Maximum" },
        ],
        inputModalities: ["text", "image", "audio"],
        serviceTiers: [{ id: "priority", name: "Fast", description: "Faster responses" }],
      }),
    ]);
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({ command: "codex" });
    const transport = MockTransport.instances.at(-1)!;
    try {
      await expect(client.listModelsIfRunning()).resolves.toBeUndefined();
      expect(transport.sentMessages).toHaveLength(0);
      await client.getInitializeResult();
      await expect(client.listModelsIfRunning()).resolves.toMatchObject([{
        id: "gpt-6.3-astra",
        label: "GPT-6.3-Astra",
        defaultReasoningEffort: "high",
        reasoningEfforts: ["high", "max"],
        serviceTiers: ["priority"],
        supportsFast: true,
        supportsAudio: true,
        supportsImage: true,
      }]);
      await client.close();
      const before = transport.sentMessages.length;
      await expect(client.listModelsIfRunning()).resolves.toBeUndefined();
      expect(transport.sentMessages).toHaveLength(before);
    } finally {
      await client.close();
    }
  });

  it.each(["succeeds", "fails", "changes account"] as const)("keeps the newest successful helper catalog when an overlapping foreground read %s", async (outcome) => {
    MockTransport.serverVersion = "0.177.0";
    MockTransport.modelListResult = createModelListResponse([createCodexModel({ id: "gpt-6.2-sol" })]);
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({ command: "codex" });
    try {
      await client.listModels();
      const transport = MockTransport.instances.at(-1)!;
      const sent = new Promise<string>((resolve) => {
        vi.spyOn(transport, "send").mockImplementationOnce(resolve);
      });
      let accountRevision = 1;
      const background = client.listModelsIfRunning(undefined, () => accountRevision === 1);
      const delayed = JSON.parse(await sent);
      expect(delayed.method).toBe("model/list");
      if (outcome === "changes account") {
        accountRevision += 1;
      } else if (outcome === "succeeds") {
        MockTransport.modelListResult = createModelListResponse([createCodexModel({ id: "gpt-6.3-astra" })]);
        await client.listModels();
      } else {
        MockTransport.modelListResult = { data: [{ malformed: true }], nextCursor: null };
        await expect(client.listModels()).rejects.toThrow("no usable models");
      }
      transport.emitInbound({
        id: delayed.id,
        result: createModelListResponse([createCodexModel({
          id: outcome === "succeeds" ? "gpt-6.2-sol" : "gpt-6.3-astra",
        })]),
      });
      await background;
      const model = outcome === "changes account" ? "gpt-6.2-sol" : "gpt-6.3-astra";
      await expect(client.resolveHelperModelSelection({ helper: "thread_titles", model }))
        .resolves.toMatchObject({ model, source: "requested" });
    } finally {
      await client.close();
    }
  });

  it("preserves advertised Ultrafast tiers without inferring them for older catalogs", async () => {
    MockTransport.modelListResult = createModelListResponse([
      createCodexModel({
        id: "gpt-6-astra",
        serviceTiers: [{ id: "ultrafast", name: "Ultrafast", description: "Faster responses" }],
      }),
      createCodexModel({ id: "gpt-5.6-sol", serviceTiers: [] }),
    ]);
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
    const models = await client.listModels();
    expect(models.find((model) => model.id === "gpt-6-astra")).toMatchObject({
      serviceTiers: ["ultrafast"], supportsFast: false,
    });
    expect(models.find((model) => model.id === "gpt-5.6-sol")?.serviceTiers).toEqual([]);
    await client.close();
  });

  it("derives Fast support from Codex model service tiers", async () => {
    MockTransport.modelListResult = createModelListResponse([
      createCodexModel({
        id: "gpt-6-astra",
        supportedReasoningEfforts: [
          { reasoningEffort: "low", description: "Fast responses" },
          { reasoningEffort: "medium", description: "Balanced" },
          { reasoningEffort: "high", description: "Deep reasoning" },
          { reasoningEffort: "xhigh", description: "Extra high" },
          { reasoningEffort: "max", description: "Maximum reasoning" },
        ],
      }),
      createCodexModel({
        id: "gpt-5.6-sol",
        serviceTiers: [
          {
            id: "priority",
            name: "Fast",
            description: "1.5x speed, increased usage",
          },
        ],
        additionalSpeedTiers: ["fast"],
      }),
      createCodexModel({
        id: "gpt-5.6-terra",
        serviceTiers: [
          {
            id: "priority",
            name: "Fast",
            description: "1.5x speed, increased usage",
          },
        ],
      }),
      createCodexModel({
        id: "gpt-5.6-luna",
        additionalSpeedTiers: ["fast"],
      }),
      createCodexModel({
        id: "gpt-5.5",
        additionalSpeedTiers: ["fast"],
      }),
      createCodexModel({
        id: "gpt-5.4",
        serviceTiers: [],
      }),
      createCodexModel({
        id: "gpt-5.4-mini",
        serviceTiers: [
          {
            id: "flex",
            name: "Flex",
            description: "Lower-cost asynchronous processing",
          },
        ],
      }),
      createCodexModel({ id: "gpt-5.2" }),
    ]);

    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({ command: "codex" });

    const models = await client.listModels();
    expect(
      models.map((model) => ({
        id: model.id,
        supportsFast: model.supportsFast,
      })),
    ).toEqual([
      { id: "gpt-6-astra", supportsFast: false },
      { id: "gpt-5.6-sol", supportsFast: true },
      { id: "gpt-5.6-terra", supportsFast: true },
      { id: "gpt-5.6-luna", supportsFast: true },
      { id: "gpt-5.5", supportsFast: true },
      { id: "gpt-5.4", supportsFast: false },
      { id: "gpt-5.4-mini", supportsFast: false },
      { id: "gpt-5.2", supportsFast: false },
    ]);
  });

  it("rejects invented fields in modern model/list responses", async () => {
    MockTransport.modelListResult = {
      data: [
        {
          id: "gpt-5.6-sol",
          supportsFast: true,
        },
      ],
      nextCursor: null,
    };

    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({ command: "codex" });

    await expect(client.listModels()).rejects.toThrow(
      "model/list response does not provide the generated fields PwrAgent consumes",
    );
  });

  it("keeps legacy model aliases behind the pre-0.144 compatibility path", async () => {
    MockTransport.serverVersion = "0.143.0";
    MockTransport.modelListResult = {
      data: [
        {
          id: "gpt-5.5",
          additional_speed_tiers: ["fast"],
          supports_image: false,
          supports_reasoning: true,
        },
      ],
    };

    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({ command: "codex" });

    await expect(client.listModels()).resolves.toEqual([
      expect.objectContaining({
        id: "gpt-5.5",
        supportsFast: true,
        supportsImage: false,
        supportsReasoning: true,
      }),
    ]);
  });

  it("normalizes 10080 minute rate-limit windows as weekly limits", async () => {
    MockTransport.rateLimitsResult = {
      rateLimitsByLimitId: {
        codex: {
          limitName: "Codex",
          primary: {
            usedPercent: 15,
            windowDurationMins: 300,
            resetsAt: "2026-04-29T14:00:00-04:00",
          },
          secondary: {
            usedPercent: 9,
            windowDurationMins: 10_080,
            resetsAt: "2026-05-01T14:00:00-04:00",
          },
        },
      },
    };
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");

    const client = new CodexAppServerClient({
      command: "codex",
    });

    await expect(client.readRateLimits()).resolves.toMatchObject([
      {
        name: "5h limit",
        remaining: 85,
        usedPercent: 15,
        windowMinutes: 300,
      },
      {
        name: "Weekly limit",
        remaining: 91,
        usedPercent: 9,
        windowMinutes: 10_080,
      },
    ]);
  });

  it("normalizes an individual account limit with numeric string totals", async () => {
    MockTransport.rateLimitsResult = {
      rateLimits: {
        limitId: "codex",
        primary: null,
        secondary: null,
        individualLimit: {
          limit: "100000",
          used: "3500.4",
          remainingPercent: 96,
          resetsAt: 1_800_000_000,
        },
      },
    };
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({ command: "codex" });

    await expect(client.readRateLimits()).resolves.toEqual([
      {
        name: "Individual limit",
        limitId: "codex",
        windowKey: "individual",
        limit: 100000,
        used: 3500.4,
        remaining: 96499.6,
        usedPercent: 4,
        resetAt: 1_800_000_000_000,
      },
    ]);
  });

  it("normalizes the Codex account credits snapshot as a Credits row", async () => {
    MockTransport.rateLimitsResult = {
      rateLimits: {
        limitId: "codex",
        primary: {
          usedPercent: 100,
          windowDurationMins: 300,
        },
        secondary: {
          usedPercent: 100,
          windowDurationMins: 10_080,
        },
        credits: {
          hasCredits: true,
          unlimited: false,
          balance: "100.00",
        },
      },
      rateLimitResetCredits: {
        availableCount: 1,
        credits: [
          {
            id: "reset-1",
            resetType: "codexRateLimits",
            status: "available",
          },
        ],
      },
    };
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({ command: "codex" });

    await expect(client.readRateLimits()).resolves.toEqual([
      expect.objectContaining({
        name: "5h limit",
        limitId: "codex",
        windowKey: "primary",
        usedPercent: 100,
        remaining: 0,
        windowMinutes: 300,
      }),
      expect.objectContaining({
        name: "Credits",
        limitId: "credits",
        windowKey: "credits",
        hasCredits: true,
        unlimited: false,
        remaining: 100,
      }),
      expect.objectContaining({
        name: "Weekly limit",
        limitId: "codex",
        windowKey: "secondary",
        usedPercent: 100,
        remaining: 0,
        windowMinutes: 10_080,
      }),
    ]);
  });

  it("reads account-wide token usage through the app-server protocol", async () => {
    MockTransport.accountUsageResult = {
      summary: { lifetimeTokens: 1234 },
      dailyUsageBuckets: [{ startDate: "2026-08-01", tokens: 1234 }],
    };
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({ command: "codex" });

    await expect(client.readAccountUsage()).resolves.toEqual(
      MockTransport.accountUsageResult,
    );
  });

  it("reads native usage when a concurrent historical metadata read fails", async () => {
    const id = "restored";
    MockTransport.readThreadErrorByThreadId.set(id, { code: -32603, message: "metadata unavailable" });
    MockTransport.accountUsageResult = { threadUsage: { threadId: id, nativeUsageUsdMicros: 0 } };
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({ command: "codex" });
    try {
      const [full, native] = await Promise.allSettled([
        client.readThreadPricingSnapshot(id), client.readThreadPricingSnapshot(id, "native-usage"),
      ]);
      expect(full.status).toBe("rejected");
      expect(native).toEqual({ status: "fulfilled", value: { nativeUsageUsdMicros: 0 } });
    } finally { await client.close(); }
  });

  it("coalesces native reads without projecting historical groups or requesting metadata", async () => {
    const id = "recorded";
    MockTransport.readThreadResultByThreadId.set(id, { thread: { id, model: "gpt-6.1-sol" } });
    MockTransport.accountUsageResult = { threadUsage: { threadId: id, nativeUsageUsdMicros: 15, groups: [{ totalTokens: 40 }] } };
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({ command: "codex" });
    try {
      const results = await Promise.all([client.readThreadPricingSnapshot(id, "native-usage"), client.readThreadPricingSnapshot(id, "native-usage")]);
      expect(results).toEqual([{ nativeUsageUsdMicros: 15 }, { nativeUsageUsdMicros: 15 }]);
      const methods = MockTransport.instances[0].sentMessages.map((message) => JSON.parse(message).method);
      expect(methods.filter((method) => method === "thread/read" || method === "account/usage/read")).toEqual(["account/usage/read"]);
    } finally { await client.close(); }
  });

  it("reads historical pricing through the existing read-only connection without acquiring a writer", async () => {
    const thread = { id: "external-thread", model: "gpt-6.1-sol", updatedAt: 100, status: { type: "notLoaded" } };
    MockTransport.readThreadResultByThreadId.set(thread.id, { thread });
    MockTransport.threadResumeError = { message: "thread already has an active writer" };
    MockTransport.accountUsageResult = { threadUsage: { threadId: thread.id, nativeUsageUsdMicros: 21_000, estimatedUsageUsdMicros: 42_000, groups: [
      { model: "gpt-6-astra", inputTokens: 1_000, cachedInputTokens: 800, netNewInputTokens: 200, outputTokens: 100, totalTokens: 1_100 },
      { model: "gpt-6.1-sol", inputTokens: 500, cachedInputTokens: 100, netNewInputTokens: 400, outputTokens: 50, totalTokens: 550 },
    ] } };
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({ command: "codex" });
    const observer = vi.fn();
    client.onNotification(observer);
    try {
      const results = await Promise.all([client.readThreadPricingSnapshot(thread.id), client.readThreadPricingSnapshot(thread.id)]);
      expect(results).toEqual([expect.objectContaining({ model: thread.model, pricingSource: "provider", nativeUsageUsdMicros: 21_000, estimatedCostMicros: 42_000,
        tokens: { inputTokens: 1_500, cachedInputTokens: 900, uncachedInputTokens: 600, outputTokens: 150, totalTokens: 1_650 },
      }), expect.objectContaining({ estimatedCostMicros: 42_000 })]);
      expect(MockTransport.instances).toHaveLength(1);
      expect(MockTransport.instances[0].loadedThreads.size).toBe(0);
      expect(observer).not.toHaveBeenCalled();
      const requests = MockTransport.instances[0].sentMessages.map((message) => JSON.parse(message));
      expect(requests.filter((request) => request.method === "account/usage/read").map((request) => request.params)).toEqual([{ threadId: thread.id }]);
      expect(requests.some((request) => ["thread/resume", "thread/start", "turn/start", "fs/readFile"].includes(request.method))).toBe(false);
      // updatedAt is second-granular: do not reuse stale historical counts.
      MockTransport.accountUsageResult = { threadUsage: { threadId: thread.id, groups: [{ totalTokens: 2_100 }] } };
      expect((await client.readThreadPricingSnapshot(thread.id)).tokens?.totalTokens).toBe(2_100);
    } finally { await client.close(); }
  });

  it.each([null, { threadId: "other", groups: [{ totalTokens: 100 }] }, { threadId: "external-thread", groups: [] }])(
    "keeps unavailable or unrelated historical totals unknown: %j", async (threadUsage) => {
      MockTransport.readThreadResultByThreadId.set("external-thread", { thread: { id: "external-thread", model: "gpt-6.1-sol" } });
      MockTransport.accountUsageResult = { summary: { lifetimeTokens: 999_999 }, threadUsage };
      const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
      const client = new CodexAppServerClient({ command: "codex" });
      try {
        expect(await client.readThreadPricingSnapshot("external-thread")).toEqual({ model: "gpt-6.1-sol" });
        expect(MockTransport.instances).toHaveLength(1);
        expect(MockTransport.instances[0].loadedThreads.size).toBe(0);
      } finally { await client.close(); }
    },
  );

  it("reads the current thread's native amount independently of token groups and credit estimates", async () => {
    const threadId = "history";
    MockTransport.readThreadResultByThreadId.set(threadId, { thread: { id: threadId } });
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({ command: "codex" });
    try {
      for (const [id, native, expected] of [
        [threadId, 12_345, 12_345], [threadId, 12_345, 12_345], [threadId, 0, 0],
        [threadId, null, undefined], [threadId, undefined, undefined], [threadId, -1, undefined],
        [threadId, 0.5, undefined], [threadId, Number.MAX_SAFE_INTEGER + 1, undefined],
        [threadId, "2025-01-01", undefined], ["another-thread", 999, undefined],
      ] as const) {
        MockTransport.accountUsageResult = { threadUsage: { threadId: id, nativeUsageUsdMicros: native, groups: [] } };
        const snapshot = await client.readThreadPricingSnapshot(threadId);
        expect(snapshot.nativeUsageUsdMicros).toBe(expected);
        expect(buildThreadPricingSnapshotEstimate(snapshot).totalCostMicros).toBeUndefined();
      }
    } finally { await client.close(); }
  });

  it("keeps partial historical counts unknown and rejects unsafe counts", async () => {
    MockTransport.readThreadResultByThreadId.set("history", { thread: { id: "history" } });
    MockTransport.accountUsageResult = { threadUsage: { threadId: "history", estimatedUsageUsdMicros: -1, groups: [
      { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, totalTokens: Number.MAX_SAFE_INTEGER },
      { inputTokens: 0, cachedInputTokens: null, outputTokens: -1, totalTokens: 1 },
    ] } };
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({ command: "codex" });
    try {
      expect(await client.readThreadPricingSnapshot("history")).toMatchObject({ model: undefined, pricingSource: "provider", tokens: {
        inputTokens: 0, cachedInputTokens: undefined, uncachedInputTokens: undefined, outputTokens: undefined, totalTokens: undefined,
      } });
    } finally { await client.close(); }
  });

  it("preserves known historical model/speed groups when a child has no price or token totals", async () => {
    MockTransport.readThreadResultByThreadId.set("history", { thread: { id: "history", model: "gpt-6.1-sol", modelProvider: "openai" } });
    MockTransport.accountUsageResult = { threadUsage: { threadId: "history", estimatedUsageUsdMicros: null, groups: [
      { model: "gpt-6-astra", speed: "fast", inputTokens: 1_000, cachedInputTokens: 800, netNewInputTokens: 200, outputTokens: 100, totalTokens: 1_100 },
      { model: "@mathos/glm-5.3", inputTokens: null, cachedInputTokens: null, outputTokens: null, totalTokens: null },
    ] } };
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({ command: "codex" });
    try {
      const snapshot = await client.readThreadPricingSnapshot("history");
      // Unknown child counts stay unknown; they do not erase Astra's $0.0156.
      expect(snapshot.tokens?.totalTokens).toBeUndefined();
      const estimate = buildThreadPricingSnapshotEstimate(snapshot, Date.UTC(2026, 10, 14));
      expect(estimate.totalCostMicros).toBe(15_600);
      expect(estimate.unpricedGroupCount).toBe(1);
      expect(estimate.groupEstimates?.map((group) => [group.model, group.totalCostMicros]))
        .toEqual([["gpt-6-astra", 15_600], ["@mathos/glm-5.3", undefined]]);
      expect(MockTransport.instances[0].loadedThreads.size).toBe(0);
    } finally { await client.close(); }
  });

  it.each(["gpt-6-astra", "gpt-6.3-astra"])("does not price a custom provider's historical %s at the OpenAI rate", async (model) => {
    MockTransport.readThreadResultByThreadId.set("history", { thread: { id: "history", model, modelProvider: "mathos" } });
    MockTransport.accountUsageResult = { threadUsage: { threadId: "history", estimatedUsageUsdMicros: null, groups: [
      { model, inputTokens: 1_000, cachedInputTokens: 800, outputTokens: 100 },
    ] } };
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({ command: "codex" });
    try {
      const snapshot = await client.readThreadPricingSnapshot("history");
      expect(snapshot.groups?.[0]?.model).toBe(`@mathos/${model}`);
      const at = Date.UTC(2026, 11, 11);
      const estimate = buildThreadPricingSnapshotEstimate(snapshot, at);
      expect(estimate.totalCostMicros).toBeUndefined();
      expect(estimate.currentModelRate).toBeUndefined();
      const openAi = buildThreadPricingSnapshotEstimate({
        ...snapshot, model, groups: snapshot.groups?.map((group) => ({ ...group, model })),
      }, at);
      expect(openAi.totalCostMicros).toBeGreaterThan(0);
    } finally { await client.close(); }
  });

  it("does not resume as a fallback when the read-only usage API is unsupported", async () => {
    MockTransport.readThreadResultByThreadId.set("history", { thread: { id: "history", model: "gpt-6.1-sol" } });
    MockTransport.accountUsageError = { code: -32601, message: "Method not found" };
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({ command: "codex" });
    try {
      expect(await client.readThreadPricingSnapshot("history")).toEqual({ model: "gpt-6.1-sol" });
      expect(MockTransport.instances).toHaveLength(1);
      expect(MockTransport.instances[0].loadedThreads.size).toBe(0);
    } finally { await client.close(); }
  });

  it.each(["thread/compacted", "thread/rewound", "thread/closed", "item/completed"] as const)("uses owning-client totals for read-only pricing and invalidates them on %s", async (invalidation) => {
    const total = { inputTokens: 1_000, cachedInputTokens: 800, outputTokens: 100, reasoningOutputTokens: 50, totalTokens: 1_100 };
    const last = { inputTokens: 100, cachedInputTokens: 80, outputTokens: 10, totalTokens: 110 };
    MockTransport.readThreadResultByThreadId.set("owned", { thread: { id: "owned", model: "gpt-6.1-sol", turns: [] } });
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({ command: "codex" });
    try {
      await client.getInitializeResult();
      const transport = MockTransport.instances[0];
      transport.notify("thread/tokenUsage/updated", { threadId: "owned", turnId: "active", tokenUsage: { total, last, modelContextWindow: 128_000 } });
      MockTransport.accountUsageResult = { threadUsage: { threadId: "owned", nativeUsageUsdMicros: 0, groups: [{ totalTokens: 12 }] } };
      expect(await client.readThreadPricingSnapshot("owned")).toMatchObject({ model: "gpt-6.1-sol", tokens: total, nativeUsageUsdMicros: 0 });
      expect(transport.sentMessages.map((message) => JSON.parse(message)).some((request) => request.method === "thread/resume")).toBe(false);
      MockTransport.accountUsageError = { code: -32601, message: "Method not found" };
      transport.notify("thread/tokenUsage/updated", { threadId: "owned", tokenUsage: { total: { ...total, totalTokens: 2_100 } } });
      const fallback = await client.readThreadPricingSnapshot("owned");
      expect(fallback.tokens?.totalTokens).toBe(2_100);
      expect(fallback.nativeUsageUsdMicros).toBeUndefined();
      transport.notify(invalidation, { threadId: "owned", ...(invalidation === "item/completed" ? { item: { type: "contextCompaction", id: "compact" } } : {}) });
      expect((await client.readThreadPricingSnapshot("owned")).tokens).toBeUndefined();
      await client.close();
      expect((await client.readThreadPricingSnapshot("owned")).tokens).toBeUndefined();
    } finally { await client.close(); }
  });

  it("uses query payloads when filtering the codex thread list", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    await client.listThreads({ filter: "web-app" });

    const transport = MockTransport.instances.at(-1);
    expect(transport).toBeDefined();

    const threadListRequests = transport!.sentMessages
      .map((message) => JSON.parse(message) as { method?: string; params?: unknown })
      .filter((payload) => payload.method === "thread/list");

    expect(threadListRequests).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          params: expect.objectContaining({
            searchTerm: "web-app",
            archived: false,
            limit: 50,
            sortKey: "updated_at",
            sourceKinds: ["cli", "vscode"],
            useStateDbOnly: true,
          })
        }),
      ])
    );

    await client.close();
  });

  it("stops Codex, repairs the protocol-identified rollout, reloads, and resumes", async () => {
    const threadId = "019fb6c7-1545-77c1-be52-98f86cae3c11";
    const forkSourceThreadId = "019fb6c7-1545-77c1-be52-98f86cae3c10";
    const tempRoot = await fs.mkdtemp(
      path.join(os.tmpdir(), "pwragent-codex-client-id-recovery-"),
    );
    const codexHome = path.join(tempRoot, "codex-home");
    const sessionDirectory = path.join(codexHome, "sessions/2026/07/31");
    const rolloutPath = path.join(
      sessionDirectory,
      `rollout-2026-07-31T00-00-00-${threadId}.jsonl`,
    );
    await fs.mkdir(sessionDirectory, { recursive: true });
    await fs.writeFile(
      rolloutPath,
      [
        JSON.stringify({
          type: "session_meta",
          payload: {
            id: forkSourceThreadId,
            session_id: forkSourceThreadId,
          },
        }),
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            id: "review_rollout_user",
            content: [{ type: "input_text", text: "review" }],
          },
        }),
        "",
      ].join("\n"),
    );
    MockTransport.unfilteredThreadListResult = [
      {
        id: threadId,
        name: "Poisoned review thread",
        path: rolloutPath,
        updatedAt: 1_775_000_000,
      },
    ];
    MockTransport.codexHome = codexHome;

    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
      env: {
        ...process.env,
        CODEX_HOME: codexHome,
      },
    });

    try {
      await expect(
        client.recoverInvalidPersistedResponseMessageIds({
          failureMessage: "stream disconnected before completion",
          threadId,
        }),
      ).rejects.toThrow("requires the exact invalid ID prefix failure");
      const result = await client.recoverInvalidPersistedResponseMessageIds({
        failureMessage:
          "[ApiIdParam] [input[1].id] [invalid_id_prefix] "
          + "Invalid 'input[1].id': 'review_rollout_user'. "
          + "Expected an ID that begins with 'msg'.",
        forkLineageThreadIds: [forkSourceThreadId],
        threadId,
      });
      const transport = MockTransport.instances.at(-1)!;
      const methods = transport.sentMessages.map((message) =>
        (JSON.parse(message) as { method?: string }).method,
      );
      const threadListRequests = transport.sentMessages
        .map((message) => JSON.parse(message) as {
          method?: string;
          params?: { searchTerm?: string };
        })
        .filter((message) => message.method === "thread/list");

      expect(result).toMatchObject({
        removedMessageIdCount: 1,
        threadId,
      });
      expect(await fs.readFile(result.backupPath, "utf8")).toContain(
        '"id":"review_rollout_user"',
      );
      expect(await fs.readFile(result.rolloutPath, "utf8")).not.toContain(
        '"id":"review_rollout_user"',
      );
      expect(transport.closeCount).toBe(1);
      expect(threadListRequests).toHaveLength(1);
      expect(threadListRequests[0]?.params?.searchTerm).toBeUndefined();
      expect(methods.filter((method) => method === "initialize")).toHaveLength(2);
      expect(methods.at(-1)).toBe("thread/resume");
      expect(JSON.parse(transport.sentMessages.at(-1)!)).toMatchObject({
        method: "thread/resume",
        params: { threadId, excludeTurns: true },
      });
    } finally {
      await client.close();
      await fs.rm(tempRoot, { force: true, recursive: true });
    }
  });

  describe("persisted-message-ID recovery concurrency", () => {
    const threadId = "019fb6c7-1545-77c1-be52-98f86cae3c11";
    const failureMessage = "[invalid_id_prefix] Invalid 'input[1].id': 'bad'. "
      + "Expected an ID that begins with 'msg'.";
    const recoveryParams = { threadId, failureMessage };
    const repaired = {
      threadId,
      rolloutPath: "/fixture/rollout.jsonl",
      backupPath: "/fixture/rollout.jsonl.bak",
      removedMessageIdCount: 1,
    };

    function deferred() {
      let resolve!: () => void;
      const promise = new Promise<void>((done) => { resolve = done; });
      return { promise, resolve };
    }

    // Drain runnable continuations, without using elapsed time as readiness.
    const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

    async function fixture(options: ConstructorParameters<
      typeof import("../codex-app-server/desktop-client").CodexAppServerClient
    >[0] = {}) {
      MockTransport.requireLoadedThreads = true;
      const recovery = await import("../codex-app-server/invalid-response-message-id-recovery");
      const repair = vi.spyOn(recovery, "repairCodexInvalidResponseMessageIds")
        .mockResolvedValue(repaired);
      MockTransport.unfilteredThreadListResult = [{
        id: threadId,
        path: repaired.rolloutPath,
        updatedAt: 1_775_000_000,
      }];
      const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
      const client = new CodexAppServerClient({
        command: "codex",
        directoryResolver: async () => [],
        ...options,
      });
      const transport = MockTransport.instances.at(-1)!;
      const methods = () => transport.sentMessages.map((message) =>
        (JSON.parse(message) as { method: string }).method,
      );
      return { client, transport, repair, methods };
    }

    afterEach(() => vi.restoreAllMocks());

    it.each([undefined, [], ["deploy"], ["deploy", "publish"]].map((hiddenSkills) => ({ hiddenSkills })))(
      "restores the thread's settings on the first resume after history repair (%j)",
      async ({ hiddenSkills }) => {
        const { client, transport } = await fixture();
        const previousConfig = MockTransport.configReadResult;
        const launchRule = { name: "private", enabled: false };
        MockTransport.configReadResult = {
          layers: [{ name: { type: "sessionFlags" }, config: { skills: { config: [launchRule] } } }],
        };
        client.provideThreadSkillExclusions(async (requestedThread) =>
          requestedThread === threadId ? hiddenSkills : undefined);
        try {
          await client.recoverInvalidPersistedResponseMessageIds(recoveryParams);
          const requests = transport.sentMessages.map((message) => JSON.parse(message));
          const resume = requests.find((request) => request.method === "thread/resume");
          expect(resume?.params.threadId).toBe(threadId);
          expect(resume?.params.config?.["skills.config"]).toEqual(hiddenSkills?.length
            ? [launchRule, ...hiddenSkills.map((name) => ({ name, enabled: false }))]
            : undefined);
        } finally {
          MockTransport.configReadResult = previousConfig;
          await client.close();
        }
      },
    );

    it("blocks reads and reviews through shutdown, repair, and resume", async () => {
      const stopped = deferred();
      const finishClose = deferred();
      const repairing = deferred();
      const finishRepair = deferred();
      const resuming = deferred();
      const finishResume = deferred();
      const { client, transport, repair, methods } = await fixture({
        connectionObserver: {
          onMessage: async (event) => {
            if (event.direction === "outbound" && event.envelope.method === "thread/resume") {
              resuming.resolve();
              await finishResume.promise;
            }
          },
        },
      });
      const close = transport.close.bind(transport);
      vi.spyOn(transport, "close").mockImplementationOnce(async () => {
        await close();
        stopped.resolve();
        await finishClose.promise;
      });
      repair.mockImplementationOnce(async () => {
        repairing.resolve();
        await finishRepair.promise;
        return repaired;
      });
      const recovery = client.recoverInvalidPersistedResponseMessageIds(recoveryParams);
      await stopped.promise;
      const read = client.readThread({ threadId: "thread-2", includeTurns: false });
      const review = client.startReview({ threadId: "thread-2", target: { type: "uncommittedChanges" } });
      await flush();
      expect(repair).not.toHaveBeenCalled();
      expect(methods().filter((method) => method === "initialize")).toHaveLength(1);
      finishClose.resolve();
      await repairing.promise;
      await flush();
      expect(methods()).not.toContain("thread/read");
      expect(methods()).not.toContain("review/start");
      expect(methods().filter((method) => method === "initialize")).toHaveLength(1);
      finishRepair.resolve();
      await resuming.promise;
      await flush();
      expect(methods()).not.toContain("thread/read");
      expect(methods()).not.toContain("review/start");
      finishResume.resolve();
      await Promise.all([recovery, read, review]);
      expect(methods().filter((method) => method === "initialize")).toHaveLength(2);
      expect(methods().indexOf("thread/read")).toBeGreaterThan(methods().indexOf("thread/resume"));
      await client.close();
    });

    it.each(["review", "turn", "steer", "compact", "interrupt"] as const)(
      "restores loaded thread state for an in-flight %s after recovery",
      async (action) => {
        const resumeSent = deferred();
        const finishResume = deferred();
        const repairing = deferred();
        const finishRepair = deferred();
        let firstResume = true;
        const { client, transport, repair, methods } = await fixture({
          connectionObserver: {
            onMessage: async (event) => {
              if (firstResume && event.direction === "outbound" && event.envelope.method === "thread/resume") {
                firstResume = false;
                resumeSent.resolve();
                await finishResume.promise;
              }
            },
          },
        });
        repair.mockImplementationOnce(async () => {
          repairing.resolve();
          await finishRepair.promise;
          return repaired;
        });
        const operation = action === "review"
          ? client.startReview({ threadId: "thread-2", target: { type: "uncommittedChanges" } })
          : action === "turn"
            ? client.startTurn({ threadId: "thread-2", input: [] })
            : action === "steer"
              ? client.steerTurn({ threadId: "thread-2", input: [], expectedTurnId: "turn-1" })
              : action === "compact"
                ? client.compactThread({ threadId: "thread-2" })
                : client.interruptTurn({ threadId: "thread-2", turnId: "turn-1" });
        await resumeSent.promise;
        const recovery = client.recoverInvalidPersistedResponseMessageIds(recoveryParams);
        await flush();
        expect(transport.closeCount).toBe(0);
        expect(repair).not.toHaveBeenCalled();
        finishResume.resolve();
        await repairing.promise;
        await flush();
        expect(methods()).not.toContain("review/start");
        finishRepair.resolve();
        await Promise.all([operation, recovery]);
        const resumes = transport.sentMessages.map((message) => JSON.parse(message))
          .filter((message) => message.method === "thread/resume" && message.params.threadId === "thread-2");
        expect(resumes).toHaveLength(2);
        expect(resumes[1].params).toEqual(resumes[0].params);
        const actionMethod = {
          review: "review/start", turn: "turn/start", steer: "turn/steer",
          compact: "thread/compact/start", interrupt: "turn/interrupt",
        }[action];
        expect(methods().filter((method) => method === actionMethod)).toHaveLength(1);
        await client.close();
      },
    );

    it.each(["turn", "review"])("checks Persistent against the recovered server before %s submission", async (action) => {
      const model = "gpt-6.3-astra";
      MockTransport.modelListResult = createModelListResponse([createCodexModel({
        id: model,
        supportedReasoningEfforts: [{ reasoningEffort: "persistent", description: "Persistent" }],
      })]);
      const blocked = deferred();
      const release = deferred();
      const pauseAt = action === "review" ? "thread/settings/update" : "thread/resume";
      let paused = false;
      const { client, transport, methods } = await fixture({
        connectionObserver: {
          onMessage: async (event) => {
            if (!paused && event.direction === "outbound" && event.envelope.method === pauseAt) {
              paused = true;
              blocked.resolve();
              await release.promise;
            }
          },
        },
      });
      try {
        await client.listModels();
        const settings = { threadId: "thread-2", model, reasoningEffort: "persistent" };
        const operation = action === "review"
          ? client.startReview({ ...settings, target: { type: "uncommittedChanges" } })
          : client.startTurn({ ...settings, input: [] });
        await Promise.race([blocked.promise, operation]);
        const recovery = client.recoverInvalidPersistedResponseMessageIds(recoveryParams);
        release.resolve();
        await Promise.all([operation, recovery]);
        const calls = methods();
        expect(calls.filter((method) => method === "model/list")).toHaveLength(2);
        expect(calls.filter((method) => method === action + "/start")).toHaveLength(1);
        const payloads = transport.sentMessages.map((message) => JSON.parse(message))
          .filter((message) => message.method === (action === "review" ? "thread/settings/update" : "turn/start"));
        expect(payloads).toHaveLength(action === "review" ? 2 : 1);
        expect(payloads.at(-1)?.params).toMatchObject({ model, effort: "persistent" });
      } finally {
        release.resolve();
        await client.close();
      }
    });

    it("replays review settings as well as resume after a restart", async () => {
      const updating = deferred();
      const finishUpdate = deferred();
      let firstUpdate = true;
      const { client, transport } = await fixture({
        connectionObserver: {
          onMessage: async (event) => {
            if (firstUpdate && event.direction === "outbound" && event.envelope.method === "thread/settings/update") {
              firstUpdate = false;
              updating.resolve();
              await finishUpdate.promise;
            }
          },
        },
      });
      const review = client.startReview({
        threadId: "thread-2",
        target: { type: "uncommittedChanges" },
        model: "gpt-5.4",
        reasoningEffort: "high",
      });
      await updating.promise;
      const recovery = client.recoverInvalidPersistedResponseMessageIds(recoveryParams);
      finishUpdate.resolve();
      await Promise.all([review, recovery]);
      const requests = transport.sentMessages.map((message) => JSON.parse(message));
      const settings = requests.filter((message) => message.method === "thread/settings/update");
      expect(settings).toHaveLength(2);
      expect(settings[1].params).toEqual(settings[0].params);
      expect(requests.slice(-3).map((message) => message.method))
        .toEqual(["thread/resume", "thread/settings/update", "review/start"]);
      await client.close();
    });

    it.each(["read", "initialize", "recovery"])("close cancels an unanswered RPC promptly (%s)", async (scenario) => {
      const { client, transport, repair } = await fixture();
      if (scenario !== "initialize") await client.getInitializeResult();
      const blockedMethod = scenario === "initialize" ? "initialize" : "thread/read";
      const sent = deferred();
      let unanswered = "";
      const send = transport.send.bind(transport);
      vi.spyOn(transport, "send").mockImplementation((message) => {
        if (JSON.parse(message).method === blockedMethod) {
          unanswered = message;
          sent.resolve();
        } else {
          send(message);
        }
      });
      const read = client.readThread({ threadId: "thread-2", includeTurns: false })
        .catch((error: unknown) => error);
      await sent.promise;
      const recovery = scenario === "recovery"
        ? client.recoverInvalidPersistedResponseMessageIds(recoveryParams).catch((error: unknown) => error)
        : Promise.resolve();
      let closed = false;
      const close = client.close().then(() => { closed = true; });
      try {
        await flush();
        // No clock advancement or server response is necessary for shutdown.
        expect(closed).toBe(true);
        expect(await read).toBeInstanceOf(Error);
        expect(repair).not.toHaveBeenCalled();
      } finally {
        send(unanswered);
        await Promise.all([read, recovery, close]);
      }
    });

    it("clears client state even when external transport shutdown fails", async () => {
      const { client, transport } = await fixture();
      await client.getInitializeResult();
      vi.spyOn(transport, "close").mockRejectedValueOnce(new Error("stop failed"));
      await expect(client.close()).rejects.toThrow("stop failed");
      await client.readThread({ threadId: "thread-2", includeTurns: false });
      await client.close();
    });

    it("drains initialization without making its public waiter deadlock on recovery", async () => {
      const initializing = deferred();
      const finishInitialize = deferred();
      let firstInitialize = true;
      const { client, repair } = await fixture({
        connectionObserver: {
          onMessage: async (event) => {
            if (firstInitialize && event.direction === "outbound" && event.envelope.method === "initialize") {
              firstInitialize = false;
              initializing.resolve();
              await finishInitialize.promise;
            }
          },
        },
      });
      const read = client.readThread({ threadId: "thread-2", includeTurns: false });
      await initializing.promise;
      const recovery = client.recoverInvalidPersistedResponseMessageIds(recoveryParams);
      await flush();
      expect(repair).not.toHaveBeenCalled();
      finishInitialize.resolve();
      await Promise.all([read, recovery]);
      expect(repair).toHaveBeenCalledOnce();
      await client.close();
    });

    it("serializes two recoveries before releasing ordinary operations", async () => {
      const repairing = deferred();
      const finishRepair = deferred();
      const { client, repair, methods } = await fixture();
      repair.mockImplementationOnce(async () => {
        repairing.resolve();
        await finishRepair.promise;
        return repaired;
      });
      const first = client.recoverInvalidPersistedResponseMessageIds(recoveryParams);
      await repairing.promise;
      const second = client.recoverInvalidPersistedResponseMessageIds(recoveryParams);
      const read = client.readThread({ threadId: "thread-2", includeTurns: false });
      await flush();
      expect(repair).toHaveBeenCalledOnce();
      finishRepair.resolve();
      await Promise.all([first, second, read]);
      expect(repair).toHaveBeenCalledTimes(2);
      expect(methods().filter((method) => method === "initialize")).toHaveLength(3);
      // Each recovery reads loaded-thread status first; the ordinary read is last.
      expect(methods().lastIndexOf("thread/read")).toBeGreaterThan(methods().lastIndexOf("thread/resume"));
      await client.close();
    });

    describe("turns running on other threads", () => {
      async function startBusyFixture() {
        const context = await fixture();
        await context.client.getInitializeResult();
        const notifications: AppServerNotification[] = [];
        context.client.onNotification((notification) => { notifications.push(notification); });
        const waits: Array<Array<{ threadId: string; turnId?: string }>> = [];
        const recover = () => context.client.recoverInvalidPersistedResponseMessageIds({
          ...recoveryParams,
          onWaitingForTurns: (turns) => { waits.push(turns); },
        });
        return { ...context, notifications, recover, waits };
      }

      it("waits for a live turn to finish instead of stopping Codex under it", async () => {
        const { client, transport, repair, notifications, recover, waits } = await startBusyFixture();
        transport.loadedThreads.add("thread-busy");
        transport.emitInbound({ method: "turn/started", params: {
          threadId: "thread-busy", turn: { id: "turn-busy", status: "inProgress" },
        } });
        const recovery = recover();
        await vi.waitFor(() => expect(waits).toHaveLength(1));
        await flush();
        expect(waits[0]).toEqual([{ threadId: "thread-busy", turnId: "turn-busy" }]);
        expect(transport.closeCount).toBe(0);
        expect(repair).not.toHaveBeenCalled();
        // The wait holds no lifecycle barrier: the busy thread keeps working.
        await client.readThread({ threadId: "thread-2", includeTurns: false });

        transport.emitInbound({ method: "turn/completed", params: {
          threadId: "thread-busy", turn: { id: "turn-busy", status: "completed" },
        } });
        await recovery;
        expect(repair).toHaveBeenCalledOnce();
        expect(transport.closeCount).toBe(1);
        // The busy turn ended on its own terms and its terminal reached listeners.
        expect(notifications).toContainEqual(expect.objectContaining({
          method: "turn/completed",
          params: expect.objectContaining({ threadId: "thread-busy" }),
        }));
        expect(waits).toHaveLength(1);
        await client.close();
      });

      it("repairs after a restart when the app server dies while recovery waits", async () => {
        const { client, transport, repair } = await fixture({
          appServerRestartPolicy: { random: () => 0 },
        });
        await client.getInitializeResult();
        const notifications: AppServerNotification[] = [];
        client.onNotification((notification) => { notifications.push(notification); });
        const waits: Array<Array<{ threadId: string; turnId?: string }>> = [];
        transport.loadedThreads.add("thread-busy");
        transport.emitInbound({ method: "turn/started", params: {
          threadId: "thread-busy", turn: { id: "turn-busy", status: "inProgress" },
        } });
        const recovery = client.recoverInvalidPersistedResponseMessageIds({
          ...recoveryParams,
          onWaitingForTurns: (turns) => { waits.push(turns); },
        });
        await vi.waitFor(() => expect(waits).toHaveLength(1));
        vi.useFakeTimers();
        try {
          // The crash ends the busy turn: the wait wakes, and the next attempt
          // starts Codex again through the restart backoff.
          transport.exitUnexpectedly();
          await vi.advanceTimersByTimeAsync(999);
          expect(transport.connectCount).toBe(1);
          expect(repair).not.toHaveBeenCalled();
          await vi.advanceTimersByTimeAsync(1);
          vi.useRealTimers();
          await recovery;
        } finally {
          vi.useRealTimers();
        }
        expect(repair).toHaveBeenCalledOnce();
        expect(waits).toHaveLength(1);
        expect(notifications.filter((n) => n.method === "turn/failed")).toEqual([
          expect.objectContaining({
            params: expect.objectContaining({ threadId: "thread-busy", turnId: "turn-busy" }),
          }),
        ]);
        await client.close();
      });

      it("trusts Codex's report of a running turn this client never saw start", async () => {
        const { client, transport, repair, recover, waits } = await startBusyFixture();
        transport.loadedThreads.add("thread-quiet");
        MockTransport.threadStatusByThreadId.set("thread-quiet", {
          type: "active", activeFlags: ["waitingOnApproval"],
        } as { type: string });
        const recovery = recover();
        await vi.waitFor(() => expect(waits).toEqual([[{ threadId: "thread-quiet" }]]));
        await flush();
        expect(transport.closeCount).toBe(0);
        expect(repair).not.toHaveBeenCalled();

        MockTransport.threadStatusByThreadId.set("thread-quiet", { type: "idle" });
        transport.emitInbound({ method: "thread/status/changed", params: {
          threadId: "thread-quiet", status: { type: "idle" },
        } });
        await recovery;
        expect(repair).toHaveBeenCalledOnce();
        expect(transport.closeCount).toBe(1);
        await client.close();
      });

      it("ignores a tracked turn whose thread this process no longer has loaded", async () => {
        const { client, transport, repair, recover, waits } = await startBusyFixture();
        transport.emitInbound({ method: "turn/started", params: {
          threadId: "thread-from-dead-process", turn: { id: "turn-lost", status: "inProgress" },
        } });
        await recover();
        expect(waits).toEqual([]);
        expect(repair).toHaveBeenCalledOnce();
        expect(transport.closeCount).toBe(1);
        await client.close();
      });

      it("falls back to tracked turns when Codex cannot list loaded threads", async () => {
        const { client, transport, repair, recover, waits } = await startBusyFixture();
        MockTransport.threadLoadedListUnsupported = true;
        transport.emitInbound({ method: "turn/started", params: {
          threadId: "thread-busy", turn: { id: "turn-busy", status: "inProgress" },
        } });
        const recovery = recover();
        await vi.waitFor(() => expect(waits).toHaveLength(1));
        expect(transport.closeCount).toBe(0);
        transport.emitInbound({ method: "turn/completed", params: {
          threadId: "thread-busy", turn: { id: "turn-busy", status: "interrupted" },
        } });
        await recovery;
        expect(repair).toHaveBeenCalledOnce();
        await client.close();
      });

      it("an aborted signal abandons the wait without stopping Codex", async () => {
        const { client, transport, repair, waits } = await startBusyFixture();
        transport.loadedThreads.add("thread-busy");
        transport.emitInbound({ method: "turn/started", params: {
          threadId: "thread-busy", turn: { id: "turn-busy", status: "inProgress" },
        } });
        const abort = new AbortController();
        const recovery = client.recoverInvalidPersistedResponseMessageIds({
          ...recoveryParams,
          onWaitingForTurns: (turns) => { waits.push(turns); },
          signal: abort.signal,
        }).catch((error: unknown) => error);
        await vi.waitFor(() => expect(waits).toHaveLength(1));
        abort.abort();
        expect(await recovery).toBeInstanceOf(Error);
        expect(repair).not.toHaveBeenCalled();
        expect(transport.closeCount).toBe(0);
        await client.close();
      });

      it("close while waiting cancels the repair without stopping Codex for it", async () => {
        const { client, transport, repair, recover, waits } = await startBusyFixture();
        transport.loadedThreads.add("thread-busy");
        transport.emitInbound({ method: "turn/started", params: {
          threadId: "thread-busy", turn: { id: "turn-busy", status: "inProgress" },
        } });
        const recovery = recover().catch((error: unknown) => error);
        await vi.waitFor(() => expect(waits).toHaveLength(1));
        await client.close();
        expect(await recovery).toBeInstanceOf(Error);
        expect(repair).not.toHaveBeenCalled();
        expect(transport.sentMessages.map((message) => JSON.parse(message).method))
          .not.toContain("thread/list");
      });
    });

    it.each(["repair", "restart", "both", "resume", "lookup", "shutdown"])(
      "releases admission after %s failure and permits a later operation",
      async (failure) => {
        let initializeCount = 0;
        const { client, transport, repair } = await fixture();
        if (failure === "repair" || failure === "both") repair.mockRejectedValueOnce(new Error("repair failed"));
        if (failure === "restart" || failure === "both") {
          vi.spyOn(transport, "connect").mockImplementation(async () => {
            if (++initializeCount === 2) throw new Error("restart failed");
          });
        }
        if (failure === "resume") MockTransport.threadResumeError = { message: "resume failed" };
        if (failure === "lookup") MockTransport.unfilteredThreadListResult = [];
        if (failure === "shutdown") vi.spyOn(transport, "close").mockRejectedValueOnce(new Error("shutdown failed"));
        const recovery = client.recoverInvalidPersistedResponseMessageIds(recoveryParams);
        const queuedRead = client.readThread({ threadId: "thread-2", includeTurns: false });
        const error = await recovery.catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(Error);
        if (failure === "both") {
          expect(error).toBeInstanceOf(AggregateError);
          expect((error as AggregateError).errors.map((entry: Error) => entry.message))
            .toEqual(["repair failed", "restart failed"]);
        }
        MockTransport.threadResumeError = undefined;
        await queuedRead;
        await client.readThread({ threadId: "thread-2", includeTurns: false });
        await client.close();
      },
    );

    it("external close during restart cancels a blocked initialize before it reaches stdio", async () => {
      const restarting = deferred();
      const finishRestart = deferred();
      let initializeCount = 0;
      const { client, methods } = await fixture({
        connectionObserver: {
          onMessage: async (event) => {
            if (event.direction === "outbound" && event.envelope.method === "initialize"
              && ++initializeCount === 2) {
              restarting.resolve();
              await finishRestart.promise;
            }
          },
        },
      });
      const recovery = client.recoverInvalidPersistedResponseMessageIds(recoveryParams)
        .catch((error: unknown) => error);
      await restarting.promise;
      const close = client.close();
      try {
        await close;
        expect(await recovery).toBeInstanceOf(Error);
      } finally {
        finishRestart.resolve();
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(methods()).not.toContain("thread/resume");
      expect(methods().filter((method) => method === "initialize")).toHaveLength(1);
    });

    it("external close during shutdown cancels repair before it starts", async () => {
      const stopping = deferred();
      const finishStop = deferred();
      const { client, transport, repair, methods } = await fixture();
      const stop = transport.close.bind(transport);
      vi.spyOn(transport, "close").mockImplementationOnce(async () => {
        await stop();
        stopping.resolve();
        await finishStop.promise;
      });
      const recovery = client.recoverInvalidPersistedResponseMessageIds(recoveryParams)
        .catch((error: unknown) => error);
      await stopping.promise;
      const close = client.close();
      finishStop.resolve();
      expect(await recovery).toBeInstanceOf(Error);
      await close;
      expect(repair).not.toHaveBeenCalled();
      expect(methods().filter((method) => method === "initialize")).toHaveLength(1);
    });

    it("external close waits for atomic repair and cancels restart plus queued callers", async () => {
      const repairing = deferred();
      const finishRepair = deferred();
      const { client, repair, methods } = await fixture();
      repair.mockImplementationOnce(async () => {
        repairing.resolve();
        await finishRepair.promise;
        return repaired;
      });
      const recovery = client.recoverInvalidPersistedResponseMessageIds(recoveryParams)
        .catch((error: unknown) => error);
      await repairing.promise;
      const read = client.readThread({ threadId: "thread-2", includeTurns: false })
        .catch((error: unknown) => error);
      const second = client.recoverInvalidPersistedResponseMessageIds(recoveryParams)
        .catch((error: unknown) => error);
      let closed = false;
      const close = client.close().then(() => { closed = true; });
      await flush();
      expect(closed).toBe(false);
      await expect(client.readThread({ threadId: "thread-2", includeTurns: false }))
        .rejects.toThrow("client closed");
      await expect(client.recoverInvalidPersistedResponseMessageIds(recoveryParams))
        .rejects.toThrow("client closed");
      finishRepair.resolve();
      const [recoveryError, readError, secondError] = await Promise.all([recovery, read, second, close]);
      expect(recoveryError).toBeInstanceOf(Error);
      expect(readError).toBeInstanceOf(Error);
      expect(secondError).toBeInstanceOf(Error);
      expect(repair).toHaveBeenCalledOnce();
      expect(methods().filter((method) => method === "initialize")).toHaveLength(1);
      expect(methods()).not.toContain("thread/resume");
      // close remains reusable, but only a new call can initialize it again.
      await client.readThread({ threadId: "thread-2", includeTurns: false });
      await client.close();
    });
  });

  it("stops owner search pagination at its absolute deadline", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
    const send = MockTransport.prototype.send;
    const spy = vi.spyOn(MockTransport.prototype, "send").mockImplementation(function (this: MockTransport, message) {
      send.call(this, message);
      if (JSON.parse(message).method === "thread/list") now.mockReturnValue(1_101);
    });
    try {
      await expect(client.listThreads({ archived: true, filter: "paginated-archive", deadlineAt: 1_100 }))
        .rejects.toThrow("deadline expired");
      const requests = MockTransport.instances.at(-1)!.sentMessages
        .map((message) => JSON.parse(message)).filter((message) => message.method === "thread/list");
      expect(requests).toHaveLength(1);
    } finally {
      spy.mockRestore();
      now.mockRestore();
      await client.close();
    }
  });

  it("follows thread/list pagination for archived codex threads", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => []
    });

    const threads = await client.listThreads({
      archived: true,
      filter: "paginated-archive",
    });

    expect(threads.map((thread) => thread.id)).toEqual([
      "thread-archived-page-1",
      "thread-archived-page-2",
    ]);

    const transport = MockTransport.instances.at(-1);
    expect(transport).toBeDefined();
    const threadListRequests = transport!.sentMessages
      .map((message) => JSON.parse(message) as { method?: string; params?: { cursor?: string } })
      .filter((payload) => payload.method === "thread/list");

    expect(threadListRequests).toEqual([
      expect.objectContaining({
        params: expect.objectContaining({
          archived: true,
          limit: 50,
          searchTerm: "paginated-archive",
        }),
      }),
      expect.objectContaining({
        params: expect.objectContaining({
          archived: true,
          cursor: "archive-page-2",
          limit: 50,
          searchTerm: "paginated-archive",
        }),
      }),
    ]);

    await client.close();
  });

  it("ignores missing worktree cwd paths when deriving linked directories", async () => {
    vi.resetModules();
    vi.doMock("node:fs/promises", () => ({
      access: vi.fn(async (targetPath: string) => {
        // The enricher resolves the worktree cwd before calling access; on
        // Windows that turns the Unix literal into a drive-prefixed path.
        // Compare against the resolved form so the mock matches on both
        // platforms (path.resolve is a no-op for absolute POSIX paths).
        if (targetPath === path.resolve("/Users/fixture-user/.codex/worktrees/0cb4/web-app")) {
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        }
      })
    }));
    vi.doMock("node:child_process", () => ({
      execFile: vi.fn(
        (
          _file: string,
          _args: string[],
          _options: unknown,
          callback: (error: Error | null, result?: { stdout: string; stderr: string }) => void
        ) => {
          callback(null, { stdout: "", stderr: "" });
        }
      )
    }));

    try {
      await installTestOwnerHost();
      const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");

      const client = new CodexAppServerClient({
        command: "codex"
      });

      const threads = await client.listThreads({ filter: "missing-worktree" });

      expect(threads).toEqual([
        expect.objectContaining({
          id: "thread-missing-worktree",
          projectKey: "/Users/fixture-user/.codex/worktrees/0cb4/web-app",
          linkedDirectories: []
        })
      ]);

      await client.close();
    } finally {
      vi.doUnmock("node:fs/promises");
      vi.doUnmock("node:child_process");
      vi.resetModules();
    }
  });

  it("does not read rollout metadata when codex cwd points at a removed worktree", async () => {
    vi.resetModules();
    const readFileMock = vi.fn(async () => {
      throw new Error("desktop codex client should not read rollout files");
    });
    vi.doMock("node:fs/promises", () => ({
      access: vi.fn(async (targetPath: string) => {
        // Compare against the resolved form so the mock matches the path the
        // enricher actually passes to access on both POSIX and Windows.
        if (targetPath === path.resolve("/Users/example/.codex/worktrees/tree-epsilon/catalog-portal")) {
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        }
      }),
      readFile: readFileMock,
    }));
    vi.doMock("node:child_process", () => ({
      execFile: vi.fn(
        (
          _file: string,
          args: string[],
          _options: unknown,
          callback: (error: Error | null, result?: { stdout: string; stderr: string }) => void
        ) => {
          if (args.includes("rev-parse")) {
            callback(null, {
              stdout: "/Users/example/Projects/catalog-portal\n",
              stderr: "",
            });
            return;
          }

          if (args.includes("worktree")) {
            callback(null, {
              stdout: "worktree /Users/example/Projects/catalog-portal\n",
              stderr: "",
            });
            return;
          }

          callback(new Error(`Unexpected git invocation: ${args.join(" ")}`));
        }
      )
    }));

    try {
      await installTestOwnerHost();
      const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");

      const client = new CodexAppServerClient({
        command: "codex"
      });

      const threads = await client.listThreads({ filter: "forked-worktree" });

      expect(threads).toEqual([
        expect.objectContaining({
          id: "thread-forked-worktree",
          projectKey: "/Users/example/.codex/worktrees/tree-epsilon/catalog-portal",
          linkedDirectories: []
        })
      ]);
      expect(readFileMock).not.toHaveBeenCalled();

      await client.close();
    } finally {
      vi.doUnmock("node:fs/promises");
      vi.doUnmock("node:child_process");
      vi.resetModules();
    }
  });

  it("does not synthesize summaries from raw conversation text", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => []
    });

    const threads = await client.listThreads();
    const derivedThread = threads.find((thread) => thread.id === "thread-1");

    expect(derivedThread?.summary).toBeUndefined();

    await client.close();
  });

  it("requests updated-at sorted interactive threads so stale created-order entries do not leak into the first page", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    const threads = await client.listThreads({ filter: "updated-at-sort" });

    expect(threads.map((thread) => thread.id)).toEqual([
      "thread-recent",
      "thread-borderline",
    ]);
    expect(threads.find((thread) => thread.id === "thread-stale-created-order")).toBeUndefined();

    const transport = MockTransport.instances.at(-1);
    const threadListRequests = transport!.sentMessages
      .map((message) => JSON.parse(message) as { method?: string; params?: Record<string, unknown> })
      .filter((payload) => payload.method === "thread/list");
    expect(threadListRequests).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          params: expect.objectContaining({
            searchTerm: "updated-at-sort",
            sortKey: "updated_at",
            sourceKinds: ["cli", "vscode"],
            useStateDbOnly: true,
          }),
        }),
      ]),
    );

    await client.close();
  });

  it("uses state-db thread metadata instead of JSONL mtime repair for navigation timestamps", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    const threads = await client.listThreads({ filter: "jsonl-mtime-repair" });

    expect(threads).toEqual([
      expect.objectContaining({
        id: "thread-jsonl-mtime",
        title: "Automation - Review Approach",
        updatedAt: 1_779_507_033_000,
      }),
    ]);

    const transport = MockTransport.instances.at(-1);
    const threadListRequests = transport!.sentMessages
      .map((message) => JSON.parse(message) as { method?: string; params?: Record<string, unknown> })
      .filter((payload) => payload.method === "thread/list");
    expect(threadListRequests).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          params: expect.objectContaining({
            searchTerm: "jsonl-mtime-repair",
            sortKey: "updated_at",
            sourceKinds: ["cli", "vscode"],
            useStateDbOnly: true,
          }),
        }),
      ]),
    );

    await client.close();
  });

  it("matches Codex Desktop catalog-portal parity for stale roots and deleted worktrees", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");

    const client = new CodexAppServerClient({
      command: "codex",
      threadDirectoryEnricher: async (projectKey) => {
        if (projectKey === "/Users/example/Projects/catalog-portal") {
          return {
            linkedDirectories: [
              {
                id: "/Users/example/Projects/catalog-portal",
                label: "catalog-portal",
                path: "/Users/example/Projects/catalog-portal",
                kind: "local",
              },
            ],
            observedGitBranch: "main",
          };
        }

        return {
          linkedDirectories: [],
        };
      },
    });

    const threads = await client.listThreads({ filter: "catalog-portal-parity" });

    expect(threads.map((thread) => thread.id)).toEqual([
      "thread-projmgr",
      "019d88a2-0e0b-77f0-bfce-130ae8e37d8f",
      "thread-deck",
    ]);
    expect(threads.find((thread) => thread.id === "019cb1de-230c-71f1-a833-8880f2ea1a4a")).toBeUndefined();
    expect(threads.find((thread) => thread.id === "019c9cc2-6ea3-7d40-817d-9590d9118bbd")).toBeUndefined();
    expect(
      threads.find((thread) => thread.id === "019d88a2-0e0b-77f0-bfce-130ae8e37d8f")
    ).toMatchObject({
      projectKey: "/Users/example/.codex/worktrees/tree-epsilon/catalog-portal",
      linkedDirectories: [
        {
          id: "/Users/example/Projects/catalog-portal",
          label: "catalog-portal",
          path: "/Users/example/Projects/catalog-portal",
          worktreePath: "/Users/example/.codex/worktrees/tree-epsilon/catalog-portal",
          kind: "worktree",
        },
      ],
    });

    const transport = MockTransport.instances.at(-1);
    const threadListRequests = transport!.sentMessages
      .map((message) => JSON.parse(message) as { method?: string; params?: Record<string, unknown> })
      .filter((payload) => payload.method === "thread/list");
    expect(threadListRequests).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          params: expect.objectContaining({
            searchTerm: "catalog-portal-parity",
            limit: 50,
            sortKey: "updated_at",
            sourceKinds: ["cli", "vscode"],
          }),
        }),
      ]),
    );

    await client.close();
  });

  it("hydrates archived thread metadata after the initial active-thread load", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async (projectKey) =>
        projectKey
          ? [
              {
                id: "/Users/fixture-user/pwrdrvr/PwrAgent",
                label: "PwrAgent",
                path: "/Users/fixture-user/pwrdrvr/PwrAgent",
                kind: "local"
              }
            ]
          : []
    });

    const initialThreads = await client.listThreads();

    expect(initialThreads.find((thread) => thread.id === "thread-renamed")).toMatchObject({
      id: "thread-renamed",
      source: "codex",
    });
    expect(
      initialThreads.find((thread) => thread.id === "thread-renamed")?.titleSource
    ).not.toBe("explicit");
    expect(initialThreads.find((thread) => thread.id === "thread-archive")).toBeUndefined();

    const threadListRequests = MockTransport.instances[0]?.sentMessages
      .map((message) => JSON.parse(message) as { method?: string; params?: { archived?: boolean } })
      .filter((message) => message.method === "thread/list");
    expect(threadListRequests?.some((message) => message.params?.archived === false)).toBe(true);
    expect(threadListRequests?.some((message) => message.params?.archived === true)).toBe(false);

    await new Promise((resolve) => setTimeout(resolve, 0));

    const hydratedThreads = await client.listThreads();

    expect(hydratedThreads.find((thread) => thread.id === "thread-renamed")).toMatchObject({
      id: "thread-renamed",
      title: "Spud up the thread",
      titleSource: "explicit",
      source: "codex",
    });
    expect(hydratedThreads.find((thread) => thread.id === "thread-archive")).toBeUndefined();

    await client.close();
  });

  it("keeps protocol branch metadata separate from the locally observed branch", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");

    const client = new CodexAppServerClient({
      command: "codex",
      threadDirectoryEnricher: async (projectKey) => ({
        linkedDirectories: projectKey
          ? [
              {
                id: "/Users/fixture-user/pwrdrvr/PwrAgent",
                label: "PwrAgent",
                path: "/Users/fixture-user/pwrdrvr/PwrAgent",
                worktreePath: projectKey,
                kind: "worktree",
              },
            ]
          : [],
        observedGitBranch: "main",
      }),
    });

    const threads = await client.listThreads();
    const thread = threads.find((entry) => entry.id === "thread-2");

    expect(thread).toMatchObject({
      id: "thread-2",
      gitBranch: undefined,
      observedGitBranch: "main",
    });

    await client.close();
  });

  it("keeps the protocol branch when the observed branch drifts after branch creation", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");

    const client = new CodexAppServerClient({
      command: "codex",
      threadDirectoryEnricher: async (projectKey) => ({
        linkedDirectories: projectKey
          ? [
              {
                id: "/Users/example/Projects/catalog-portal",
                label: "catalog-portal",
                path: "/Users/example/Projects/catalog-portal",
                worktreePath: projectKey,
                kind: "worktree",
              },
            ]
          : [],
        observedGitBranch: "fix/desktop-codex-live-tool-labels",
      }),
    });

    const threads = await client.listThreads({ filter: "catalog-portal-parity" });
    const thread = threads.find((entry) => entry.id === "thread-projmgr");

    expect(thread).toMatchObject({
      id: "thread-projmgr",
      gitBranch: "main",
      observedGitBranch: "fix/desktop-codex-live-tool-labels",
    });

    await client.close();
  });

  it("keeps the protocol branch when a workspace is detached at HEAD", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");

    const client = new CodexAppServerClient({
      command: "codex",
      threadDirectoryEnricher: async (projectKey) => ({
        linkedDirectories: projectKey
          ? [
              {
                id: "/Users/fixture-user/pwrdrvr/PwrAgent",
                label: "PwrAgent",
                path: "/Users/fixture-user/pwrdrvr/PwrAgent",
                worktreePath: projectKey,
                kind: "worktree",
              },
            ]
          : [],
        observedGitBranch: "HEAD",
      }),
    });

    const threads = await client.listThreads({ filter: "catalog-portal-parity" });
    const thread = threads.find(
      (entry) => entry.id === "019d88a2-0e0b-77f0-bfce-130ae8e37d8f"
    );

    expect(thread).toMatchObject({
      id: "019d88a2-0e0b-77f0-bfce-130ae8e37d8f",
      gitBranch: "codex/plan-slidev-theme-extraction",
      observedGitBranch: "HEAD",
    });

    await client.close();
  });

  it.each(["final", "tool", "legacy"] as const)(
    "preserves replay partial answers before %s output without assigning a terminal timestamp",
    async (following) => {
      const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
      const nextItem = following === "tool"
        ? { id: "tool", type: "commandExecution", command: "pwd", status: "inProgress" }
        : { id: "next", type: "agentMessage", text: "Next result.",
            ...(following === "final" ? { phase: "final_answer" } : {}) };
      MockTransport.readThreadResultByThreadId.set("phase-replay", { thread: { turns: [{
        id: "phase-turn",
        status: following === "tool" ? "inProgress" : "completed",
        startedAt: 1_763_500_100,
        ...(following === "tool" ? {} : { completedAt: 1_763_500_200 }),
        items: [
          { id: "partial", type: "agentMessage", phase: "partial_answer", text: "Initial result." },
          nextItem,
          { id: "unknown", type: "agentMessage", phase: "future_phase", text: "Unknown phase." },
        ],
      }] } });
      const client = new CodexAppServerClient({ directoryResolver: async () => [] });
      try {
        const replay = await client.readThread({ threadId: "phase-replay" });
        expect(replay.entries[0]).toMatchObject({
          id: "partial", type: "message", phase: "partial", text: "Initial result.",
        });
        expect(replay.entries[0].createdAt).toBeUndefined();
        expect(replay.entries[0].turn?.status).toBe(following === "tool" ? "in_progress" : "completed");
        const next = replay.entries.find((entry) => entry.id === "next");
        if (following === "final") {
          expect(next).toMatchObject({ phase: "final", createdAt: 1_763_500_200_000 });
        } else if (following === "legacy") {
          expect(next).not.toHaveProperty("phase");
        } else {
          expect(replay.entries.some((entry) => entry.type === "activity")).toBe(true);
        }
        expect(replay.entries.find((entry) => entry.id === "unknown")).not.toHaveProperty("phase");
      } finally {
        await client.close();
      }
    },
  );

  it("strips non-login -c shell wrappers on replayed commandExecution items", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.readThreadResultByThreadId.set("shell-c-replay", {
      thread: {
        turns: [
          {
            id: "turn-shell-c",
            status: "completed",
            startedAt: 1_763_500_100,
            completedAt: 1_763_500_200,
            items: [
              {
                id: "item-shell-c",
                type: "commandExecution",
                status: "completed",
                command: "/bin/zsh -c \"rg 'FAIL' .local/run.log\"",
                commandActions: [{ type: "unknown", command: "rg 'FAIL' .local/run.log" }],
              },
            ],
          },
        ],
      },
    });
    const client = new CodexAppServerClient({ directoryResolver: async () => [] });
    try {
      const replay = await client.readThread({ threadId: "shell-c-replay" });
      const activity = replay.entries.find((entry) => entry.type === "activity");
      expect(activity?.type === "activity" ? activity.details[0] : undefined).toMatchObject({
        id: "item-shell-c-1",
        label: "rg 'FAIL' .local/run.log",
        command: {
          displayCommand: "rg 'FAIL' .local/run.log",
          rawCommand: "/bin/zsh -c \"rg 'FAIL' .local/run.log\"",
        },
      });
    } finally {
      await client.close();
    }
  });

  it("extracts transcript messages and pagination metadata from thread/read", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => []
    });

    const replay = await client.readThread({
      threadId: "thread-2"
    });
    const turn = {
      id: "turn-1",
      startedAt: 1_763_500_100_000
    };

    expect(replay).toEqual({
      entries: [
        {
          type: "message",
          id: "item-1",
          role: "user",
          text: "Show me the current desktop thread shell",
          createdAt: 1_763_500_100_000,
          parts: [
            {
              type: "text",
              text: "Show me the current desktop thread shell"
            }
          ],
          turn
        },
        {
          type: "message",
          id: "item-2",
          role: "assistant",
          text: "I’m tracing the transcript scroll container.",
          createdAt: undefined,
          phase: "commentary",
          turn
        },
        {
          type: "activity",
          id: "activity-item-3",
          summary: "Explored 1 file · Ran 1 command · Edited 1 file, +2, -1",
          createdAt: undefined,
          status: "completed",
          turn,
          details: [
            {
              id: "item-3-1",
              kind: "read",
              label: "Read TranscriptList.tsx",
              path: "/repo/apps/desktop/src/renderer/src/features/thread-detail/TranscriptList.tsx",
              status: "completed"
            },
            {
              id: "item-4-1",
              kind: "command",
              label: "pwd && rg --files",
              command: {
                displayCommand: "pwd && rg --files",
                rawCommand: "/bin/zsh -lc 'pwd && rg --files'"
              },
              status: "completed"
            },
            {
              id: "item-5-1",
              kind: "write",
              label: "Update TranscriptList.tsx",
              path: "/repo/apps/desktop/src/renderer/src/features/thread-detail/TranscriptList.tsx",
              status: "completed",
              fileDiff: {
                kind: "update",
                diff: [
                  "--- a/apps/desktop/src/renderer/src/features/thread-detail/TranscriptList.tsx",
                  "+++ b/apps/desktop/src/renderer/src/features/thread-detail/TranscriptList.tsx",
                  "@@ -1,3 +1,4 @@",
                  " import { useCallback } from \"react\";",
                  "-import { TranscriptMessage } from \"./TranscriptMessage\";",
                  "+import { TranscriptActivity } from \"./TranscriptActivity\";",
                  "+import { TranscriptMessage } from \"./TranscriptMessage\";"
                ].join("\n"),
                additions: 2,
                removals: 1
              }
            }
          ]
        },
        {
          type: "message",
          id: "item-6",
          role: "assistant",
          text: "The desktop shell is live and listing Codex threads.",
          createdAt: undefined,
          phase: "final",
          turn
        }
      ],
      messages: [
        {
          id: "item-1",
          role: "user",
          text: "Show me the current desktop thread shell",
          createdAt: 1_763_500_100_000,
          parts: [
            {
              type: "text",
              text: "Show me the current desktop thread shell"
            }
          ]
        },
        {
          id: "item-2",
          role: "assistant",
          text: "I’m tracing the transcript scroll container.",
          createdAt: undefined
        },
        {
          id: "item-6",
          role: "assistant",
          text: "The desktop shell is live and listing Codex threads.",
          createdAt: undefined
        }
      ],
      lastUserMessage: "Show me the current desktop thread shell",
      lastAssistantMessage: "The desktop shell is live and listing Codex threads.",
      pagination: {
        supportsPagination: false,
        hasPreviousPage: false,
        previousCursor: undefined
      }
    });

    await client.close();
  });

  it("preserves Codex async question choices in thread replay", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.readThreadResultByThreadId.set("thread-async-question", {
      thread: {
        turns: [{
          id: "turn-async-question",
          items: [{
            type: "agentMessage",
            id: "call-question",
            text: "Which install policy should I use?",
            phase: "final_answer",
            delivery: "async",
            questions: [{
              title: "Which install policy should I use?",
              options: ["Allow one command", "Keep policy"],
            }],
          }],
        }],
      },
    });
    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    const replay = await client.readThread({ threadId: "thread-async-question" });
    const expectedQuestion = [{
      title: "Which install policy should I use?",
      options: ["Allow one command", "Keep policy"],
    }];
    expect(replay.entries).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "call-question",
        delivery: "async",
        questions: expectedQuestion,
      }),
    ]));
    expect(replay.messages).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "call-question",
        delivery: "async",
        questions: expectedQuestion,
      }),
    ]));
    await client.close();
  });

  it("inherits envelope timestamps for nested thread/read messages", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.readThreadResultByThreadId.set("thread-envelope-messages", {
      events: [
        {
          type: "response_item",
          timestamp: "2026-05-15T14:10:43.491Z",
          payload: {
            id: "final-response-item",
            role: "assistant",
            content: [
              {
                type: "output_text",
                text: "Final answer from the raw session envelope.",
              },
            ],
          },
        },
      ],
    });

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    const replay = await client.readThread({
      threadId: "thread-envelope-messages",
    });

    expect(replay.messages).toEqual([
      {
        id: "final-response-item",
        role: "assistant",
        text: "Final answer from the raw session envelope.",
        createdAt: Date.parse("2026-05-15T14:10:43.491Z"),
        parts: [
          {
            type: "text",
            text: "Final answer from the raw session envelope.",
          },
        ],
      },
    ]);
    expect(replay.entries).toEqual([
      {
        type: "message",
        id: "final-response-item",
        role: "assistant",
        text: "Final answer from the raw session envelope.",
        createdAt: Date.parse("2026-05-15T14:10:43.491Z"),
        parts: [
          {
            type: "text",
            text: "Final answer from the raw session envelope.",
          },
        ],
      },
    ]);
    expect(replay.lastAssistantMessage).toBe(
      "Final answer from the raw session envelope."
    );

    await client.close();
  });

  it.each(["inProgress", "completed"])("does not stamp a long %s turn's commentary and work with its start time", async (status) => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.readThreadResultByThreadId.set("thread-long-turn", {
      thread: {
        turns: [{
          id: "long-turn",
          status,
          startedAt: 1_763_500_100,
          ...(status === "completed" ? { completedAt: 1_763_510_900 } : {}),
          items: [
            { type: "userMessage", id: "prompt", content: [{ type: "text", text: "Keep working." }] },
            { type: "agentMessage", id: "early", phase: "commentary", text: "Starting." },
            { type: "commandExecution", id: "work", command: "pnpm test", status: "completed" },
            { type: "agentMessage", id: "late", phase: "commentary", text: "Three hours later." },
            { type: "plan", plan: [{ step: "Verify", status: "inProgress" }] },
          ],
        }],
      },
    });
    const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
    try {
      const replay = await client.readThread({ threadId: "thread-long-turn" });
      expect(replay.entries.map((entry) => entry.id)).toEqual(["prompt", "early", "activity-work", "late", "plan-1763500100000"]);
      expect(replay.entries[0]?.createdAt).toBe(1_763_500_100_000);
      for (const entry of replay.entries.slice(1)) {
        expect(entry.createdAt).toBeUndefined();
        expect(entry.turn?.startedAt).toBe(1_763_500_100_000);
      }
      expect(replay.messages.slice(1).map((message) => message.createdAt)).toEqual([undefined, undefined]);
    } finally {
      await client.close();
    }
  });

  it("keeps individual replay item times for commentary, work, and plans", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.readThreadResultByThreadId.set("thread-item-times", {
      thread: {
        turns: [{
          id: "timed-turn",
          startedAt: 1_763_500_100,
          items: [
            { type: "agentMessage", id: "early", phase: "commentary", text: "Starting.", createdAt: 1_763_500_200 },
            { type: "commandExecution", id: "work", command: "pnpm test", status: "completed", created_at: 1_763_500_300 },
            { type: "agentMessage", id: "late", phase: "commentary", text: "Later.", timestamp: 1_763_510_800_000 },
            { type: "plan", id: "plan", plan: [{ step: "Verify", status: "inProgress" }], createdAt: 1_763_510_900 },
          ],
        }],
      },
    });
    const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
    try {
      const replay = await client.readThread({ threadId: "thread-item-times" });
      expect(replay.entries.map((entry) => entry.createdAt)).toEqual([
        1_763_500_200_000, 1_763_500_300_000, 1_763_510_800_000, 1_763_510_900_000,
      ]);
    } finally {
      await client.close();
    }
  });

  it("uses turn completion time for final assistant entries without item timestamps", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.readThreadResultByThreadId.set("thread-final-completed-at", {
      thread: {
        turns: [
          {
            id: "turn-final",
            status: "completed",
            startedAt: 1_763_500_100,
            completedAt: 1_763_500_520,
            items: [
              {
                type: "agentMessage",
                id: "final-response",
                phase: "final",
                text: "Done at completion.",
              },
            ],
          },
        ],
      },
    });

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    const replay = await client.readThread({
      threadId: "thread-final-completed-at",
    });

    expect(replay.entries).toEqual([
      {
        type: "message",
        id: "final-response",
        role: "assistant",
        text: "Done at completion.",
        createdAt: 1_763_500_520_000,
        phase: "final",
        turn: {
          id: "turn-final",
          status: "completed",
          startedAt: 1_763_500_100_000,
          completedAt: 1_763_500_520_000,
        },
      },
    ]);

    await client.close();
  });

  it("does not let an older same-text assistant message hide a newer turn reply", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.readThreadResultByThreadId.set("thread-repeated-assistant-text", {
      events: [
        {
          type: "response_item",
          timestamp: "2026-06-09T15:01:00.000Z",
          payload: {
            id: "old-response-item",
            role: "assistant",
            content: [
              {
                type: "output_text",
                text: "Same final answer.",
              },
            ],
          },
        },
      ],
      thread: {
        turns: [
          {
            id: "newer-turn",
            status: "completed",
            startedAt: 1_781_112_452,
            items: [
              {
                type: "agentMessage",
                id: "new-final-answer",
                phase: "final_answer",
                text: "Same final answer.",
              },
            ],
          },
        ],
      },
    });

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    const replay = await client.readThread({
      threadId: "thread-repeated-assistant-text",
    });

    expect(replay.entries).toEqual([
      expect.objectContaining({
        id: "new-final-answer",
        role: "assistant",
        text: "Same final answer.",
        createdAt: undefined,
      }),
    ]);
    expect(replay.messages.at(-1)).toEqual(
      expect.objectContaining({
        id: "new-final-answer",
        role: "assistant",
        text: "Same final answer.",
        createdAt: undefined,
      }),
    );
    expect(replay.lastAssistantMessage).toBe("Same final answer.");

    await client.close();
  });

  it("counts added, removed, and updated FileChange variants from thread/read", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.readThreadResultByThreadId.set("thread-file-change-counts", {
      thread: {
        id: "thread-file-change-counts",
        turns: [
          {
            id: "turn-file-change-counts",
            status: "completed",
            startedAt: 1_763_500_100,
            items: [
              {
                type: "fileChange",
                id: "item-file-change",
                status: "completed",
                changes: [
                  {
                    path: "/repo/new-file.ts",
                    kind: {
                      type: "add",
                      content: "first\nsecond\nthird\n"
                    }
                  },
                  {
                    path: "/repo/removed-file.ts",
                    kind: {
                      type: "delete",
                      content: "old first\nold second"
                    }
                  },
                  {
                    path: "/repo/updated-file.ts",
                    kind: {
                      type: "update",
                      unified_diff: [
                        "--- a/updated-file.ts",
                        "+++ b/updated-file.ts",
                        "@@ -1,4 +1,6 @@",
                        " unchanged",
                        "-removed one",
                        "-removed two",
                        "+added one",
                        "+added two",
                        "+added three",
                        "+added four"
                      ].join("\n"),
                      move_path: null
                    }
                  },
                  {
                    path: "/repo/patch-added-file.ts",
                    kind: {
                      type: "add"
                    },
                    diff: [
                      "--- /dev/null",
                      "+++ b/patch-added-file.ts",
                      "@@ -0,0 +1,2 @@",
                      "+patch added one",
                      "+patch added two"
                    ].join("\n")
                  },
                  {
                    path: "/repo/patch-deleted-file.ts",
                    kind: {
                      type: "delete"
                    },
                    diff: [
                      "--- a/patch-deleted-file.ts",
                      "+++ /dev/null",
                      "@@ -1,1 +0,0 @@",
                      "-patch deleted one"
                    ].join("\n")
                  },
                  {
                    path: "/repo/empty-file.ts",
                    kind: {
                      type: "add",
                      content: ""
                    }
                  }
                ]
              }
            ]
          }
        ]
      }
    });

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => []
    });

    const replay = await client.readThread({
      threadId: "thread-file-change-counts"
    });

    expect(replay.entries).toEqual([
      {
        type: "activity",
        id: "activity-item-file-change",
        summary: "Edited 6 files, +9, -5",
        createdAt: undefined,
        status: "completed",
        turn: {
          id: "turn-file-change-counts",
          startedAt: 1_763_500_100_000,
          status: "completed"
        },
        details: [
          expect.objectContaining({
            label: "Add new-file.ts",
            fileDiff: {
              kind: "add",
              diff: [
                "--- /dev/null",
                "+++ b/repo/new-file.ts",
                "@@ -0,0 +1,3 @@",
                "+first",
                "+second",
                "+third"
              ].join("\n"),
              additions: 3,
              removals: 0
            }
          }),
          expect.objectContaining({
            label: "Delete removed-file.ts",
            fileDiff: {
              kind: "delete",
              diff: [
                "--- a/repo/removed-file.ts",
                "+++ /dev/null",
                "@@ -1,2 +0,0 @@",
                "-old first",
                "-old second"
              ].join("\n"),
              additions: 0,
              removals: 2
            }
          }),
          expect.objectContaining({
            label: "Update updated-file.ts",
            fileDiff: {
              kind: "update",
              diff: [
                "--- a/updated-file.ts",
                "+++ b/updated-file.ts",
                "@@ -1,4 +1,6 @@",
                " unchanged",
                "-removed one",
                "-removed two",
                "+added one",
                "+added two",
                "+added three",
                "+added four"
              ].join("\n"),
              additions: 4,
              removals: 2
            }
          }),
          expect.objectContaining({
            label: "Add patch-added-file.ts",
            fileDiff: {
              kind: "add",
              diff: [
                "--- /dev/null",
                "+++ b/patch-added-file.ts",
                "@@ -0,0 +1,2 @@",
                "+patch added one",
                "+patch added two"
              ].join("\n"),
              additions: 2,
              removals: 0
            }
          }),
          expect.objectContaining({
            label: "Delete patch-deleted-file.ts",
            fileDiff: {
              kind: "delete",
              diff: [
                "--- a/patch-deleted-file.ts",
                "+++ /dev/null",
                "@@ -1,1 +0,0 @@",
                "-patch deleted one"
              ].join("\n"),
              additions: 0,
              removals: 1
            }
          }),
          expect.objectContaining({
            label: "Add empty-file.ts",
            fileDiff: {
              kind: "add",
              diff: [
                "--- /dev/null",
                "+++ b/repo/empty-file.ts",
                "@@ -0,0 +1,0 @@"
              ].join("\n"),
              additions: 0,
              removals: 0
            }
          })
        ]
      }
    ]);

    await client.close();
  });

  it("preserves add and delete patches that start with unified diff metadata", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.readThreadResultByThreadId.set("thread-metadata-patches", {
      thread: {
        id: "thread-metadata-patches",
        turns: [
          {
            id: "turn-metadata-patches",
            status: "completed",
            startedAt: 1_763_500_150,
            items: [
              {
                type: "fileChange",
                id: "item-metadata-patches",
                status: "completed",
                changes: [
                  {
                    path: "/repo/metadata-added-file.ts",
                    kind: {
                      type: "add"
                    },
                    diff: [
                      "Index: metadata-added-file.ts",
                      "===================================================================",
                      "new file mode 100644",
                      "--- /dev/null",
                      "+++ b/metadata-added-file.ts",
                      "@@ -0,0 +1,2 @@",
                      "+metadata added one",
                      "+metadata added two"
                    ].join("\n")
                  },
                  {
                    path: "/repo/metadata-deleted-file.ts",
                    kind: {
                      type: "delete"
                    },
                    diff: [
                      "Index: metadata-deleted-file.ts",
                      "===================================================================",
                      "deleted file mode 100644",
                      "--- a/metadata-deleted-file.ts",
                      "+++ /dev/null",
                      "@@ -1,2 +0,0 @@",
                      "-metadata deleted one",
                      "-metadata deleted two"
                    ].join("\n")
                  }
                ]
              }
            ]
          }
        ]
      }
    });

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => []
    });

    const replay = await client.readThread({
      threadId: "thread-metadata-patches"
    });

    expect(replay.entries).toEqual([
      {
        type: "activity",
        id: "activity-item-metadata-patches",
        summary: "Edited 2 files, +2, -2",
        createdAt: undefined,
        status: "completed",
        turn: {
          id: "turn-metadata-patches",
          startedAt: 1_763_500_150_000,
          status: "completed"
        },
        details: [
          expect.objectContaining({
            label: "Add metadata-added-file.ts",
            fileDiff: {
              kind: "add",
              diff: [
                "Index: metadata-added-file.ts",
                "===================================================================",
                "new file mode 100644",
                "--- /dev/null",
                "+++ b/metadata-added-file.ts",
                "@@ -0,0 +1,2 @@",
                "+metadata added one",
                "+metadata added two"
              ].join("\n"),
              additions: 2,
              removals: 0
            }
          }),
          expect.objectContaining({
            label: "Delete metadata-deleted-file.ts",
            fileDiff: {
              kind: "delete",
              diff: [
                "Index: metadata-deleted-file.ts",
                "===================================================================",
                "deleted file mode 100644",
                "--- a/metadata-deleted-file.ts",
                "+++ /dev/null",
                "@@ -1,2 +0,0 @@",
                "-metadata deleted one",
                "-metadata deleted two"
              ].join("\n"),
              additions: 0,
              removals: 2
            }
          })
        ]
      }
    ]);

    await client.close();
  });

  it("omits giant raw file-change payloads from inline transcript diffs", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const rawJsonl = [
      '{"backend":"codex","captureId":"large","method":"initialize"}',
      '{"backend":"codex","captureId":"large","method":"thread/read"}',
      `{"backend":"codex","captureId":"large","raw":"${"x".repeat(530_000)}"}`
    ].join("\n");

    MockTransport.readThreadResultByThreadId.set("thread-large-raw-delete", {
      thread: {
        id: "thread-large-raw-delete",
        turns: [
          {
            id: "turn-large-raw-delete",
            status: "completed",
            startedAt: 1_763_500_200,
            items: [
              {
                type: "fileChange",
                id: "item-large-raw-delete",
                status: "completed",
                changes: [
                  {
                    path: "/repo/apps/desktop/e2e/fixtures/codex-todo-list/raw.capture.jsonl",
                    kind: {
                      type: "delete"
                    },
                    diff: rawJsonl
                  }
                ]
              }
            ]
          }
        ]
      }
    });

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => []
    });

    const replay = await client.readThread({
      threadId: "thread-large-raw-delete"
    });

    const fileDiff = replay.entries[0]?.type === "activity"
      ? replay.entries[0].details[0]?.fileDiff
      : undefined;

    expect(replay.entries[0]).toEqual(
      expect.objectContaining({
        type: "activity",
        summary: "Edited 1 file, +0, -3"
      })
    );
    expect(fileDiff).toEqual(
      expect.objectContaining({
        kind: "delete",
        diff: "",
        additions: 0,
        removals: 3,
        omittedReason: expect.stringContaining("Large file diff omitted"),
        originalLength: rawJsonl.length
      })
    );
    expect(fileDiff?.omittedReason).toContain("518 KB");

    await client.close();
  });

  it("extracts thread status from thread/read", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.readThreadResultByThreadId.set("thread-idle-status", {
      thread: {
        id: "thread-idle-status",
        status: {
          type: "idle",
        },
        turns: [],
      },
    });

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    await expect(
      client.readThread({ threadId: "thread-idle-status" })
    ).resolves.toMatchObject({
      threadStatus: "idle",
    });

    await client.close();
  });

  it("preserves protocol thread/read activity groups at their captured item positions", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.readThreadResultByThreadId.set("thread-captured-order", {
      thread: {
        turns: [
          {
            id: "turn-captured",
            status: "completed",
            startedAt: 1_763_500_100,
            durationMs: 12_000,
            items: [
              {
                type: "userMessage",
                id: "user-1",
                content: [{ type: "text", text: "Replay the captured order." }]
              },
              {
                type: "agentMessage",
                id: "commentary-1",
                phase: "commentary",
                text: "I am checking the first file."
              },
              {
                type: "commandExecution",
                id: "cmd-1",
                status: "completed",
                command: "/bin/zsh -lc 'sed -n 1,40p src/a.ts'",
                commandActions: [
                  {
                    type: "read",
                    path: "/repo/src/a.ts"
                  }
                ],
                durationMs: 1_200
              },
              {
                type: "agentMessage",
                id: "commentary-2",
                phase: "commentary",
                text: "Now I am checking the second file."
              },
              {
                type: "commandExecution",
                id: "cmd-2",
                status: "completed",
                command: "/bin/zsh -lc 'sed -n 1,40p src/b.ts'",
                commandActions: [
                  {
                    type: "read",
                    path: "/repo/src/b.ts"
                  }
                ],
                durationMs: 2_500
              },
              {
                type: "agentMessage",
                id: "final-1",
                phase: "final",
                text: "Done."
              }
            ]
          }
        ]
      }
    });

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => []
    });

    const replay = await client.readThread({
      threadId: "thread-captured-order"
    });

    expect(replay.entries.map((entry) => `${entry.type}:${entry.id}`)).toEqual([
      "message:user-1",
      "message:commentary-1",
      "activity:activity-cmd-1",
      "message:commentary-2",
      "activity:activity-cmd-2",
      "message:final-1",
    ]);
    expect(replay.entries).toMatchObject([
      { type: "message", role: "user", text: "Replay the captured order." },
      { type: "message", role: "assistant", phase: "commentary" },
      {
        type: "activity",
        summary: "Explored 1 file",
        details: [{ label: "Read a.ts (1.2s)" }],
      },
      { type: "message", role: "assistant", phase: "commentary" },
      {
        type: "activity",
        summary: "Explored 1 file",
        details: [{ label: "Read b.ts (2.5s)" }],
      },
      { type: "message", role: "assistant", text: "Done." },
    ]);

    await client.close();
  });

  it("labels historical Codex searches by query instead of root path", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.readThreadResultByThreadId.set("thread-search-label", {
      thread: {
        turns: [
          {
            id: "turn-search",
            status: "completed",
            items: [
              {
                type: "commandExecution",
                id: "cmd-search",
                status: "completed",
                command: "rg -n -i 'grok' .",
                commandActions: [
                  {
                    type: "search",
                    command: "rg -n -i 'grok' .",
                    query: "grok",
                    path: ".",
                  },
                ],
              },
            ],
          },
        ],
      },
    });

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    const replay = await client.readThread({
      threadId: "thread-search-label",
    });

    expect(replay.entries).toMatchObject([
      {
        type: "activity",
        // A search over a directory is a search, not a file.
        summary: "Explored 1 search",
        details: [{ label: 'Searched "grok"' }],
      },
    ]);

    await client.close();
  });

  // Rule: an activity group ends only at a message that renders. Models that
  // answer each tool call with an empty assistant message used to split their
  // exploration into one single-row activity per call.
  it("splits tool activities only at assistant messages that render", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    type Step = "tool" | "emptyMessage" | "message";
    const step = fc.constantFrom<Step>("tool", "tool", "emptyMessage", "message");
    let run = 0;

    await fc.assert(
      fc.asyncProperty(fc.array(step, { maxLength: 12 }), async (steps) => {
        run += 1;
        const threadId = `thread-invisible-boundaries-${run}`;
        const items = steps.map((kind, index) =>
          kind === "tool"
            ? {
                type: "commandExecution",
                id: `cmd-${index}`,
                status: "completed",
                command: `cat f${index}.ts`,
                commandActions: [{ type: "read", path: `/repo/f${index}.ts` }],
              }
            : {
                type: "agentMessage",
                id: `msg-${index}`,
                phase: "commentary",
                text: kind === "message" ? `Note ${index}` : "",
              });
        MockTransport.readThreadResultByThreadId.set(threadId, {
          thread: { turns: [{ id: "turn-1", status: "completed", items }] },
        });

        // The model: tool calls between two rendered messages are one group.
        const expectedGroups: string[][] = [];
        let current: string[] = [];
        steps.forEach((kind, index) => {
          if (kind === "tool") {
            current.push(`cmd-${index}-1`);
          } else if (kind === "message") {
            if (current.length > 0) expectedGroups.push(current);
            current = [];
          }
        });
        if (current.length > 0) expectedGroups.push(current);

        const client = new CodexAppServerClient({
          command: "codex",
          directoryResolver: async () => [],
        });
        try {
          const replay = await client.readThread({ threadId });
          const groups = replay.entries.flatMap((entry) =>
            entry.type === "activity"
              ? [entry.details.map((detail) => detail.id)]
              : []);
          expect(groups).toEqual(expectedGroups);
          expect(replay.entries.filter((entry) => entry.type === "message"))
            .toHaveLength(steps.filter((kind) => kind === "message").length);
        } finally {
          MockTransport.readThreadResultByThreadId.delete(threadId);
          await client.close();
        }
      }),
      { numRuns: 5, examples: [
        [["tool", "emptyMessage", "tool", "message", "tool"]],
        [[]],
        [["message", "emptyMessage", "message"]],
      ] },
    );
  });

  it("counts distinct files read, searches and listings in an exploration summary", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.readThreadResultByThreadId.set("thread-exploration-nouns", {
      thread: {
        turns: [
          {
            id: "turn-explore",
            status: "completed",
            items: [
              {
                type: "commandExecution",
                id: "cmd-explore",
                status: "completed",
                command: "/bin/zsh -lc 'explore'",
                commandActions: [
                  { type: "read", path: "/repo/src/a.ts" },
                  { type: "search", query: "spawnTerminalPty", path: "shell" },
                  { type: "read", path: "/repo/src/a.ts" },
                  { type: "read", path: "/repo/src/b.ts" },
                  { type: "listFiles", path: "/repo/src" },
                ],
              },
            ],
          },
        ],
      },
    });

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    const replay = await client.readThread({
      threadId: "thread-exploration-nouns",
    });

    expect(replay.entries).toMatchObject([
      {
        type: "activity",
        summary: "Explored 2 files, 1 search, 1 list",
      },
    ]);

    await client.close();
  });

  it("preserves refusal codes on a cold systemError status read without fetching items", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const threadId = "cold-failure";
    MockTransport.readThreadResultByThreadId.set(threadId, { thread: { id: threadId, status: { type: "systemError" } } });
    MockTransport.threadTurnsListResultByRequest.set(`${threadId}::notLoaded`, {
      data: [{ id: "turn", status: "failed", error: { message: "Request refused", codexErrorInfo: "cyberPolicy" } }],
    });
    const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
    try {
      const replay = await client.readThread({ threadId, includeTurns: false, limit: 0 });
      expect(replay).toMatchObject({ threadStatus: "systemError", entries: [], messages: [], lastError: {
        turnId: "turn", errorCode: "cyberPolicy", category: "refusal", message: "Request refused",
      } });
    } finally {
      await client.close();
    }
  });

  it("hydrates paginated Codex transcripts through turn and item list requests", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");

    MockTransport.readThreadResultByThreadId.set("thread-paginated", {
      thread: {
        id: "thread-paginated",
        status: { type: "idle" },
        turns: [],
      },
    });
    MockTransport.threadTurnsListResultByRequest.set("thread-paginated:", {
      data: [
        {
          id: "turn-2",
          status: "completed",
          items: [
            {
              type: "userMessage",
              id: "user-2",
              clientId: null,
              content: [{ type: "text", text: "Second question" }],
            },
            {
              type: "agentMessage",
              id: "assistant-2",
              text: "Second answer",
              phase: "final",
              memoryCitation: null,
            },
          ],
          itemsView: "full",
          startedAt: 200,
          completedAt: 201,
        },
      ],
      nextCursor: "older-turns",
      backwardsCursor: null,
    });
    MockTransport.threadTurnsListResultByRequest.set(
      "thread-paginated:older-turns",
      {
        data: [
          {
            id: "turn-1",
            status: "completed",
            items: [],
            itemsView: "notLoaded",
            startedAt: 100,
            completedAt: 101,
          },
        ],
        nextCursor: null,
        backwardsCursor: null,
      },
    );
    MockTransport.threadItemsListResultByRequest.set(
      "thread-paginated:turn-1:",
      {
        data: [
          {
            type: "userMessage",
            id: "user-1",
            clientId: null,
            content: [{ type: "text", text: "First question" }],
          },
        ],
        nextCursor: "turn-1-more-items",
        backwardsCursor: null,
      },
    );
    MockTransport.threadItemsListResultByRequest.set(
      "thread-paginated:turn-1:turn-1-more-items",
      {
        data: [
          {
            type: "agentMessage",
            id: "assistant-1",
            text: "First answer",
            phase: "final",
            memoryCitation: null,
          },
        ],
        nextCursor: null,
        backwardsCursor: null,
      },
    );
    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => []
    });

    const replay = await client.readThread({
      threadId: "thread-paginated",
    });

    const transport = MockTransport.instances.at(-1);
    expect(transport).toBeDefined();

    const requests = transport!.sentMessages.map(
      (message) => JSON.parse(message) as {
        method?: string;
        params?: Record<string, unknown>;
      },
    );
    const readRequest = requests.find((message) => message.method === "thread/read");
    const turnRequests = requests.filter(
      (message) => message.method === "thread/turns/list",
    );
    const itemRequests = requests.filter(
      (message) => message.method === "thread/items/list",
    );

    expect(readRequest?.params).toEqual({
      threadId: "thread-paginated",
      includeTurns: false,
    });
    expect(turnRequests.map((request) => request.params)).toEqual([
      {
        threadId: "thread-paginated",
        limit: 100,
        sortDirection: "desc",
        itemsView: "full",
      },
      {
        threadId: "thread-paginated",
        cursor: "older-turns",
        limit: 100,
        sortDirection: "desc",
        itemsView: "full",
      },
    ]);
    expect(itemRequests.map((request) => request.params)).toEqual([
      {
        threadId: "thread-paginated",
        turnId: "turn-1",
        limit: 100,
        sortDirection: "asc",
      },
      {
        threadId: "thread-paginated",
        turnId: "turn-1",
        cursor: "turn-1-more-items",
        limit: 100,
        sortDirection: "asc",
      },
    ]);
    expect(replay.messages.map((message) => message.text)).toEqual([
      "First question",
      "First answer",
      "Second question",
      "Second answer",
    ]);

    await client.close();
  });

  it.runIf(process.env.PWRAGENT_MEASURE_HISTORY === "1").each([false, true])(
    "bounds Codex RPCs when completions overtake every provider response (routed %s)", async routed => {
      const { network } = await import("./helpers/pwf3-desktop-network");
      const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
      const { owner, backend, methods } = await network(routed);
      const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
      vi.mocked(owner.desktop.registry.readHistoryTail).mockImplementation(request => client.readHistoryTail(request));
      const view = { backend: "codex", threadId: "t", readReason: "thread-view", display: {
        resource: "transcript", deferActivityDetails: true, deferReasoningBodies: true,
      } } as const;
      const turn = { id: "active", items: [], itemsView: "notLoaded", status: "inProgress" };
      const message = (i: number) => ({ type: "agentMessage", id: "m" + i, text: String(i).padEnd(16384, "x") });
      const items = Array.from({ length: 1024 }, (_, i) => message(i));
      const pair = ["thread/turns/list", "thread/items/list"];
      const calls: string[] = [];
      let burst = 256;
      try {
        await client.listModels();
        const transport = MockTransport.instances.at(-1)!;
        transport.respond = (method, params) => {
          calls.push(method);
          if (calls.length > 6) throw new Error("Busy read exceeded both attempts and the follow-up read");
          if (!pair.includes(method)) return undefined;
          const turns = method === "thread/turns/list";
          if (turns) expect(params).toEqual({ threadId: "t", limit: 1, sortDirection: "desc", itemsView: "notLoaded" });
          else expect(params).toEqual({ threadId: "t", turnId: turn.id, limit: 16, sortDirection: "desc",
            deferOutput: { commandExecution: true } });
          // Freeze the provider page before notifying the owner. No read sees a quiet interval.
          const result = turns ? { data: [turn], nextCursor: null } : {
            data: items.slice(-16).reverse().map(item => ({ turnId: turn.id, item })), nextCursor: "older",
          };
          for (let i = 0; i < burst; i++) {
            const item = message(items.length);
            items.push(item);
            const notification = { method: "item/completed", params: { threadId: "t", turnId: turn.id, item } };
            for (const notify of owner.listeners) void notify({ backend: "codex", notification } as AgentEvent);
          }
          return { result };
        };
        const page = await backend.readThread(view);
        expect(calls).toEqual([...pair, ...pair]);
        const cut = 1024 + 3 * burst;
        const lastScreen = (end: number) => items.slice(end - 6, end).map(item => item.id);
        expect(page.replay.entries.map(entry => entry.id)).toEqual(lastScreen(cut));
        burst = 0;
        const fresh = await backend.readThread(view);
        expect(fresh.replay.entries.map(entry => entry.id)).toEqual(lastScreen(items.length));
        expect(calls.slice(4)).toEqual(pair);
        expect(methods).not.toContain("thread.history");
      } finally {
        await client.close();
      }
    },
  );

  it("serves only the empty head while a local start is waiting for its first turn", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
    try {
      const { threadId } = await client.startThread({ cwd: "/fixture" });
      const transport = MockTransport.instances.at(-1)!;
      const start = transport.sentMessages.length;
      const request = { backend: "codex", threadId, items: 2, bytes: 32, signal: new AbortController().signal } as const;
      const replay = await client.readThread({ threadId });
      expect(replay.entries).toEqual([]);
      expect(await client.readHistoryTail(request)).toMatchObject({
        kind: "page", entries: replay.entries, textBytes: 0, visited: 0,
      });
      expect(await client.readHistoryTail({ ...request, before: { page: "retired" } }))
        .toEqual({ kind: "unavailable", reason: "changed" });
      expect(await client.readHistoryTail({ ...request, at: { turnId: "other", id: "old" } }))
        .toEqual({ kind: "unavailable", reason: "changed" });
      expect(transport.sentMessages.slice(start)).toEqual([]);
      await client.startTurn({ threadId, input: [{ type: "text", text: "First" }] });
      MockTransport.threadTurnsListResultByRequest.set(threadId + ":", { data: [], nextCursor: null });
      const after = transport.sentMessages.length;
      expect(await client.readHistoryTail(request)).toMatchObject({ kind: "page" });
      expect(transport.sentMessages.slice(after).map(line => JSON.parse(line).method)).toEqual(["thread/turns/list"]);
    } finally {
      await client.close();
    }
  });

  it.each([
    { ephemeral: true, turns: [] },
    { ephemeral: false, turns: [{ id: "unexpected", items: [] }] },
  ])("does not assume an empty visible head for an unsupported thread/start result %#", async fields => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.threadStartResult = { thread: { id: "unexpected-start", cwd: "/fixture", ...fields } };
    const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
    try {
      const { threadId } = await client.startThread({ cwd: "/fixture" });
      const transport = MockTransport.instances.at(-1)!;
      const start = transport.sentMessages.length;
      expect(await client.readHistoryTail({
        backend: "codex", threadId, items: 2, bytes: 32, signal: new AbortController().signal,
      })).toEqual({ kind: "unavailable", reason: "unsupported" });
      expect(transport.sentMessages.slice(start)).toEqual([]);
    } finally {
      await client.close();
    }
  });

  it("asks for the inherited tail before a fork starts its own first turn", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
    try {
      const { threadId } = await client.forkThread({ threadId: "parent" });
      const transport = MockTransport.instances.at(-1)!;
      const start = transport.sentMessages.length;
      const turn = { id: "inherited", items: [], itemsView: "notLoaded", status: "completed" };
      const item = { type: "agentMessage", id: "old", text: "Existing text" };
      MockTransport.threadTurnsListResultByRequest.set(threadId + ":", { data: [turn], nextCursor: null });
      MockTransport.threadItemsListResultByRequest.set(threadId + ":inherited:", {
        data: [{ turnId: turn.id, item }], nextCursor: null,
      });
      expect(await client.readHistoryTail({
        backend: "codex", threadId, items: 2, bytes: 32, signal: new AbortController().signal,
      })).toMatchObject({ kind: "page", entries: [{ id: "old", text: "Existing text" }] });
      expect(transport.sentMessages.slice(start).map(line => JSON.parse(line).method))
        .toEqual(["thread/turns/list", "thread/items/list"]);
    } finally {
      await client.close();
    }
  });

  it("leaves an offline passive tail offline even when an item is requested", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
    const transport = MockTransport.instances.at(-1)!;
    const params = { backend: "codex", threadId: "cold", items: 2, bytes: 4, signal: new AbortController().signal } as const;
    try {
      expect(await client.readHistoryTail(params)).toEqual({ kind: "unavailable", reason: "offline" });
      expect(transport.connectCount).toBe(0);
      expect(transport.sentMessages).toEqual([]);
    } finally {
      await client.close();
    }
  });

  it("anchors an opaque tail inside a Codex item to its turn and checks it against full replay", async () => {
    const { CodexAppServerClient, extractThreadReplayFromReadResult } = await import("../codex-app-server/desktop-client");
    const threadId = "tail", turnId = "turn";
    const turn = { id: turnId, items: [], itemsView: "notLoaded", status: "completed" };
    const answer = { type: "agentMessage", id: "a", phase: "final_answer", text: "   x📗yzabc  " };
    const older = { type: "userMessage", id: "q", content: [{ type: "text", text: "hello", text_elements: [] }] };
    const record = (item: typeof answer | typeof older) => ({ turnId, item });
    MockTransport.threadTurnsListResultByRequest.set("tail:", { data: [turn], nextCursor: null });
    MockTransport.threadItemsListResultByRequest.set("tail:turn:", { data: [record(answer), record(older)], nextCursor: null });
    MockTransport.threadItemsListResultByRequest.set("tail:turn:[object Object]", { data: [record(older)], nextCursor: null });
    const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
    const params = { backend: "codex", threadId, items: 2, bytes: 4, signal: new AbortController().signal } as const;
    try {
      await client.listModels();
      const replay = extractThreadReplayFromReadResult({ thread: { id: threadId,
        turns: [{ ...turn, itemsView: "full", items: [older, answer] }] } });
      const expected = replay.entries.flatMap(row => row.type === "message" ? [[row.id, row.text]] : []);
      const first = await client.readHistoryTail(params);
      if (first.kind !== "page" || !first.before) throw new Error("missing continuation");
      expect(first.before.turnId).toBe(turnId);
      const pieces = [...first.entries];
      let before = first.before;
      for (let count = 0; count < 8; count++) {
        const next = await client.readHistoryTail({ ...params, before });
        if (next.kind !== "page") throw new Error(next.reason);
        pieces.unshift(...next.entries);
        if (!next.before) break;
        before = next.before;
      }
      const received = new Map<string, string>();
      for (const row of pieces) {
        if (row.type !== "message") throw new Error("missing text");
        received.set(row.id, (received.get(row.id) ?? "") + row.text);
      }
      expect([...received]).toEqual(expected);
      // Reusing item IDs in a successor turn cannot make a continuation valid.
      MockTransport.threadTurnsListResultByRequest.set("tail:", { data: [{ ...turn, id: "replacement" }], nextCursor: null });
      expect(await client.readHistoryTail({ ...params, before: first.before })).toEqual({ kind: "unavailable", reason: "changed" });
    } finally {
      await client.close();
    }
  });

  it.each(["ephemeral", "items missing", "deferred output missing"])(
    "returns a passive tail refusal without an eager compatibility read (%s)", async scenario => {
      const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
      const threadId = "discovered";
      // Codex 0.180.0 also advertises a paginated historyMode for ephemeral threads.
      if (scenario === "ephemeral") {
        MockTransport.threadTurnsListTransientErrorsByRequest.set("discovered:", [
          { code: -32600, message: "ephemeral threads do not support thread/turns/list" },
        ]);
      } else {
        MockTransport.threadTurnsListResultByRequest.set("discovered:", {
          data: [{ id: "t", items: [], itemsView: "notLoaded", status: "completed" }], nextCursor: null,
        });
        MockTransport.threadItemsListTransientErrorsByRequest.set("discovered:t:", [
          scenario === "items missing" ? { code: -32601, message: "Method not found" }
            : { code: -32602, message: "unknown field deferOutput" },
        ]);
      }
      const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
      try {
        await client.listModels();
        const transport = MockTransport.instances.at(-1)!;
        const start = transport.sentMessages.length;
        expect(await client.readHistoryTail({
          backend: "codex", threadId, items: 1, bytes: 512, signal: new AbortController().signal,
        })).toEqual({ kind: "unavailable", reason: "unsupported" });
        expect(transport.sentMessages.slice(start).map(line => JSON.parse(line).method))
          .toEqual(scenario === "ephemeral" ? ["thread/turns/list"] : ["thread/turns/list", "thread/items/list"]);
      } finally {
        await client.close();
      }
    },
  );

  it("fences a passive tail between requests and refuses inconsistent provider replies", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const threadId = "observe", turnId = "writer";
    const turn = { id: turnId, status: "inProgress", rootTurnId: "root", items: [], itemsView: "notLoaded" };
    const controller = new AbortController();
    const assertOwnerAdmission = vi.fn();
    const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [], assertOwnerAdmission });
    const params = { backend: "codex", threadId, items: 3, bytes: 2048, signal: new AbortController().signal } as const;
    try {
      await client.listModels();
      assertOwnerAdmission.mockClear();
      const transport = MockTransport.instances.at(-1)!;
      const reason = new Error("display closed during metadata");
      transport.respond = method => {
        if (method !== "thread/turns/list") return;
        controller.abort(reason);
        return { result: { data: [turn], nextCursor: null } };
      };
      const start = transport.sentMessages.length;
      await expect(client.readHistoryTail({ ...params, signal: controller.signal })).rejects.toBe(reason);
      expect(transport.sentMessages.slice(start).map(line => JSON.parse(line).method)).toEqual(["thread/turns/list"]);
      transport.respond = undefined;
      const metadata = (data: unknown) => MockTransport.threadTurnsListResultByRequest.set("observe:", { data, nextCursor: null });
      for (const invalid of [null, [turn, turn], [{ ...turn, items: undefined }], [{ ...turn, items: [{ id: "surprise" }] }]]) {
        metadata(invalid);
        expect(await client.readHistoryTail(params)).toMatchObject({ kind: "unavailable", reason: "unsupported" });
      }
      metadata([turn]);
      const items = (data: unknown) => MockTransport.threadItemsListResultByRequest.set("observe:writer:", { data, nextCursor: null });
      const one = { turnId, item: { type: "agentMessage", text: "one", id: "a" } };
      for (const invalid of [null, [{ ...one, turnId: "other" }], [one, one, one, one], [{ turnId, item: {} }]]) {
        items(invalid);
        expect(await client.readHistoryTail(params)).toMatchObject({ kind: "unavailable", reason: "unsupported" });
      }
      items([one, one]);
      expect(await client.readHistoryTail(params)).toMatchObject({ kind: "unavailable", reason: "changed" });
      items([{ turnId, item: { type: "agentMessage", id: "restricted", text: "never copy this",
        moderation: { moderated: true } } },
      { turnId, item: { type: "commandExecution", id: "tool", aggregatedOutput: "never copy this" } },
      { turnId, item: { type: "userMessage", id: "input", content: [{ type: "image", url: "never copy this" }] } }]);
      const page = await client.readHistoryTail(params);
      expect(page).toMatchObject({ entries: [
        { type: "deferred", kind: "message", id: "input" },
        { type: "deferred", kind: "activity", id: "tool" },
        { type: "message", text: "Codex withheld this answer.", rootTurnId: "root", id: "restricted" },
      ] });
      expect(JSON.stringify(page)).not.toContain("never copy this");
      expect(assertOwnerAdmission).not.toHaveBeenCalled();
    } finally {
      await client.close();
    }
  });

  it.each(["inProgress", "completed"])("reads only the newest visible Codex items for a passive %s turn", async status => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const threadId = "tail", turnId = "turn";
    MockTransport.readThreadResultByThreadId.set(threadId, { thread: { id: threadId, turns: [] } });
    MockTransport.threadTurnsListResultByRequest.set("tail:", {
      data: [{ id: turnId, items: [], itemsView: "notLoaded", status }], nextCursor: "earlier-turn",
    });
    const item = (id: string) => ({ turnId, item: { id, type: "agentMessage", text: id }, startedAtMs: 2000 });
    MockTransport.threadItemsListResultByRequest.set("tail:turn:", { data: [item("last"), item("prior")], nextCursor: "older" });
    MockTransport.threadItemsListResultByRequest.set("tail:turn:older", { data: [item("old")], nextCursor: null });
    const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
    try {
      await client.listModels();
      const transport = MockTransport.instances.at(-1)!;
      const count = transport.sentMessages.length;
      const page = await client.readHistoryTail({
        backend: "codex", threadId, items: 2, bytes: 1024, signal: new AbortController().signal,
      });
      const calls = transport.sentMessages.slice(count).map(line => JSON.parse(line)).filter(call => call.method?.startsWith("thread/"));
      expect(calls.map(call => call.method)).toEqual(["thread/turns/list", "thread/items/list"]);
      expect(calls[0].params).toMatchObject({ limit: 1, itemsView: "notLoaded", sortDirection: "desc" });
      expect(calls[1].params).toEqual({ threadId, turnId, sortDirection: "desc", limit: 2, deferOutput: { commandExecution: true } });
      expect(page).toMatchObject({ kind: "page", entries: [{ id: "prior", text: "prior" }, { id: "last", text: "last" }],
        before: { turnId, items: "older" } });
    } finally {
      await client.close();
    }
  });

  it("round-trips omitted output while retaining a failed sibling and a genuinely empty command", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const threadId = "history";
    const turnId = "settled";
    const items = [
      { id: "large", type: "commandExecution", command: "cat log", commandActions: [{ type: "read", path: "log" }], status: "completed", exitCode: 0, aggregatedOutput: "log".repeat(20_000) },
      { id: "failed", type: "commandExecution", command: "cat log", commandActions: [{ type: "read", path: "log" }], status: "failed", exitCode: 3, aggregatedOutput: "failure-marker" },
      { id: "empty", type: "commandExecution", command: "true", status: "completed", exitCode: 0, aggregatedOutput: "" },
    ];
    MockTransport.readThreadResultByThreadId.set(threadId, { thread: { id: threadId, turns: [] } });
    MockTransport.threadTurnsListResultByRequest.set(`${threadId}:`, {
      data: [{ id: turnId, items: [], itemsView: "notLoaded", status: "completed" }], nextCursor: null,
    });
    const data = items.map((item, index) => ({ turnId, item, startedAtMs: 1000 + index, completedAtMs: 2000 + index }));
    MockTransport.threadItemsListResultByRequest.set(`${threadId}:${turnId}:`, {
      data: data.map((entry) => entry.item.id === "large"
        ? { ...entry, item: { ...entry.item, aggregatedOutput: null }, outputDeferred: true }
        : entry), nextCursor: null,
    });
    MockTransport.threadItemsReadResult = { data };
    const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
    try {
      const replay = await client.readThread({ threadId, limit: 5, deferCommandOutput: true });
      const entry = replay.entries.find((row) => row.type === "activity")!;
      expect(entry.detailsRef).toMatchObject({ threadId, turnId, entryId: entry.id, itemIds: items.map((item) => item.id) });
      expect(entry.details.map((d) => [d.command?.outputDeferred, d.command?.output, d.command?.exitCode]))
        .toEqual([[true, undefined, 0], [undefined, "failure-marker", 3], [undefined, undefined, 0]]);
      const times = data.map((item) => [item.startedAtMs, item.completedAtMs]);
      expect(entry.details.map((detail) => [detail.startedAtMs, detail.completedAtMs])).toEqual(times);
      const transport = MockTransport.instances.at(-1)!;
      expect(transport.itemResponseBytes.reduce((sum, bytes) => sum + bytes, 0)).toBeLessThan(2_048);
      const requests = transport.sentMessages.map((message) => JSON.parse(message));
      expect(requests.find((r) => r.method === "thread/turns/list").params.itemsView).toBe("notLoaded");
      expect(requests.find((r) => r.method === "thread/items/list").params.deferOutput).toEqual({ commandExecution: true });
      expect(requests.some((r) => r.method === "thread/items/read")).toBe(false);
      const full = await client.readThreadActivity({ threadId, turnId, entryId: entry.id, itemIds: entry.detailsRef?.itemIds });
      expect(full.details.map((d) => d.command?.output)).toEqual([items[0].aggregatedOutput, "failure-marker", undefined]);
      expect(full.details.map((detail) => [detail.startedAtMs, detail.completedAtMs])).toEqual(times);
      expect(full.detailsRef).toBeUndefined();
      expect(JSON.parse(transport.sentMessages.at(-1)!).method).toBe("thread/items/read");
    } finally {
      await client.close();
    }
  });

  it("reopens a deferred group after its running sibling finishes", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const threadId = "history";
    const turnId = "settled";
    const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
    MockTransport.readThreadResultByThreadId.set(threadId, { thread: { id: threadId, turns: [] } });
    MockTransport.threadTurnsListResultByRequest.set(`${threadId}:`, { data: [
      { id: turnId, status: "completed", completedAt: 100, itemsView: "notLoaded", items: [] },
    ] });
    const cache = new Map<string, (string | undefined)[]>();
    async function reopen(siblingStatus: "inProgress" | "completed") {
      const full = [
        { id: "first", command: "first", status: "completed", aggregatedOutput: "first result" },
        { id: "second", command: "second", status: siblingStatus, aggregatedOutput: siblingStatus === "completed" ? "final result" : null },
      ].map((item) => ({ ...item, type: "commandExecution" }));
      MockTransport.threadItemsReadResult = { data: full.map((item) => ({ turnId, item })) };
      MockTransport.threadItemsListResultByRequest.set(`${threadId}:${turnId}:`, { data: full.map((item) =>
        ({ turnId, item: { ...item, aggregatedOutput: null }, outputDeferred: item.status === "completed" })) });
      const replay = await client.readThread({ threadId, limit: 5, deferCommandOutput: true });
      const ref = replay.entries.find((entry) => entry.type === "activity")!.detailsRef!;
      const key = JSON.stringify(ref);
      if (!cache.has(key)) {
        const expanded = await client.readThreadActivity(ref);
        cache.set(key, expanded.details.map((detail) => detail.command?.output));
      }
      return cache.get(key);
    }
    try {
      expect(await reopen("inProgress")).toEqual(["first result", undefined]);
      expect(await reopen("completed")).toEqual(["first result", "final result"]);
      expect(await reopen("completed")).toEqual(["first result", "final result"]);
      expect(cache.size).toBe(2);
    } finally {
      await client.close();
    }
  });

  it.each(["completed", "failed"])("carries one aggregate body across compound %s command actions", async (status) => {
    const { extractThreadReplayFromReadResult } = await import("../codex-app-server/desktop-client");
    const output = "0123456789".repeat(8_000);
    const commandActions = Array.from({ length: 8 }, (_, i) => ({ type: "unknown", name: `action ${i}` }));
    const item = { id: "compound", type: "commandExecution", status, command: "compound",
      aggregatedOutput: output, commandActions };
    const replay = extractThreadReplayFromReadResult({ thread: { id: "history", turns: [
      { id: "turn", items: [item] },
    ] } }, { resolvingOutput: status === "completed" });
    const entry = replay.entries.find((row) => row.type === "activity")!;
    expect(entry.details.map((detail) => detail.label)).toEqual(commandActions.map((action) => action.name));
    expect(Buffer.byteLength(JSON.stringify(entry))).toBeLessThan(output.length + 4_096);
    expect(entry.details.flatMap((detail) => detail.command?.output ?? [])).toEqual([output]);
  });

  it.each(["old CLI", "multiple turns", "inProgress", "failed", "interrupted", "unsupported field", "legacy method"] as const)(
    "keeps complete history for %s when the viewer accepts output references", async (scenario) => {
      const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
      const threadId = "history";
      const turnId = "turn";
      const command = { id: "cmd", type: "commandExecution", command: "check", status: "failed", exitCode: 1, aggregatedOutput: "diagnostic" };
      const ineligible = ["inProgress", "failed", "interrupted"].includes(scenario);
      const items = ineligible ? Array.from({ length: 101 }, (_, i) => ({ ...command, id: `cmd-${i}` })) : [command];
      const turn = { id: turnId, status: ineligible ? scenario : "completed", itemsView: "full", items };
      MockTransport.readThreadResultByThreadId.set(threadId, { thread: { id: threadId, turns: [] } });
      const turns = scenario === "multiple turns" ? [turn, { ...turn, id: "other", items: [] }] : [turn];
      MockTransport.threadTurnsListResultByRequest.set(`${threadId}:`, { data: turns, nextCursor: null });
      MockTransport.threadTurnsListResultByRequest.set(`${threadId}::notLoaded`, {
        data: turns.map((row) => ({ ...row, itemsView: "notLoaded", items: [] })), nextCursor: null,
      });
      if (ineligible) {
        MockTransport.threadItemsListResultByRequest.set(`${threadId}:${turnId}:`, { data: items.slice(0, 100), nextCursor: "more" });
        MockTransport.threadItemsListResultByRequest.set(`${threadId}:${turnId}:more`, { data: items.slice(100), nextCursor: null });
      }
      if (scenario === "old CLI") MockTransport.serverVersion = "0.173.0";
      if (scenario === "unsupported field" || scenario === "legacy method") {
        MockTransport.threadItemsListTransientErrorsByRequest.set(`${threadId}:${turnId}:`, [scenario === "legacy method"
          ? { code: -32601, message: "Method not found" } : { code: -32602, message: "unknown field `deferOutput`" }]);
        MockTransport.threadItemsListResultByRequest.set(`${threadId}:${turnId}:`, { data: [command], nextCursor: "more" });
        MockTransport.threadItemsListResultByRequest.set(`${threadId}:${turnId}:more`, { data: [{ type: "agentMessage", id: "answer", text: "done" }], nextCursor: null });
      }
      const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
      try {
        const replay = await client.readThread({ threadId, limit: 5, deferCommandOutput: true });
        const entry = replay.entries.find((row) => row.type === "activity")!;
        expect(entry.detailsRef).toBeUndefined();
        expect(entry.details[0].command).toMatchObject({ exitCode: 1, output: "diagnostic" });
        const requests = MockTransport.instances.at(-1)!.sentMessages.map((message) => JSON.parse(message));
        const views = requests.filter((r) => r.method === "thread/turns/list").map((r) => r.params.itemsView);
        const itemReads = requests.filter((r) => /items\/list$/.test(r.method));
        if (scenario === "old CLI" || scenario === "multiple turns" || ineligible) {
          expect(views).toEqual(scenario === "old CLI" ? ["full"] : ["notLoaded", "full"]);
          expect(itemReads).toHaveLength(0);
        } else {
          expect(views).toEqual(["notLoaded"]);
          const supportedMethod = scenario === "legacy method" ? "thread/turns/items/list" : "thread/items/list";
          expect(itemReads.map((r) => r.method)).toEqual(["thread/items/list", supportedMethod, supportedMethod]);
          expect(itemReads[2].params).toMatchObject({ cursor: "more" });
          expect(itemReads[2].params).not.toHaveProperty("deferOutput");
          expect(replay.messages.at(-1)?.text).toBe("done");
          expect(itemReads[1].params).not.toHaveProperty("deferOutput");
        }
      } finally {
        await client.close();
      }
    },
  );

  it("loads one activity from wrapped item pages without reading base history", async () => {
    const { CodexAppServerClient, extractThreadReplayFromReadResult } = await import("../codex-app-server/desktop-client");
    const threadId = "activity-thread";
    const turnId = "activity-turn";
    const items = [
      { id: "command-1", type: "commandExecution", command: "first", aggregatedOutput: "First output", status: "completed", exitCode: 0 },
      { id: "boundary", type: "agentMessage", text: "Commentary separates command groups", phase: "commentary" },
      { id: "command-2", type: "commandExecution", command: "second", aggregatedOutput: "Second output", status: "completed", exitCode: 0 },
    ];
    const expected = extractThreadReplayFromReadResult({ thread: { id: threadId, turns: [{ id: turnId, items }] } }, { threadId });
    const first = expected.entries.find((entry) => entry.type === "activity")!;
    MockTransport.threadItemsListResultByRequest.set(`${threadId}:${turnId}:`, {
      data: items.slice(0, 2).map((item) => ({ turnId, item })), nextCursor: "more", backwardsCursor: null,
    });
    MockTransport.threadItemsListResultByRequest.set(`${threadId}:${turnId}:more`, {
      data: items.slice(2).map((item) => ({ turnId, item })), nextCursor: null, backwardsCursor: null,
    });
    const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
    try {
      expect(await client.readThreadActivity({ threadId, turnId, entryId: first.id })).toEqual(first);
      const methods = MockTransport.instances.at(-1)!.sentMessages.map((message) => JSON.parse(message).method);
      expect(methods.filter((method) => method === "thread/items/list")).toHaveLength(2);
      expect(methods).not.toContain("thread/read");
      expect(methods).not.toContain("thread/turns/list");
      await expect(client.readThreadActivity({ threadId, turnId, entryId: "missing" })).rejects.toThrow(/no longer available/);
    } finally {
      await client.close();
    }
  });

  it.each([2, 4, 8])("walks each turn once for %i overlapping oversized activity reads", async (groups) => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const threadId = "shared-history";
    const turnId = "large-turn";
    const commands = Array.from({ length: groups }, (_, group) =>
      Array.from({ length: 101 }, (_, index) => ({
        type: "commandExecution", id: `cmd-${group}-${index}`, command: `command ${group} ${index}`,
        aggregatedOutput: `result ${group} ${index}`, status: "completed", exitCode: 0,
      })),
    );
    const items = commands.flatMap((group, index) => [
      ...group, { type: "agentMessage", id: `boundary-${index}`, text: "Next group", phase: "commentary" },
    ]);
    const pages = Math.ceil(items.length / 100);
    for (let offset = 0; offset < items.length; offset += 100) {
      MockTransport.threadItemsListResultByRequest.set(`${threadId}:${turnId}:${offset || ""}`, {
        data: items.slice(offset, offset + 100).map((item) => ({ turnId, item })),
        nextCursor: offset + 100 < items.length ? String(offset + 100) : null, backwardsCursor: null,
      });
    }
    const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
    try {
      const requests = commands.map((group) => ({ threadId, turnId,
        entryId: `activity-${group[0].id}`, itemIds: group.map((command) => command.id),
      }));
      const results = await Promise.all(requests.map((request) => client.readThreadActivity(request)));
      for (const [index, entry] of results.entries()) {
        expect(entry.details.map((detail) => detail.command?.output)).toEqual(commands[index].map((command) => command.aggregatedOutput));
      }
      const transport = MockTransport.instances.at(-1)!;
      expect(transport.itemResponseBytes).toHaveLength(pages);
      await client.readThreadActivity(requests[0]);
      expect(transport.itemResponseBytes).toHaveLength(pages * 2);
    } finally {
      await client.close();
    }
  });

  it("rejects a partial activity on a repeated cursor and retries the full walk on reopen", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const threadId = "partial-thread";
    const turnId = "partial-turn";
    const page = (id: string, nextCursor: string | null) => ({
      data: [{ turnId, item: { id, type: "commandExecution", command: id, status: "completed", aggregatedOutput: id } }],
      nextCursor, backwardsCursor: null,
    });
    MockTransport.threadItemsListResultByRequest.set(`${threadId}:${turnId}:`, page("first", "next"));
    MockTransport.threadItemsListResultByRequest.set(`${threadId}:${turnId}:next`, page("second", "next"));
    const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
    const request = { threadId, turnId, entryId: "activity-first" };
    try {
      await Promise.all([
        expect(client.readThreadActivity(request)).rejects.toThrow(/repeated a thread item cursor/),
        expect(client.readThreadActivity(request)).rejects.toThrow(/repeated a thread item cursor/),
      ]);
      MockTransport.threadItemsListResultByRequest.set(`${threadId}:${turnId}:next`, page("second", "last"));
      MockTransport.threadItemsListResultByRequest.set(`${threadId}:${turnId}:last`, page("third", null));
      const complete = await client.readThreadActivity(request);
      expect(complete.details.map((detail) => detail.command?.output)).toEqual(["first", "second", "third"]);
    } finally {
      await client.close();
    }
  });

  it.each([3, 100])("reads an exact %i-command group in canonical order with experimental opt-in", async (count) => {
    const { CodexAppServerClient, extractThreadReplayFromReadResult } = await import("../codex-app-server/desktop-client");
    const threadId = "bounded-thread";
    const turnId = "bounded-turn";
    const ids = Array.from({ length: count }, (_, index) => `command-${index}`);
    const requestedIds = [ids[0], ...ids.slice(1).reverse()];
    const items = ids.map((id) => ({ id, type: "commandExecution", command: id,
      aggregatedOutput: `${id} output`, status: "completed", exitCode: 0,
    }));
    const data = items.map((item, index) => ({
      turnId, item, startedAtMs: 1000 + index, completedAtMs: 2000 + index,
    }));
    const inline = data.map(({ item, startedAtMs, completedAtMs }) => ({ ...item, startedAtMs, completedAtMs }));
    const expected = extractThreadReplayFromReadResult({ thread: { id: threadId, turns: [{ id: turnId, items: inline }] } }, { threadId });
    const first = expected.entries.find((entry) => entry.type === "activity")!;
    MockTransport.threadItemsReadResult = { data };
    const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
    try {
      const entry = await client.readThreadActivity({ threadId, turnId, entryId: first.id, itemIds: requestedIds });
      expect(entry).toEqual(first);
      expect(entry.itemIds).toEqual(ids);
      const requests = MockTransport.instances.at(-1)!.sentMessages.map((message) => JSON.parse(message));
      expect(requests.find((request) => request.method === "initialize").params.capabilities.experimentalApi).toBe(true);
      expect(requests.filter((request) => request.method === "thread/items/read").map((request) => request.params))
        .toEqual([{ threadId, turnId, itemIds: requestedIds }]);
      expect(requests.some((request) => ["thread/items/list", "thread/read", "thread/turns/list"].includes(request.method))).toBe(false);
    } finally {
      await client.close();
    }
  });

  it.each(["unavailable", "missing", "wrong-turn", "duplicate", "unexpected-item", "non-command", "still-deferred", "malformed"])(
    "falls back to complete turn items for %s bounded responses", async (scenario) => {
      const { CodexAppServerClient, extractThreadReplayFromReadResult } = await import("../codex-app-server/desktop-client");
      const threadId = "fallback-thread";
      const turnId = "fallback-turn";
      const items = ["one", "two"].map((id) => ({ id, type: "commandExecution", command: id,
        aggregatedOutput: `${id} output`, status: "completed", exitCode: 0,
      }));
      const expected = extractThreadReplayFromReadResult({ thread: { id: threadId, turns: [{ id: turnId, items }] } }, { threadId }).entries[0];
      const data = items.map((item) => ({ turnId, item: { ...item }, startedAtMs: null, completedAtMs: null }));
      if (scenario === "unavailable") MockTransport.threadItemsReadError = { code: -32601, message: "Method not found" };
      if (scenario === "missing") data.pop();
      if (scenario === "wrong-turn") data[0].turnId = "other-turn";
      if (scenario === "duplicate") data[1] = data[0];
      if (scenario === "unexpected-item") data[1].item.id = "unrequested";
      if (scenario === "non-command") data[1].item.type = "agentMessage";
      if (scenario === "still-deferred") Object.assign(data[1], { outputDeferred: true });
      MockTransport.threadItemsReadResult = scenario === "malformed" ? { data: null } : { data };
      MockTransport.threadItemsListResultByRequest.set(`${threadId}:${turnId}:`, {
        data: items.map((item) => ({ turnId, item })), nextCursor: null, backwardsCursor: null,
      });
      const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
      try {
        expect(await client.readThreadActivity({ threadId, turnId, entryId: expected.id, itemIds: ["one", "two"] })).toEqual(expected);
        const methods = MockTransport.instances.at(-1)!.sentMessages.map((message) => JSON.parse(message).method);
        expect(methods.filter((method) => method === "thread/items/read")).toHaveLength(1);
        expect(methods.filter((method) => method === "thread/items/list")).toHaveLength(1);
      } finally {
        await client.close();
      }
    },
  );

  it.each([
    { name: "empty", ids: [] },
    { name: "duplicate", ids: ["one", "one"] },
    { name: "over 100", ids: Array.from({ length: 101 }, (_, index) => `item-${index}`) },
  ])(
    "uses turn pagination for $name item IDs", async ({ ids }) => {
      const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
      MockTransport.threadItemsListResultByRequest.set("limit-thread:limit-turn:", {
        data: [{ turnId: "limit-turn", item: { id: "one", type: "commandExecution", command: "one", status: "completed" } }],
        nextCursor: null, backwardsCursor: null,
      });
      const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
      try {
        await client.readThreadActivity({ threadId: "limit-thread", turnId: "limit-turn", entryId: "activity-one", itemIds: ids });
        expect(MockTransport.instances.at(-1)!.sentMessages.map((message) => JSON.parse(message).method)).not.toContain("thread/items/read");
      } finally {
        await client.close();
      }
    },
  );

  it.each([10, 100, 1000])("measures command expansion response bytes in a synthetic %i-item turn", async (count) => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const threadId = "synthetic-thread";
    const turnId = "synthetic-turn";
    const data = Array.from({ length: count }, (_, index) => ({ turnId,
      item: index % 2 === 0 ? {
        type: "commandExecution", id: `item-${index}`, pluginId: null, scriptPath: null,
        command: "synthetic command", cwd: "/fixture", processId: null, source: "agent", status: "completed",
        commandActions: [], aggregatedOutput: "x".repeat(16_384), exitCode: 0, durationMs: 100,
      } : { type: "agentMessage", id: `item-${index}`, text: "Group boundary", phase: "commentary",
        memoryCitation: null, delivery: null, questions: null },
      startedAtMs: 1000 + index, completedAtMs: 1100 + index,
    }));
    for (let offset = 0; offset < count; offset += 100) {
      MockTransport.threadItemsListResultByRequest.set(`${threadId}:${turnId}:${offset || ""}`, {
        data: data.slice(offset, offset + 100), nextCursor: offset + 100 < count ? String(offset + 100) : null, backwardsCursor: null,
      });
    }
    MockTransport.threadItemsReadResult = { data: [data[0]] };
    const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
    try {
      const request = { threadId, turnId, entryId: "activity-item-0" };
      const before = await client.readThreadActivity(request);
      const transport = MockTransport.instances.at(-1)!;
      const baseline = { requests: transport.itemResponseBytes.length, responseBytes: transport.itemResponseBytes.reduce((sum, bytes) => sum + bytes, 0) };
      transport.itemResponseBytes.length = 0;
      expect(await client.readThreadActivity({ ...request, itemIds: ["item-0"] })).toEqual(before);
      const bounded = { requests: transport.itemResponseBytes.length, responseBytes: transport.itemResponseBytes.reduce((sum, bytes) => sum + bytes, 0) };
      expect(baseline.requests).toBe(Math.ceil(count / 100));
      expect(bounded.requests).toBe(1);
      expect(bounded.responseBytes).toBeLessThan(baseline.responseBytes / 5);
      console.info("Codex item-detail synthetic bytes", JSON.stringify({ items: count, baseline, bounded }));
    } finally {
      await client.close();
    }
  });

  it.each(["exact", "unavailable", "missing", "wrong-turn", "wrong-item", "non-command", "malformed", "duplicate", "legacy"])(
    "isolates a middle invocation from its undiscovered command group (%s)", async (scenario) => {
      const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
      const threadId = "unloaded-thread";
      const turnId = "unloaded-turn";
      const items = ["before", "target", "after"].map((id) => ({ id, type: "commandExecution", command: id,
        aggregatedOutput: `${id} output`, status: "completed", exitCode: 0,
      }));
      const exact = { turnId, item: items[1], startedAtMs: 1000, completedAtMs: 2000 };
      MockTransport.threadItemsReadResult = { data: [exact] };
      if (scenario === "unavailable" || scenario === "legacy") MockTransport.threadItemsReadError = { code: -32601, message: "Method not found" };
      if (scenario === "missing") MockTransport.threadItemsReadResult = { data: [] };
      if (scenario === "wrong-turn") MockTransport.threadItemsReadResult = { data: [{ ...exact, turnId: "other" }] };
      if (scenario === "wrong-item") MockTransport.threadItemsReadResult = { data: [{ ...exact, item: items[0] }] };
      if (scenario === "non-command") MockTransport.threadItemsReadResult = { data: [{ ...exact, item: { id: "target", type: "agentMessage", text: "wrong" } }] };
      if (scenario === "malformed") MockTransport.threadItemsReadResult = { data: null };
      if (scenario === "duplicate") MockTransport.threadItemsReadResult = { data: [exact, exact] };
      if (scenario === "legacy") {
        MockTransport.threadItemsListTransientErrorsByRequest.set(`${threadId}:${turnId}:`, [{ code: -32601, message: "Method not found" }]);
      }
      MockTransport.threadItemsListResultByRequest.set(`${threadId}:${turnId}:`, {
        data: items.slice(0, 2).map((item) => ({ turnId, item })), nextCursor: "more", backwardsCursor: null,
      });
      MockTransport.threadItemsListResultByRequest.set(`${threadId}:${turnId}:more`, {
        data: [{ turnId, item: items[2] }], nextCursor: null, backwardsCursor: null,
      });
      const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
      try {
        const details = await client.readThreadToolInvocation({ threadId, turnId, itemId: "target" });
        expect(details).toHaveLength(1);
        expect(details[0].command).toMatchObject({ displayCommand: "target", output: "target output" });
        const requests = MockTransport.instances.at(-1)!.sentMessages.map((message) => JSON.parse(message));
        expect(requests.find((request) => request.method === "initialize").params.capabilities.experimentalApi).toBe(true);
        expect(requests.filter((request) => request.method === "thread/items/read").map((request) => request.params))
          .toEqual([{ threadId, turnId, itemIds: ["target"] }]);
        expect(requests.some((request) => ["thread/read", "thread/turns/list"].includes(request.method))).toBe(false);
        expect(requests.filter((request) => request.method === "thread/items/list")).toHaveLength(scenario === "exact" ? 0 : scenario === "legacy" ? 1 : 2);
        expect(requests.filter((request) => request.method === "thread/turns/items/list")).toHaveLength(scenario === "legacy" ? 2 : 0);
      } finally { await client.close(); }
    },
  );

  it("surfaces invocation read errors without hiding them behind history reads", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.threadItemsReadError = { code: -32000, message: "Owner read failed" };
    const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
    try {
      await expect(client.readThreadToolInvocation({ threadId: "thread", turnId: "turn", itemId: "target" })).rejects.toThrow("Owner read failed");
      expect(MockTransport.instances.at(-1)!.sentMessages.map((message) => JSON.parse(message).method)).not.toContain("thread/items/list");
    } finally { await client.close(); }
  });

  it.each([20, 200, 1000])("measures unloaded invocation reads against paging %i synthetic older turns", async (turns) => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const threadId = "unloaded-synthetic";
    const history = Array.from({ length: turns }, (_, index) => ({
      id: `turn-${index}`, status: "completed", itemsView: "full",
      items: ["before", "target", "after"].map((suffix) => ({
        id: `item-${index}-${suffix}`, type: "commandExecution", command: `synthetic ${suffix}`,
        status: "completed", exitCode: 0, aggregatedOutput: "x".repeat(1024),
      })),
    }));
    MockTransport.readThreadResultByThreadId.set(threadId, { thread: { id: threadId, turns: [] } });
    for (let offset = 0; offset < turns; offset += 20) {
      MockTransport.threadTurnsListResultByRequest.set(`${threadId}:${offset || ""}`, {
        data: history.slice(offset, offset + 20), nextCursor: offset + 20 < turns ? String(offset + 20) : null, backwardsCursor: null,
      });
    }
    const target = history.at(-1)!;
    MockTransport.threadItemsReadResult = { data: [{ turnId: target.id, item: target.items[1], startedAtMs: null, completedAtMs: null }] };
    MockTransport.threadItemsListResultByRequest.set(`${threadId}:${target.id}:`, {
      data: target.items.map((item) => ({ turnId: target.id, item })), nextCursor: null, backwardsCursor: null,
    });
    const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
    try {
      const transport = MockTransport.instances.at(-1)!;
      transport.captureHistoryResponses = true;
      let before: string | undefined;
      do {
        const replay = await client.readThread({ threadId, limit: 20, before });
        before = replay.pagination.previousCursor;
      } while (before);
      const totals = () => ({ requests: transport.historyResponses.length,
        responseBytes: transport.historyResponses.reduce((sum, response) => sum + response.bytes, 0) });
      const baseline = totals();
      transport.historyResponses.length = 0;
      const request = { threadId, turnId: target.id, itemId: target.items[1].id };
      const details = await client.readThreadToolInvocation(request);
      const direct = totals();
      transport.historyResponses.length = 0;
      MockTransport.threadItemsReadError = { code: -32601, message: "Method not found" };
      expect(await client.readThreadToolInvocation(request)).toEqual(details);
      const fallback = totals();
      expect(baseline.requests).toBe(turns / 10);
      expect(direct.requests).toBe(1);
      expect(fallback.requests).toBe(2);
      expect(direct.responseBytes).toBeLessThan(baseline.responseBytes / 20);
      expect(fallback.responseBytes).toBeLessThan(baseline.responseBytes / 10);
      console.info("Unloaded invocation synthetic bytes", JSON.stringify({ turns, commandsPerTurn: 3, outputBytesPerCommand: 1024, baseline, direct, fallback }));
    } finally { await client.close(); }
  });

  it("falls back to the legacy Codex turn item list method", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const threadId = "thread-legacy-item-list";
    const turnId = "turn-legacy-item-list";
    MockTransport.readThreadResultByThreadId.set(threadId, {
      thread: { id: threadId, turns: [] },
    });
    MockTransport.threadTurnsListResultByRequest.set(`${threadId}:`, {
      data: [
        {
          id: turnId,
          status: "completed",
          items: [],
          itemsView: "notLoaded",
          startedAt: 100,
          completedAt: 101,
        },
      ],
      nextCursor: null,
      backwardsCursor: null,
    });
    MockTransport.threadItemsListTransientErrorsByRequest.set(
      `${threadId}:${turnId}:`,
      [{ code: -32601, message: "thread/items/list is not supported yet" }],
    );
    MockTransport.threadItemsListResultByRequest.set(`${threadId}:${turnId}:`, {
      data: [
        {
          type: "agentMessage",
          id: "assistant-legacy-item-list",
          text: "Hydrated through the legacy method",
          phase: "final",
          memoryCitation: null,
        },
      ],
      nextCursor: null,
      backwardsCursor: null,
    });

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    const replay = await client.readThread({ threadId });
    const itemMethods = MockTransport.instances.at(-1)!.sentMessages
      .map((message) => (JSON.parse(message) as { method?: string }).method)
      .filter(
        (method) =>
          method === "thread/items/list"
          || method === "thread/turns/items/list",
      );

    expect(itemMethods).toEqual([
      "thread/items/list",
      "thread/turns/items/list",
    ]);
    expect(replay.messages.map((message) => message.text)).toEqual([
      "Hydrated through the legacy method",
    ]);

    await client.close();
  });

  it("uses Codex turn cursors for bounded older transcript pages", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");

    MockTransport.readThreadResultByThreadId.set("thread-older-page", {
      thread: { id: "thread-older-page", turns: [] },
    });
    MockTransport.threadTurnsListResultByRequest.set(
      "thread-older-page:cursor-before-1",
      {
        data: [
          {
            id: "turn-older",
            status: "completed",
            items: [],
            itemsView: "notLoaded",
            startedAt: 100,
            completedAt: 101,
          },
        ],
        nextCursor: "cursor-before-2",
        backwardsCursor: null,
      },
    );
    MockTransport.threadItemsListResultByRequest.set(
      "thread-older-page:turn-older:",
      {
        data: [
          {
            type: "agentMessage",
            id: "assistant-older",
            text: "Older answer",
            phase: "final",
            memoryCitation: null,
          },
        ],
        nextCursor: null,
        backwardsCursor: null,
      },
    );

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    const replay = await client.readThread({
      threadId: "thread-older-page",
      before: "cursor-before-1",
      limit: 1,
    });

    const requests = MockTransport.instances.at(-1)!.sentMessages.map(
      (message) => JSON.parse(message) as {
        method?: string;
        params?: Record<string, unknown>;
      },
    );
    expect(
      requests.find((request) => request.method === "thread/read")?.params,
    ).toEqual({
      threadId: "thread-older-page",
      includeTurns: false,
    });
    expect(
      requests.find((request) => request.method === "thread/turns/list")?.params,
    ).toEqual({
      threadId: "thread-older-page",
      cursor: "cursor-before-1",
      limit: 1,
      sortDirection: "desc",
      itemsView: "full",
    });
    expect(replay.messages.map((message) => message.text)).toEqual([
      "Older answer",
    ]);
    expect(replay.pagination).toEqual({
      supportsPagination: true,
      hasPreviousPage: true,
      previousCursor: "cursor-before-2",
    });

    await client.close();
  });

  it("retries transient session metadata failures while paging Codex history", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const threadId = "thread-transient-paginated-history";
    const turnId = "turn-transient-paginated-history";
    const transientError = {
      code: -32603,
      message:
        `thread-store internal error: failed to read session metadata /tmp/rollout-${threadId}.jsonl`,
    };
    MockTransport.readThreadResultByThreadId.set(threadId, {
      thread: { id: threadId, turns: [] },
    });
    MockTransport.threadTurnsListTransientErrorsByRequest.set(`${threadId}:`, [
      transientError,
    ]);
    MockTransport.threadTurnsListResultByRequest.set(`${threadId}:`, {
      data: [
        {
          id: turnId,
          status: "completed",
          items: [],
          itemsView: "notLoaded",
          startedAt: 100,
          completedAt: 101,
        },
      ],
      nextCursor: null,
      backwardsCursor: null,
    });
    MockTransport.threadItemsListTransientErrorsByRequest.set(
      `${threadId}:${turnId}:`,
      [transientError],
    );
    MockTransport.threadItemsListResultByRequest.set(`${threadId}:${turnId}:`, {
      data: [
        {
          type: "agentMessage",
          id: "assistant-transient-history",
          text: "Hydrated after retry",
          phase: "final",
          memoryCitation: null,
        },
      ],
      nextCursor: null,
      backwardsCursor: null,
    });

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    const replay = await client.readThread({ threadId });
    const methods = MockTransport.instances.at(-1)!.sentMessages.map(
      (message) => (JSON.parse(message) as { method?: string }).method,
    );

    expect(methods.filter((method) => method === "thread/read")).toHaveLength(1);
    expect(methods.filter((method) => method === "thread/turns/list")).toHaveLength(2);
    expect(methods.filter((method) => method === "thread/items/list")).toHaveLength(2);
    expect(replay.messages.map((message) => message.text)).toEqual([
      "Hydrated after retry",
    ]);

    await client.close();
  });

  it("reads fresh archive eligibility metadata without hydrating history", async () => {
    MockTransport.readThreadResultByThreadId.set("archive-metadata", {
      thread: { id: "archive-metadata", name: "Old thread", cwd: "/repo/current-checkout", updatedAt: 1_777_500_000, isPinned: true, status: { type: "idle" } },
    });
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
    try {
      const summary = await client.readThreadSummary("archive-metadata");
      expect(summary).toMatchObject({ id: "archive-metadata", updatedAt: 1_777_500_000_000, isPinned: true, threadStatus: "idle" });
      expect(summary.linkedDirectories[0]?.path).toBe("/repo/current-checkout");
      const requests = MockTransport.instances.at(-1)!.sentMessages.map((message) => JSON.parse(message) as { method?: string; params?: unknown });
      expect(requests.find((request) => request.method === "thread/read")?.params).toEqual({ threadId: "archive-metadata", includeTurns: false });
      expect(requests.some((request) => ["thread/turns/list", "thread/items/list", "thread/resume"].includes(request.method ?? ""))).toBe(false);
    } finally { await client.close(); }
  });

  it("reads the persisted name without normalizing it as a display title", async () => {
    MockTransport.readThreadResultByThreadId.set("rename-metadata", {
      thread: { id: "rename-metadata", name: "Please fix the parser", preview: "Please fix the parser" },
    });
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
    try {
      expect((await client.readThreadSummary("rename-metadata")).title).toBe("Fix the parser");
      expect(await client.readThreadName("rename-metadata")).toBe("Please fix the parser");
      const requests = MockTransport.instances.at(-1)!.sentMessages.map((message) => JSON.parse(message) as { method?: string; params?: unknown });
      const reads = requests.filter((request) => request.method === "thread/read");
      expect(reads.map((request) => request.params)).toEqual([
        { threadId: "rename-metadata", includeTurns: false },
        { threadId: "rename-metadata", includeTurns: false },
      ]);
      expect(requests.some((request) => ["thread/turns/list", "thread/items/list", "thread/resume"].includes(request.method ?? ""))).toBe(false);
    } finally { await client.close(); }
  });

  it.each([null, undefined])("does not substitute a preview for an unset persisted name: %s", async (name) => {
    MockTransport.readThreadResultByThreadId.set("unnamed-metadata", {
      thread: { id: "unnamed-metadata", name, preview: "Please fix the parser" },
    });
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
    try {
      expect(await client.readThreadName("unnamed-metadata")).toBeUndefined();
    } finally { await client.close(); }
  });

  it("forwards metadata-only thread/read requests to Codex", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => []
    });

    const replay = await client.readThread({
      threadId: "thread-2",
      includeTurns: false
    });

    const transport = MockTransport.instances.at(-1);
    expect(transport).toBeDefined();

    const readRequest = transport!.sentMessages
      .map((message) => JSON.parse(message) as { method?: string; params?: unknown })
      .find((message) => message.method === "thread/read");

    expect(readRequest?.params).toMatchObject({
      threadId: "thread-2",
      includeTurns: false
    });
    expect(replay.entries).toEqual([]);
    expect(
      transport!.sentMessages.some((message) => {
        const method = (JSON.parse(message) as { method?: string }).method;
        return method === "thread/turns/list" || method === "thread/items/list";
      }),
    ).toBe(false);

    await client.close();
  });

  it("preserves image parts from Codex thread/read messages", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => []
    });

    const replay = await client.readThread({
      threadId: "thread-images"
    });
    const turn = {
      id: "turn-images",
      startedAt: 1_763_500_150_000
    };

    expect(replay.entries).toEqual([
      {
        type: "message",
        id: "item-image-1",
        role: "user",
        text: "Describe this image",
        createdAt: 1_763_500_150_000,
        parts: [
          {
            type: "text",
            text: "Describe this image"
          },
          {
            type: "image",
            url: "data:image/png;base64,aGVsbG8="
          }
        ],
        turn
      },
      {
        type: "message",
        id: "item-image-2",
        role: "user",
        text: "",
        createdAt: undefined,
        parts: [
          {
            type: "image",
            url: "https://example.com/thread-image.png",
            alt: "Thread image"
          }
        ],
        turn
      }
    ]);
    expect(replay.messages).toEqual([
      {
        id: "item-image-1",
        role: "user",
        text: "Describe this image",
        createdAt: 1_763_500_150_000,
        parts: [
          {
            type: "text",
            text: "Describe this image"
          },
          {
            type: "image",
            url: "data:image/png;base64,aGVsbG8="
          }
        ]
      },
      {
        id: "item-image-2",
        role: "user",
        text: "",
        createdAt: undefined,
        parts: [
          {
            type: "image",
            url: "https://example.com/thread-image.png",
            alt: "Thread image"
          }
        ]
      }
    ]);
    expect(replay.lastUserMessage).toBe("Describe this image");

    await client.close();
  });

  it("keeps repeated page opens distinct in old untimed history and shows the active search", async () => {
    const { extractThreadReplayFromReadResult } = await import("../codex-app-server/desktop-client");
    const open = { type: "webSearch", query: "", action: { type: "openPage", url: "https://example.org" } };
    const items = [{ ...open, id: "one" }, { ...open, id: "two" }, {
      type: "webSearch", id: "active", query: "legacy query", action: null, startedAtMs: 123,
    }];
    const live = items.flatMap((item) => buildLiveToolDetails(item, undefined, item.id === "active" ? "item/started" : "item/completed"));
    const replay = extractThreadReplayFromReadResult({ thread: { turns: [{ id: "turn", status: "inProgress", items }] } });
    const activity = replay.entries[0];
    const rows = (details: typeof live) => details.map(({ id, label }) => ({ id, label }));
    expect(activity?.type === "activity" && rows(activity.details)).toEqual(rows(live));
    expect(live.at(-1)?.label).toBe("Searching Web: legacy query");
  });

  it("preserves separate protocol messages for repeated image prompts and cited replies", async () => {
    const { extractThreadReplayFromReadResult } = await import("../codex-app-server/desktop-client");
    const items = ["first", "second"].flatMap((id) => [
      { id: `image-${id}`, type: "userMessage", content: [{ type: "image", fileId: "one-file" }] },
      { id: `reply-${id}`, type: "agentMessage", text: "Done", memoryCitation: { entries: [], threadIds: [id] } },
    ]);
    const replay = extractThreadReplayFromReadResult({ thread: { turns: [{ id: "turn", items }] } });
    expect(replay.messages.map((message) => message.id)).toEqual(items.map((item) => item.id));
    expect(replay.messages.filter((message) => message.role === "assistant")
      .map((message) => message.memoryCitation?.threadIds)).toEqual([["first"], ["second"]]);
  });

  it("does not revisit previous protocol messages when checking for legacy mirrors", async () => {
    const { ReplayConversationMessages } = await import("@pwragent/owner-core/codex-app-server/replay-conversation-messages");
    const replay = new ReplayConversationMessages();
    let textReads = 0;
    for (let i = 0; i < 32; i++) {
      replay.append({ id: String(i), role: "assistant", get text() { textReads++; return "Done"; } }, true);
    }
    expect(replay.messages).toHaveLength(32);
    expect(textReads).toBeLessThanOrEqual(32);
  });

  it("projects the lifecycle of all tools in a replay group independently of item order", async () => {
    const { extractThreadReplayFromReadResult } = await import("../codex-app-server/desktop-client");
    const search = { type: "webSearch", id: "s", query: "codex", startedAtMs: 0, completedAtMs: 30 };
    const command = { type: "commandExecution", id: "c", command: "pwd", startedAtMs: 10 };
    for (const commandEnd of [undefined, 20, 40]) {
      const cmd = { ...command, completedAtMs: commandEnd, status: commandEnd === undefined ? "inProgress" : "completed" };
      for (const items of [[search, cmd], [cmd, search]]) {
        const replay = extractThreadReplayFromReadResult({ thread: { turns: [{ id: "t", status: "inProgress", items }] } });
        const group = replay.entries[0];
        expect.soft(group?.type === "activity" && [group.status, group.startedAtMs, group.completedAtMs]).toEqual([
          commandEnd === undefined ? "in_progress" : "completed", 0,
          commandEnd === undefined ? undefined : Math.max(search.completedAtMs, commandEnd),
        ]);
      }
    }
  });

  it.each(["inline", "hydrated"])("preserves 0.174 transcript items in %s history", async (source) => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const threadId = "transcript-0174";
    const turnId = "revision-turn";
    const memoryCitation = {
      entries: [{ path: "MEMORY.md", lineStart: 2, lineEnd: 5, note: "Prior decision" }],
      threadIds: ["earlier-thread"],
    };
    const items = [
      { type: "userMessage", id: "image", content: [{ type: "image", fileId: "file-A" }] },
      { type: "agentMessage", id: "draft", text: "First draft" },
      { type: "hookPrompt", id: "hook", fragments: [
        { text: "Revise the draft", hookRunId: "run-1" },
        { text: "Include sources", hookRunId: "run-2" },
      ] },
      { type: "webSearch", id: "search", query: "third", action: { type: "search", queries: ["first", "second"], query: "first" } },
      { type: "webSearch", id: "open", query: "", action: { type: "openPage", url: "https://example.org" } },
      { type: "webSearch", id: "find", query: "", action: { type: "findInPage", url: "https://example.org", pattern: "needle" } },
      { type: "agentMessage", id: "revision", text: "Revised answer", memoryCitation },
    ];
    const times = (index: number) => ({ startedAtMs: 1000 + index * 10, completedAtMs: 1004 + index * 10 });
    const turn = { id: turnId, status: "completed", startedAt: 1, completedAt: 2 };
    if (source === "inline") {
      MockTransport.readThreadResultByThreadId.set(threadId, {
        thread: { turns: [{ ...turn, items: items.map((item, i) => ({ ...item, ...times(i) })) }] },
      });
    } else {
      MockTransport.readThreadResultByThreadId.set(threadId, { thread: { turns: [] } });
      MockTransport.threadTurnsListResultByRequest.set(`${threadId}:`, {
        data: [{ ...turn, itemsView: "notLoaded", items: [] }], nextCursor: null,
      });
      MockTransport.threadItemsListResultByRequest.set(`${threadId}:${turnId}:`, {
        data: items.map((item, i) => ({ turnId, item, ...times(i) })), nextCursor: null,
      });
    }
    const client = new CodexAppServerClient();
    try {
      const replay = await client.readThread({ threadId });
      expect.soft(replay.messages.map(({ id }) => id)).toEqual(["image", "draft", "revision"]);
      expect.soft(replay.messages[0]?.parts).toMatchObject([{ type: "image", unavailableReason: expect.stringContaining("file-A") }]);
      expect.soft(replay.messages.at(-1)).toMatchObject({ createdAt: 1060, memoryCitation });
      expect.soft(replay.entries.map((entry) => entry.createdAt)).toEqual([1000, 1010, 1020, 1030, 1060]);
      expect.soft(replay.entries.find((entry) => entry.id === "hook")).toMatchObject({
        type: "activity", summary: "Hook prompt", details: [
          { hookRunId: "run-1", markdown: "Revise the draft" }, { hookRunId: "run-2", markdown: "Include sources" },
        ],
      });
      const searchItems = items.slice(3, 6);
      const activity = replay.entries.find((entry) => entry.type === "activity" && entry.details[0]?.id === "search");
      const labels = activity?.type === "activity" ? activity.details.map(({ label }) => label) : [];
      expect.soft(labels).toEqual([
        "Searched Web (4ms): first, second, third", expect.stringMatching(/Opened page.*example.org/),
        expect.stringMatching(/Searched page.*needle.*example.org/),
      ]);
      const live = searchItems.flatMap((item, i) => buildLiveToolDetails({ ...item, ...times(i + 3) }, undefined, "item/completed"));
      expect.soft(labels).toEqual(live.map(({ label }) => label));
      expect.soft(activity?.type === "activity" && activity.summary).toBe(summarizeLiveActivity(live));
    } finally {
      await client.close();
    }
  });

  it("projects native imageView history into local image placeholders for safe materialization", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const file = path.join(os.tmpdir(), "native (v1)#100%.png");
    const item = { type: "imageView", id: "native-view", path: file } satisfies ThreadItem;
    MockTransport.readThreadResultByThreadId.set("thread-native-image", {
      thread: { turns: [{ id: "native-turn", items: [item] }] },
    });
    const client = new CodexAppServerClient();
    try {
      const replay = await client.readThread({ threadId: "thread-native-image" });
      expect(replay.entries).toEqual([expect.objectContaining({ type: "activity", details: [expect.objectContaining({
        id: item.id, label: `View image: ${file}`,
        images: [{ type: "image", url: pathToFileURL(file).toString(), sourceUrl: pathToFileURL(file).toString(), alt: path.basename(file) }],
      })] })]);
    } finally {
      await client.close();
    }
  });

  it("keeps distinct native image views of the same path in replay", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const file = path.join(os.tmpdir(), "screenshot.png");
    const items = ["before", "after"].map((id) => ({ type: "imageView", id, path: file } satisfies ThreadItem));
    MockTransport.readThreadResultByThreadId.set("thread-repeated-image", {
      thread: { turns: [{ id: "image-turn", items }] },
    });
    const client = new CodexAppServerClient();
    try {
      const replay = await client.readThread({ threadId: "thread-repeated-image" });
      expect(replay.entries).toEqual([expect.objectContaining({ type: "activity", details: items.map((item) =>
        expect.objectContaining({ id: item.id, label: `View image: ${file}`, images: [{
          type: "image", url: pathToFileURL(file).toString(), sourceUrl: pathToFileURL(file).toString(), alt: path.basename(file),
        }] }),
      ) })]);
    } finally {
      await client.close();
    }
  });

  it("attaches custom tool output images to the final assistant message", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const imageUrl = "data:image/jpeg;base64,AQID";
    MockTransport.readThreadResultByThreadId.set("thread-custom-tool-image", {
      thread: {
        turns: [
          {
            id: "turn-custom-tool-image",
            startedAt: 1_763_500_150,
            items: [
              {
                type: "userMessage",
                id: "user-message",
                text: "Show the most recent screenshot.",
              },
              {
                type: "agentMessage",
                id: "assistant-commentary",
                phase: "commentary",
                text: "I found the screenshot.",
              },
              {
                type: "response_item",
                payload: {
                  type: "custom_tool_call_output",
                  call_id: "call-screenshot",
                  output: [
                    { type: "input_text", text: "PwrSnap screenshot" },
                    { type: "input_image", image_url: imageUrl },
                  ],
                },
              },
              {
                type: "agentMessage",
                id: "assistant-final",
                phase: "final_answer",
                text: "There it is.",
              },
            ],
          },
        ],
      },
    });

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    const replay = await client.readThread({ threadId: "thread-custom-tool-image" });
    const finalEntry = replay.entries.find(
      (entry) => entry.type === "message" && entry.id === "assistant-final",
    );
    const finalMessage = replay.messages.find((message) => message.id === "assistant-final");

    expect(finalEntry).toMatchObject({
      type: "message",
      role: "assistant",
      text: "There it is.",
      parts: [
        { type: "text", text: "There it is." },
        { type: "image", url: imageUrl },
      ],
    });
    expect(finalMessage).toMatchObject({
      role: "assistant",
      text: "There it is.",
      parts: [
        { type: "text", text: "There it is." },
        { type: "image", url: imageUrl },
      ],
    });
    expect(replay.entries).not.toContainEqual(expect.objectContaining({
      id: "assistant-commentary",
      parts: expect.arrayContaining([{ type: "image", url: imageUrl }]),
    }));

    await client.close();
  });

  it("attaches direct MCP image content to the final assistant message", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const imageUrl = "data:image/webp;base64,AQID";
    MockTransport.readThreadResultByThreadId.set("thread-direct-mcp-image", {
      thread: {
        turns: [
          {
            id: "turn-direct-mcp-image",
            startedAt: 1_763_500_150,
            items: [
              {
                type: "mcpToolCall",
                id: "mcp-direct-image",
                server: "image-tools",
                tool: "fetch_image",
                status: "completed",
                result: {
                  content: [
                    {
                      type: "image",
                      mimeType: "image/webp",
                      data: "AQID",
                    },
                  ],
                },
              },
              {
                type: "agentMessage",
                id: "assistant-final",
                phase: "final_answer",
                text: "Here is the image.",
              },
            ],
          },
        ],
      },
    });

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    const replay = await client.readThread({ threadId: "thread-direct-mcp-image" });
    const activity = replay.entries.find((entry) => entry.type === "activity");
    const finalEntry = replay.entries.find(
      (entry) => entry.type === "message" && entry.id === "assistant-final",
    );

    expect(activity).toMatchObject({
      type: "activity",
      details: [
        expect.objectContaining({
          id: "mcp-direct-image",
          images: [
            {
              type: "image",
              url: imageUrl,
              alt: "image-tools/fetch_image result",
            },
          ],
        }),
      ],
    });
    expect(finalEntry).toMatchObject({
      type: "message",
      role: "assistant",
      text: "Here is the image.",
      parts: [
        { type: "text", text: "Here is the image." },
        {
          type: "image",
          url: imageUrl,
          alt: "image-tools/fetch_image result",
        },
      ],
    });

    await client.close();
  });

  it("extracts Codex Browser Use _meta from replayed mcpToolCall items without deduplicating repeated labels", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const previewUrl =
      "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==";
    MockTransport.readThreadResultByThreadId.set("thread-browser-use-replay", {
      thread: {
        turns: [
          {
            id: "turn-browser-use",
            startedAt: 1_763_500_200,
            items: [
              {
                type: "mcpToolCall",
                id: "browser-call-1",
                server: "node_repl",
                tool: "js",
                status: "completed",
                result: {
                  content: [{ type: "text", text: "navigated" }],
                  _meta: {
                    "codex/browserUse": true,
                    "codex/toolSurface": {
                      kind: "browserUse",
                      backend: "iab",
                      browserId: "iab",
                      history: { provider: "iab", browser_id: "iab", screenshot: true },
                    },
                    browser_use: { url: "http://localhost:3000/checkout" },
                  },
                },
              },
              {
                type: "mcpToolCall",
                id: "browser-call-2",
                server: "node_repl",
                tool: "js",
                status: "completed",
                result: {
                  content: [{ type: "text", text: "verified" }],
                  _meta: {
                    "codex/browserUse": true,
                    "codex/toolSurface": {
                      kind: "browserUse",
                      backend: "iab",
                      browserId: "iab",
                      screenshot: {
                        url: previewUrl,
                        tabId: "1",
                        pageUrl: "http://localhost:3000/checkout",
                        canPersist: true,
                      },
                      history: {
                        provider: "iab",
                        browser_id: "iab",
                        screenshot: true,
                        handoff: { tabId: "1", providerTabId: "tab-1", reason: "authentication" },
                      },
                    },
                    browser_use: { url: "http://localhost:3000/checkout" },
                  },
                },
              },
              {
                type: "agentMessage",
                id: "browser-complete-1",
                phase: "commentary",
                text: '::browser-complete{title="Paused for a sign-in code"}',
              },
            ],
          },
        ],
      },
    });

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    const replay = await client.readThread({ threadId: "thread-browser-use-replay" });
    const activity = replay.entries.find((entry) => entry.type === "activity");
    expect(activity).toMatchObject({
      type: "activity",
      summary: "Paused for sign-in",
      details: [
        expect.objectContaining({
          id: "browser-call-1",
          label: "In-app browser · localhost:3000/checkout",
          browserUse: {
            backend: "iab",
            browserId: "iab",
            url: "http://localhost:3000/checkout",
          },
        }),
        expect.objectContaining({
          id: "browser-call-2",
          label: "In-app browser · localhost:3000/checkout",
          browserUse: {
            backend: "iab",
            browserId: "iab",
            url: "http://localhost:3000/checkout",
            tabId: "1",
            handoffReason: "authentication",
            screenshotUrl: previewUrl,
          },
        }),
      ],
    });
    expect(replay.entries.some((entry) => entry.id === "browser-complete-1")).toBe(true);

    await client.close();
  });

  it("unwraps JSON-serialized cua_repl _meta and keeps auxiliary browser batch tools out of the summary prefix", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const previewUrl =
      "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==";
    MockTransport.readThreadResultByThreadId.set("thread-wrapped-browser-use-replay", {
      thread: {
        turns: [
          {
            id: "turn-wrapped-browser-use",
            startedAt: 1_763_500_200,
            items: [
              {
                type: "mcpToolCall",
                id: "summary-call",
                server: "codex_app",
                tool: "update_running_summary",
                status: "completed",
                result: { content: [{ type: "text", text: "Running summary updated." }] },
              },
              {
                type: "mcpToolCall",
                id: "chrome-probe-failed",
                server: "cua_repl",
                tool: "js",
                status: "failed",
                arguments: { title: "Opening Example Domain" },
                result: {
                  content: [{ type: "text", text: "Browser is not available: chrome" }],
                  _meta: { "codex/telemetry": { error_code: "browser_error" } },
                },
              },
              {
                type: "mcpToolCall",
                id: "iab-open-call",
                server: "cua_repl",
                tool: "js",
                status: "failed",
                arguments: { title: "Opening page in browser" },
                result: {
                  content: [{ type: "text", text: "tab is not defined" }],
                  _meta: {
                    "codex/browserUse": true,
                    "codex/toolSurface": {
                      kind: "browserUse",
                      backend: "iab",
                      browserId: "3",
                      history: { provider: "iab", browser_id: "3" },
                    },
                    browser_use: { url: "https://example.com/" },
                  },
                },
              },
              {
                type: "mcpToolCall",
                id: "iab-inspect-wrapped",
                server: "cua_repl",
                tool: "js",
                status: "completed",
                arguments: { title: "Inspecting page content" },
                result: {
                  _meta: null,
                  content: [
                    {
                      type: "text",
                      text: JSON.stringify({
                        content: [{ type: "text", text: "Browser tab: 1" }],
                        isError: false,
                        _meta: {
                          "codex/browserUse": true,
                          "codex/toolSurface": {
                            kind: "browserUse",
                            backend: "iab",
                            browserId: "3",
                            history: { provider: "iab", browser_id: "3", screenshot: true },
                            screenshot: {
                              canPersist: true,
                              pageUrl: "https://example.com",
                              tabId: "1",
                              url: previewUrl,
                            },
                          },
                          browser_use: { url: "https://example.com/" },
                        },
                      }),
                    },
                  ],
                },
              },
            ],
          },
        ],
      },
    });

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    const replay = await client.readThread({ threadId: "thread-wrapped-browser-use-replay" });
    const activity = replay.entries.find((entry) => entry.type === "activity");
    expect(activity?.summary).toBe("Browsed example.com");
    const wrappedDetail = activity?.details.find((detail) => detail.id === "iab-inspect-wrapped");
    expect(wrappedDetail?.browserUse).toEqual({
      backend: "iab",
      browserId: "3",
      url: "https://example.com/",
      tabId: "1",
      screenshotUrl: previewUrl,
    });

    await client.close();
  });

  it("renders JSON-wrapped MCP image results and attaches them to the final message", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const imageUrl = "data:image/webp;base64,AQID";
    MockTransport.readThreadResultByThreadId.set("thread-wrapped-mcp-image", {
      thread: {
        turns: [
          {
            id: "turn-wrapped-mcp-image",
            startedAt: 1_763_500_150,
            items: [
              {
                type: "mcpToolCall",
                id: "mcp-wrapped-image",
                server: "image-tools",
                tool: "fetch_image",
                status: "completed",
                result: {
                  content: [
                    {
                      type: "text",
                      text: JSON.stringify({
                        content: [
                          {
                            type: "image",
                            mimeType: "image/webp",
                            data: "AQID",
                          },
                        ],
                      }),
                    },
                  ],
                },
              },
              {
                type: "agentMessage",
                id: "assistant-final",
                phase: "final_answer",
                text: "Here is the image.",
              },
            ],
          },
        ],
      },
    });

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    const replay = await client.readThread({ threadId: "thread-wrapped-mcp-image" });
    const activity = replay.entries.find((entry) => entry.type === "activity");
    const finalEntry = replay.entries.find(
      (entry) => entry.type === "message" && entry.id === "assistant-final",
    );

    expect(activity).toMatchObject({
      type: "activity",
      details: [
        expect.objectContaining({
          id: "mcp-wrapped-image",
          images: [
            expect.objectContaining({ type: "image", url: imageUrl }),
          ],
        }),
      ],
    });
    expect(finalEntry).toMatchObject({
      type: "message",
      role: "assistant",
      parts: [
        { type: "text", text: "Here is the image." },
        { type: "image", url: imageUrl },
      ],
    });

    await client.close();
  });

  // PwrSnap before 1.3. The desktop shows the part as unavailable.
  it("keeps legacy PwrSnap loopback exports from MCP results as image parts", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const imageUrl =
      "http://127.0.0.1:51729/media?grant=signed-image&signature=signed-media";
    MockTransport.readThreadResultByThreadId.set("thread-mcp-image", {
      thread: {
        turns: [
          {
            id: "turn-mcp-image",
            startedAt: 1_763_500_150,
            items: [
              {
                type: "mcpToolCall",
                id: "mcp-export",
                server: "pwrsnap",
                tool: "pwrsnap_capture_export",
                status: "completed",
                result: {
                  structuredContent: {
                    signedUrl: imageUrl,
                    mimeType: "image/jpeg",
                    variant: "composite",
                  },
                },
              },
              {
                type: "agentMessage",
                id: "assistant-final",
                phase: "final_answer",
                text: "There it is.",
              },
            ],
          },
        ],
      },
    });

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    const replay = await client.readThread({ threadId: "thread-mcp-image" });
    const finalEntry = replay.entries.find(
      (entry) => entry.type === "message" && entry.id === "assistant-final",
    );

    expect(finalEntry).toMatchObject({
      type: "message",
      role: "assistant",
      text: "There it is.",
      parts: [
        { type: "text", text: "There it is." },
        { type: "image", url: imageUrl },
      ],
    });

    await client.close();
  });

  it.each(["direct", "code-mode", "gateway"])("projects %s PwrSnap resource links once in their activity row", async (shape) => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const imageUrl = "pwrsnap://capture/example/composite";
    MockTransport.readThreadResultByThreadId.set("thread-mcp-resource-link", {
      thread: {
        turns: [
          {
            id: "turn-mcp-resource-link",
            startedAt: 1_763_500_150,
            items: [
              {
                type: "mcpToolCall",
                id: "mcp-capture-resource",
                server: "pwrsnap",
                tool: "pwrsnap_capture_resource",
                status: "completed",
                result: {
                  structuredContent: {
                    resourceUri: imageUrl,
                    mimeType: "image/png",
                    widthPx: 2_880,
                    heightPx: 1_920,
                  },
                  content: [
                    {
                      type: "text",
                      text: "PwrSnap capture resource.",
                    },
                    {
                      type: "resource_link",
                      uri: imageUrl,
                      name: "composite capture",
                      mimeType: "image/png",
                      size: 10,
                    },
                    // Not images, or not PwrSnap's: never transcript images.
                    {
                      type: "resource_link",
                      uri: "pwrsnap://sizzle/project/preview/render",
                      name: "preview",
                      mimeType: "video/mp4",
                    },
                    {
                      type: "resource_link",
                      uri: "https://example.com/capture.png",
                      name: "elsewhere",
                      mimeType: "image/png",
                    },
                  ],
                },
              },
              {
                type: "agentMessage",
                id: "assistant-final",
                phase: "final_answer",
                text: "There it is.",
              },
            ],
          },
        ],
      },
    });

    const fixture = MockTransport.readThreadResultByThreadId.get("thread-mcp-resource-link") as {
      thread: { turns: Array<{ items: Array<Record<string, unknown>> }> };
    };
    const item = fixture.thread.turns[0]!.items[0]!;
    if (shape === "code-mode") {
      item.result = { content: [{ type: "text", text: JSON.stringify(item.result) }] };
    } else if (shape === "gateway") {
      item.contentItems = [{ type: "inputText", text: JSON.stringify({
        source: { connectionId: "pwrsnap" }, result: item.result,
      }) }];
      item.type = "dynamicToolCall";
      item.tool = "call_mcp_tool";
      delete item.result;
    }

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    const replay = await client.readThread({ threadId: "thread-mcp-resource-link" });
    const finalEntry = replay.entries.find(
      (entry) => entry.type === "message" && entry.id === "assistant-final",
    );
    const finalMessage = replay.messages.find((message) => message.id === "assistant-final");

    const activity = replay.entries.find((entry) => entry.type === "activity");
    expect(activity?.type === "activity" ? activity.details.flatMap((detail) => detail.images ?? []) : [])
      .toEqual([{ type: "image", url: imageUrl, alt: "composite capture" }]);
    // Reopening a turn preserves the same activity image, without copying it
    // to the final answer as another inline preview.
    expect(finalEntry?.type === "message" ? finalEntry.parts?.filter((part) => part.type === "image") ?? [] : [])
      .toEqual([]);
    expect(finalMessage?.parts?.filter((part) => part.type === "image") ?? []).toEqual([]);

    await client.close();
  });

  it("attaches images embedded in MCP resource result text to the final assistant message", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const imageBlob = "AQID";
    MockTransport.readThreadResultByThreadId.set("thread-mcp-resource-image", {
      thread: {
        turns: [
          {
            id: "turn-mcp-resource-image",
            startedAt: 1_763_500_150,
            items: [
              {
                type: "mcpToolCall",
                id: "mcp-resource",
                server: "pwrsnap",
                tool: "read_mcp_resource",
                status: "completed",
                result: {
                  content: [
                    {
                      type: "text",
                      text: JSON.stringify({
                        contents: [
                          {
                            uri: "pwrsnap://capture/example/composite",
                            mimeType: "image/jpeg",
                            blob: imageBlob,
                          },
                        ],
                      }),
                    },
                  ],
                },
              },
              {
                type: "agentMessage",
                id: "assistant-final",
                phase: "final_answer",
                text: "Shown.",
              },
            ],
          },
        ],
      },
    });

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    const replay = await client.readThread({ threadId: "thread-mcp-resource-image" });
    const finalEntry = replay.entries.find(
      (entry) => entry.type === "message" && entry.id === "assistant-final",
    );
    const finalMessage = replay.messages.find((message) => message.id === "assistant-final");

    expect(finalEntry).toMatchObject({
      type: "message",
      role: "assistant",
      text: "Shown.",
      parts: [
        { type: "text", text: "Shown." },
        { type: "image", url: "data:image/jpeg;base64,AQID" },
      ],
    });
    expect(finalMessage).toMatchObject({
      role: "assistant",
      text: "Shown.",
      parts: [
        { type: "text", text: "Shown." },
        { type: "image", url: "data:image/jpeg;base64,AQID" },
      ],
    });

    await client.close();
  });

  it("deduplicates Codex raw event user messages when a response item carries the image", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.readThreadResultByThreadId.set("thread-raw-image-events", {
      events: [
        {
          type: "response_item",
          timestamp: "2026-05-30T23:37:32.719Z",
          payload: {
            type: "message",
            role: "user",
            content: [
              {
                type: "input_text",
                text: "What's in this image?",
              },
              {
                type: "input_text",
                text: "<image name=[Image #1]>",
              },
              {
                type: "input_image",
                image_url: "data:image/png;base64,AQID",
              },
              {
                type: "input_text",
                text: "</image>",
              },
            ],
          },
        },
        {
          type: "event_msg",
          timestamp: "2026-05-30T23:37:32.720Z",
          payload: {
            type: "user_message",
            message: "What's in this image?",
            images: [],
            local_images: ["/tmp/materialized.png"],
            text_elements: [],
          },
        },
        {
          type: "event_msg",
          timestamp: "2026-05-30T23:37:37.556Z",
          payload: {
            type: "agent_message",
            message: "The image shows the PwrAgent desktop app.",
            phase: "final_answer",
          },
        },
        {
          type: "response_item",
          timestamp: "2026-05-30T23:37:37.556Z",
          payload: {
            type: "message",
            role: "assistant",
            phase: "final_answer",
            content: [
              {
                type: "output_text",
                text: "The image shows the PwrAgent desktop app.",
              },
            ],
          },
        },
      ],
    });

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    const replay = await client.readThread({
      threadId: "thread-raw-image-events",
    });

    expect(replay.entries.map((entry) => `${entry.type}:${entry.id}`)).toEqual([
      "message:message-1",
      "message:message-2",
    ]);
    expect(replay.messages.map((message) => `${message.role}:${message.text}`)).toEqual([
      "user:What's in this image?",
      "assistant:The image shows the PwrAgent desktop app.",
    ]);
    expect(replay.entries).toMatchObject([
      {
        type: "message",
        role: "user",
        text: "What's in this image?",
        parts: [
          { type: "text", text: "What's in this image?" },
          { type: "image", url: "data:image/png;base64,AQID" },
        ],
      },
      {
        type: "message",
        role: "assistant",
        text: "The image shows the PwrAgent desktop app.",
      },
    ]);

    await client.close();
  });

  it("keeps distinct same-text image prompts with different image sources", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.readThreadResultByThreadId.set("thread-distinct-image-prompts", {
      events: [
        {
          type: "response_item",
          timestamp: "2026-05-30T23:37:32.719Z",
          payload: {
            type: "message",
            role: "user",
            content: [
              { type: "input_text", text: "What's in this image?" },
              { type: "input_image", image_url: "data:image/png;base64,AQID" },
            ],
          },
        },
        {
          type: "response_item",
          timestamp: "2026-05-30T23:37:32.720Z",
          payload: {
            type: "message",
            role: "user",
            content: [
              { type: "input_text", text: "What's in this image?" },
              { type: "input_image", image_url: "data:image/png;base64,BAUG" },
            ],
          },
        },
      ],
    });

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    const replay = await client.readThread({
      threadId: "thread-distinct-image-prompts",
    });

    expect(replay.messages).toMatchObject([
      {
        role: "user",
        text: "What's in this image?",
        parts: [
          { type: "text", text: "What's in this image?" },
          { type: "image", url: "data:image/png;base64,AQID" },
        ],
      },
      {
        role: "user",
        text: "What's in this image?",
        parts: [
          { type: "text", text: "What's in this image?" },
          { type: "image", url: "data:image/png;base64,BAUG" },
        ],
      },
    ]);
    expect(replay.entries).toHaveLength(2);

    await client.close();
  });

  it("restores token usage activity from Codex rollout token_count events", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.readThreadResultByThreadId.set("thread-token-count-events", {
      events: [
        {
          type: "event_msg",
          timestamp: "2026-05-31T16:51:41.062Z",
          payload: {
            type: "agent_message",
            message: "Done.",
            phase: "final_answer",
          },
        },
        {
          type: "event_msg",
          timestamp: "2026-05-31T16:51:41.079Z",
          payload: {
            type: "token_count",
            info: {
              last_token_usage: {
                input_tokens: 21_743,
                cached_input_tokens: 4_480,
                output_tokens: 148,
                reasoning_output_tokens: 0,
                total_tokens: 21_891,
              },
            },
          },
        },
      ],
    });

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    const replay = await client.readThread({
      threadId: "thread-token-count-events",
    });

    expect(replay.entries).toMatchObject([
      {
        type: "message",
        role: "assistant",
        text: "Done.",
      },
      {
        type: "activity",
        id: "live-token-usage-1780246301079",
        summary: "Latest request usage: 17,263 uncached in · 4,480 cached · 148 out",
        status: "completed",
      },
    ]);
    const usage = replay.entries[1];
    expect(usage?.type === "activity" ? usage.usageLine : undefined).toMatchObject({
      threadId: "thread-token-count-events",
      priceStatus: "unpriced",
      priceUnavailableReason: "missing-model",
    });

    await client.close();
  });

  it("prices Codex rollout token_count events from turn_context model metadata", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.readThreadResultByThreadId.set("thread-token-count-priced", {
      events: [
        {
          type: "turn_context",
          timestamp: "2026-06-16T13:26:02.690Z",
          payload: {
            turn_id: "turn-1",
            model: "gpt-5.5",
            collaboration_mode: {
              mode: "default",
              settings: {
                model: "gpt-5.5",
                reasoning_effort: "high",
              },
            },
          },
        },
        {
          type: "event_msg",
          timestamp: "2026-06-16T13:26:25.826Z",
          payload: {
            type: "token_count",
            info: {
              last_token_usage: {
                input_tokens: 40_740,
                cached_input_tokens: 39_808,
                output_tokens: 27,
                reasoning_output_tokens: 10,
                total_tokens: 40_777,
              },
              total_token_usage: {
                input_tokens: 80_972,
                cached_input_tokens: 42_240,
                output_tokens: 515,
                reasoning_output_tokens: 339,
                total_tokens: 81_487,
              },
              model_context_window: 258_400,
            },
          },
        },
      ],
    });

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    const replay = await client.readThread({
      threadId: "thread-token-count-priced",
    });

    expect(replay.entries).toMatchObject([
      {
        type: "activity",
        id: "live-token-usage-1781616385826",
        summary:
          "Latest request usage: 932 uncached in · 39,808 cached · 27 out (10 reasoning) · $0.026 list price",
        status: "completed",
      },
    ]);
    const usage = replay.entries[0];
    expect(
      usage?.type === "activity"
        ? usage.details.find((detail) => detail.id.endsWith("-output-cost"))?.label
        : undefined,
    ).toBe("Output cost: 37 tokens at $30.00/M = $0.002");
    expect(usage?.type === "activity" ? usage.details.at(-1)?.label : undefined).toBe(
      "Cost: $0.026 list price for GPT-5.5 Standard",
    );
    expect(usage?.type === "activity" ? usage.usageLine : undefined).toMatchObject({
      threadId: "thread-token-count-priced",
      model: "gpt-5.5",
      priceStatus: "priced",
      reasoningEffort: "high",
    });

    await client.close();
  });

  it("prices a single Astra request above 272K at the long-context rate", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.readThreadResultByThreadId.set("thread-astra-long-request", {
      events: [
        {
          type: "turn_context",
          timestamp: "2026-09-04T12:00:00.000Z",
          payload: {
            turn_id: "turn-1",
            model: "gpt-6-astra",
          },
        },
        {
          type: "event_msg",
          timestamp: "2026-09-04T12:00:10.000Z",
          payload: {
            type: "token_count",
            info: {
              last_token_usage: {
                input_tokens: 272_001,
                cache_write_input_tokens: 20_000,
                cached_input_tokens: 72_001,
                output_tokens: 100_000,
                reasoning_output_tokens: 0,
                total_tokens: 372_001,
              },
            },
          },
        },
      ],
    });

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    const replay = await client.readThread({
      threadId: "thread-astra-long-request",
    });
    const usage = replay.entries.find(
      (entry) => entry.type === "activity" && entry.usageLine,
    );

    expect(usage?.type === "activity" ? usage.usageLine : undefined).toMatchObject({
      cacheWriteInputCostMicros: 500_000,
      cacheWriteInputTokens: 20_000,
      cachedInputCostMicros: 144_002,
      priceStatus: "priced",
      pricingRateId: "openai:2026-09-04:gpt-6-astra:standard:input-gt-272k",
      totalCostMicros: 11_744_002,
      uncachedInputCostMicros: 3_600_000,
    });
    expect(usage?.type === "activity" ? usage.summary : undefined).toContain(
      "20,000 cache writes",
    );
    expect(
      usage?.type === "activity"
        ? usage.details.map((detail) => detail.label)
        : [],
    ).toContain("Cache write cost: 20,000 tokens at $25.00/M = $0.50");

    await client.close();
  });

  it("prices token_count entries with each turn's own model metadata", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.readThreadResultByThreadId.set("thread-token-count-model-switch", {
      thread: {
        id: "thread-token-count-model-switch",
        turns: [
          {
            id: "turn-gpt-55",
            status: "completed",
            startedAt: 1_781_616_000,
            completedAt: 1_781_616_020,
            items: [
              {
                type: "turn_context",
                id: "context-gpt-55",
                model: "gpt-5.5",
              },
              {
                type: "token_count",
                id: "usage-gpt-55",
                info: {
                  last_token_usage: {
                    input_tokens: 1_000_000,
                    cached_input_tokens: 0,
                    output_tokens: 0,
                    total_tokens: 1_000_000,
                  },
                },
              },
            ],
          },
          {
            id: "turn-gpt-54",
            status: "completed",
            startedAt: 1_781_616_060,
            completedAt: 1_781_616_085,
            items: [
              {
                type: "turn_context",
                id: "context-gpt-54",
                model: "gpt-5.4",
              },
              {
                type: "token_count",
                id: "usage-gpt-54",
                info: {
                  last_token_usage: {
                    input_tokens: 1_000_000,
                    cached_input_tokens: 0,
                    output_tokens: 0,
                    total_tokens: 1_000_000,
                  },
                },
              },
            ],
          },
        ],
      },
    });

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    const replay = await client.readThread({
      threadId: "thread-token-count-model-switch",
    });

    const usageEntries = replay.entries.filter(
      (entry): entry is Extract<typeof entry, { type: "activity" }> =>
        entry.type === "activity" && entry.usageLine !== undefined,
    );
    expect(usageEntries.map((entry) => entry.usageLine?.model)).toEqual([
      "gpt-5.5",
      "gpt-5.4",
    ]);
    expect(usageEntries.map((entry) => entry.usageLine?.totalCostMicros)).toEqual([
      5_000_000,
      2_500_000,
    ]);
    expect(
      usageEntries.map((entry) => ({
        completedAt: entry.usageLine?.completedAt,
        startedAt: entry.usageLine?.startedAt,
      })),
    ).toEqual([
      {
        completedAt: 1_781_616_020_000,
        startedAt: 1_781_616_000_000,
      },
      {
        completedAt: 1_781_616_085_000,
        startedAt: 1_781_616_060_000,
      },
    ]);
    expect(usageEntries.map((entry) => entry.details.at(-1)?.label)).toEqual([
      "Cost: $5.00 list price for GPT-5.5 Standard",
      "Cost: $2.50 list price for GPT-5.4 Standard",
    ]);

    await client.close();
  });

  it("does not price a turn by borrowing another turn's model metadata", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.readThreadResultByThreadId.set("thread-token-count-missing-turn-context", {
      events: [
        {
          type: "turn_context",
          timestamp: "2026-06-16T13:26:02.690Z",
          payload: {
            turn_id: "unrelated-top-level-turn",
            model: "gpt-5.5",
          },
        },
      ],
      thread: {
        id: "thread-token-count-missing-turn-context",
        turns: [
          {
            id: "turn-with-context",
            status: "completed",
            startedAt: 1_781_616_000,
            items: [
              {
                type: "turn_context",
                id: "context-gpt-55",
                model: "gpt-5.5",
              },
              {
                type: "token_count",
                id: "usage-gpt-55",
                info: {
                  last_token_usage: {
                    input_tokens: 1_000,
                    cached_input_tokens: 0,
                    output_tokens: 0,
                    total_tokens: 1_000,
                  },
                },
              },
            ],
          },
          {
            id: "turn-without-context",
            status: "completed",
            startedAt: 1_781_616_060,
            items: [
              {
                type: "token_count",
                id: "usage-missing-model",
                info: {
                  last_token_usage: {
                    input_tokens: 1_000_000,
                    cached_input_tokens: 0,
                    output_tokens: 0,
                    total_tokens: 1_000_000,
                  },
                },
              },
            ],
          },
        ],
      },
    });

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    const replay = await client.readThread({
      threadId: "thread-token-count-missing-turn-context",
    });

    const usageEntries = replay.entries.filter(
      (entry): entry is Extract<typeof entry, { type: "activity" }> =>
        entry.type === "activity" && entry.usageLine !== undefined,
    );
    expect(usageEntries.map((entry) => entry.usageLine?.priceStatus)).toEqual([
      "priced",
      "unpriced",
    ]);
    expect(usageEntries[1]?.usageLine).toMatchObject({
      priceUnavailableReason: "missing-model",
      totalCostMicros: 0,
      turnId: "turn-without-context",
    });

    await client.close();
  });

  it("preserves local image fields from durable user message records", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.readThreadResultByThreadId.set("thread-local-image-records", {
      thread: {
        turns: [
          {
            id: "turn-local-image",
            startedAt: 1_763_500_300,
            items: [
              {
                type: "user_message",
                id: "user-local-image",
                message: "what's in this?",
                local_images: ["/tmp/materialized.png"],
              },
              {
                type: "agent_message",
                id: "assistant-final",
                phase: "final_answer",
                message: "It is a screenshot of PwrAgent.",
              },
            ],
          },
        ],
      },
    });

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    const replay = await client.readThread({
      threadId: "thread-local-image-records",
    });

    expect(replay.entries).toMatchObject([
      {
        type: "message",
        role: "user",
        text: "what's in this?",
        parts: [
          { type: "text", text: "what's in this?" },
          { type: "image", url: "file:///tmp/materialized.png" },
        ],
      },
      {
        type: "message",
        role: "assistant",
        text: "It is a screenshot of PwrAgent.",
      },
    ]);

    await client.close();
  });

  it("preserves durable localImage content parts after restart", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.readThreadResultByThreadId.set("thread-local-image-content", {
      thread: {
        turns: [
          {
            id: "turn-local-image-content",
            startedAt: 1_764_000_300,
            itemsView: "full",
            items: [
              {
                type: "userMessage",
                id: "user-local-image-content",
                content: [
                  {
                    type: "input_text",
                    text: "what's in this?",
                  },
                  {
                    type: "localImage",
                    path: "/Users/test/.pwragent/profiles/dev/state/image-inputs/materialized.png",
                  },
                ],
              },
              {
                type: "agentMessage",
                id: "assistant-local-image-content",
                phase: "final_answer",
                text: "It is a screenshot of PwrAgent.",
              },
            ],
          },
        ],
      },
    });

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    const replay = await client.readThread({
      threadId: "thread-local-image-content",
    });

    expect(replay.entries).toMatchObject([
      {
        type: "message",
        role: "user",
        text: "what's in this?",
        parts: [
          { type: "text", text: "what's in this?" },
          {
            type: "image",
            url: "file:///Users/test/.pwragent/profiles/dev/state/image-inputs/materialized.png",
          },
        ],
      },
      {
        type: "message",
        role: "assistant",
        text: "It is a screenshot of PwrAgent.",
      },
    ]);

    await client.close();
  });

  it("extracts structured plan items from thread/read", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.readThreadResultByThreadId.set("thread-plan-item", {
      thread: {
        turns: [
          {
            id: "turn-1",
            startedAt: 1_763_500_200,
            items: [
              {
                type: "userMessage",
                id: "item-1",
                content: [{ type: "text", text: "Plan the desktop transcript work." }]
              },
              {
                type: "plan",
                id: "plan-1",
                explanation: "Keep the transcript contract stable.",
                markdown: "## Final plan\n\nShip the transcript renderer in small steps.",
                steps: [
                  { step: "Normalize replay", status: "completed" },
                  { step: "Render live plan progress", status: "inProgress" }
                ]
              }
            ]
          }
        ]
      }
    });

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => []
    });

    const replay = await client.readThread({
      threadId: "thread-plan-item"
    });
    const turn = {
      id: "turn-1",
      startedAt: 1_763_500_200_000
    };

    expect(replay.entries).toEqual([
      {
        type: "message",
        id: "item-1",
        role: "user",
        text: "Plan the desktop transcript work.",
        createdAt: 1_763_500_200_000,
          parts: [
            {
              type: "text",
              text: "Plan the desktop transcript work."
            }
          ],
          turn
        },
      {
        type: "plan",
        id: "plan-1",
        createdAt: undefined,
        explanation: "Keep the transcript contract stable.",
        markdown: "## Final plan\n\nShip the transcript renderer in small steps.",
        steps: [
          { step: "Normalize replay", status: "completed" },
          { step: "Render live plan progress", status: "in_progress" }
        ],
        turn
      }
    ]);

    await client.close();
  });

  it("extracts rollout-style review events and suppresses hidden review prompts", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const reviewOutput = {
      findings: [],
      overall_correctness: "patch is correct",
      overall_explanation:
        "There are no staged, unstaged, or untracked code changes in the working tree to review.",
      overall_confidence_score: 0.98,
    };
    MockTransport.readThreadResultByThreadId.set("thread-rollout-review", {
      thread: {
        turns: [
          {
            id: "turn-review",
            status: "completed",
            startedAt: 1_763_509_850,
            items: [
              {
                type: "event_msg",
                id: "entered-review",
                payload: {
                  type: "entered_review_mode",
                  target: { type: "uncommittedChanges" },
                  user_facing_hint: "current changes",
                },
              },
              {
                type: "event_msg",
                id: "hidden-review-prompt",
                payload: {
                  type: "user_message",
                  message:
                    "Review the current code changes (staged, unstaged, and untracked files) and provide prioritized findings.",
                  images: [],
                  local_images: [],
                  text_elements: [],
                },
              },
              {
                type: "userMessage",
                id: "visible-review-steer",
                message: "Also check the desktop renderer path.",
              },
              {
                type: "response_item",
                id: "review-action",
                payload: {
                  type: "message",
                  role: "user",
                  content: [
                    {
                      type: "input_text",
                      text: "<user_action>\n<action>review</action>\n</user_action>",
                    },
                  ],
                },
              },
              {
                type: "event_msg",
                id: "exited-review",
                payload: {
                  type: "exited_review_mode",
                  review_output: reviewOutput,
                },
              },
              {
                type: "agentMessage",
                id: "review-answer",
                text: reviewOutput.overall_explanation,
              },
            ],
          },
        ],
      },
    });

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    const replay = await client.readThread({
      threadId: "thread-rollout-review",
    });
    const turn = {
      id: "turn-review",
      status: "completed",
      startedAt: 1_763_509_850_000,
    };

    expect(replay.entries).toEqual([
      {
        type: "review",
        id: "entered-review",
        review: "",
        displayText: "Review current changes",
        createdAt: 1_763_509_850_000,
        turn,
      },
      {
        type: "message",
        id: "visible-review-steer",
        role: "user",
        text: "Also check the desktop renderer path.",
        createdAt: undefined,
        turn,
      },
      {
        type: "review",
        id: "exited-review",
        review: reviewOutput.overall_explanation,
        output: reviewOutput,
        turn,
      },
    ]);
    expect(replay.messages).toEqual([
      expect.objectContaining({
        id: "visible-review-steer",
        role: "user",
        text: "Also check the desktop renderer path.",
      }),
    ]);

    await client.close();
  });

  it("suppresses assistant messages that duplicate plain exited review text", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.readThreadResultByThreadId.set("thread-plain-review", {
      thread: {
        turns: [
          {
            id: "turn-review",
            status: "completed",
            startedAt: 1_763_509_850,
            items: [
              {
                type: "event_msg",
                id: "exited-review",
                payload: {
                  type: "exited_review_mode",
                  review: "No findings. The branch comparison is ready to merge.",
                },
              },
              {
                type: "agentMessage",
                id: "review-answer",
                text: "No findings. The branch comparison is ready to merge.",
              },
            ],
          },
        ],
      },
    });

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    const replay = await client.readThread({
      threadId: "thread-plain-review",
    });

    expect(replay.entries).toEqual([
      expect.objectContaining({
        type: "review",
        id: "exited-review",
        review: "No findings. The branch comparison is ready to merge.",
      }),
    ]);
    expect(replay.messages).toEqual([]);

    await client.close();
  });

  it("merges review-shaped assistant findings into summary-only exited review events", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const reviewSummary =
      "The queued-review behavior introduces draft/attachment loss in realistic active-turn workflows.";
    const reviewText = `${reviewSummary}\n\nFull review comments:\n\n- [P2] Preserve the live draft after starting a queued review — /Users/fixture-user/.codex/worktrees/mp1febj4/PwrAgnt/apps/desktop/src/renderer/src/features/composer/Composer.tsx:1673-1677\n  When this path is reached from sendQueuedTurn, the user may already have started composing another reply while the review waited in the queue.`;
    MockTransport.readThreadResultByThreadId.set("thread-summary-review", {
      thread: {
        turns: [
          {
            id: "turn-review",
            status: "completed",
            startedAt: 1_763_509_850,
            items: [
              {
                type: "exitedReviewMode",
                id: "exited-review",
                review: reviewSummary,
              },
              {
                type: "agentMessage",
                id: "review-answer",
                text: reviewText,
                phase: null,
              },
            ],
          },
        ],
      },
    });

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    const replay = await client.readThread({
      threadId: "thread-summary-review",
    });

    expect(replay.entries).toEqual([
      expect.objectContaining({
        type: "review",
        id: "exited-review",
        review: reviewText,
      }),
    ]);
    expect(replay.messages).toEqual([]);

    await client.close();
  });

  it("suppresses explicitly marked inline review instructions without native review events", async () => {
    const { extractThreadReplayFromReadResult } = await import("../codex-app-server/desktop-client");
    const text = "<pwragent-inline-review-instructions>\nInspect this diff and report findings.\n</pwragent-inline-review-instructions>";
    const replay = extractThreadReplayFromReadResult({ thread: { turns: [{ id: "inline-turn", items: [
      { type: "userMessage", id: "internal", content: [{ type: "text", text }] },
      { type: "userMessage", id: "authored", content: [{ type: "text", text: `Explain this marker: ${text}` }] },
    ] }] } });
    expect(replay.entries.map((entry) => entry.id)).toEqual(["authored"]);
    expect(replay.messages.map((message) => message.id)).toEqual(["authored"]);
  });

  it.each([
    ["userMessage", "branch"], ["message", "branch"],
    ["userMessage", "pullRequest"], ["message", "pullRequest"],
  ])("suppresses native review instructions on replay with %s shape and %s target", async (type, target) => {
    const { extractThreadReplayFromReadResult } = await import("../codex-app-server/desktop-client");
    const text = target === "pullRequest" ? pullRequestReviewPrompt
      : "Review the code changes against the base branch 'origin/main'. The merge base commit for this comparison is abc123. Run git diff abc123 to inspect the changes relative to origin/main. Provide prioritized, actionable findings.";
    const replay = extractThreadReplayFromReadResult({ thread: { turns: [
      { id: "user-turn", items: [{ type: "userMessage", id: "authored", content: [{ type: "text", text }] }] },
      { id: "review-turn", items: [
        { type, role: "user", id: "generated", content: [{ type: "text", text }] },
        { type: "enteredReviewMode", id: "review", review: target === "pullRequest" ? text : "changes against 'origin/main'" },
        { type: "userMessage", id: "steer", content: [{ type: "text", text: "Review these code changes for security and provide prioritized findings." }] },
      ] },
    ] } });
    expect(replay.entries.map((entry) => entry.id)).toEqual(["authored", "review", "steer"]);
    expect(replay.messages.map((message) => message.id)).toEqual(["authored", "steer"]);
    expect(replay.entries.find((entry) => entry.id === "review")).toMatchObject({
      displayText: target === "pullRequest" ? `Review ${pullRequestReviewUrl}` : "Review changes against origin/main",
    });
  });

  it.each([
    ["pullRequest", true],
    ["pullRequest", false],
    ["branch", true],
    ["branch", false],
  ] as const)("suppresses split-turn native review prompts on replay (%s, inner first: %s)", async (target, innerFirst) => {
    const { extractThreadReplayFromReadResult } = await import("../codex-app-server/desktop-client");
    const text = target === "pullRequest" ? pullRequestReviewPrompt
      : "Review the code changes against the base branch 'origin/main'. The merge base commit for this comparison is abc123. Run git diff abc123 to inspect the changes relative to origin/main. Provide prioritized, actionable findings.";
    const innerTurn = {
      id: "inner-review-turn",
      rootTurnId: "outer-review-turn",
      status: "interrupted",
      items: [
        { type: "userMessage", id: "generated", content: [{ type: "text", text }] },
        { type: "userMessage", id: "sourced", origin: { kind: "messaging" }, content: [{ type: "text", text }] },
        { type: "userMessage", id: "steer", content: [{ type: "text", text: "Review these code changes for security and provide prioritized findings." }] },
        { type: "commandExecution", id: "cmd-1", command: "git diff", status: "completed" },
      ],
    };
    const outerTurn = {
      id: "outer-review-turn",
      rootTurnId: "outer-review-turn",
      status: "completed",
      items: [
        { type: "enteredReviewMode", id: "review-enter", review: target === "pullRequest" ? text : "changes against 'origin/main'" },
        { type: "exitedReviewMode", id: "review-exit", review: "No findings." },
        { type: "agentMessage", id: "review-echo", text: "No findings." },
      ],
    };
    const turns = [
      { id: "user-turn", rootTurnId: "user-turn", items: [{ type: "userMessage", id: "authored", content: [{ type: "text", text }] }] },
      ...(innerFirst ? [innerTurn, outerTurn] : [outerTurn, innerTurn]),
    ];
    const replay = extractThreadReplayFromReadResult({ thread: { turns } });
    expect(replay.entries.some((entry) => entry.id === "generated")).toBe(false);
    expect(replay.messages.some((message) => message.id === "generated")).toBe(false);
    expect(replay.entries.some((entry) => entry.id === "authored")).toBe(true);
    expect(replay.entries.some((entry) => entry.id === "sourced")).toBe(true);
    expect(replay.entries.some((entry) => entry.id === "steer")).toBe(true);
    expect(replay.entries.some((entry) => entry.id === "review-enter")).toBe(true);
    expect(replay.messages.map((message) => message.id)).toEqual(["authored", "sourced", "steer"]);
  });

  it("retains user-authored review instructions without a native review marker", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.readThreadResultByThreadId.set("thread-review-prompt", {
      thread: {
        turns: [
          {
            id: "turn-review",
            status: "inProgress",
            startedAt: 1_763_509_850,
            items: [
              {
                type: "userMessage",
                id: "hidden-review-prompt",
                message:
                  "Review the code changes against the base branch 'main'. Run git diff 329990027959f8a4d07fbce1ff7a804ba798fcb0 to inspect the changes relative to main. Provide prioritized, actionable findings.",
              },
              {
                type: "userMessage",
                id: "visible-user-message",
                message: "This should still render.",
              },
            ],
          },
        ],
      },
    });

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    const replay = await client.readThread({
      threadId: "thread-review-prompt",
    });

    expect(replay.entries).toEqual([
      expect.objectContaining({ id: "hidden-review-prompt", role: "user" }),
      expect.objectContaining({
        type: "message",
        id: "visible-user-message",
        role: "user",
        text: "This should still render.",
      }),
    ]);
    expect(replay.messages).toEqual([
      expect.objectContaining({ id: "hidden-review-prompt", role: "user" }),
      expect.objectContaining({
        id: "visible-user-message",
        role: "user",
        text: "This should still render.",
      }),
    ]);

    await client.close();
  });

  it("normalizes entered review display text from Codex hints", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.readThreadResultByThreadId.set("thread-review-hint", {
      thread: {
        turns: [
          {
            id: "turn-review",
            status: "inProgress",
            items: [
              {
                type: "event_msg",
                id: "entered-review",
                payload: {
                  type: "entered_review_mode",
                  user_facing_hint: "changes against 'main'",
                },
              },
            ],
          },
        ],
      },
    });

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    const replay = await client.readThread({
      threadId: "thread-review-hint",
    });

    expect(replay.entries).toEqual([
      expect.objectContaining({
        type: "review",
        id: "entered-review",
        displayText: "Review changes against main",
      }),
    ]);

    await client.close();
  });

  it("keeps review start history and timestamps final reviews at completion", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.readThreadResultByThreadId.set("thread-review-history", {
      thread: {
        turns: [
          {
            id: "turn-review",
            status: "completed",
            startedAt: 1_781_178_065,
            completedAt: 1_781_178_272,
            items: [
              {
                type: "event_msg",
                id: "entered-review",
                payload: {
                  type: "entered_review_mode",
                  user_facing_hint: "changes against 'main'",
                },
              },
              {
                type: "exitedReviewMode",
                id: "exited-review",
                review: "No findings. Ready to merge.",
              },
            ],
          },
        ],
      },
    });

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    const replay = await client.readThread({
      threadId: "thread-review-history",
    });

    expect(replay.entries).toEqual([
      expect.objectContaining({
        type: "review",
        id: "entered-review",
        displayText: "Review changes against main",
        createdAt: 1_781_178_065_000,
      }),
      expect.objectContaining({
        type: "review",
        id: "exited-review",
        review: "No findings. Ready to merge.",
        createdAt: 1_781_178_272_000,
      }),
    ]);

    await client.close();
  });

  it("normalizes generated in-progress activity statuses from thread/read", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.readThreadResultByThreadId.set("thread-in-progress-tools", {
      thread: {
        turns: [
          {
            id: "turn-tools",
            status: "inProgress",
            startedAt: 1_763_500_210,
            items: [
              {
                type: "dynamicToolCall",
                id: "tool-1",
                tool: "search_web",
                arguments: {},
                status: "inProgress",
                contentItems: null,
                success: null,
                durationMs: null
              },
              {
                type: "mcpToolCall",
                id: "tool-2",
                server: "github",
                tool: "search_issues",
                arguments: {},
                status: "inProgress",
                result: null,
                error: null,
                durationMs: null
              }
            ]
          }
        ]
      }
    });

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => []
    });

    const replay = await client.readThread({
      threadId: "thread-in-progress-tools"
    });

    expect(replay.entries).toEqual([
      {
        type: "activity",
        id: "activity-tool-1",
        summary: "Used 2 tools",
        createdAt: undefined,
        status: "in_progress",
        turn: {
          id: "turn-tools",
          status: "in_progress",
          startedAt: 1_763_500_210_000
        },
        details: [
          {
            id: "tool-1",
            kind: "command",
            label: "search_web",
            status: "in_progress"
          },
          {
            id: "tool-2",
            kind: "command",
            label: "Used MCP github/search_issues",
            command: {
              displayCommand: "github/search_issues",
              rawCommand: "github/search_issues",
              source: "tool",
            },
            status: "in_progress"
          }
        ]
      }
    ]);

    await client.close();
  });

  it("uses MCP titles and preserves expandable invocations, output, and images", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.readThreadResultByThreadId.set("thread-mcp-tool-details", {
      thread: {
        turns: [
          {
            id: "turn-mcp-tool-details",
            status: "completed",
            startedAt: 1_763_500_210,
            items: [
              {
                type: "mcpToolCall",
                id: "tool-node-repl",
                server: "node_repl",
                tool: "js",
                arguments: {
                  title: "Inspect PwrGit profile",
                  code: "await sky.get_app_state();",
                },
                status: "completed",
                result: {
                  content: [
                    { type: "text", text: "Visible application state" },
                    { type: "image", mimeType: "image/png", data: "AQID" },
                  ],
                  structuredContent: {},
                },
                error: null,
                durationMs: 1_170,
              },
            ],
          },
        ],
      },
    });

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    const replay = await client.readThread({
      threadId: "thread-mcp-tool-details",
    });

    expect(replay.entries).toEqual([
      expect.objectContaining({
        type: "activity",
        summary: "Used 1 tool",
        details: [
          expect.objectContaining({
            id: "tool-node-repl",
            label: "Inspect PwrGit profile (1.2s)",
            status: "completed",
            command: expect.objectContaining({
              source: "tool",
              rawCommand: "node_repl/js",
              durationMs: 1_170,
              displayCommand: expect.stringContaining("await sky.get_app_state();"),
              output: expect.stringContaining("Visible application state"),
            }),
            images: [
              {
                type: "image",
                url: "data:image/png;base64,AQID",
                alt: "node_repl/js result",
              },
            ],
          }),
        ],
      }),
      expect.objectContaining({
        type: "message",
        role: "assistant",
        parts: [
          {
            type: "image",
            url: "data:image/png;base64,AQID",
            alt: "node_repl/js result",
          },
        ],
      }),
    ]);

    await client.close();
  });

  it("uses dynamic tool titles while preserving expandable tool identity", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.readThreadResultByThreadId.set("thread-dynamic-tool-title", {
      thread: {
        turns: [
          {
            id: "turn-dynamic-tool-title",
            status: "completed",
            items: [
              {
                type: "dynamicToolCall",
                id: "tool-handoff",
                namespace: "pwragent",
                tool: "handoff_task",
                arguments: {
                  title: "Design Git remotes and branches UI",
                  task: "Inspect the existing implementation",
                },
                status: "completed",
                success: true,
                durationMs: 50,
                contentItems: [
                  { type: "inputText", text: "Created delegated thread" },
                ],
              },
            ],
          },
        ],
      },
    });

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    const replay = await client.readThread({
      threadId: "thread-dynamic-tool-title",
    });

    expect(replay.entries).toEqual([
      expect.objectContaining({
        type: "activity",
        details: [
          expect.objectContaining({
            id: "tool-handoff",
            label: "Design Git remotes and branches UI (50ms)",
            command: expect.objectContaining({
              source: "tool",
              rawCommand: "pwragent/handoff_task",
              displayCommand: expect.stringMatching(
                /pwragent\/handoff_task[\s\S]*Inspect the existing implementation/,
              ),
              output: "Created delegated thread",
            }),
          }),
        ],
      }),
    ]);

    await client.close();
  });

  // PwrAgent's own tools take no title argument, so read_thread and
  // send_message_to_thread rows could not be opened to see their call.
  it("makes an untitled dynamic tool call expandable, and leaves an empty one alone", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.readThreadResultByThreadId.set("thread-dynamic-tool-untitled", {
      thread: {
        turns: [
          {
            id: "turn-dynamic-tool-untitled",
            status: "completed",
            items: [
              {
                type: "dynamicToolCall",
                id: "tool-read",
                namespace: "pwragent",
                tool: "read_thread",
                arguments: { threadId: "sample-thread" },
                status: "completed",
                success: true,
                contentItems: [
                  { type: "inputText", text: "{\"read\":{\"title\":\"Sample thread\"}}" },
                ],
              },
              {
                type: "dynamicToolCall",
                id: "tool-empty",
                namespace: "pwragent",
                tool: "list_instances",
                arguments: {},
                status: "completed",
                success: true,
                contentItems: [],
              },
            ],
          },
        ],
      },
    });

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    const replay = await client.readThread({
      threadId: "thread-dynamic-tool-untitled",
    });

    const details = replay.entries.flatMap((entry) => entry.type === "activity" ? entry.details : []);
    expect(details.find((detail) => detail.id === "tool-read")?.command).toEqual({
      displayCommand: "pwragent/read_thread\n{\n  \"threadId\": \"sample-thread\"\n}",
      rawCommand: "pwragent/read_thread",
      source: "tool",
      output: "{\"read\":{\"title\":\"Sample thread\"}}",
    });
    expect(details.find((detail) => detail.id === "tool-empty")).not.toHaveProperty("command");

    await client.close();
  });

  it("hydrates dynamic tool result images from persisted thread activity", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.readThreadResultByThreadId.set("thread-pdf-tool-image", {
      thread: {
        turns: [
          {
            id: "turn-pdf-tool",
            status: "completed",
            startedAt: 1_763_500_220,
            completedAt: 1_763_500_250,
            items: [
              {
                type: "dynamicToolCall",
                id: "pdf-render-1",
                tool: "render_messaging_pdf_pages",
                arguments: { pageNumbers: [3] },
                status: "completed",
                contentItems: [
                  {
                    type: "inputText",
                    text: JSON.stringify({ pages: [{ pageNumber: 3 }] }),
                  },
                  {
                    type: "inputImage",
                    imageUrl: "data:image/png;base64,AQID",
                  },
                ],
                success: true,
                durationMs: 30,
              },
            ],
          },
        ],
      },
    });

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    const replay = await client.readThread({
      threadId: "thread-pdf-tool-image",
    });

    expect(replay.entries).toEqual([
      expect.objectContaining({
        type: "activity",
        details: [
          expect.objectContaining({
            id: "pdf-render-1",
            images: [
              {
                type: "image",
                url: "data:image/png;base64,AQID",
                alt: "render_messaging_pdf_pages result",
              },
            ],
          }),
        ],
      }),
    ]);

    await client.close();
  });

  it("hydrates persisted OpenAI function calls as transcript activity", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.readThreadResultByThreadId.set("thread-openai-function-calls", {
      thread: {
        turns: [
          {
            id: "turn-tools",
            status: "completed",
            startedAt: 1_763_500_220,
            completedAt: 1_763_500_250,
            items: [
              {
                type: "assistantMessage",
                id: "message-1",
                phase: "commentary",
                content: [{ type: "text", text: "I am checking CI." }]
              },
              {
                type: "response_item",
                id: "response-call-1",
                payload: {
                  type: "function_call",
                  call_id: "call-1",
                  name: "exec_command",
                  durationMs: 5_200,
                  arguments: JSON.stringify({
                    cmd: "gh pr checks 62 --watch --interval 10"
                  })
                }
              },
              {
                type: "response_item",
                id: "call-1-output",
                payload: {
                  type: "function_call_output",
                  call_id: "call-1",
                  output: "Build pass\nLint pass"
                }
              },
              {
                type: "response_item",
                id: "call-2",
                payload: {
                  type: "function_call",
                  name: "exec_command",
                  arguments: JSON.stringify({
                    cmd: "git status --short --branch"
                  })
                }
              },
              {
                type: "assistantMessage",
                id: "message-2",
                content: [{ type: "text", text: "CI is green." }]
              }
            ]
          }
        ]
      }
    });

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => []
    });

    const replay = await client.readThread({
      threadId: "thread-openai-function-calls"
    });

    expect(replay.entries).toEqual([
      {
        type: "message",
        id: "message-1",
        role: "assistant",
        text: "I am checking CI.",
        createdAt: undefined,
        parts: [{ type: "text", text: "I am checking CI." }],
        phase: "commentary",
        turn: {
          id: "turn-tools",
          status: "completed",
          startedAt: 1_763_500_220_000,
          completedAt: 1_763_500_250_000
        }
      },
      {
        type: "activity",
        id: "activity-call-1",
        summary: "Used 2 tools",
        createdAt: undefined,
        details: [
          {
            id: "call-1",
            kind: "command",
            label: "gh pr checks 62 --watch --interval 10 (5.2s)",
            command: {
              displayCommand: "gh pr checks 62 --watch --interval 10",
              rawCommand: "gh pr checks 62 --watch --interval 10",
              output: "Build pass\nLint pass",
              durationMs: 5_200
            }
          },
          {
            id: "call-2",
            kind: "command",
            label: "git status --short --branch",
            command: {
              displayCommand: "git status --short --branch",
              rawCommand: "git status --short --branch"
            }
          }
        ],
        turn: {
          id: "turn-tools",
          status: "completed",
          startedAt: 1_763_500_220_000,
          completedAt: 1_763_500_250_000
        }
      },
      {
        type: "message",
        id: "message-2",
        role: "assistant",
        text: "CI is green.",
        createdAt: undefined,
        parts: [{ type: "text", text: "CI is green." }],
        turn: {
          id: "turn-tools",
          status: "completed",
          startedAt: 1_763_500_220_000,
          completedAt: 1_763_500_250_000
        }
      }
    ]);

    await client.close();
  });

  it("hydrates Codex subAgentActivity workers as transcript activity", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.readThreadResultByThreadId.set("thread-agent-activity", {
      thread: {
        turns: [{
          id: "turn-review",
          status: "completed",
          items: [
            { type: "subAgentActivity", id: "started-review", kind: "started",
              agentThreadId: "worker-review", agentPath: "/root/review_savers",
              model: "resolved-model", reasoningEffort: "high" },
            { type: "subAgentActivity", id: "completed-review", kind: "completed",
              agentThreadId: "worker-review", agentPath: "/root/review_savers" },
          ],
        }],
      },
    });
    const client = new CodexAppServerClient({ command: "codex" });
    try {
      const replay = await client.readThread({ threadId: "thread-agent-activity" });
      const details = replay.entries.flatMap((entry) =>
        entry.type === "activity" ? entry.details : [],
      );
      expect(details).toEqual([
        expect.objectContaining({
          id: "started-review",
          label: "Started review_savers",
          command: expect.objectContaining({ subAgent: expect.objectContaining({
            origin: "codex-native", operation: "spawn", model: "resolved-model", reasoningEffort: "high",
            agents: [{ threadId: "worker-review", name: "review_savers", status: "running" }],
          }) }),
        }),
        expect.objectContaining({
          id: "completed-review",
          // A completion report is not a wait: nothing waited on the worker.
          label: "review_savers finished",
          command: expect.objectContaining({ subAgent: expect.objectContaining({
            operation: "complete",
            agents: [{ threadId: "worker-review", name: "review_savers", status: "completed" }],
          }) }),
        }),
      ]);
      expect(replay.entries.find((entry) => entry.type === "activity")).toMatchObject({
        summary: "Started 1 agent · 1 finished",
      });
    } finally {
      await client.close();
    }
  });

  it("summarizes input to a worker in the live summary's words", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.readThreadResultByThreadId.set("thread-agent-input", {
      thread: {
        turns: [{
          id: "turn-input",
          status: "completed",
          items: [
            { type: "subAgentActivity", id: "input-review", kind: "interacted",
              agentThreadId: "worker-review", agentPath: "/root/review_savers" },
          ],
        }],
      },
    });
    const client = new CodexAppServerClient({ command: "codex" });
    try {
      const replay = await client.readThread({ threadId: "thread-agent-input" });
      // The live summary of the same group; see live-transcript-activity.
      expect(replay.entries.find((entry) => entry.type === "activity")).toMatchObject({
        summary: "Sent input to 1 agent",
      });
    } finally {
      await client.close();
    }
  });

  // Rule: a web search reads the same before and after the turn is read
  // back. The live transcript is the oracle: its header and rows for the
  // same items must equal the replay's. Replay once counted a web search
  // as a tool ("Used 1 tool") while live explored it.
  it("summarizes web searches the same live and replayed", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const webSearch = fc.record(
      {
        // Native Codex sends the query on the item; Grok's ACP mapping sends
        // it as an argument beside a search_web tool name.
        query: fc.option(fc.stringMatching(/^[a-z][a-z0-9 ]{0,20}[a-z0-9]$/), { nil: undefined }),
        toolName: fc.constantFrom(undefined, "search_web"),
        status: fc.constantFrom(undefined, "inProgress", "completed", "failed"),
        sources: fc.boolean(),
      },
      { requiredKeys: ["toolName", "status", "sources"] },
    );
    let run = 0;

    await fc.assert(
      fc.asyncProperty(fc.array(webSearch, { minLength: 1, maxLength: 3 }), async (searches) => {
        run += 1;
        const threadId = `thread-web-search-${run}`;
        const items = searches.map((search, index) => ({
          type: "webSearch",
          id: `web-search-${index}`,
          ...(search.status ? { status: search.status } : {}),
          ...(search.toolName
            ? {
                toolName: search.toolName,
                ...(search.query ? { arguments: { query: search.query } } : {}),
              }
            : search.query ? { query: search.query } : {}),
          ...(search.sources
            ? { sources: [{ title: "Result", url: `https://example.com/${index}` }] }
            : {}),
        }));
        MockTransport.readThreadResultByThreadId.set(threadId, {
          thread: { turns: [{ id: "turn-1", status: "completed", items }] },
        });

        const liveDetails = items.flatMap((item) =>
          buildLiveToolDetails(item, undefined, "item/completed"),
        );
        // Replay keeps one row per label, as it does for a file read twice.
        const seenLabels = new Set<string>();
        const liveRows = liveDetails
          .filter((detail) => !detail.id.includes("-source-"))
          .filter((detail) => !seenLabels.has(detail.label) && Boolean(seenLabels.add(detail.label)))
          .map(({ id, kind, label }) => ({ id, kind, label }));

        const client = new CodexAppServerClient({
          command: "codex",
          directoryResolver: async () => [],
        });
        try {
          const replay = await client.readThread({ threadId });
          const activities = replay.entries.filter((entry) => entry.type === "activity");
          expect(activities).toHaveLength(1);
          const activity = activities[0]!;
          expect(activity.type === "activity" && activity.summary)
            .toBe(summarizeLiveActivity(liveDetails));
          expect(activity.type === "activity"
            ? activity.details.map(({ id, kind, label }) => ({ id, kind, label }))
            : []).toEqual(liveRows);
        } finally {
          await client.close();
        }
      }),
      { numRuns: 5, examples: [
        [[{ query: "grok", toolName: undefined, status: "completed", sources: true },
          { query: "grok", toolName: "search_web", status: "completed", sources: false }]],
        [[{ toolName: "search_web", status: "failed", sources: false },
          { query: "codex", toolName: undefined, status: "inProgress", sources: true },
          { query: "queries", toolName: "search_web", status: undefined, sources: true }]],
      ] },
    );
  });

  it("keeps web searches in the exploration part beside tool calls", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.readThreadResultByThreadId.set("thread-web-search-mixed", {
      thread: {
        turns: [{
          id: "turn-mixed",
          status: "completed",
          items: [
            { type: "webSearch", id: "search-1", query: "vitest fake timers" },
            { type: "webSearch", id: "search-2", query: "vitest workspace" },
            { type: "mcpToolCall", id: "mcp-1", server: "pwragent", tool: "read_thread",
              arguments: {}, status: "completed" },
            { type: "dynamicToolCall", id: "dynamic-1", tool: "fetch_page",
              arguments: {}, status: "completed" },
          ],
        }],
      },
    });
    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });
    try {
      const replay = await client.readThread({ threadId: "thread-web-search-mixed" });
      expect(replay.entries.find((entry) => entry.type === "activity")).toMatchObject({
        summary: "Explored 2 searches · Used 2 tools",
      });
    } finally {
      await client.close();
    }
  });

  it("keeps a row per worker when parallel workers share a UUIDv7 prefix", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    // UUIDv7 leads with a millisecond timestamp, so workers started together
    // share their first 8 characters. Replay merges rows by label; labels
    // built from that prefix collapsed three workers into one.
    const workers = [
      { id: "019dde61-c9d6-70d2-9023-28669e27a63b", path: "/root/review_savers" },
      { id: "019dde61-ca10-7aa1-8a2b-4f1e2d3c4b5a" },
      { id: "019dde61-ca44-7bb3-9c3d-5a6b7c8d9e0f" },
    ];
    MockTransport.readThreadResultByThreadId.set("thread-parallel-activity", {
      thread: {
        turns: [{
          id: "turn-parallel",
          status: "completed",
          items: [
            ...workers.map((worker, index) => ({
              type: "subAgentActivity", id: `started-${index}`, kind: "started",
              agentThreadId: worker.id, agentPath: worker.path ?? "",
            })),
            ...workers.map((worker, index) => ({
              type: "subAgentActivity", id: `completed-${index}`, kind: "completed",
              agentThreadId: worker.id, agentPath: worker.path ?? "",
            })),
          ],
        }],
      },
    });
    const client = new CodexAppServerClient({ command: "codex" });
    try {
      const replay = await client.readThread({ threadId: "thread-parallel-activity" });
      const activity = replay.entries.find((entry) => entry.type === "activity");
      expect(activity).toMatchObject({ summary: "Started 3 agents · 3 finished" });
      expect(
        activity?.type === "activity"
          ? activity.details.map((detail) => detail.label)
          : [],
      ).toEqual([
        "Started review_savers",
        "Started agent 2d3c4b5a",
        "Started agent 7c8d9e0f",
        "review_savers finished",
        "Agent 2d3c4b5a finished",
        "Agent 7c8d9e0f finished",
      ]);
    } finally {
      await client.close();
    }
  });

  it("hydrates collaboration agent tool calls as transcript activity", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.readThreadResultByThreadId.set("thread-collab-agents", {
      thread: {
        turns: [
          {
            id: "turn-review",
            status: "completed",
            startedAt: 1_763_500_260,
            completedAt: 1_763_500_290,
            items: [
              {
                type: "agentMessage",
                id: "message-1",
                content: [{ type: "text", text: "Review team:" }],
              },
              {
                type: "collabAgentToolCall",
                id: "collab-spawn-1",
                tool: "spawnAgent",
                status: "completed",
                senderThreadId: "parent-thread",
                receiverThreadIds: ["019e5630-b147-7980-9f33-3cd7997c235a"],
                prompt: "You are the correctness reviewer.",
                model: "gpt-5.4-mini",
                reasoningEffort: "medium",
                agentsStates: {
                  "019e5630-b147-7980-9f33-3cd7997c235a": {
                    status: "running",
                    message: "Inspecting the diff.",
                  },
                },
              },
              {
                type: "collabAgentToolCall",
                id: "collab-spawn-2",
                tool: "spawnAgent",
                status: "failed",
                senderThreadId: "parent-thread",
                receiverThreadIds: [],
                prompt: "You are the API contract reviewer.",
                agentsStates: {},
              },
              {
                type: "collabAgentToolCall",
                id: "collab-wait-1",
                tool: "wait",
                status: "completed",
                senderThreadId: "parent-thread",
                receiverThreadIds: ["019e5630-b147-7980-9f33-3cd7997c235a"],
                prompt: null,
                agentsStates: {
                  "019e5630-b147-7980-9f33-3cd7997c235a": {
                    status: "completed",
                    message: [
                      "{\"reviewer\":\"correctness\",",
                      "\"summary\":\"This is the returned review transcript that should not be collapsed before rendering.\",",
                      "\"finding\":\"full transcript tail\"}",
                    ].join("\n"),
                  },
                },
              },
            ],
          },
        ],
      },
    });

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    const replay = await client.readThread({
      threadId: "thread-collab-agents",
    });

    expect(replay.entries).toEqual([
      {
        type: "message",
        id: "message-1",
        role: "assistant",
        text: "Review team:",
        createdAt: undefined,
        parts: [{ type: "text", text: "Review team:" }],
        turn: {
          id: "turn-review",
          status: "completed",
          startedAt: 1_763_500_260_000,
          completedAt: 1_763_500_290_000,
        },
      },
      {
        type: "activity",
        id: "activity-collab-spawn-1",
        summary: "Spawned 1 agent · Waited on 1 agent · 1 collaboration tool failed",
        createdAt: undefined,
        status: "failed",
        details: [
          expect.objectContaining({
            id: "collab-spawn-1",
            kind: "command",
            label: "Spawned agent 997c235a",
            status: "completed",
            command: expect.objectContaining({
              displayCommand: "spawnAgent 997c235a",
              output: expect.stringContaining("Prompt: You are the correctness reviewer."),
            }),
          }),
          expect.objectContaining({
            id: "collab-spawn-2",
            kind: "command",
            label: "Failed to spawn agent",
            status: "failed",
            command: expect.objectContaining({
              displayCommand: "spawnAgent",
              output: expect.stringContaining("Prompt: You are the API contract reviewer."),
            }),
          }),
          expect.objectContaining({
            id: "collab-wait-1",
            kind: "command",
            label: "Waited on agent 997c235a",
            status: "completed",
            command: expect.objectContaining({
              displayCommand: "wait 997c235a",
              output: expect.stringContaining("997c235a: completed"),
            }),
          }),
        ],
        turn: {
          id: "turn-review",
          status: "completed",
          startedAt: 1_763_500_260_000,
          completedAt: 1_763_500_290_000,
        },
      },
    ]);
    const activity = replay.entries[1];
    expect(activity.type).toBe("activity");
    if (activity.type === "activity") {
      expect(activity.details[2]?.command?.output).toContain("full transcript tail");
      expect(activity.details[2]?.command?.output).toContain(
        "019e5630-b147-7980-9f33-3cd7997c235a"
      );
    }

    await client.close();
  });

  it("normalizes request_user_input requests from rpc envelope ids", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => []
    });

    await client.getInitializeResult();

    const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
    client.onRequest((request) => {
      requests.push(request as { method: string; params: Record<string, unknown> });
      return {
        answers: {
          breakfast: {
            answers: ["Bagels"]
          }
        }
      };
    });

    const transport = MockTransport.instances.at(-1);
    expect(transport).toBeDefined();

    transport!.emitInbound({
      jsonrpc: "2.0",
      id: "rpc-input-1",
      method: "item/tool/requestUserInput",
      params: {
        threadId: "thread-2",
        turnId: "turn-7",
        itemId: "call-1",
        questions: [
          {
            id: "breakfast",
            header: "Breakfast",
            question: "What should we eat?",
            isOther: false,
            isSecret: false,
            options: [
              {
                label: "Bagels",
                description: "Good with cream cheese."
              }
            ]
          }
        ]
      }
    });

    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(requests).toEqual([
      {
        method: "item/tool/requestUserInput",
        params: expect.objectContaining({
          threadId: "thread-2",
          turnId: "turn-7",
          itemId: "call-1",
          requestId: "rpc-input-1",
          questions: expect.any(Array)
        })
      }
    ]);
    expect(
      transport!.sentMessages
        .map((message) => JSON.parse(message) as { id?: string; result?: unknown })
        .find((message) => message.id === "rpc-input-1")
    ).toEqual({
      jsonrpc: "2.0",
      id: "rpc-input-1",
      result: {
        answers: {
          breakfast: {
            answers: ["Bagels"]
          }
        }
      }
    });

    await client.close();
  });

  it("normalizes generated turn notifications before forwarding", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => []
    });

    await client.getInitializeResult();

    const notifications: Array<{ method: string; params: Record<string, unknown> }> = [];
    client.onNotification((notification) => {
      notifications.push(
        notification as { method: string; params: Record<string, unknown> }
      );
    });

    const transport = MockTransport.instances.at(-1);
    expect(transport).toBeDefined();

    transport!.emitInbound({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: {
        threadId: "thread-2",
        turn: {
          id: "turn-from-generated",
          status: "completed",
          items: [],
          error: null,
          startedAt: 1_763_500_300,
          completedAt: 1_763_500_360,
          durationMs: 60_000
        }
      }
    });

    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(notifications).toEqual([
      {
        method: "turn/completed",
        params: expect.objectContaining({
          threadId: "thread-2",
          turnId: "turn-from-generated",
          turn: expect.objectContaining({
            id: "turn-from-generated",
            status: "completed"
          })
        })
      }
    ]);

    await client.close();
  });

  it.each([
    { listed: true, code: "modelNotFound", explain: true },
    { listed: false, code: "modelNotFound", explain: false },
    { listed: true, code: "other", explain: false },
  ])("explains only a listed model rejected by Codex (listed=$listed, code=$code)", async ({ listed, code, explain }) => {
    MockTransport.serverVersion = "0.177.1";
    MockTransport.modelListResult = createModelListResponse([
      createCodexModel({ id: listed ? "gpt-6.3-astra" : "gpt-6.3-astra-preview" }),
    ]);
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({ command: "codex" });
    try {
      await client.listModels();
      const transport = MockTransport.instances.at(-1)!;
      const sent = transport.sentMessages.length;
      const notifications: unknown[] = [];
      client.onNotification((notification) => { notifications.push(notification); });
      const message = "The 'gpt-6.3-astra' model is not supported when using Codex with a ChatGPT account.";
      transport.emitInbound({
        jsonrpc: "2.0",
        method: "turn/completed",
        params: {
          threadId: "existing-thread",
          turn: { id: "turn-1", status: "failed", items: [], error: { message, codexErrorInfo: code } },
        },
      });
      await vi.waitFor(() => expect(notifications).toHaveLength(1));
      expect(notifications).toMatchObject([{
        method: "turn/failed",
        params: { turn: { error: {
          codexErrorInfo: code,
          message: explain
            ? `Codex listed this model but rejected it for this turn. Try a new thread or choose another model.\n\n${message}`
            : message,
        } } },
      }]);
      expect(transport.sentMessages).toHaveLength(sent);
    } finally {
      await client.close();
    }
  });

  it("preserves refusal codes in a terminal turn/start response and live completion", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const threadId = "thread-2";
    const turn = { id: "refused", status: "failed", error: { message: "Request refused", codex_error_info: "cyber_policy" } };
    MockTransport.turnStartResult = { thread: { id: threadId }, turn };
    const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
    try {
      await client.getInitializeResult();
      const onTerminalResult = vi.fn();
      const seen: unknown[] = [];
      client.onNotification((event) => { seen.push(event); });
      await client.startTurn({ threadId, input: [{ type: "text", text: "Start" }], onTerminalResult });
      const error = { message: turn.error.message, codexErrorInfo: "cyber_policy" };
      expect.soft(onTerminalResult).toHaveBeenCalledWith({ threadId, turn: { id: turn.id, status: "failed", error } });
      MockTransport.instances.at(-1)!.emitInbound({ method: "turn/completed", params: { threadId, turn } });
      await vi.waitFor(() => expect(seen).toContainEqual(expect.objectContaining({ method: "turn/failed" })));
      expect(seen.at(-1)).toMatchObject({ params: { turn: { error } } });
    } finally {
      await client.close();
    }
  });

  it("remaps a failed turn/completed into turn/failed with a readable error", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => []
    });

    await client.getInitializeResult();

    const notifications: Array<{ method: string; params: Record<string, unknown> }> = [];
    client.onNotification((notification) => {
      notifications.push(
        notification as { method: string; params: Record<string, unknown> }
      );
    });

    const transport = MockTransport.instances.at(-1);
    expect(transport).toBeDefined();

    transport!.emitInbound({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: {
        threadId: "thread-2",
        turn: {
          id: "turn-failed-1",
          status: "failed",
          items: [],
          error: {
            message:
              '{ "type": "error", "error": { "type": "image_generation_user_error", "code": "invalid_value", "message": "The model \'gpt-image-2\' does not exist.", "param": "tools" }, "status": 400 }',
            codexErrorInfo: "other",
            additionalDetails: null
          },
          startedAt: 1_763_500_300,
          completedAt: 1_763_500_360,
          durationMs: 60_000
        }
      }
    });

    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(notifications).toEqual([
      {
        method: "turn/failed",
        params: expect.objectContaining({
          threadId: "thread-2",
          turnId: "turn-failed-1",
          turn: expect.objectContaining({
            id: "turn-failed-1",
            status: "failed",
            error: {
              message: "The model 'gpt-image-2' does not exist.",
              codexErrorInfo: "other",
            }
          })
        })
      }
    ]);

    await client.close();
  });

  it("forwards structured reconnect details and fallback warnings to UI subscribers", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });
    await client.getInitializeResult();
    const notifications: unknown[] = [];
    client.onNotification((notification) => { notifications.push(notification); });
    const expected = [
      {
        method: "error",
        params: {
          threadId: "thread-2", turnId: "turn-1", willRetry: true,
          error: {
            message: "Reconnecting... 2/5",
            codexErrorInfo: { httpConnectionFailed: { httpStatusCode: null } },
            additionalDetails: "websocket connection closed",
          },
        },
      },
      {
        method: "warning",
        params: { threadId: "thread-2", message: "Falling back from WebSockets to HTTPS transport." },
      },
    ];
    for (const notification of expected) {
      MockTransport.instances.at(-1)!.emitInbound({ jsonrpc: "2.0", ...notification });
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(notifications).toEqual(expected);
    await client.close();
  });

  it("does not log a Codex error notification as an unknown notification", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => []
    });

    await client.getInitializeResult();

    const transport = MockTransport.instances.at(-1);
    expect(transport).toBeDefined();

    codexClientLogWarn.mockClear();

    transport!.emitInbound({
      jsonrpc: "2.0",
      method: "error",
      params: {
        error: { message: "boom", codexErrorInfo: "other", additionalDetails: null },
        threadId: "thread-2",
        turnId: "turn-1",
        willRetry: false
      }
    });

    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(codexClientLogWarn).not.toHaveBeenCalledWith(
      "unknown codex notification",
      expect.anything()
    );

    await client.close();
  });

  it.each([null, "Use the paginated history APIs."])(
    "keeps Codex deprecation notices in diagnostics (details=%s)",
    async (details) => {
      const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
      const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
      try {
        await client.getInitializeResult();
        const notifications: AppServerNotification[] = [];
        client.onNotification((notification) => { notifications.push(notification); });
        const transport = MockTransport.instances.at(-1)!;
        const summary = "Full-history hydration is deprecated for paginated threads; use `excludeTurns: true`, then page with `thread/turns/list` and `thread/items/list`.";
        const status: AppServerNotification = {
          method: "thread/status/changed",
          params: { threadId: "thread-2", status: { type: "active", activeFlags: [] } },
        };
        codexClientLogWarn.mockClear();
        transport.emitInbound({ jsonrpc: "2.0", method: "deprecationNotice", params: { summary, details } });
        transport.emitInbound({ jsonrpc: "2.0", ...status });

        await vi.waitFor(() => expect(notifications).toContainEqual(status));
        expect(notifications).toEqual([status]);
        expect(codexClientLogWarn).toHaveBeenCalledExactlyOnceWith(
          "codex deprecation notice",
          { summary, details },
        );
      } finally {
        await client.close();
      }
    },
  );

  it("projects Codex Goal updates and clears onto the normalized notification stream", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
    try {
      await client.getInitializeResult();
      const notifications: AppServerNotification[] = [];
      client.onNotification((notification) => { notifications.push(notification); });
      const transport = MockTransport.instances.at(-1)!;
      const status: AppServerNotification = {
        method: "thread/status/changed",
        params: { threadId: "thread-2", status: { type: "active", activeFlags: [] } },
      };
      const goal = {
        threadId: "thread-2", objective: "Finish the fixture task", status: "active",
        tokenBudget: null, tokensUsed: 0, timeUsedSeconds: 0, updatedAt: 2,
      };
      codexClientLogWarn.mockClear();
      transport.emitInbound({
        jsonrpc: "2.0",
        method: "thread/goal/updated",
        params: {
          threadId: "thread-2",
          turnId: "turn-of-the-setter",
          goal: { ...goal, createdAt: 1 },
        },
      });
      transport.emitInbound({ jsonrpc: "2.0", method: "thread/goal/cleared", params: { threadId: "thread-2" } });
      transport.emitInbound({ jsonrpc: "2.0", ...status });

      await vi.waitFor(() => expect(notifications).toContainEqual(status));
      expect(notifications).toEqual([
        { method: "thread/goal/updated", params: {
          threadId: "thread-2", turnId: "turn-of-the-setter", goal: { ...goal, createdAt: 1 },
        } },
        { method: "thread/goal/cleared", params: { threadId: "thread-2" } },
        status,
      ]);
      expect(codexClientLogWarn).not.toHaveBeenCalled();
    } finally {
      await client.close();
    }
  });

  it("recognizes Codex hook lifecycle notifications", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => []
    });

    await client.getInitializeResult();

    const transport = MockTransport.instances.at(-1);
    expect(transport).toBeDefined();

    codexClientLogWarn.mockClear();
    transport!.emitInbound({
      jsonrpc: "2.0",
      method: "hook/started",
      params: {
        threadId: "thread-2",
        turnId: "turn-1",
        toolUseId: "tool-1"
      }
    });
    transport!.emitInbound({
      jsonrpc: "2.0",
      method: "hook/completed",
      params: {
        threadId: "thread-2",
        turnId: "turn-1",
        toolUseId: "tool-1"
      }
    });

    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(codexClientLogWarn).not.toHaveBeenCalledWith(
      "unknown codex notification",
      expect.anything()
    );

    await client.close();
  });

  it("normalizes Codex thread settings service tier notifications", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => []
    });

    await client.getInitializeResult();

    const notifications: Array<{ method: string; params: Record<string, unknown> }> = [];
    client.onNotification((notification) => {
      notifications.push(
        notification as { method: string; params: Record<string, unknown> }
      );
    });

    const transport = MockTransport.instances.at(-1);
    expect(transport).toBeDefined();

    transport!.emitInbound({
      jsonrpc: "2.0",
      method: "thread/settings/updated",
      params: {
        threadId: "thread-2",
        threadSettings: {
          model: "gpt-5.5",
          serviceTier: "priority",
          effort: "medium"
        }
      }
    });
    transport!.emitInbound({
      jsonrpc: "2.0",
      method: "thread/settings/updated",
      params: {
        threadId: "thread-2",
        threadSettings: {
          model: "gpt-5.5",
          serviceTier: "default",
          effort: "medium"
        }
      }
    });

    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(codexClientLogWarn).not.toHaveBeenCalledWith(
      "unknown codex notification",
      expect.anything()
    );
    expect(notifications).toEqual([
      {
        method: "thread/codexSettings/observed",
        params: {
          threadId: "thread-2",
          model: "gpt-5.5",
          reasoningEffort: "medium",
          rawServiceTier: "priority",
          serviceTier: "fast",
          fastMode: true
        }
      },
      {
        method: "thread/codexSettings/observed",
        params: {
          threadId: "thread-2",
          model: "gpt-5.5",
          reasoningEffort: "medium",
          rawServiceTier: "default",
          serviceTier: null,
          fastMode: false
        }
      }
    ]);

    await client.close();
  });

  it("logs diagnostics for Codex skills changed notifications", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => []
    });

    await client.getInitializeResult();

    const notifications: Array<{ method: string; params: Record<string, unknown> }> = [];
    client.onNotification((notification) => {
      notifications.push(
        notification as { method: string; params: Record<string, unknown> }
      );
    });

    const transport = MockTransport.instances.at(-1);
    expect(transport).toBeDefined();

    transport!.emitInbound({
      jsonrpc: "2.0",
      method: "skills/changed",
      params: {
        cwd: "/Users/fixture-user/pwrdrvr/PwrAgent",
        reason: "fileChanged"
      }
    });

    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(codexClientLogWarn).toHaveBeenCalledWith(
      "codex skills changed notification received",
      expect.objectContaining({
        method: "skills/changed",
        payloadType: "object",
        payloadKeys: ["cwd", "reason"],
        listenerCount: 1,
        initialized: true,
        expectedFollowup: "call skills/list when refreshed skill metadata is needed",
        payload: {
          cwd: "/Users/fixture-user/pwrdrvr/PwrAgent",
          reason: "fileChanged"
        }
      })
    );
    expect(codexClientLogWarn).not.toHaveBeenCalledWith(
      "unknown codex notification",
      expect.anything()
    );
    expect(notifications).toEqual([
      {
        method: "skills/changed",
        params: {
          cwd: "/Users/fixture-user/pwrdrvr/PwrAgent",
          reason: "fileChanged"
        }
      }
    ]);

    await client.close();
  });

  it("keeps guardian decisions in thread activity without changing ordinary warnings", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });
    await client.getInitializeResult();
    const notifications: unknown[] = [];
    client.onNotification((notification) => {
      notifications.push(notification);
    });
    const transport = MockTransport.instances.at(-1)!;
    const message = "Automatic approval review approved (risk: low, authorization: high): Routine network read.";
    transport.emitInbound({
      jsonrpc: "2.0",
      method: "guardianWarning",
      params: { threadId: "thread-1", message },
    });
    transport.emitInbound({
      jsonrpc: "2.0",
      method: "warning",
      params: { threadId: "thread-1", message: "Model fallback in use." },
    });
    await vi.waitFor(() => expect(notifications).toHaveLength(2));
    expect(notifications).toEqual([
      {
        method: "warning",
        params: { threadId: "thread-1", message, presentation: "activity-only" },
      },
      {
        method: "warning",
        params: { threadId: "thread-1", message: "Model fallback in use." },
      },
    ]);
    await client.close();
  });

  describe("guardian denial limit", () => {
    const denialLimitMessage =
      "Automatic approval review rejected too many approval requests for this turn"
      + " (3 consecutive, 3 in the last 50 reviews); interrupting the turn.";

    async function startClient() {
      const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
      const client = new CodexAppServerClient({
        command: "codex",
        directoryResolver: async () => [],
      });
      await client.getInitializeResult();
      const notifications: Array<{ method: string; params: Record<string, unknown> }> = [];
      client.onNotification((notification) => {
        notifications.push(notification as { method: string; params: Record<string, unknown> });
      });
      const transport = MockTransport.instances.at(-1)!;
      const emit = (method: string, params: Record<string, unknown>) =>
        transport.emitInbound({ jsonrpc: "2.0", method, params });
      const startTurn = (turnId: string) =>
        emit("turn/started", {
          threadId: "thread-1",
          turn: { id: turnId, status: "inProgress", items: [] },
        });
      const completeTurn = (
        turnId: string,
        status: string,
        error?: Record<string, unknown>,
      ) =>
        emit("turn/completed", {
          threadId: "thread-1",
          turn: {
            id: turnId,
            status,
            items: [],
            error: error ?? null,
            startedAt: 1_793_139_395,
            completedAt: 1_793_139_403,
            durationMs: 8_281,
          },
        });
      return { client, notifications, emit, startTurn, completeTurn };
    }

    it("fails the turn Codex interrupts after the default-mode denial warning", async () => {
      const { client, notifications, emit, startTurn, completeTurn } = await startClient();
      startTurn("turn-1");
      emit("guardianWarning", { threadId: "thread-1", message: denialLimitMessage });
      completeTurn("turn-1", "interrupted");

      await vi.waitFor(() => expect(notifications).toHaveLength(3));
      expect(notifications[1]).toEqual({
        method: "warning",
        params: {
          threadId: "thread-1",
          message: denialLimitMessage,
          presentation: "activity-only",
        },
      });
      expect(notifications[2]).toEqual({
        method: "turn/failed",
        params: expect.objectContaining({
          threadId: "thread-1",
          turnId: "turn-1",
          turn: expect.objectContaining({
            id: "turn-1",
            status: "failed",
            error: { message: denialLimitMessage },
          }),
        }),
      });
      await client.close();
    });

    it("fails a strict-mode interrupted turn that carries tooManyDenials", async () => {
      const { client, notifications, startTurn, completeTurn } = await startClient();
      startTurn("turn-1");
      completeTurn("turn-1", "interrupted", {
        message: denialLimitMessage,
        codexErrorInfo: "tooManyDenials",
        additionalDetails: null,
      });

      await vi.waitFor(() => expect(notifications).toHaveLength(2));
      expect(notifications[1]).toEqual({
        method: "turn/failed",
        params: expect.objectContaining({
          threadId: "thread-1",
          turnId: "turn-1",
          turn: expect.objectContaining({
            status: "failed",
            error: {
              message: denialLimitMessage,
              codexErrorInfo: "tooManyDenials",
            },
          }),
        }),
      });
      await client.close();
    });

    it("keeps operator interrupts and later turns as interrupted", async () => {
      const { client, notifications, emit, startTurn, completeTurn } = await startClient();
      // An ordinary Stop with no denial warning.
      startTurn("turn-1");
      completeTurn("turn-1", "interrupted");
      // A denial warning whose turn ended before Codex could abort it does not
      // carry over to the next turn.
      startTurn("turn-2");
      emit("guardianWarning", { threadId: "thread-1", message: denialLimitMessage });
      completeTurn("turn-2", "completed");
      startTurn("turn-3");
      completeTurn("turn-3", "interrupted");
      // A routine guardian decision does not fail the turn.
      startTurn("turn-4");
      emit("guardianWarning", {
        threadId: "thread-1",
        message: "Automatic approval review denied (risk: high, authorization: low): Deletes data.",
      });
      completeTurn("turn-4", "interrupted");

      await vi.waitFor(() => expect(
        notifications.filter((n) => n.method === "turn/completed" || n.method === "turn/failed"),
      ).toHaveLength(4));
      expect(notifications.filter((n) => n.method === "turn/failed")).toEqual([]);
      expect(
        notifications
          .filter((n) => n.method === "turn/completed")
          .map((n) => (n.params.turn as { status?: string }).status),
      ).toEqual(["interrupted", "completed", "interrupted", "interrupted"]);
      await client.close();
    });

    it("drops an unused denial warning when the thread closes", async () => {
      const { client, notifications, emit, startTurn, completeTurn } = await startClient();
      startTurn("turn-1");
      emit("guardianWarning", { threadId: "thread-1", message: denialLimitMessage });
      emit("thread/closed", { threadId: "thread-1" });
      completeTurn("turn-1", "interrupted");

      await vi.waitFor(() => expect(
        notifications.some((n) => n.method === "turn/completed" || n.method === "turn/failed"),
      ).toBe(true));
      expect(notifications.filter((n) => n.method === "turn/failed")).toEqual([]);
      await client.close();
    });
  });

  it("normalizes config warnings with project trust metadata", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => []
    });

    await client.getInitializeResult();

    const notifications: Array<{ method: string; params: Record<string, unknown> }> = [];
    client.onNotification((notification) => {
      notifications.push(
        notification as { method: string; params: Record<string, unknown> }
      );
    });

    const transport = MockTransport.instances.at(-1);
    expect(transport).toBeDefined();

    transport!.emitInbound({
      jsonrpc: "2.0",
      method: "configWarning",
      params: {
        summary:
          "Project-local config, hooks, and exec policies are disabled in the following folders until the project is trusted, but skills still load.\n" +
          "    1. /Users/fixture-user/.codex/worktrees/mp9wyft8/PwrAgnt/.codex\n" +
          "       To load project-local config, hooks, and exec policies, add /Users/fixture-user/github/PwrAgnt as a trusted project in /Users/fixture-user/.codex/profiles/acp-smoke/config.toml.\n",
        details: null
      }
    });

    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(codexClientLogWarn).not.toHaveBeenCalledWith(
      "unknown codex notification",
      expect.anything()
    );
    expect(notifications).toEqual([
      {
        method: "configWarning",
        params: expect.objectContaining({
          trustedProjectPath: "/Users/fixture-user/github/PwrAgnt",
          configPath: "/Users/fixture-user/.codex/profiles/acp-smoke/config.toml",
          details: null
        })
      }
    ]);

    await client.close();
  });

  it("writes Codex project trust through config/value/write", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => []
    });

    const response = await client.trustProject({
      projectPath: "/Users/fixture-user/github/PwrAgnt",
      configPath: "/Users/fixture-user/.codex/profiles/acp-smoke/config.toml"
    });

    expect(response).toEqual({
      projectPath: "/Users/fixture-user/github/PwrAgnt",
      configPath: "/Users/fixture-user/.codex/profiles/acp-smoke/config.toml"
    });
    expect(MockTransport.lastConfigValueWritePayload).toEqual({
      keyPath: "projects",
      value: {
        "/Users/fixture-user/github/PwrAgnt": {
          trust_level: "trusted"
        }
      },
      mergeStrategy: "upsert",
      filePath: "/Users/fixture-user/.codex/profiles/acp-smoke/config.toml"
    });

    await client.close();
  });

  it("preserves tool metadata on live item notifications", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => []
    });

    await client.getInitializeResult();

    const notifications: Array<{ method: string; params: Record<string, unknown> }> = [];
    client.onNotification((notification) => {
      notifications.push(
        notification as { method: string; params: Record<string, unknown> }
      );
    });

    const transport = MockTransport.instances.at(-1);
    expect(transport).toBeDefined();

    transport!.emitInbound({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        threadId: "thread-2",
        turnId: "turn-2",
        item: {
          id: "item-tool-1",
          type: "commandExecution",
          status: "inProgress",
          name: "write_stdin",
          arguments: "{\"session_id\":40500,\"chars\":\"\",\"yield_time_ms\":1000}",
        }
      }
    });

    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(notifications).toEqual([
      {
        method: "item/started",
        params: expect.objectContaining({
          threadId: "thread-2",
          turnId: "turn-2",
          item: expect.objectContaining({
            id: "item-tool-1",
            type: "commandExecution",
            toolName: "write_stdin",
            arguments: {
              session_id: 40500,
              chars: "",
              yield_time_ms: 1000
            }
          })
        })
      }
    ]);

    await client.close();
  });

  it("extracts update_plan function calls from thread/read", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.readThreadResultByThreadId.set("thread-plan-call", {
      thread: {
        turns: [
          {
            id: "turn-1",
            startedAt: 1_763_500_300,
            items: [
              {
                type: "userMessage",
                id: "item-1",
                content: [{ type: "text", text: "Build the task list rendering." }]
              },
              {
                type: "function_call",
                id: "item-2",
                name: "update_plan",
                arguments: JSON.stringify({
                  explanation: "Track the desktop work in three steps.",
                  plan: [
                    { step: "Normalize replay", status: "pending" },
                    { step: "Render plan cards", status: "pending" },
                    { step: "Verify with tests", status: "pending" }
                  ]
                })
              }
            ]
          }
        ]
      }
    });

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => []
    });

    const replay = await client.readThread({
      threadId: "thread-plan-call"
    });
    const turn = {
      id: "turn-1",
      startedAt: 1_763_500_300_000
    };

    expect(replay.entries).toEqual([
      {
        type: "message",
        id: "item-1",
        role: "user",
        text: "Build the task list rendering.",
        createdAt: 1_763_500_300_000,
          parts: [
            {
              type: "text",
              text: "Build the task list rendering."
            }
          ],
          turn
        },
      {
        type: "plan",
        id: "item-2",
        createdAt: undefined,
        explanation: "Track the desktop work in three steps.",
        steps: [
          { step: "Normalize replay", status: "pending" },
          { step: "Render plan cards", status: "pending" },
          { step: "Verify with tests", status: "pending" }
        ],
        turn
      }
    ]);

    await client.close();
  });

  it("extracts wrapped update_plan response items from thread/read", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.readThreadResultByThreadId.set("thread-wrapped-plan-call", {
      thread: {
        turns: [
          {
            id: "turn-1",
            startedAt: 1_763_500_350,
            items: [
              {
                type: "userMessage",
                id: "item-1",
                content: [{ type: "text", text: "Trace the image preview bug." }]
              },
              {
                type: "response_item",
                id: "item-2",
                payload: {
                  type: "function_call",
                  name: "update_plan",
                  arguments: JSON.stringify({
                    explanation: "Verify the renderer path before changing it.",
                    plan: [
                      { step: "Read the replay normalizer", status: "completed" },
                      { step: "Inspect the renderer", status: "in_progress" },
                      { step: "Summarize the findings", status: "pending" }
                    ]
                  })
                }
              }
            ]
          }
        ]
      }
    });

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => []
    });

    const replay = await client.readThread({
      threadId: "thread-wrapped-plan-call"
    });
    const turn = {
      id: "turn-1",
      startedAt: 1_763_500_350_000
    };

    expect(replay.entries).toEqual([
      {
        type: "message",
        id: "item-1",
        role: "user",
        text: "Trace the image preview bug.",
        createdAt: 1_763_500_350_000,
          parts: [
            {
              type: "text",
              text: "Trace the image preview bug."
            }
          ],
          turn
        },
      {
        type: "plan",
        id: "item-2",
        createdAt: undefined,
        explanation: "Verify the renderer path before changing it.",
        steps: [
          { step: "Read the replay normalizer", status: "completed" },
          { step: "Inspect the renderer", status: "in_progress" },
          { step: "Summarize the findings", status: "pending" }
        ],
        turn
      }
    ]);

    await client.close();
  });

  it("normalizes skills/list results for composer autocomplete", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => []
    });

    const skills = await client.listSkills({
      cwds: ["/Users/fixture-user/pwrdrvr/PwrAgent"],
    });

    expect(skills).toEqual([
      {
        commands: [
          {
            name: "resume",
            description: "Resume the active task.",
            aliases: ["continue"],
            scope: "backend",
            source: "provider",
          },
        ],
        cwd: "/Users/fixture-user/pwrdrvr/PwrAgent",
        skills: [
          {
            name: "frontend-design",
            description: "Design and verify renderer UI work.",
            shortDescription: "Renderer UI design workflow.",
            path: "/Users/fixture-user/.codex/skills/frontend-design/SKILL.md",
            scope: "user",
            enabled: true,
          },
          {
            // SKILL.json's interface summary wins over the legacy SKILL.md
            // one, and the owning plugin comes through for the origin chip.
            name: "documents:documents",
            description: "Create, edit, and review Word documents and Google Docs in depth.",
            shortDescription: "Create and edit Word and Google Docs files",
            path: "/Users/fixture-user/.codex/plugins/cache/openai-primary-runtime/documents/26.904.11930/skills/documents/SKILL.md",
            scope: "user",
            enabled: true,
            pluginId: "documents@openai-primary-runtime",
          },
        ],
      },
    ]);

    await client.close();
  });

  it.each([
    { detail: "toolsAndAuthOnly" as const, delayMs: 95_000, timeoutMs: 120_000 },
    { detail: "full" as const, delayMs: 395_000, timeoutMs: 420_000 },
  ])("waits for Codex $detail inventory and still bounds a hung request", async ({
    detail, delayMs, timeoutMs,
  }) => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({ command: "codex" });
    await client.listMcpServers({ detail });
    const transport = MockTransport.instances.at(-1)!;
    MockTransport.deferMcpServerStatus = true;
    vi.useFakeTimers();
    try {
      const inventory = client.listMcpServers({ threadId: "thread-1", detail });
      const response = expect(inventory).resolves.toEqual([]);
      await vi.advanceTimersByTimeAsync(delayMs);
      expect(transport.mcpServerStatusResponse).toBeDefined();
      transport.mcpServerStatusResponse!();
      await response;

      const hung = client.listMcpServers({ detail });
      const failure = expect(hung).rejects.toThrow("json-rpc timeout: mcpServerStatus/list");
      await vi.advanceTimersByTimeAsync(timeoutMs);
      await failure;
    } finally {
      await client.close();
      vi.useRealTimers();
    }
  });

  it.each([
    { requestTimeoutMs: 150, mcpInventoryTimeoutMs: undefined, expectedMs: 150 },
    { requestTimeoutMs: 150, mcpInventoryTimeoutMs: 250, expectedMs: 250 },
  ])("honors MCP inventory timeout overrides: $expectedMs ms", async ({
    requestTimeoutMs, mcpInventoryTimeoutMs, expectedMs,
  }) => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({
      command: "codex", requestTimeoutMs, mcpInventoryTimeoutMs,
    });
    await client.listMcpServers({ detail: "toolsAndAuthOnly" });
    MockTransport.deferMcpServerStatus = true;
    vi.useFakeTimers();
    try {
      let settled = false;
      const inventory = client.listMcpServers({ detail: "toolsAndAuthOnly" });
      const failure = expect(inventory).rejects.toThrow("json-rpc timeout: mcpServerStatus/list");
      void inventory.catch(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(expectedMs - 1);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await failure;
    } finally {
      await client.close();
      vi.useRealTimers();
    }
  });

  it("normalizes MCP inventory without forwarding tool schemas", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.threadMcpServerStatusResult = {
      data: [
        {
          name: "atlassian-rovo",
          serverInfo: null,
          authStatus: "oAuth",
          tools: {
            search: {
              description: "Never forward this schema",
              inputSchema: { type: "object", properties: { query: {} } },
            },
            fetch: { inputSchema: { type: "object" } },
          },
          resources: [
            {
              name: "sites",
              title: "Confluence sites",
              uri: "atlassian://sites",
            },
          ],
          resourceTemplates: [
            {
              name: "page",
              uriTemplate: "atlassian://page/{id}",
            },
          ],
        },
      ],
      nextCursor: null,
    };
    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    await expect(client.listMcpServers({
      threadId: "thread-1",
      detail: "full",
    })).resolves.toEqual([
      {
        name: "atlassian-rovo",
        authStatus: "oAuth",
        tools: ["fetch", "search"],
        resources: [
          {
            name: "sites",
            title: "Confluence sites",
            uri: "atlassian://sites",
          },
        ],
        resourceTemplates: [
          {
            name: "page",
            uriTemplate: "atlassian://page/{id}",
          },
        ],
      },
    ]);
    const request = MockTransport.instances.at(-1)!.sentMessages
      .map((message) => JSON.parse(message) as {
        method?: string;
        params?: Record<string, unknown>;
      })
      .find((message) => message.method === "mcpServerStatus/list");
    expect(request?.params).toEqual({
      threadId: "thread-1",
      detail: "full",
      limit: 100,
    });

    await client.close();
  });

  it("preserves an unknown MCP authentication status", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.threadMcpServerStatusResult = {
      data: [
        {
          name: "offline-local-server",
          serverInfo: null,
          authStatus: "unknown",
          tools: {},
          resources: [],
          resourceTemplates: [],
        },
      ],
      nextCursor: null,
    };
    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    await expect(client.listMcpServers({
      threadId: "thread-1",
      detail: "toolsAndAuthOnly",
    })).resolves.toEqual([
      {
        name: "offline-local-server",
        authStatus: "unknown",
        tools: [],
      },
    ]);

    await client.close();
  });

  it("rejects an MCP app from another turn on the older item-list path", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.threadItemsReadError = { code: -32601, message: "Method not found" };
    MockTransport.threadItemsListResultByRequest.set("thread:turn:", {
      data: [{ turnId: "different", item: { type: "mcpToolCall", id: "item" } }], nextCursor: null,
    });
    const client = new CodexAppServerClient();
    try {
      const resume = vi.fn();
      await expect(client.readMcpApp({ backend: "codex", threadId: "thread", turnId: "turn", itemId: "item" }, resume))
        .rejects.toThrow("outside the requested turn");
      expect(resume).not.toHaveBeenCalled();
    } finally {
      await client.close();
    }
  });

  it("binds an MCP app to the selected turn when history reuses a call ID", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient();
    const first = { backend: "codex", threadId: "thread", turnId: "one", itemId: "chart" } as const;
    const second = { ...first, turnId: "two" };
    const uri = "ui://charts/plot";
    const resume = vi.fn();
    const execute = vi.fn(() => ({ result: { content: [] } }));
    MockTransport.instances.at(-1)!.respond = (method, params) => {
      if (method === "thread/items/read") return { result: { data: [{ turnId: params.turnId, item: {
        type: "mcpToolCall", status: "completed", id: first.itemId, tool: "plot", server: "charts",
        mcpAppResourceUri: uri, arguments: { period: params.turnId }, result: { content: [] },
      } }] } };
      if (method === "mcpServerStatus/list") return { result: { data: [{ name: "charts", tools: { plot: { name: "plot" } } }] } };
      if (method === "mcpServer/resource/read") return { result: { contents: [{ uri, text: "Chart", mimeType: "text/html;profile=mcp-app" }] } };
      if (method === "mcpServer/tool/call") return execute();
    };
    try {
      const app = await client.readMcpApp(first, resume);
      const other = await client.readMcpApp(second, resume);
      expect(other.binding).not.toEqual(app.binding);
      await expect(client.callMcpAppTool({ ...second, binding: app.binding, tool: "plot", arguments: {} }, resume))
        .rejects.toThrow("app changed");
      expect(execute).not.toHaveBeenCalled();
    } finally {
      await client.close();
    }
  });

  it("reopens an MCP app with its saved registration and rechecks each tool grant", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const { JsonRpcConnection } = await import("@pwrdrvr/agent-transport");
    const rpc = vi.spyOn(JsonRpcConnection.prototype, "request");
    const client = new CodexAppServerClient();
    const transport = MockTransport.instances.at(-1)!;
    const ref = { backend: "codex", threadId: "thread-1", turnId: "turn-1", itemId: "plot-1" } as const;
    const item = { type: "mcpToolCall", id: ref.itemId, status: "completed", server: "charts", environmentId: "remote-env",
      tool: "plot", appContext: null, mcpAppResourceUri: "ui://charts/plot", arguments: {}, result: { content: [] } };
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    let loaded = false;
    let visible = true;
    transport.respond = (method, params) => {
      calls.push({ method, params });
      if (method === "thread/items/read") return { result: { data: [{ turnId: ref.turnId, item }] } };
      if (method === "thread/resume") { loaded = true; return { result: { thread: { id: ref.threadId } } }; }
      if (method === "mcpServerStatus/list") return loaded ? { result: { nextCursor: null, data: [
        { name: "charts", environmentId: "other-env", tools: { plot: {}, update: { name: "update" } } },
        { name: "charts", environmentId: item.environmentId, tools: {
          plot: { name: "plot" }, update: { name: "update", _meta: { ui: { visibility: [visible ? "app" : "model"] } } },
        } },
      ] } } : { error: { code: -32602, message: "thread not found: thread-1" } };
      if (method === "mcpServer/resource/read") return { result: { contents: [
        { uri: "ui://other", text: "other", mimeType: "text/html;profile=mcp-app" },
        { uri: item.mcpAppResourceUri, blob: Buffer.from("<b>plot</b>").toString("base64"), mimeType: "text/html;profile=mcp-app" },
      ] } };
      if (method === "mcpServer/tool/call") return { result: { content: [] } };
    };
    try {
      const resume = vi.fn(async () => ({ config: { mcp_servers: { charts: { enabled: true } } } }));
      const app = await client.readMcpApp(ref, resume);
      expect(app).toMatchObject({ html: "<b>plot</b>", tool: "plot" });
      const call = { ...ref, binding: app.binding, tool: "update", arguments: { value: 1 } };
      loaded = false;
      await expect(client.callMcpAppTool(call, resume)).resolves.toEqual({ content: [] });
      const deadlineFor = (name: string) => rpc.mock.calls.find(([method]) => method === name)?.[2];
      expect(deadlineFor("mcpServerStatus/list")).toBe(120_000);
      expect(deadlineFor("mcpServer/resource/read")).toBeGreaterThan(120_000);
      expect(deadlineFor("mcpServer/tool/call")).toBeGreaterThan(60 * 60_000);
      visible = false;
      loaded = false;
      await expect(client.callMcpAppTool(call, resume)).rejects.toThrow("unavailable to the app");
      await expect(client.readMcpApp({ ...ref, turnId: "other-turn" }, resume)).rejects.toThrow("no MCP app");
      expect(resume).toHaveBeenCalledTimes(3);
      expect(calls.filter(x => x.method === "thread/resume").map(x => x.params)).toMatchObject(
        Array(3).fill({ threadId: ref.threadId, config: { mcp_servers: { charts: { enabled: true } } } }),
      );
      expect(calls.filter(x => x.method === "mcpServer/resource/read").map(x => x.params)).toEqual([{
        threadId: ref.threadId, environmentId: item.environmentId, server: item.server, uri: item.mcpAppResourceUri,
      }]);
      expect(calls.filter(x => x.method === "mcpServer/tool/call").map(x => x.params)).toEqual([{
        threadId: ref.threadId, environmentId: item.environmentId, server: item.server, tool: "update", arguments: { value: 1 },
      }]);
      expect(calls.filter(x => x.method === "mcpServerStatus/list").every(x => x.params.threadId === ref.threadId)).toBe(true);
    } finally {
      rpc.mockRestore();
      await client.close();
    }
  });

  it("falls back to global MCP inventory when the thread is not loaded", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.mcpServerStatusThreadError = {
      code: -32602,
      message: "thread not found: thread-idle",
    };
    MockTransport.threadMcpServerStatusResult = {
      data: [
        {
          name: "atlassian-rovo", environmentId: "profile",
          serverInfo: null,
          authStatus: "oAuth",
          tools: { search: { inputSchema: { type: "object" } } },
          resources: [],
          resourceTemplates: [],
        },
      ],
      nextCursor: null,
    };
    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    await expect(client.listMcpServers({
      threadId: "thread-idle",
      detail: "toolsAndAuthOnly",
    })).resolves.toEqual([
      {
        name: "atlassian-rovo",
        authStatus: "oAuth",
        tools: ["search"],
      },
    ]);
    const requests = MockTransport.instances.at(-1)!.sentMessages
      .map((message) => JSON.parse(message) as {
        method?: string;
        params?: Record<string, unknown>;
      })
      .filter((message) => message.method === "mcpServerStatus/list");
    expect(requests.map((request) => request.params)).toEqual([
      {
        threadId: "thread-idle",
        detail: "toolsAndAuthOnly",
        limit: 100,
      },
      {
        detail: "toolsAndAuthOnly",
        limit: 100,
      },
    ]);

    await client.close();
  });

  it("reloads MCP config through the app-server protocol", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    await expect(client.reloadMcpConfig()).resolves.toBeUndefined();
    const requests = MockTransport.instances.at(-1)!.sentMessages.map(
      (message) => JSON.parse(message) as { method?: string; params?: unknown },
    );
    expect(requests).toContainEqual(
      expect.objectContaining({
        method: "config/mcpServer/reload",
      }),
    );

    await client.close();
  });

  it("recognizes an MCP inventory that reports not_logged_in", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.threadMcpServerStatusResult = { data: [{
      name: "atlas", environmentId: null, authStatus: "not_logged_in", tools: {}, resources: [], resourceTemplates: [],
    }], nextCursor: null };
    const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
    try {
      expect(await client.listMcpServers({ threadId: "thread-1", detail: "toolsAndAuthOnly" }))
        .toMatchObject([{ name: "atlas", environmentId: null, authStatus: "notLoggedIn" }]);
    } finally {
      await client.close();
    }
  });

  it("starts MCP OAuth login through the app-server protocol", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    await expect(client.startMcpServerOAuthLogin({ name: "datadog" }))
      .resolves.toEqual({ authorizationUrl: "https://example.test/oauth" });
    expect(MockTransport.instances.at(-1)!.sentMessages.map(
      (message) => JSON.parse(message),
    )).toContainEqual(expect.objectContaining({
      method: "mcpServer/oauth/login",
      params: { name: "datadog", timeoutSecs: 120 },
    }));

    await expect(client.startMcpServerOAuthLogin({ name: "datadog", threadId: "thread-a", environmentId: "dev" }))
      .resolves.toEqual({ authorizationUrl: "https://example.test/oauth", loginId: "attempt-1" });
    expect(MockTransport.instances.at(-1)!.sentMessages.map((message) => JSON.parse(message))).toContainEqual(expect.objectContaining({
      method: "mcpServer/oauth/login", params: { name: "datadog", threadId: "thread-a", environmentId: "dev", timeoutSecs: 120 },
    }));
    await client.close();
  });

  it("removes one quoted MCP server config key and reloads", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    await expect(client.removeMcpServer({ name: "search.compare\\dev\"" }))
      .resolves.toBeUndefined();
    expect(MockTransport.lastConfigValueWritePayload).toEqual({
      keyPath: "mcp_servers.\"search.compare\\\\dev\\\"\"",
      value: null,
      mergeStrategy: "replace",
    });
    expect(MockTransport.instances.at(-1)!.sentMessages.map(
      (message) => JSON.parse(message).method,
    )).toContain("config/mcpServer/reload");

    await client.close();
  });

  it("adds observed MCP startup failures to inventory", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.threadMcpServerStatusResult = {
      data: [{
        name: "datadog",
        serverInfo: null,
        authStatus: "oAuth",
        tools: {},
        resources: [],
        resourceTemplates: [],
      }],
      nextCursor: null,
    };
    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });
    await client.getInitializeResult();
    MockTransport.instances.at(-1)!.emitInbound({
      jsonrpc: "2.0",
      method: "mcpServer/startupStatus/updated",
      params: {
        name: "datadog",
        status: "failed",
        error: "invalid_grant",
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(codexClientLogError).toHaveBeenCalledWith("MCP server startup failed", {
      serverName: "datadog",
      error: "invalid_grant",
    });
    await expect(client.listMcpServers({ detail: "toolsAndAuthOnly" }))
      .resolves.toEqual([{
        name: "datadog",
        authStatus: "oAuth",
        startupStatus: "failed",
        startupError: "invalid_grant",
        tools: [],
      }]);
    await client.reloadMcpConfig();
    await expect(client.listMcpServers({ detail: "toolsAndAuthOnly" }))
      .resolves.toEqual([{
        name: "datadog",
        authStatus: "oAuth",
        tools: [],
      }]);

    await client.close();
  });

  it("keeps MCP startup status scoped to its inventory thread", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.threadMcpServerStatusResult = {
      data: [{
        name: "atlassian",
        serverInfo: null,
        authStatus: "oAuth",
        tools: {},
        resources: [],
        resourceTemplates: [],
      }],
      nextCursor: null,
    };
    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });
    await client.getInitializeResult();
    const transport = MockTransport.instances.at(-1)!;
    transport.emitInbound({
      jsonrpc: "2.0",
      method: "mcpServer/startupStatus/updated",
      params: {
        threadId: "thread-a",
        name: "atlassian",
        status: "failed",
        error: "thread-a invalid_grant",
      },
    });
    transport.emitInbound({
      jsonrpc: "2.0",
      method: "mcpServer/startupStatus/updated",
      params: {
        threadId: "thread-b",
        name: "atlassian",
        status: "ready",
        error: null,
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(codexClientLogError).toHaveBeenCalledWith("MCP server startup failed", {
      serverName: "atlassian",
      threadId: "thread-a",
      error: "thread-a invalid_grant",
    });
    expect(codexClientLogError).not.toHaveBeenCalledWith("MCP server startup failed", expect.objectContaining({
      threadId: "thread-b",
    }));
    await expect(client.listMcpServers({
      threadId: "thread-a",
      detail: "toolsAndAuthOnly",
    })).resolves.toEqual([expect.objectContaining({
      name: "atlassian",
      startupStatus: "failed",
      startupError: "thread-a invalid_grant",
    })]);
    await expect(client.listMcpServers({
      threadId: "thread-b",
      detail: "toolsAndAuthOnly",
    })).resolves.toEqual([expect.objectContaining({
      name: "atlassian",
      startupStatus: "ready",
    })]);
    await expect(client.listMcpServers({
      detail: "toolsAndAuthOnly",
    })).resolves.toEqual([{
      name: "atlassian",
      authStatus: "oAuth",
      tools: [],
    }]);

    await client.close();
  });

  it("extracts thread ids from nested thread results when creating a thread", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => []
    });

    const created = await client.startThread({
      cwd: "/Users/fixture-user/.pwragent/projects/2026-04-16-ab12cd"
    });

    expect(created).toEqual({
      threadId: "thread-3"
    });

    await client.close();
  });

  it("passes explicit user source classification when starting Codex threads", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    await client.startThread({
      cwd: "/Users/fixture-user/.pwragent/projects/2026-04-16-ab12cd",
      threadSource: "user",
    });

    const request = MockTransport.instances[0]?.sentMessages
      .map((message) => JSON.parse(message) as { method?: string; params?: unknown })
      .find((payload) => payload.method === "thread/start");
    expect(request?.params).toMatchObject({
      cwd: "/Users/fixture-user/.pwragent/projects/2026-04-16-ab12cd",
      threadSource: "user",
    });

    await client.close();
  });

  it("forks a Codex thread through thread/fork with workspace and permission overrides", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    const forked = await client.forkThread({
      threadId: "thread-2",
      cwd: "/Users/fixture-user/pwrdrvr/PwrAgent",
      model: "gpt-5.5",
      approvalPolicy: "on-request",
      sandbox: "workspace-write",
      serviceTier: "fast",
      fastMode: true,
      codexEnvironmentRuntime: {
        environmentId: "pwragent",
        environmentName: "PwrAgent",
        executionTarget: "local",
        shellEnvironment: {
          ELECTRON_RENDERER_URL: "http://localhost:5175",
          PATH: "/Users/fixture-user/.nvm/versions/node/v24.14.1/bin:/usr/bin",
          NVM_DIR: "/Users/fixture-user/.nvm",
        },
      },
    });

    expect(forked).toEqual({
      threadId: "thread-fork",
    });
    const request = MockTransport.instances[0]?.sentMessages
      .map((message) => JSON.parse(message) as { method?: string; params?: unknown })
      .find((payload) => payload.method === "thread/fork");
    expect(request?.params).toMatchObject({
      threadId: "thread-2",
      cwd: "/Users/fixture-user/pwrdrvr/PwrAgent",
      runtimeWorkspaceRoots: ["/Users/fixture-user/pwrdrvr/PwrAgent"],
      model: "gpt-5.5",
      approvalPolicy: "on-request",
      sandbox: "workspace-write",
      serviceTier: "priority",
      config: {
        "shell_environment_policy.set.PATH":
          "/Users/fixture-user/.nvm/versions/node/v24.14.1/bin:/usr/bin",
        "shell_environment_policy.set.NVM_DIR": "/Users/fixture-user/.nvm",
      },
      excludeTurns: true,
      threadSource: "user",
    });
    expect(
      (request?.params as { config?: Record<string, unknown> } | undefined)?.config?.[
        "shell_environment_policy.set.ELECTRON_RENDERER_URL"
      ],
    ).toBeUndefined();

    await client.close();
  });

  it("withholds setup variables from Codex when the profile turns them off", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    let passSetupVariables = false;
    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
      passSetupVariablesToAgents: () => passSetupVariables,
    });
    const codexEnvironmentRuntime = {
      environmentId: "pwragent",
      environmentName: "PwrAgent",
      executionTarget: "local" as const,
      shellEnvironment: {
        PATH: "/Users/fixture-user/.nvm/versions/node/v24.14.1/bin:/usr/bin",
        NVM_DIR: "/Users/fixture-user/.nvm",
      },
    };
    const configOf = (method: string) => {
      const requests = MockTransport.instances[0]?.sentMessages
        .map((message) => JSON.parse(message) as { method?: string; params?: { config?: Record<string, unknown> } })
        .filter((payload) => payload.method === method) ?? [];
      return requests.at(-1)?.params?.config ?? {};
    };
    const policyKeys = (config: Record<string, unknown>) =>
      Object.keys(config).filter((key) => key.startsWith("shell_environment_policy.set."));

    await client.startThread({ cwd: "/Users/fixture-user/pwrdrvr/PwrAgent", codexEnvironmentRuntime });
    expect(policyKeys(configOf("thread/start"))).toEqual([]);

    await client.forkThread({ threadId: "thread-2", cwd: "/Users/fixture-user/pwrdrvr/PwrAgent", codexEnvironmentRuntime });
    expect(policyKeys(configOf("thread/fork"))).toEqual([]);

    await client.startTurn({
      threadId: "thread-1",
      input: [{ type: "text", text: "hello" }],
      codexEnvironmentRuntime,
    });
    expect(policyKeys(configOf("thread/resume"))).toEqual([]);

    passSetupVariables = true;
    await client.startTurn({
      threadId: "thread-1",
      input: [{ type: "text", text: "again" }],
      codexEnvironmentRuntime,
    });
    expect(policyKeys(configOf("thread/resume"))).toEqual([
      "shell_environment_policy.set.PATH",
      "shell_environment_policy.set.NVM_DIR",
    ]);

    await client.close();
  });

  it("forks a Codex thread from a CAS-provided rollout path without reading it", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    await expect(
      client.forkThread({
        threadId: "source-thread",
        path: "/Users/example/.codex/sessions/source-thread.jsonl",
        cwd: "/Users/example/project",
      }),
    ).resolves.toEqual({
      threadId: "thread-fork",
    });

    const request = MockTransport.instances[0]?.sentMessages
      .map((message) => JSON.parse(message) as { method?: string; params?: unknown })
      .find((payload) => payload.method === "thread/fork");
    expect(request?.params).toMatchObject({
      threadId: "source-thread",
      path: "/Users/example/.codex/sessions/source-thread.jsonl",
      cwd: "/Users/example/project",
      excludeTurns: true,
      threadSource: "user",
    });

    await client.close();
  });

  it("passes dynamic tool specs when creating a thread", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    await client.startThread({
      cwd: "/Users/fixture-user/.pwragent/projects/2026-04-16-ab12cd",
      dynamicTools: [
        {
          type: "namespace",
          name: "pwragent_automations",
          description: "PwrAgent automation tools.",
          tools: [
            {
              type: "function",
              name: "list_automations",
              description: "List attached automations.",
              inputSchema: {
                type: "object",
                additionalProperties: false,
              },
              deferLoading: false,
            },
          ],
        },
      ],
    });

    const transport = MockTransport.instances.at(-1);
    expect(transport).toBeDefined();
    const startPayload = transport!.sentMessages
      .map((message) => JSON.parse(message) as { method?: string; params?: unknown })
      .find((payload) => payload.method === "thread/start");

    expect(startPayload?.params).toMatchObject({
      cwd: "/Users/fixture-user/.pwragent/projects/2026-04-16-ab12cd",
      dynamicTools: [
        {
          type: "namespace",
          name: "pwragent_automations",
          description: "PwrAgent automation tools.",
          tools: [
            {
              type: "function",
              name: "list_automations",
              description: "List attached automations.",
              inputSchema: {
                type: "object",
                additionalProperties: false,
              },
              deferLoading: false,
            },
          ],
        },
      ],
    });

    await client.close();
  });

  it("passes a complete dynamic tool replacement when resuming a thread", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const dynamicTools: DynamicToolSpec[] = [
      {
        type: "namespace",
        name: "pwragent",
        description: "PwrAgent tools.",
        tools: [
          {
            type: "function",
            name: "read_token_miser_output",
            description: "Read selected Token Miser output.",
            inputSchema: {
              type: "object",
              additionalProperties: false,
            },
            deferLoading: false,
          },
        ],
      },
    ];
    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    await client.startTurn({
      threadId: "thread-existing",
      input: [{ type: "text", text: "Continue." }],
      dynamicTools,
    });

    const requests = MockTransport.instances.at(-1)!.sentMessages.map(
      (message) => JSON.parse(message) as {
        method?: string;
        params?: Record<string, unknown>;
      },
    );
    expect(
      requests.find((request) => request.method === "thread/resume")?.params,
    ).toMatchObject({
      threadId: "thread-existing",
      dynamicTools,
    });
    expect(
      requests.find((request) => request.method === "turn/start")?.params,
    ).not.toHaveProperty("dynamicTools");

    await client.close();
  });

  it("sends managed Token Miser activation only on thread start and resume", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({ command: "codex" });

    await client.startThread({
      pwrdrvrTokenMiser: { version: 1, enabled: true },
    });
    await client.startTurn({
      threadId: "thread-existing",
      input: [{ type: "text", text: "Continue." }],
      pwrdrvrTokenMiser: null,
    });

    const requests = MockTransport.instances.at(-1)!.sentMessages.map(
      (message) => JSON.parse(message) as {
        method?: string;
        params?: Record<string, unknown>;
      },
    );
    expect(
      requests.find((request) => request.method === "thread/start")?.params,
    ).toMatchObject({
      pwrdrvrTokenMiser: { version: 1, enabled: true },
    });
    expect(
      requests.find((request) => request.method === "thread/resume")?.params,
    ).toMatchObject({
      threadId: "thread-existing",
      pwrdrvrTokenMiser: null,
    });
    expect(
      requests.find((request) => request.method === "turn/start")?.params,
    ).not.toHaveProperty("pwrdrvrTokenMiser");

    await client.close();
  });

  it("starts an ephemeral review with creation-time tools without resuming a missing rollout", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
    const dynamicTools: DynamicToolSpec[] = [{
      type: "function", name: "read_token_miser_output", description: "Read review tool output.",
      inputSchema: { type: "object" },
    }];
    MockTransport.threadResumeError = { message: "no rollout found for thread id ephemeral-review" };
    try {
      const thread = await client.startThread({ ephemeral: true, dynamicTools });
      await expect(client.startTurn({
        threadId: thread.threadId,
        input: [{ type: "text", text: "Perform a code review." }],
      })).resolves.toMatchObject({ turnId: "turn-1" });
      const requests = MockTransport.instances.flatMap((transport) => transport.sentMessages)
        .map((message) => JSON.parse(message));
      expect(requests.find((request) => request.method === "thread/start")?.params)
        .toMatchObject({ ephemeral: true, dynamicTools });
      expect(requests.some((request) => request.method === "thread/resume")).toBe(false);
      expect(requests.find((request) => request.method === "turn/start")?.params.threadId).toBe(thread.threadId);
    } finally {
      await client.close();
    }
  });

  it("refreshes dynamic tools before the first turn only when requested", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.threadStartResult = {
      thread: {
        id: "thread-first-refresh",
      },
    };
    MockTransport.turnStartResult = {
      thread: {
        id: "thread-first-refresh",
      },
      turn: {
        id: "turn-first-refresh",
      },
    };
    const dynamicTools: DynamicToolSpec[] = [
      {
        type: "namespace",
        name: "pwragent",
        description: "PwrAgent tools.",
        tools: [
          {
            type: "function",
            name: "read_token_miser_output",
            description: "Read selected Token Miser output.",
            inputSchema: {
              type: "object",
              additionalProperties: false,
            },
            deferLoading: false,
          },
        ],
      },
    ];
    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    const thread = await client.startThread({
      dynamicTools: [],
    });
    await client.startTurn({
      threadId: thread.threadId,
      input: [{ type: "text", text: "First prompt." }],
      dynamicTools,
    });

    const requests = MockTransport.instances.at(-1)!.sentMessages.map(
      (message) => JSON.parse(message) as {
        method?: string;
        params?: Record<string, unknown>;
      },
    );
    expect(requests.map((request) => request.method)).toEqual(
      expect.arrayContaining(["thread/start", "thread/resume", "turn/start"]),
    );
    expect(
      requests.find((request) => request.method === "thread/resume")?.params,
    ).toMatchObject({
      threadId: "thread-first-refresh",
      dynamicTools,
    });

    await client.close();
  });

  it("refreshes a replacement catalog before a fork's first turn", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    const fork = await client.forkThread({ threadId: "thread-source" });
    await client.startTurn({
      threadId: fork.threadId,
      input: [{ type: "text", text: "First fork prompt." }],
      dynamicTools: [],
    });

    const requests = MockTransport.instances.at(-1)!.sentMessages.map(
      (message) => JSON.parse(message) as {
        method?: string;
        params?: Record<string, unknown>;
      },
    );
    expect(
      requests.find((request) => request.method === "thread/resume")?.params,
    ).toMatchObject({
      threadId: "thread-fork",
      dynamicTools: [],
    });
    expect(requests.map((request) => request.method)).toContain("turn/start");

    await client.close();
  });

  it("passes thread-local MCP config and redacts MCP credentials from observers", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const observedMessages: string[] = [];
    const config = {
      mcp_servers: {
        pwragent_apps: {
          enabled: true,
          command: "/tmp/relay",
          args: ["--fixture"],
          env: { PWRAGENT_CODEX_MCP_GRANT: "pwragent-stdio-fixture-secret" },
        },
        pwragent_pdf: {
          enabled: true,
          http_headers: {
            Authorization: "Bearer pwragent-pdf-secret",
          },
          url: "http://127.0.0.1:42137/mcp",
        },
      },
    };
    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
      connectionObserver: {
        onMessage: (event) => {
          observedMessages.push(event.raw);
        },
      },
    });

    await client.startThread({ config });
    await client.startTurn({
      threadId: "thread-existing",
      input: [{ type: "text", text: "Continue." }],
      config,
      fastMode: true,
    });
    await client.forkThread({
      threadId: "thread-source",
      config,
    });

    const transport = MockTransport.instances.at(-1);
    const requests = transport!.sentMessages.map(
      (message) => JSON.parse(message) as {
        method?: string;
        params?: Record<string, unknown>;
      },
    );
    const threadStart = requests.find((request) => request.method === "thread/start")?.params;
    const threadResume = requests.find((request) => request.method === "thread/resume")?.params;
    const threadFork = requests.find((request) => request.method === "thread/fork")?.params;

    expect(threadStart).toMatchObject({ config });
    expect(threadResume).toMatchObject({
      serviceTier: "priority",
      config,
    });
    expect(threadFork).toMatchObject({ config });
    expect(observedMessages.join("\n")).not.toContain("pwragent-pdf-secret");
    expect(observedMessages.join("\n")).not.toContain("pwragent-stdio-fixture-secret");
    expect(observedMessages.join("\n")).toContain('"PWRAGENT_CODEX_MCP_GRANT":"[redacted]"');

    await client.close();
  });

  it("uses the 0.144 App Server wire contracts and advertises tools only at thread start", async () => {
    MockTransport.serverVersion = "0.144.0";
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const dynamicTools: DynamicToolSpec[] = [
      {
        type: "namespace",
        name: "pwragent",
        description: "PwrAgent tools.",
        tools: [
          {
            type: "function",
            name: "search_threads",
            description: "Search PwrAgent threads.",
            inputSchema: {
              type: "object",
              additionalProperties: false,
            },
            deferLoading: false,
          },
        ],
      },
    ];
    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    await client.startThread({
      approvalPolicy: "on-failure",
      dynamicTools,
    });
    await client.forkThread({
      threadId: "thread-to-fork",
      approvalPolicy: "on-failure",
    });
    await client.startTurn({
      threadId: "thread-existing",
      input: [{ type: "text", text: "Continue" }],
      approvalPolicy: "on-failure",
    });

    const requests = MockTransport.instances.at(-1)!.sentMessages.map(
      (message) =>
        JSON.parse(message) as {
          method?: string;
          params?: Record<string, unknown>;
        },
    );
    const threadStart = requests.find(
      (request) => request.method === "thread/start",
    )?.params;
    const threadFork = requests.find(
      (request) => request.method === "thread/fork",
    )?.params;
    const threadResume = requests.find(
      (request) => request.method === "thread/resume",
    )?.params;
    const turnStart = requests.find(
      (request) => request.method === "turn/start",
    )?.params;

    for (const payload of [threadStart, threadFork, threadResume]) {
      expect(payload).not.toHaveProperty("persistExtendedHistory");
      expect(payload).toMatchObject({ approvalPolicy: "on-request" });
    }
    expect(turnStart).toMatchObject({ approvalPolicy: "on-request" });
    expect(threadStart?.dynamicTools).toEqual(dynamicTools);
    expect(threadResume).not.toHaveProperty("dynamicTools");
    expect(turnStart).not.toHaveProperty("dynamicTools");

    await client.close();
  });

  it("preserves the 0.135 App Server wire contracts for local old servers", async () => {
    MockTransport.serverVersion = "0.135.0";
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const dynamicTools: DynamicToolSpec[] = [
      {
        type: "namespace",
        name: "pwragent",
        description: "PwrAgent tools.",
        tools: [
          {
            type: "function",
            name: "search_threads",
            description: "Search PwrAgent threads.",
            inputSchema: {
              type: "object",
              additionalProperties: false,
            },
            deferLoading: false,
          },
        ],
      },
    ];
    const legacyDynamicTools = [
      {
        namespace: "pwragent",
        name: "search_threads",
        description: "Search PwrAgent threads.",
        inputSchema: {
          type: "object",
          additionalProperties: false,
        },
        deferLoading: false,
      },
    ];
    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    await client.startThread({
      approvalPolicy: "on-failure",
      dynamicTools,
    });
    await client.forkThread({
      threadId: "thread-to-fork",
      approvalPolicy: "on-failure",
    });
    await client.startTurn({
      threadId: "thread-existing",
      input: [{ type: "text", text: "Continue" }],
      approvalPolicy: "on-failure",
    });

    const requests = MockTransport.instances.at(-1)!.sentMessages.map(
      (message) =>
        JSON.parse(message) as {
          method?: string;
          params?: Record<string, unknown>;
        },
    );
    const threadStart = requests.find(
      (request) => request.method === "thread/start",
    )?.params;
    const threadFork = requests.find(
      (request) => request.method === "thread/fork",
    )?.params;
    const threadResume = requests.find(
      (request) => request.method === "thread/resume",
    )?.params;
    const turnStart = requests.find(
      (request) => request.method === "turn/start",
    )?.params;

    for (const payload of [threadStart, threadFork, threadResume]) {
      expect(payload).toMatchObject({
        approvalPolicy: "on-failure",
        persistExtendedHistory: false,
      });
    }
    expect(turnStart).toMatchObject({ approvalPolicy: "on-failure" });
    expect(threadStart?.dynamicTools).toEqual(legacyDynamicTools);
    expect(threadResume).not.toHaveProperty("dynamicTools");
    expect(turnStart).not.toHaveProperty("dynamicTools");

    await client.close();
  });

  it("passes local environment shell hydration to Codex thread/start config", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    await client.startThread({
      cwd: "/Users/fixture-user/pwrdrvr/PwrAgent",
      codexEnvironmentRuntime: {
        environmentId: "env",
        environmentName: "Env",
        executionTarget: "local",
        cwd: "/Users/fixture-user/pwrdrvr/PwrAgent",
        shellEnvironment: {
          ELECTRON_RENDERER_URL: "http://localhost:5175",
          PATH: "/Users/fixture-user/.nvm/versions/node/v26.0.0/bin:/usr/bin",
          NVM_DIR: "/Users/fixture-user/.nvm",
        },
      },
    });

    const transport = MockTransport.instances.at(-1);
    expect(transport).toBeDefined();
    const startPayload = transport!.sentMessages
      .map((message) => JSON.parse(message) as { method?: string; params?: unknown })
      .find((payload) => payload.method === "thread/start");

    expect(startPayload?.params).toMatchObject({
      cwd: "/Users/fixture-user/pwrdrvr/PwrAgent",
      config: {
        "shell_environment_policy.set.PATH":
          "/Users/fixture-user/.nvm/versions/node/v26.0.0/bin:/usr/bin",
        "shell_environment_policy.set.NVM_DIR": "/Users/fixture-user/.nvm",
      },
    });
    expect(
      (startPayload?.params as { config?: Record<string, unknown> } | undefined)?.config?.[
        "shell_environment_policy.set.ELECTRON_RENDERER_URL"
      ],
    ).toBeUndefined();

    await client.close();
  });

  it("preserves bundled tools in a hydrated Codex thread/start PATH", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const bundledToolsDirectory = await createBundledToolsDirectory();
    const capturedPath = "/Users/fixture-user/.nvm/versions/node/v26.0.0/bin:/usr/bin";
    const client = new CodexAppServerClient({
      bundledToolsDirectory,
      command: "codex",
      directoryResolver: async () => [],
    });
    try {
      await client.startThread({
        cwd: "/Users/fixture-user/pwrdrvr/PwrAgent",
        codexEnvironmentRuntime: {
          environmentId: "env",
          environmentName: "Env",
          executionTarget: "local",
          shellEnvironment: { PATH: capturedPath },
        },
      });

      const startPayload = MockTransport.instances.at(-1)?.sentMessages
        .map((message) => JSON.parse(message) as { method?: string; params?: unknown })
        .find((payload) => payload.method === "thread/start");
      expect(startPayload?.params).toMatchObject({
        config: {
          "shell_environment_policy.set.PATH":
            `${bundledToolsDirectory}${path.delimiter}${capturedPath}`,
        },
      });
    } finally {
      await client.close();
      await fs.rm(bundledToolsDirectory, { recursive: true, force: true });
    }
  });

  it("preserves bundled tools in a hydrated Codex thread/resume PATH", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const bundledToolsDirectory = await createBundledToolsDirectory();
    const capturedPath = "/Users/fixture-user/project/.venv/bin:/usr/bin";
    const client = new CodexAppServerClient({
      bundledToolsDirectory,
      command: "codex",
      directoryResolver: async () => [],
    });
    try {
      await client.startTurn({
        threadId: "thread-2",
        input: [{ type: "text", text: "Continue" }],
        codexEnvironmentRuntime: {
          environmentId: "env",
          environmentName: "Env",
          executionTarget: "local",
          shellEnvironment: { PATH: capturedPath },
        },
      });

      const resumePayload = MockTransport.instances.at(-1)?.sentMessages
        .map((message) => JSON.parse(message) as { method?: string; params?: unknown })
        .find((payload) => payload.method === "thread/resume");
      expect(resumePayload?.params).toMatchObject({
        config: {
          "shell_environment_policy.set.PATH":
            `${bundledToolsDirectory}${path.delimiter}${capturedPath}`,
        },
      });
    } finally {
      await client.close();
      await fs.rm(bundledToolsDirectory, { recursive: true, force: true });
    }
  });

  it("enables default-mode request_user_input in Codex thread/start config", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    await client.startThread({
      cwd: "/Users/fixture-user/pwrdrvr/PwrAgent",
      defaultModeRequestUserInput: true,
    });

    const transport = MockTransport.instances.at(-1);
    expect(transport).toBeDefined();
    const startPayload = transport!.sentMessages
      .map((message) => JSON.parse(message) as { method?: string; params?: unknown })
      .find((payload) => payload.method === "thread/start");

    expect(startPayload?.params).toMatchObject({
      cwd: "/Users/fixture-user/pwrdrvr/PwrAgent",
      config: {
        "features.default_mode_request_user_input": true,
      },
    });

    await client.close();
  });

  it("starts the first turn on a newly created thread without a resume preflight", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.turnStartResult = {
      thread: {
        id: "thread-3",
      },
      turn: {
        id: "turn-1",
      },
    };

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    const created = await client.startThread({
      cwd: "/Users/fixture-user/.pwragent/projects/2026-04-16-ab12cd",
      approvalPolicy: "never",
      sandbox: "danger-full-access",
    });
    await client.startTurn({
      threadId: created.threadId,
      input: [{ type: "text", text: "First prompt" }],
      approvalPolicy: "never",
      sandbox: "danger-full-access",
    });

    const transport = MockTransport.instances.at(-1);
    expect(transport).toBeDefined();
    const rpcMethods = transport!.sentMessages.map((message) => {
      const payload = JSON.parse(message) as { method?: string };
      return payload.method;
    });

    expect(rpcMethods).toContain("thread/start");
    expect(rpcMethods).toContain("turn/start");
    expect(rpcMethods).not.toContain("thread/resume");

    await client.close();
  });

  it("sends Fast mode as Codex priority serviceTier on the first turn of a newly created thread", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    const created = await client.startThread({
      cwd: "/Users/fixture-user/.pwragent/projects/2026-04-16-ab12cd",
      model: "gpt-5.5",
      fastMode: true,
    });
    await client.startTurn({
      threadId: created.threadId,
      input: [{ type: "text", text: "First fast prompt" }],
      model: "gpt-5.5",
      fastMode: true,
    });

    const transport = MockTransport.instances.at(-1);
    expect(transport).toBeDefined();
    const requests = transport!.sentMessages.map(
      (message) =>
        JSON.parse(message) as {
          method?: string;
          params?: Record<string, unknown>;
        },
    );
    expect(requests).not.toContainEqual(
      expect.objectContaining({ method: "thread/resume" }),
    );
    expect(requests).toContainEqual(
      expect.objectContaining({
        method: "thread/start",
        params: expect.objectContaining({
          model: "gpt-5.5",
          serviceTier: "priority",
        }),
      }),
    );
    expect(requests).toContainEqual(
      expect.objectContaining({
        method: "turn/start",
        params: expect.objectContaining({
          model: "gpt-5.5",
          serviceTier: "priority",
        }),
      }),
    );

    await client.close();
  });

  it.each([
    { operation: "start", fileType: "file" },
    { operation: "start", fileType: "localFile" },
    { operation: "steer", fileType: "file" },
    { operation: "steer", fileType: "localFile" },
  ])("reports prepared file-message text before sending the wire request ($operation, $fileType)", async ({ operation, fileType }) => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
    const method = operation === "start" ? "turn/start" : "turn/steer";
    const requests = () => MockTransport.instances.flatMap((transport) =>
      transport.sentMessages.map((message) => JSON.parse(message) as {
        method?: string;
        params?: { input?: Array<{ type: string; text?: string; path?: string }> };
      })
    ).filter((request) => request.method === method);
    const onInputTextPrepared = vi.fn((_text: string | undefined) => {
      expect(requests()).toHaveLength(0);
    });
    const input: AppServerTurnInputItem[] = [
      { type: "text", text: "Review the report." },
      fileType === "file"
        ? { type: "file", name: "prepared-provenance.txt", mimeType: "text/plain", data: Buffer.from("Fixture report.").toString("base64") }
        : { type: "localFile", path: "/fixtures/report.txt", name: "report.txt", mimeType: "text/plain", textPreview: "Fixture report." },
    ];
    try {
      const params = { threadId: "thread-3", input, onInputTextPrepared };
      if (operation === "start") {
        await client.startTurn(params);
      } else {
        await client.steerTurn({ ...params, expectedTurnId: "turn-1" });
      }
      const wireInput = requests()[0]?.params?.input;
      expect(wireInput?.[0]?.text).toContain("Files attached or referenced from PwrAgent");
      const text = wireInput?.filter((item) => item.type === "text")
        .map((item) => item.text?.trim()).filter(Boolean).join("\n");
      expect(onInputTextPrepared).toHaveBeenCalledExactlyOnceWith(text);
    } finally {
      if (fileType === "file") {
        const filePath = requests()[0]?.params?.input?.find((item) => item.type === "mention")?.path;
        if (filePath) await fs.rm(path.dirname(filePath), { force: true, recursive: true });
      }
      await client.close();
    }
  });

  it("stores file inputs as local file references before sending Codex turns", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const pdfBytes = Buffer.from("%PDF-1.7\n/image data\n");
    MockTransport.turnStartResult = {
      thread: {
        id: "thread-3",
      },
      turn: {
        id: "turn-1",
      },
    };

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    await client.startTurn({
      threadId: "thread-3",
      input: [
        { type: "text", text: "What's in this?" },
        {
          type: "file",
          name: "Bullstrap-2024-10-05.pdf",
          mimeType: "application/pdf",
          data: pdfBytes.toString("base64"),
          sizeBytes: pdfBytes.byteLength,
        },
      ],
    });

    const transport = MockTransport.instances.at(-1);
    expect(transport).toBeDefined();
    const turnStart = transport!.sentMessages
      .map((message) => JSON.parse(message) as { method?: string; params?: { input?: unknown[] } })
      .find((payload) => payload.method === "turn/start");
    expect(turnStart?.params?.input).toEqual([
      expect.objectContaining({
        type: "text",
        text: expect.stringContaining("Files attached or referenced from PwrAgent"),
      }),
      {
        type: "text",
        text: "What's in this?",
        text_elements: [],
      },
      expect.objectContaining({
        type: "mention",
        name: "Bullstrap-2024-10-05.pdf",
        path: expect.any(String),
      }),
    ]);
    expect(turnStart?.params?.input).not.toContainEqual(
      expect.objectContaining({ type: "file" }),
    );

    const mention = turnStart?.params?.input?.find(
      (item): item is { type: "mention"; path: string } =>
        typeof item === "object" &&
        item !== null &&
        (item as { type?: unknown }).type === "mention" &&
        typeof (item as { path?: unknown }).path === "string",
    );
    expect(mention).toBeDefined();
    expect(await fs.readFile(mention!.path)).toEqual(pdfBytes);

    await fs.rm(path.dirname(mention!.path), {
      force: true,
      recursive: true,
    });
    await client.close();
  });

  it("sends explicit local file references as Codex mentions", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.turnStartResult = {
      thread: {
        id: "thread-3",
      },
      turn: {
        id: "turn-1",
      },
    };
    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    await client.startTurn({
      threadId: "thread-3",
      input: [
        { type: "text", text: "What is in this local file?" },
        {
          type: "localFile",
          name: "Jeep",
          path: "/Users/fixture-user/Downloads/Jeep",
          mimeType: "text/plain",
          sizeBytes: 12,
          textPreview: "hello world\n",
        },
      ],
    });

    const transport = MockTransport.instances.at(-1);
    const turnStart = transport!.sentMessages
      .map((message) => JSON.parse(message) as { method?: string; params?: { input?: unknown[] } })
      .find((payload) => payload.method === "turn/start");
    const fileContext = turnStart?.params?.input?.[0] as
      | { text?: string }
      | undefined;
    expect(fileContext?.text).toContain(
      "Jeep: /Users/fixture-user/Downloads/Jeep (Type: text/plain | Size: 12 B)",
    );
    expect(fileContext?.text).toContain(
      "<pwragent-local-file-preview>\nhello world\n\n</pwragent-local-file-preview>",
    );
    expect(fileContext?.text).toContain(
      "provided local path references rather than raw file payloads",
    );
    expect(turnStart?.params?.input).toEqual([
      expect.objectContaining({
        type: "text",
        text: expect.any(String),
      }),
      {
        type: "text",
        text: "What is in this local file?",
        text_elements: [],
      },
      {
        type: "mention",
        name: "Jeep",
        path: "/Users/fixture-user/Downloads/Jeep",
      },
    ]);
    expect(turnStart?.params?.input).not.toContainEqual(
      expect.objectContaining({ type: "file" }),
    );

    await client.close();
  });

  it("resumes a created thread again after the first turn has started", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.turnStartResult = {
      thread: {
        id: "thread-3",
      },
      turn: {
        id: "turn-1",
      },
    };

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    const created = await client.startThread({
      cwd: "/Users/fixture-user/.pwragent/projects/2026-04-16-ab12cd",
    });
    await client.startTurn({
      threadId: created.threadId,
      input: [{ type: "text", text: "First prompt" }],
    });
    await client.startTurn({
      threadId: created.threadId,
      input: [{ type: "text", text: "Second prompt" }],
    });

    const transport = MockTransport.instances.at(-1);
    expect(transport).toBeDefined();
    const rpcMethods = transport!.sentMessages.map((message) => {
      const payload = JSON.parse(message) as { method?: string };
      return payload.method;
    });

    expect(rpcMethods.filter((method) => method === "turn/start")).toHaveLength(2);
    expect(rpcMethods.filter((method) => method === "thread/resume")).toHaveLength(1);
    expect(rpcMethods.lastIndexOf("thread/resume")).toBeLessThan(
      rpcMethods.lastIndexOf("turn/start")
    );

    await client.close();
  });

  it("sets placeholder Codex thread names through the app server before the first turn", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "pwragent-session-index-"));
    MockTransport.threadStartResult = {
      thread: {
        id: "019dd225-74fb-7a83-b4e4-5970680d9382",
        path: path.join(
          tempDir,
          "sessions/2026/04/27/rollout-2026-04-27T23-32-43-019dd225-74fb-7a83-b4e4-5970680d9382.jsonl"
        ),
        cwd: "/Users/fixture-user/github/PwrAgent/.worktrees/launchpad-pwragent-main-moi2lzw4",
        preview: "",
        name: null,
        updatedAt: 1_777_347_163,
      },
      model: "gpt-5.5",
    };

    try {
      const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");

      const client = new CodexAppServerClient({
        command: "codex",
        directoryResolver: async () => [],
      });

      await client.startThread({
        cwd: "/Users/fixture-user/github/PwrAgent/.worktrees/launchpad-pwragent-main-moi2lzw4",
      });
      await client.startTurn({
        threadId: "019dd225-74fb-7a83-b4e4-5970680d9382",
        input: [
          {
            type: "text",
            text: "Figure out why new Codex threads keep showing as untitled in PwrAgent",
          },
        ],
      });
      await client.close();

      const transport = MockTransport.instances.at(-1);
      const nameRequests = transport?.sentMessages
        .map((message) => JSON.parse(message) as { method?: string; params?: unknown })
        .filter((message) => message.method === "thread/name/set");

      expect(nameRequests).toEqual([
        expect.objectContaining({
          params: {
            threadId: "019dd225-74fb-7a83-b4e4-5970680d9382",
            name: "Untitled thread",
          },
        }),
        expect.objectContaining({
          params: {
            threadId: "019dd225-74fb-7a83-b4e4-5970680d9382",
            name: "Figure out why new Codex threads keep showing as untitled in PwrAgent",
          },
        }),
      ]);
    } finally {
      await fs.rm(tempDir, { force: true, recursive: true });
    }
  });

  it("announces a first-prompt name as derived and drops Codex's echo of each name it set", async () => {
    const threadId = "thread-name-echoes";
    MockTransport.threadStartResult = {
      thread: { id: threadId, cwd: "/fixture/workspace", preview: "", name: null, updatedAt: 1_777_347_163 },
      model: "gpt-5.5",
    };
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
    const names: unknown[] = [];
    client.onNotification((notification) => {
      if (notification.method === "thread/name/updated") names.push(notification.params);
    });
    try {
      await client.startThread({ cwd: "/fixture/workspace" });
      const transport = MockTransport.instances.at(-1)!;
      // Codex 0.159.2 echoes every thread/name/set, without a titleSource.
      transport.notify("thread/name/updated", { threadId, threadName: "Untitled thread" });
      await client.startTurn({ threadId, input: [{ type: "text", text: "Repair the flaky login test" }] });
      transport.notify("thread/name/updated", { threadId, threadName: "Repair the flaky login test" });
      // A rename made elsewhere, such as another Codex client, still arrives.
      transport.notify("thread/name/updated", { threadId, threadName: "Renamed elsewhere" });
      await vi.waitFor(() => expect(names).toHaveLength(2));
      expect(names).toEqual([
        { threadId, threadName: "Repair the flaky login test", titleSource: "derived" },
        { threadId, threadName: "Renamed elsewhere" },
      ]);
      // An echo that never came expires: a later rename to that name still arrives.
      await client.renameThread({ threadId, name: "Release checklist" });
      const now = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(now + 61_000);
      try {
        transport.notify("thread/name/updated", { threadId, threadName: "Release checklist" });
        await vi.waitFor(() => expect(names).toHaveLength(3));
      } finally {
        clock.mockRestore();
      }
      expect(names[2]).toEqual({ threadId, threadName: "Release checklist" });
    } finally {
      await client.close();
    }
  });

  it("retries a derived thread name while new session metadata is temporarily unreadable", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "pwragent-session-index-"));
    const threadId = "thread-transient-metadata-name";
    const derivedName = "Repair the transient Codex thread metadata race";
    MockTransport.threadStartResult = {
      thread: {
        id: threadId,
        path: path.join(tempDir, "sessions/thread-transient-metadata-name.jsonl"),
        cwd: "/Users/fixture-user/pwrdrvr/PwrAgent",
        preview: "",
        name: null,
        updatedAt: 1_777_401_255,
      },
      model: "gpt-5.5",
    };
    MockTransport.turnStartResult = {
      thread: { id: threadId },
      turn: { id: "turn-1" },
    };
    MockTransport.threadNameSetTransientErrorsByName.set(derivedName, [
      {
        code: -32603,
        message:
          `failed to set thread name: Fatal error: failed to update thread metadata ${threadId}: thread-store internal error: failed to read session metadata /tmp/rollout-${threadId}.jsonl`,
      },
    ]);

    try {
      const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
      const client = new CodexAppServerClient({
        command: "codex",
        directoryResolver: async () => [],
      });

      await client.startThread({
        cwd: "/Users/fixture-user/pwrdrvr/PwrAgent",
      });
      await client.startTurn({
        threadId,
        input: [{ type: "text", text: derivedName }],
      });
      await client.close();

      const transport = MockTransport.instances.at(-1);
      const derivedNameRequests = transport?.sentMessages
        .map((message) => JSON.parse(message) as {
          method?: string;
          params?: { name?: string };
        })
        .filter(
          (message) =>
            message.method === "thread/name/set"
            && message.params?.name === derivedName,
        );

      expect(derivedNameRequests).toHaveLength(2);
      expect(codexClientLogWarn).not.toHaveBeenCalledWith(
        "failed to set derived codex thread name",
        expect.anything(),
      );
    } finally {
      await fs.rm(tempDir, { force: true, recursive: true });
    }
  });

  it("does not derive a Codex thread name for resumed threads with unknown current names", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    await client.startTurn({
      threadId: "thread-2",
      input: [
        {
          type: "text",
          text: "Geography",
        },
      ],
    });
    await client.close();

    const transport = MockTransport.instances.at(-1);
    const nameRequests = transport?.sentMessages
      .map((message) => JSON.parse(message) as { method?: string; params?: unknown })
      .filter((message) => message.method === "thread/name/set");

    expect(nameRequests).toEqual([]);
  });

  it("does not write the session index under CODEX_HOME from the client environment", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "pwragent-session-index-"));
    const codexHome = path.join(tempDir, "codex-profile-home");
    const sessionIndexPath = path.join(codexHome, "session_index.jsonl");
    MockTransport.threadStartResult = {
      thread: {
        id: "thread-profile-home",
        path: path.join(codexHome, "sessions/thread-profile-home.jsonl"),
        cwd: "/Users/fixture-user/pwrdrvr/PwrAgent",
        preview: "Use selected Codex home for helper state",
        name: "Untitled thread",
        updatedAt: 1_777_401_255,
      },
      model: "gpt-5.5",
    };

    try {
      const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");

      const client = new CodexAppServerClient({
        command: "codex",
        directoryResolver: async () => [],
        env: { CODEX_HOME: codexHome } as NodeJS.ProcessEnv,
      });

      await client.startThread({
        cwd: "/Users/fixture-user/pwrdrvr/PwrAgent",
      });
      await client.close();

      await expect(fs.access(sessionIndexPath)).rejects.toThrow();

      const transport = MockTransport.instances.at(-1);
      const nameRequest = transport?.sentMessages
        .map((message) => JSON.parse(message) as { method?: string; params?: unknown })
        .find((message) => message.method === "thread/name/set");

      expect(nameRequest).toMatchObject({
        method: "thread/name/set",
        params: {
          threadId: "thread-profile-home",
          name: "Use selected Codex home for helper state",
        },
      });
    } finally {
      await fs.rm(tempDir, { force: true, recursive: true });
    }
  });

  it("sets a derived Codex thread name when Codex returns the placeholder name", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "pwragent-session-index-"));
    MockTransport.threadStartResult = {
      thread: {
        id: "thread-placeholder-title",
        path: path.join(tempDir, "sessions/thread-placeholder-title.jsonl"),
        cwd: "/Users/fixture-user/pwrdrvr/PwrAgent",
        preview: "Why do all the worktree-hashes start with `moi`?",
        name: "Untitled thread",
        updatedAt: 1_777_401_255,
      },
      model: "gpt-5.5",
    };

    try {
      const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");

      const client = new CodexAppServerClient({
        command: "codex",
        directoryResolver: async () => [],
      });

      await client.startThread({
        cwd: "/Users/fixture-user/pwrdrvr/PwrAgent",
      });
      await client.close();

      const transport = MockTransport.instances.at(-1);
      const nameRequest = transport?.sentMessages
        .map((message) => JSON.parse(message) as { method?: string; params?: unknown })
        .find((message) => message.method === "thread/name/set");

      expect(nameRequest).toMatchObject({
        method: "thread/name/set",
        params: {
          threadId: "thread-placeholder-title",
          name: "Why do all the worktree-hashes start with `moi`?",
        },
      });
    } finally {
      await fs.rm(tempDir, { force: true, recursive: true });
    }
  });

  it("permanently deletes threads through the provider protocol", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
    try {
      await expect(client.deleteThread({ threadId: "expired" })).resolves.toEqual({ threadId: "expired" });
      const requests = MockTransport.instances.at(-1)!.sentMessages.map((message) => JSON.parse(message));
      expect(requests).toContainEqual(expect.objectContaining({ method: "thread/delete", params: { threadId: "expired" } }));
      await client.listNativeSubAgentThreads({ all: true, archived: true });
      expect(MockTransport.instances.at(-1)!.sentMessages.map((message) => JSON.parse(message)))
        .toContainEqual(expect.objectContaining({ method: "thread/list", params: expect.objectContaining({ archived: true, sourceKinds: expect.arrayContaining(["subAgentThreadSpawn"]) }) }));
    } finally { await client.close(); }
  });

  it("archives threads through the Codex app server", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    await expect(client.archiveThread({ threadId: "thread-2" })).resolves.toEqual({
      threadId: "thread-2",
    });

    const transport = MockTransport.instances.at(-1);
    const archiveRequest = transport?.sentMessages
      .map((message) => JSON.parse(message) as { method?: string; params?: unknown })
      .find((message) => message.method === "thread/archive");

    expect(archiveRequest).toMatchObject({
      method: "thread/archive",
      params: {
        threadId: "thread-2",
      },
    });

    await client.close();
  });

  it("forwards Codex archive lifecycle notifications", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => []
    });

    await client.getInitializeResult();

    const notifications: Array<{ method: string; params: Record<string, unknown> }> = [];
    client.onNotification((notification) => {
      notifications.push(
        notification as { method: string; params: Record<string, unknown> }
      );
    });

    const transport = MockTransport.instances.at(-1);
    expect(transport).toBeDefined();

    transport!.emitInbound({
      jsonrpc: "2.0",
      method: "thread/archived",
      params: {
        threadId: "thread-2",
      },
    });
    transport!.emitInbound({
      jsonrpc: "2.0",
      method: "thread/unarchived",
      params: {
        threadId: "thread-2",
      },
    });

    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(notifications).toEqual([
      {
        method: "thread/archived",
        params: {
          threadId: "thread-2",
        },
      },
      {
        method: "thread/unarchived",
        params: {
          threadId: "thread-2",
        },
      },
    ]);

    await client.close();
  });

  it("restores threads through the Codex app server", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => []
    });

    await expect(client.restoreThread({ threadId: "thread-2" })).resolves.toEqual({
      threadId: "thread-2",
    });

    const transport = MockTransport.instances.at(-1);
    const restoreRequest = transport?.sentMessages
      .map((message) => JSON.parse(message) as { method?: string; params?: unknown })
      .find((message) => message.method === "thread/unarchive");

    expect(restoreRequest).toMatchObject({
      method: "thread/unarchive",
      params: {
        threadId: "thread-2",
      },
    });

    await client.close();
  });

  it("renames threads through the Codex app server", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => []
    });

    await expect(
      client.renameThread({
        threadId: "thread-2",
        name: "Renamed desktop shell",
      })
    ).resolves.toEqual({
      threadId: "thread-2",
    });

    const transport = MockTransport.instances.at(-1);
    const renameRequest = transport?.sentMessages
      .map((message) => JSON.parse(message) as { method?: string; params?: unknown })
      .find((message) => message.method === "thread/name/set");

    expect(renameRequest).toMatchObject({
      method: "thread/name/set",
      params: {
        threadId: "thread-2",
        name: "Renamed desktop shell",
      },
    });

    await client.close();
  });

  it.each([
    { id: "/models/bonsai.gguf", efforts: [], expectedEffort: undefined },
    { id: "custom-reasoning", efforts: ["medium", "high"], expectedEffort: "medium" },
  ])("names threads with the available $id model when Luna is absent", async ({ id, efforts, expectedEffort }) => {
    MockTransport.modelListResult = createModelListResponse([
      createCodexModel({ id: "other-model" }),
      createCodexModel({
        id,
        isDefault: true,
        defaultReasoningEffort: "medium",
        supportedReasoningEfforts: efforts.map((reasoningEffort) => ({ reasoningEffort: reasoningEffort as "medium" | "high", description: "Supported" })),
      }),
    ]);
    MockTransport.threadStartResult = { thread: { id: "local-title-helper" }, instructionSources: [] };
    MockTransport.threadMcpServerStatusResult = { data: [], nextCursor: null };
    MockTransport.turnStartResult = {
      thread: { id: "local-title-helper" },
      turn: { id: "local-title-turn", output: [{ type: "text", text: '{"title":"Test local addition"}' }] },
    };
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({ command: "codex" });
    await expect(client.generateTitle({
      prompt: "Write an add function and tests",
      promptVersion: "thread-title-v3",
      schema: { type: "object", properties: { title: { type: "string" } }, required: ["title"] },
      schemaName: "thread_title",
      timeoutMs: 5_000,
    })).resolves.toMatchObject({
      status: "ok", model: id, reasoningEffort: expectedEffort,
      object: { title: "Test local addition" },
    });
    const requests = MockTransport.instances.at(-1)!.sentMessages.map((message) => JSON.parse(message));
    expect(requests.find((request) => request.method === "thread/start").params.model).toBe(id);
    const turn = requests.find((request) => request.method === "turn/start").params;
    expect(turn.model).toBe(id);
    expect(turn.effort).toBe(expectedEffort);
    expect(turn.serviceTier).toBeNull();
    await client.close();
  });

  it("does not invent a title model when the provider advertises none", async () => {
    MockTransport.modelListResult = createModelListResponse([]);
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({ command: "codex" });
    await expect(client.generateTitle({
      prompt: "Name this thread", promptVersion: "thread-title-v3", schema: {}, schemaName: "thread_title", timeoutMs: 5_000,
    })).resolves.toEqual({ status: "unavailable", reason: "codex_helper_no_available_model" });
    expect(MockTransport.instances.at(-1)!.sentMessages.some((message) => JSON.parse(message).method === "thread/start")).toBe(false);
    await client.close();
  });

  it("generates thread titles through an ephemeral Codex helper turn", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const observedMessages: string[] = [];
    let helperAccount = "original-helper-account";
    MockTransport.threadMcpServerStatusResult = {
      data: [
        { name: "context7", tools: {} },
        { name: "github", tools: {} },
      ],
      nextCursor: null,
    };
    MockTransport.threadStartResult = {
      thread: {
        id: "thread-title-helper",
      },
      instructionSources: [],
    };
    MockTransport.turnStartResult = {
      thread: {
        id: "thread-title-helper",
      },
      turn: {
        id: "turn-title-helper",
      },
    };

    const client = new CodexAppServerClient({
      command: "codex",
      resolveUsageAccountKey: async () => helperAccount,
      directoryResolver: async () => [],
      connectionObserver: {
        onMessage: (event) => {
          observedMessages.push(event.raw);
        },
      },
    });
    const forwardedNotifications: string[] = [];
    client.onNotification((notification) => {
      forwardedNotifications.push(notification.method);
    });

    const titlePromise = client.generateTitle({
      prompt: "Name the thread from this prompt",
      promptVersion: "thread-title-v1",
      schema: {
        type: "object",
        required: ["title"],
        properties: {
          title: { type: "string" },
        },
      },
      schemaName: "thread_title",
      timeoutMs: 5_000,
    });

    const transport = await waitForLatestTransportRequest("thread/start");
    helperAccount = "switched-helper-account";

    transport!.emitInbound({
      jsonrpc: "2.0",
      method: "thread/started",
      params: {
        thread: {
          id: "thread-title-helper",
          preview: "",
          ephemeral: true,
          name: null,
        },
      },
    });

    transport!.emitInbound({
      jsonrpc: "2.0",
      method: "thread/tokenUsage/updated",
      params: {
        threadId: "thread-title-helper",
        turnId: "turn-title-helper",
        tokenUsage: {
          inputTokens: 100,
          cachedInputTokens: 20,
          outputTokens: 10,
          totalTokens: 110,
        },
      },
    });

    transport!.emitInbound({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: {
        threadId: "thread-title-helper",
        turn: {
          id: "turn-title-helper",
          output: [
            {
              type: "text",
              text: JSON.stringify({
                title: "Add animated leopard tea button",
              }),
            },
          ],
        },
      },
    });

    await expect(titlePromise).resolves.toEqual({
      status: "ok",
      accountKey: "original-helper-account",
      object: {
        title: "Add animated leopard tea button",
      },
      helperThreadId: "thread-title-helper",
      helperTurnId: "turn-title-helper",
      model: "gpt-5.6-luna",
      reasoningEffort: "low",
      tokenUsage: {
        inputTokens: 100,
        cachedInputTokens: 20,
        outputTokens: 10,
        totalTokens: 110,
      },
    });
    expect(forwardedNotifications).toEqual([]);

    const requests = transport!.sentMessages.map(
      (message) => JSON.parse(message) as { method?: string; params?: Record<string, unknown> }
    );
    for (const request of requests.filter((request) =>
      request.method === "thread/start" || request.method === "turn/start"
    )) {
      expect(request.params).toEqual(
        expect.objectContaining({ serviceTier: null })
      );
    }
    const titleHelperWorkspace = path.join(os.tmpdir(), "pwragent", "codex-title-helper");
    expect(requests).toContainEqual(
      expect.objectContaining({
        method: "thread/start",
        params: expect.objectContaining({
          cwd: titleHelperWorkspace,
          runtimeWorkspaceRoots: [titleHelperWorkspace],
          environments: [],
          baseInstructions: "",
          ephemeral: true,
          model: "gpt-5.6-luna",
          serviceTier: null,
          config: {
            web_search: "disabled",
            notify: [],
            include_permissions_instructions: false,
            include_apps_instructions: false,
            include_collaboration_mode_instructions: false,
            include_environment_context: false,
            project_doc_max_bytes: 0,
            skills: {
              include_instructions: false,
              bundled: { enabled: false },
            },
            features: {
              apps: false,
              code_mode: false,
              code_mode_only: false,
              current_time_reminder: false,
              deferred_executor: false,
              enable_fanout: false,
              goals: false,
              hooks: false,
              image_generation: false,
              memories: false,
              multi_agent: false,
              multi_agent_v2: false,
              plugins: false,
              standalone_web_search: false,
              token_budget: false,
              tool_suggest: false,
            },
            orchestrator: {
              mcp: { enabled: false },
              skills: { enabled: false },
            },
            tools: {
              experimental_request_user_input: { enabled: false },
            },
            hooks: {
              PreToolUse: [],
              PermissionRequest: [],
              PostToolUse: [],
              PreCompact: [],
              PostCompact: [],
              SessionStart: [],
              UserPromptSubmit: [],
              SubagentStart: [],
              SubagentStop: [],
              Stop: [],
            },
            mcp_servers: {
              context7: { enabled: false },
              github: { enabled: false },
            },
          },
        }),
      })
    );
    const threadStartRequests = requests.filter(
      (request) => request.method === "thread/start",
    );
    expect(threadStartRequests).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          params: expect.not.objectContaining({
            threadSource: expect.anything(),
          }),
        }),
      ]),
    );
    for (const request of threadStartRequests) {
      expect(request.params).not.toHaveProperty("dynamicTools");
    }
    expect(
      requests
        .filter((request) => request.method === "mcpServerStatus/list")
        .map((request) => request.params),
    ).toEqual([
      {
        threadId: "thread-title-helper",
        detail: "toolsAndAuthOnly",
        limit: 100,
      },
    ]);
    expect(requests).toContainEqual(
      expect.objectContaining({
        method: "config/read",
        params: {
          includeLayers: false,
          cwd: titleHelperWorkspace,
        },
      }),
    );
    expect(observedMessages.join("\n")).not.toContain("never-forward-me");
    expect(observedMessages.join("\n")).not.toContain("github-mcp-server");
    expect(observedMessages.join("\n")).toContain('"context7":{}');
    expect(observedMessages.join("\n")).toContain('"github":{}');
    expect(requests).toContainEqual(
      expect.objectContaining({
        method: "turn/start",
        params: expect.objectContaining({
          threadId: "thread-title-helper",
          model: "gpt-5.6-luna",
          serviceTier: null,
          effort: "low",
          outputSchema: expect.objectContaining({
            type: "object",
          }),
        }),
      })
    );
    expect(requests).not.toContainEqual(
      expect.objectContaining({
        method: "thread/name/set",
        params: expect.objectContaining({
          threadId: "thread-title-helper",
        }),
      })
    );
    expect(requests).toContainEqual(
      expect.objectContaining({
        method: "thread/unsubscribe",
        params: { threadId: "thread-title-helper" },
      }),
    );
    expect(requests.map((request) => request.method)).not.toContain(
      "thread/revert",
    );
    const tracking = client as unknown as {
      helperThreadIds: Set<string>;
      helperThreadPredicates: Map<string, unknown>;
    };
    expect(tracking.helperThreadIds.size).toBe(0);
    expect(tracking.helperThreadPredicates.size).toBe(0);

    await client.close();
  });

  describe("helper lifecycle config", () => {
    const cases = ["title", "structured", "data-only", "tool"] as const;

    async function runHelper(kind: typeof cases[number], fallback: boolean, constrained = false) {
      const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
      if (fallback) {
        MockTransport.threadStartErrors = [{ code: -32602, message: "unsupported helper config" }];
      }
      MockTransport.threadStartResult = {
        thread: { id: "lifecycle-helper" }, instructionSources: [],
      };
      MockTransport.turnStartResult = {
        turn: {
          id: "lifecycle-turn",
          output: [{ type: "text", text: JSON.stringify({ title: "Fixture title" }) }],
        },
      };
      const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [],
        ...(constrained ? { helperExecutionPolicy: { approvalPolicy: "never" as const, sandbox: "read-only" as const } } : {}) });
      const common = {
        prompt: "Return a fixture title.",
        schema: { type: "object", required: ["title"], properties: { title: { type: "string" } } },
        timeoutMs: 5_000,
      };
      const result = kind === "title"
        ? client.generateTitle({ ...common, promptVersion: "thread-title-v3", schemaName: "thread_title" })
        : kind === "tool"
          ? client.runHelperToolTurn({
              helper: "star_map_intake", prompt: common.prompt, timeoutMs: common.timeoutMs,
              dynamicTools: [{ type: "function", name: "fixture_tool", description: "Fixture tool.",
                inputSchema: { type: "object" }, deferLoading: false }],
              onToolCall: async () => ({ success: true, contentItems: [] }),
            })
          : client.generateStructuredObject({
              ...common, helper: "automation_prompts", disableExecution: kind === "data-only",
              isMatch: (record) => typeof record.title === "string",
            });
      if (kind === "tool") {
        const transport = await waitForLatestTransportRequest("turn/start");
        transport.emitInbound({ jsonrpc: "2.0", method: "turn/completed", params: {
          threadId: "lifecycle-helper", turn: { id: "lifecycle-turn", status: "completed" },
        } });
      }
      await expect(result).resolves.toMatchObject({ status: "ok" });
      const requests = MockTransport.instances.at(-1)!.sentMessages.map(
        (message) => JSON.parse(message) as { method: string; params: Record<string, unknown> },
      );
      const starts = requests.filter((request) => request.method === "thread/start");
      expect(starts).toHaveLength(fallback ? 2 : 1);
      return { client, starts, requests };
    }

    for (const fallback of [false, true]) {
      it.each(cases)(`retains host never/read-only policy for %s helpers (fallback=${fallback})`, async (kind) => {
        const { client, starts, requests } = await runHelper(kind, fallback, true);
        try {
          for (const start of starts) expect(start.params).toMatchObject({ approvalPolicy: "never", sandbox: "read-only" });
          const turn = requests.find(request => request.method === "turn/start");
          expect(turn?.params).toMatchObject({ approvalPolicy: "never", sandboxPolicy: { type: "readOnly" } });
        } finally { await client.close(); }
      });

      it.each(cases)(`suppresses inherited hooks for %s helpers (fallback=${fallback})`, async (kind) => {
        const { client, starts } = await runHelper(kind, fallback);
        try {
          for (const start of starts) {
            expect(start.params.config).toMatchObject({
              features: {
                hooks: false, apps: false, plugins: false, multi_agent: false,
                ...(kind === "data-only" ? { shell_tool: false, unified_exec: false, js_repl: false } : {}),
              },
              mcp_servers: { context7: { enabled: false }, github: { enabled: false } },
            });
            if (kind === "tool") expect(start.params.dynamicTools).toBeDefined();
          }
        } finally {
          await client.close();
        }
      });

      it.each(cases)(`suppresses inherited notify for %s helpers (fallback=${fallback})`, async (kind) => {
        const { client, starts } = await runHelper(kind, fallback);
        try {
          for (const start of starts) expect(start.params.config).toMatchObject({ notify: [] });
        } finally {
          await client.close();
        }
      });

      it(`preserves user thread config on the shared client (fallback=${fallback})`, async () => {
        const { client } = await runHelper("data-only", fallback);
        const config = { features: { hooks: true, shell_tool: true }, notify: ["fixture-notifier"] };
        try {
          await client.startThread({ cwd: "/fixture/user-workspace" });
          await client.startThread({ cwd: "/fixture/user-workspace", config });
          await client.forkThread({ threadId: "saved-user-thread", config });
          await client.startTurn({ threadId: "saved-user-thread", input: [{ type: "text", text: "Fixture input" }], config });
          const requests = MockTransport.instances.at(-1)!.sentMessages.map(
            (message) => JSON.parse(message) as { method: string; params: Record<string, unknown> },
          );
          const userRequests = requests.filter((request) =>
            ["thread/start", "thread/fork", "thread/resume"].includes(request.method)
            && request.params.ephemeral !== true,
          );
          expect(userRequests.map((request) => request.method)).toEqual([
            "thread/start", "thread/start", "thread/fork", "thread/resume",
          ]);
          expect(userRequests[0].params).not.toHaveProperty("config");
          for (const request of userRequests.slice(1)) expect(request.params.config).toEqual(config);
          expect(config).toEqual({ features: { hooks: true, shell_tool: true }, notify: ["fixture-notifier"] });
        } finally {
          await client.close();
        }
      });
    }
  });

  it.each([false, true])("forwards structured helper instructions and model (execution disabled=%s)", async (disableExecution) => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.threadMcpServerStatusResult = { data: [], nextCursor: null };
    MockTransport.threadStartResult = {
      thread: { id: "structured-helper" },
      instructionSources: [],
    };
    MockTransport.turnStartResult = {
      thread: { id: "structured-helper" },
      turn: {
        id: "structured-turn",
        output: [
          {
            type: "text",
            text: JSON.stringify({ prompt: "Run daily checks." }),
          },
        ],
      },
    };

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });
    await expect(client.generateStructuredObject({
      helper: "automation_prompts",
      disableExecution,
      system: "Return a prompt for this automation.",
      prompt: "Draft an automation prompt from this request.",
      model: "gpt-5.6-luna",
      schema: {
        type: "object",
        required: ["prompt"],
        properties: { prompt: { type: "string" } },
      },
      isMatch: (record) => typeof record.prompt === "string",
      timeoutMs: 5_000,
    })).resolves.toMatchObject({
      status: "ok",
      object: { prompt: "Run daily checks." },
      model: "gpt-5.6-luna",
    });

    const transport = MockTransport.instances.at(-1);
    const requests = transport?.sentMessages.map(
      (message) => JSON.parse(message) as {
        method?: string;
        params?: Record<string, unknown>;
      },
    ) ?? [];
    expect(requests).toContainEqual(
      expect.objectContaining({
        method: "thread/start",
        params: expect.objectContaining({
          baseInstructions: "Return a prompt for this automation.",
          environments: [],
          model: "gpt-5.6-luna",
          runtimeWorkspaceRoots: [
            path.join(os.tmpdir(), "pwragent", "codex-title-helper"),
          ],
          config: expect.objectContaining({
            include_apps_instructions: false,
            include_environment_context: false,
            project_doc_max_bytes: 0,
            features: expect.objectContaining({
              ...(disableExecution ? {
                shell_tool: false, unified_exec: false, js_repl: false,
                code_mode: false, multi_agent: false, multi_agent_v2: false,
              } : {}),
              apps: false,
              hooks: false,
              plugins: false,
              tool_suggest: false,
            }),
            hooks: expect.objectContaining({
              PreToolUse: [],
              SessionStart: [],
              Stop: [],
              UserPromptSubmit: [],
            }),
            mcp_servers: {
              context7: { enabled: false },
              github: { enabled: false },
            },
            orchestrator: {
              mcp: { enabled: false },
              skills: { enabled: false },
            },
          }),
        }),
      }),
    );
    expect(requests).toContainEqual(
      expect.objectContaining({
        method: "turn/start",
        params: expect.objectContaining({
          input: [
            {
              type: "text",
              text: "Draft an automation prompt from this request.",
              text_elements: [],
            },
          ],
          model: "gpt-5.6-luna",
        }),
      }),
    );

    await client.close();
  });

  it("returns a structured helper failure as soon as Codex reports it", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.threadStartResult = {
      thread: { id: "structured-helper" },
      instructionSources: [],
    };
    MockTransport.turnStartResult = {
      turn: { id: "structured-turn" },
    };
    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });
    const probePromise = client.generateStructuredObject({
      helper: "usage_analysis",
      prompt: "Return the requested status object.",
      schema: {
        type: "object",
        required: ["status"],
        properties: { status: { type: "string" } },
      },
      isMatch: (record) => record.status === "complete",
      timeoutMs: 5_000,
    });
    const transport = await waitForLatestTransportRequest("turn/start");

    transport.emitInbound({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: {
        threadId: "structured-helper",
        turn: {
          id: "structured-turn",
          status: "failed",
          error: { message: "probe failed" },
        },
      },
    });

    await expect(probePromise).resolves.toEqual({
      status: "failed",
      reason: "codex_title_turn_failed",
    });
    expect(transport.sentMessages.map(
      (message) => (JSON.parse(message) as { method?: string }).method,
    )).toContain("thread/unsubscribe");

    await client.close();
  });

  it("interrupts only the cancelled structured helper and unsubscribes it", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.threadStartResult = { thread: { id: "capture-helper" }, instructionSources: [] };
    MockTransport.turnStartResult = { turn: { id: "capture-turn" } };
    const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
    const controller = new AbortController();
    try {
      const result = client.generateStructuredObject({
        helper: "token_miser_evaluation", signal: controller.signal, disableExecution: true,
        prompt: "Select an excerpt.", schema: { type: "object" }, isMatch: () => false, timeoutMs: 2_000,
      });
      const transport = await waitForLatestTransportRequest("turn/start");
      controller.abort();
      await expect(result).resolves.toMatchObject({ status: "failed" });
      const cleanup = transport.sentMessages.map((message) => JSON.parse(message))
        .filter((item) => item.method === "turn/interrupt" || item.method === "thread/unsubscribe");
      expect(cleanup.map(({ method, params }) => [method, params])).toEqual([
        ["turn/interrupt", { threadId: "capture-helper", turnId: "capture-turn" }],
        ["thread/unsubscribe", { threadId: "capture-helper" }],
      ]);
    } finally {
      await client.close();
    }
  });

  it.each(["structured", "title"])("lets turnTimeoutMs bound %s turn/start, which can carry the answer", async (kind) => {
    // `turn/start` returns the finished structured record on some servers
    // (the immediate-record branch exists for exactly that), so bounding it
    // at `timeoutMs` would make a raised `turnTimeoutMs` a silent no-op.
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.threadStartResult = {
      thread: { id: "budget-helper" },
      instructionSources: [],
    };
    // Never answered: the only thing that can settle this is a timeout.
    MockTransport.turnStartResult = undefined;
    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });
    let settled = false;
    const params = {
      prompt: "Return the requested status object.",
      schema: {
        type: "object",
        required: ["status"],
        properties: { status: { type: "string" } },
      },
      timeoutMs: 60,
      turnTimeoutMs: 5_000,
    };
    const probePromise = (kind === "title"
      ? client.generateTitle({ ...params, promptVersion: "thread-title-v3", schemaName: "thread_title" })
      : client.generateStructuredObject({
        ...params,
        helper: "automation_prompts",
        isMatch: (record) => record.status === "complete",
      })
    ).then((result) => {
      settled = true;
      return result;
    });
    await waitForLatestTransportRequest("turn/start");
    await new Promise((resolve) => setTimeout(resolve, 400));

    // Bounded by timeoutMs this would have rejected at 60ms.
    expect(settled).toBe(false);

    await client.close();
    await probePromise.catch(() => undefined);
  });

  /**
   * The intake agent turn: the same isolated helper thread as a structured
   * probe, plus PwrAgent dynamic tools serviced for that turn only.
   */
  describe("runHelperToolTurn", () => {
    const TOOLS = [
      {
        type: "namespace" as const,
        name: "pwragent",
        description: "PwrAgent tools.",
        tools: [
          {
            type: "function" as const,
            name: "create_instance_thread",
            description: "Create a thread.",
            inputSchema: { type: "object", properties: {} },
            deferLoading: false,
          },
        ],
      },
    ];

    function startToolTurn(
      client: InstanceType<
        Awaited<typeof import("../codex-app-server/desktop-client")>["CodexAppServerClient"]
      >,
      onToolCall: (request: {
        method: string;
        params: Record<string, unknown>;
      }) => Promise<{ success: boolean }>,
    ) {
      return client.runHelperToolTurn({
        helper: "star_map_intake",
        prompt: "Make a thread in PwrAgent and ask it to make the donuts.",
        system: "You are the PwrAgent Star Map intake.",
        dynamicTools: TOOLS,
        onToolCall: onToolCall as never,
        timeoutMs: 5_000,
      });
    }

    it("advertises the tools on the helper thread and asks for no output schema", async () => {
      const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
      MockTransport.threadStartResult = {
        thread: { id: "tool-helper" },
        instructionSources: [],
      };
      MockTransport.turnStartResult = { turn: { id: "tool-turn" } };
      const client = new CodexAppServerClient({
        command: "codex",
        directoryResolver: async () => [],
      });
      const turnPromise = startToolTurn(client, async () => ({ success: true }));
      const transport = await waitForLatestTransportRequest("turn/start");
      const sent = transport.sentMessages.map(
        (message) => JSON.parse(message) as {
          method?: string;
          params?: Record<string, unknown>;
        },
      );

      const threadStart = sent.find((entry) => entry.method === "thread/start");
      expect(JSON.stringify(threadStart?.params?.dynamicTools)).toContain(
        "create_instance_thread",
      );
      expect(threadStart?.params?.ephemeral).toBe(true);
      // Every configured MCP server stays disabled: the intake's only tools
      // are the ones it was handed.
      expect(threadStart?.params?.config).toMatchObject({
        web_search: "disabled",
        project_doc_max_bytes: 0,
      });
      const turnStart = sent.find((entry) => entry.method === "turn/start");
      // A tool turn's product is its tool calls; demanding a final JSON record
      // would fail turns that already did the work.
      expect(turnStart?.params).not.toHaveProperty("outputSchema");

      transport.emitInbound({
        jsonrpc: "2.0",
        method: "turn/completed",
        params: {
          threadId: "tool-helper",
          turn: { id: "tool-turn", status: "completed" },
        },
      });
      await expect(turnPromise).resolves.toEqual({ status: "ok" });
      await client.close();
    });

    it("routes a tool call on its helper thread to the supplied handler", async () => {
      const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
      MockTransport.threadStartResult = {
        thread: { id: "tool-helper" },
        instructionSources: [],
      };
      MockTransport.turnStartResult = { turn: { id: "tool-turn" } };
      const client = new CodexAppServerClient({
        command: "codex",
        directoryResolver: async () => [],
      });
      const onToolCall = vi.fn(
        async (_request: { method: string; params: Record<string, unknown> }) => ({
          success: true,
        }),
      );
      const turnPromise = startToolTurn(client, onToolCall);
      const transport = await waitForLatestTransportRequest("turn/start");

      transport.emitInbound({
        jsonrpc: "2.0",
        id: "tool-call-1",
        method: "item/tool/call",
        params: {
          threadId: "tool-helper",
          turnId: "tool-turn",
          callId: "call-1",
          namespace: "pwragent",
          tool: "create_instance_thread",
          arguments: { projectKey: "dir-agent", input: "Make the donuts." },
        },
      });

      await vi.waitFor(() => expect(onToolCall).toHaveBeenCalled());
      expect(onToolCall.mock.calls[0]?.[0]).toMatchObject({
        method: "item/tool/call",
        params: { tool: "create_instance_thread", threadId: "tool-helper" },
      });
      await vi.waitFor(() => {
        const answered = transport.sentMessages.some((message) => {
          const payload = JSON.parse(message) as { id?: unknown };
          return payload.id === "tool-call-1";
        });
        expect(answered).toBe(true);
      });

      transport.emitInbound({
        jsonrpc: "2.0",
        method: "turn/completed",
        params: {
          threadId: "tool-helper",
          turn: { id: "tool-turn", status: "completed" },
        },
      });
      await expect(turnPromise).resolves.toEqual({ status: "ok" });
      await client.close();
    });

    /**
     * The handler is reachable only through the thread that registered it.
     * That containment is what stands in for the registry's live-turn gate,
     * which an ephemeral helper turn can never satisfy.
     */
    it("does not route a tool call from another thread to the handler", async () => {
      const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
      MockTransport.threadStartResult = {
        thread: { id: "tool-helper" },
        instructionSources: [],
      };
      MockTransport.turnStartResult = { turn: { id: "tool-turn" } };
      const client = new CodexAppServerClient({
        command: "codex",
        directoryResolver: async () => [],
      });
      const onToolCall = vi.fn(async () => ({ success: true }));
      const turnPromise = startToolTurn(client, onToolCall);
      const transport = await waitForLatestTransportRequest("turn/start");

      transport.emitInbound({
        jsonrpc: "2.0",
        id: "tool-call-other",
        method: "item/tool/call",
        params: {
          threadId: "somebody-elses-thread",
          turnId: "their-turn",
          callId: "call-2",
          namespace: "pwragent",
          tool: "create_instance_thread",
          arguments: {},
        },
      });
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(onToolCall).not.toHaveBeenCalled();

      transport.emitInbound({
        jsonrpc: "2.0",
        method: "turn/completed",
        params: {
          threadId: "tool-helper",
          turn: { id: "tool-turn", status: "completed" },
        },
      });
      await expect(turnPromise).resolves.toEqual({ status: "ok" });
      await client.close();
    });

    it("stops routing tool calls once the turn is over", async () => {
      const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
      MockTransport.threadStartResult = {
        thread: { id: "tool-helper" },
        instructionSources: [],
      };
      MockTransport.turnStartResult = { turn: { id: "tool-turn" } };
      const client = new CodexAppServerClient({
        command: "codex",
        directoryResolver: async () => [],
      });
      const onToolCall = vi.fn(async () => ({ success: true }));
      const turnPromise = startToolTurn(client, onToolCall);
      const transport = await waitForLatestTransportRequest("turn/start");
      transport.emitInbound({
        jsonrpc: "2.0",
        method: "turn/completed",
        params: {
          threadId: "tool-helper",
          turn: { id: "tool-turn", status: "completed" },
        },
      });
      await turnPromise;

      transport.emitInbound({
        jsonrpc: "2.0",
        id: "tool-call-late",
        method: "item/tool/call",
        params: {
          threadId: "tool-helper",
          turnId: "tool-turn",
          callId: "call-3",
          namespace: "pwragent",
          tool: "create_instance_thread",
          arguments: {},
        },
      });
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(onToolCall).not.toHaveBeenCalled();
      await client.close();
    });

    it("reports a failed turn as failed", async () => {
      const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
      MockTransport.threadStartResult = {
        thread: { id: "tool-helper" },
        instructionSources: [],
      };
      MockTransport.turnStartResult = { turn: { id: "tool-turn" } };
      const client = new CodexAppServerClient({
        command: "codex",
        directoryResolver: async () => [],
      });
      const turnPromise = startToolTurn(client, async () => ({ success: true }));
      const transport = await waitForLatestTransportRequest("turn/start");

      transport.emitInbound({
        jsonrpc: "2.0",
        method: "turn/completed",
        params: {
          threadId: "tool-helper",
          turn: {
            id: "tool-turn",
            status: "failed",
            error: { message: "nope" },
          },
        },
      });

      await expect(turnPromise).resolves.toEqual({
        status: "failed",
        reason: "codex_title_turn_failed",
      });
      await client.close();
    });
  });

  it.each([
    { hidden: false, override: undefined, expected: "gpt-6-luna" },
    { hidden: true, override: undefined, expected: "gpt-5.6-luna" },
    { hidden: false, override: "gpt-5.6-luna", expected: "gpt-5.6-luna" },
  ])("selects the available helper model without overriding explicit models: $expected", async ({
    hidden, override, expected,
  }) => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({ command: "codex" });
    MockTransport.modelListResult = createModelListResponse([
      createCodexModel({ id: "gpt-6-luna", hidden }),
      createCodexModel({ id: "gpt-5.6-luna" }),
    ]);
    await client.listModels();
    MockTransport.threadStartResult = { thread: { id: "helper" }, instructionSources: [] };
    MockTransport.turnStartResult = {
      turn: { id: "helper-turn", output: [{ type: "text", text: '{"summary":"done"}' }] },
    };
    const result = await client.generateStructuredObject({
      helper: "token_miser_evaluation",
      model: override,
      prompt: "Summarize",
      schema: { type: "object", properties: { summary: { type: "string" } } },
      isMatch: (record) => typeof record.summary === "string",
    });
    expect(result).toMatchObject({ status: "ok", model: expected });
    const requests = MockTransport.instances.at(-1)!.sentMessages.map(
      (message) => JSON.parse(message) as { method?: string; params?: { model?: string } },
    );
    expect(requests.find((request) => request.method === "thread/start")?.params?.model)
      .toBe(expected);
    expect(requests.filter((request) => request.method === "model/list")).toHaveLength(1);
    await client.close();
  });

  it("runs each helper on its helper model setting and skips a model Codex does not offer", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    let settings: DesktopHelperModelSettings = {
      defaultModel: "gpt-5.5",
      helpers: {
        token_miser_evaluation: { model: "gpt-5.6-luna", reasoningEffort: "high" },
      },
    };
    const client = new CodexAppServerClient({
      command: "codex",
      readHelperModelSettings: () => settings,
    });
    MockTransport.modelListResult = createModelListResponse([
      createCodexModel({ id: "gpt-6-luna" }),
      createCodexModel({
        id: "gpt-5.6-luna",
        supportedReasoningEfforts: [
          { reasoningEffort: "medium", description: "Balanced" },
          { reasoningEffort: "high", description: "Deep" },
        ],
      }),
      createCodexModel({ id: "gpt-5.5" }),
    ]);
    await client.listModels();
    MockTransport.threadStartResult = { thread: { id: "helper" }, instructionSources: [] };
    MockTransport.turnStartResult = {
      turn: { id: "helper-turn", output: [{ type: "text", text: '{"summary":"done"}' }] },
    };
    const run = async (helper: HelperModelId) => await client.generateStructuredObject({
      helper,
      prompt: "Summarize",
      schema: { type: "object", properties: { summary: { type: "string" } } },
      isMatch: (record) => typeof record.summary === "string",
    });

    await expect(run("token_miser_evaluation")).resolves.toMatchObject({
      status: "ok",
      model: "gpt-5.6-luna",
    });
    await expect(run("automation_prompts")).resolves.toMatchObject({
      status: "ok",
      model: "gpt-5.5",
    });
    settings = {
      defaultModel: "gpt-6.1-luna",
      helpers: { automation_prompts: { model: "gpt-5.6-luna-preview" } },
    };
    await expect(run("automation_prompts")).resolves.toMatchObject({
      status: "ok",
      model: "gpt-6-luna",
    });
    const requests = MockTransport.instances.at(-1)!.sentMessages.map(
      (message) => JSON.parse(message) as {
        method?: string;
        params?: { model?: string; effort?: string };
      },
    );
    expect(requests.filter((request) => request.method === "thread/start")
      .map((request) => request.params?.model))
      .toEqual(["gpt-5.6-luna", "gpt-5.5", "gpt-6-luna"]);
    // The row's "high" survives because gpt-5.6-luna offers it; the others
    // fall back to the only effort their model offers.
    expect(requests.filter((request) => request.method === "turn/start")
      .map((request) => request.params?.effort))
      .toEqual(["high", "medium", "medium"]);
    expect(requests.filter((request) => request.method === "model/list")).toHaveLength(1);
    await client.close();
  });

  it.each<{ settings: DesktopHelperModelSettings; model: string; effort: string }>([
    { settings: { helpers: {} }, model: "gpt-6-luna", effort: "low" },
    { settings: { defaultModel: "gpt-5.5", helpers: {} }, model: "gpt-5.5", effort: "low" },
    {
      settings: {
        defaultModel: "gpt-5.5",
        helpers: { federation_instance_names: { model: "gpt-5.6-luna", reasoningEffort: "high" } },
      },
      model: "gpt-5.6-luna",
      effort: "high",
    },
  ])("runs federation naming with the configured model $model and effort $effort", async ({ settings, model, effort }) => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const { generateFederationShortNames, planFederationShortNames } =
      await import("../federation/federation-short-name-generator");
    const client = new CodexAppServerClient({
      command: "codex",
      readHelperModelSettings: () => settings,
    });
    MockTransport.modelListResult = createModelListResponse(
      ["gpt-6-luna", "gpt-5.6-luna", "gpt-5.5"].map((id) => createCodexModel({
        id,
        supportedReasoningEfforts: [
          { reasoningEffort: "low", description: "Quick" },
          { reasoningEffort: "high", description: "Deep" },
        ],
      })),
    );
    MockTransport.threadStartResult = { thread: { id: "helper" }, instructionSources: [] };
    MockTransport.turnStartResult = {
      turn: { id: "helper-turn", output: [{
        type: "text",
        text: '{"names":[{"label":"Studio-MBP-M5-Max","shortName":"M5 Max"}]}',
      }] },
    };
    try {
      const result = await generateFederationShortNames({
        plan: planFederationShortNames([{ label: "Studio-MBP-M5-Max", profiles: ["default"] }]),
        generate: (params) => client.generateStructuredObject({
          ...params,
          isMatch: (record) => Array.isArray(record.names),
        }),
      });
      expect(result).toEqual({ ok: true, names: new Map([["Studio-MBP-M5-Max", "M5 Max"]]), model });
      const requests = MockTransport.instances.at(-1)!.sentMessages.map(
        (message) => JSON.parse(message) as { method?: string; params?: { model?: string; effort?: string } },
      );
      expect(requests.find((request) => request.method === "thread/start")?.params?.model).toBe(model);
      expect(requests.find((request) => request.method === "turn/start")?.params?.effort).toBe(effort);
    } finally {
      await client.close();
    }
  });

  it("reads the helper catalog once, even when it is empty and turns start together", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({ command: "codex" });
    MockTransport.modelListResult = createModelListResponse([]);
    const run = async () => await client.generateStructuredObject({
      helper: "automation_prompts",
      prompt: "Summarize",
      schema: { type: "object", properties: { summary: { type: "string" } } },
      isMatch: (record) => typeof record.summary === "string",
    });

    const unavailable = {
      status: "unavailable",
      reason: "codex_helper_no_available_model",
    };
    await expect(Promise.all([run(), run()])).resolves.toEqual([unavailable, unavailable]);
    await expect(run()).resolves.toEqual(unavailable);
    const requests = MockTransport.instances.at(-1)!.sentMessages.map(
      (message) => JSON.parse(message) as { method?: string },
    );
    expect(requests.filter((request) => request.method === "model/list")).toHaveLength(1);
    await client.close();
  });

  it("uses a fresh helper thread for every title and unsubscribes each one", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });
    const generate = async (threadId: string, turnId: string, title: string) => {
      MockTransport.threadStartResult = {
        thread: { id: threadId },
        instructionSources: [],
      };
      MockTransport.turnStartResult = {
        thread: { id: threadId },
        turn: {
          id: turnId,
          output: [{ type: "text", text: JSON.stringify({ title }) }],
        },
      };
      return await client.generateTitle({
        prompt: "Name the thread from this prompt",
        promptVersion: "thread-title-v1",
        schema: {
          type: "object",
          required: ["title"],
          properties: { title: { type: "string" } },
        },
        schemaName: "thread_title",
        timeoutMs: 5_000,
      });
    };

    const first = await generate(
      "thread-title-helper-1",
      "turn-title-helper-1",
      "First title",
    );
    MockTransport.modelListResult = createModelListResponse([
      createCodexModel({ id: "gpt-6-luna" }),
    ]);
    await client.listModels();
    const second = await generate(
      "thread-title-helper-2",
      "turn-title-helper-2",
      "Second title",
    );

    expect(first).toMatchObject({
      status: "ok",
      helperThreadId: "thread-title-helper-1",
      helperTurnId: "turn-title-helper-1",
    });
    expect(second).toMatchObject({
      status: "ok",
      helperThreadId: "thread-title-helper-2",
      helperTurnId: "turn-title-helper-2",
    });

    const requests = MockTransport.instances.at(-1)!.sentMessages.map(
      (message) => JSON.parse(message) as { method?: string; params?: Record<string, unknown> },
    );
    expect(
      requests.filter((request) => request.method === "mcpServerStatus/list"),
    ).toHaveLength(2);
    expect(
      requests
        .filter((request) => request.method === "mcpServerStatus/list")
        .map((request) => request.params?.threadId)
        .filter(Boolean),
    ).toEqual(["thread-title-helper-1", "thread-title-helper-2"]);
    expect(
      requests.filter((request) => request.method === "config/read"),
    ).toHaveLength(2);
    expect(
      requests.filter((request) => request.method === "thread/start"),
    ).toHaveLength(2);
    expect(
      requests
        .filter((request) => request.method === "thread/unsubscribe")
        .map((request) => request.params?.threadId),
    ).toEqual(["thread-title-helper-1", "thread-title-helper-2"]);
    expect(requests.map((request) => request.method)).not.toContain(
      "thread/revert",
    );

    expect(requests.filter((request) => request.method === "thread/start")
      .map((request) => request.params?.model)).toEqual(["gpt-5.6-luna", "gpt-6-luna"]);
    expect(second).toMatchObject({ model: "gpt-6-luna" });
    await expect(client.resolveHelperModelSelection({ helper: "thread_titles" }))
      .resolves.toMatchObject({ model: "gpt-6-luna", source: "automatic" });
    await client.close();
  });

  it("skips process-wide MCP attestation before Codex 0.144", async () => {
    MockTransport.serverVersion = "0.143.0";
    MockTransport.threadMcpServerStatusResult = {
      data: [
        {
          name: "context7",
          tools: {
            resolve: {
              name: "resolve",
              description: "Resolve documentation",
              inputSchema: { type: "object" },
            },
          },
        },
      ],
      nextCursor: null,
    };
    MockTransport.threadStartResult = {
      thread: { id: "legacy-title-helper" },
      instructionSources: [],
    };
    MockTransport.turnStartResult = {
      thread: { id: "legacy-title-helper" },
      turn: {
        id: "legacy-title-turn",
        output: [
          {
            type: "text",
            text: JSON.stringify({ title: "Legacy helper title" }),
          },
        ],
      },
    };
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    await expect(
      client.generateTitle({
        prompt: "Name the thread from this prompt",
        promptVersion: "thread-title-v2",
        schema: {
          type: "object",
          required: ["title"],
          properties: { title: { type: "string" } },
        },
        schemaName: "thread_title",
        timeoutMs: 5_000,
      }),
    ).resolves.toMatchObject({
      status: "ok",
      object: { title: "Legacy helper title" },
      helperThreadId: "legacy-title-helper",
      helperTurnId: "legacy-title-turn",
    });

    const requests = MockTransport.instances.at(-1)!.sentMessages.map(
      (message) => JSON.parse(message) as {
        method?: string;
        params?: Record<string, unknown>;
      },
    );
    expect(requests.map((request) => request.method)).not.toContain(
      "mcpServerStatus/list",
    );
    expect(
      requests.find((request) => request.method === "thread/start")?.params,
    ).toMatchObject({
      config: {
        mcp_servers: {
          context7: { enabled: false },
          github: { enabled: false },
        },
      },
    });
    expect(requests.map((request) => request.method)).toContain("turn/start");

    await client.close();
  });

  it("fails closed before starting a title helper when MCP inventory inspection fails", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.configReadError = { message: "inventory unavailable" };
    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    await expect(
      client.generateTitle({
        prompt: "Name the thread from this prompt",
        promptVersion: "thread-title-v1",
        schema: {
          type: "object",
          required: ["title"],
          properties: { title: { type: "string" } },
        },
        schemaName: "thread_title",
        timeoutMs: 5_000,
      }),
    ).resolves.toEqual({
      status: "failed",
      reason: "json-rpc error (-32000): inventory unavailable",
    });

    const methods = MockTransport.instances.at(-1)!.sentMessages.map(
      (message) => (JSON.parse(message) as { method?: string }).method,
    );
    expect(methods).toContain("config/read");
    expect(methods).not.toContain("mcpServerStatus/list");
    expect(methods).not.toContain("thread/start");

    await client.close();
  });

  it.each(["thread/start", "mcpServerStatus/list"])(
    "isolates helper startup warnings before the %s response without hiding interactive warnings",
    async (method) => {
      const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
      MockTransport.threadStartResult = {
        thread: { id: "thread-title-helper" },
        instructionSources: [],
      };
      MockTransport.turnStartResult = {
        turn: {
          id: "turn-title-helper",
          output: [{ type: "text", text: '{"title":"Fixture title"}' }],
        },
      };
      const helperWarning = {
        method: "warning",
        params: {
          threadId: "thread-title-helper",
          message: "Ignoring unknown 'features' requirement 'ultrafast_mode'",
        },
      };
      const interactiveWarning = {
        method: "warning",
        params: { threadId: "interactive-thread", message: "Interactive warning" },
      };
      const helperStarted = {
        method: "thread/started",
        params: { thread: { id: "thread-title-helper" } },
      };
      MockTransport.preResponseNotificationsByMethod.set(method, [helperWarning, helperStarted, interactiveWarning]);
      const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
      const notifications: AppServerNotification[] = [];
      client.onNotification((notification) => { notifications.push(notification); });
      try {
        await expect(client.generateTitle({
          prompt: "Name this fixture thread",
          promptVersion: "thread-title-v1",
          schema: { type: "object", properties: { title: { type: "string" } } },
          schemaName: "thread_title",
          timeoutMs: 5_000,
        })).resolves.toMatchObject({ status: "ok", object: { title: "Fixture title" } });
        expect(notifications).toContainEqual(interactiveWarning);
        expect(notifications).not.toContainEqual(helperWarning);
        expect(notifications.some((notification) => notification.method === "thread/started")).toBe(false);
        const tracking = client as unknown as {
          pendingHelperThreadStarts: Set<Promise<string | undefined>>;
          helperThreadIds: Set<string>;
        };
        expect(tracking.pendingHelperThreadStarts.size).toBe(0);
        expect(tracking.helperThreadIds.size).toBe(0);
      } finally {
        await client.close();
      }
    },
  );

  it("releases startup warning delivery when a helper start returns no thread ID", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.threadStartResult = {};
    const interactiveWarning = {
      method: "warning",
      params: { threadId: "interactive-thread", message: "Interactive warning" },
    };
    MockTransport.preResponseNotificationsByMethod.set("thread/start", [interactiveWarning]);
    const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
    const notifications: AppServerNotification[] = [];
    client.onNotification((notification) => { notifications.push(notification); });
    try {
      await expect(client.generateTitle({
        prompt: "Name this fixture thread",
        promptVersion: "thread-title-v1",
        schema: { type: "object", properties: { title: { type: "string" } } },
        schemaName: "thread_title",
        timeoutMs: 5_000,
      })).resolves.toMatchObject({ status: "failed", reason: "codex_title_thread_start_missing_thread_id" });
      await vi.waitFor(() => expect(notifications).toContainEqual(interactiveWarning));
      const tracking = client as unknown as {
        pendingHelperThreadStarts: Set<Promise<string | undefined>>;
      };
      expect(tracking.pendingHelperThreadStarts.size).toBe(0);
    } finally {
      await client.close();
    }
  });

  it("runs the bounded helper turn when Codex retains global instructions", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.threadStartResult = {
      thread: { id: "thread-title-helper" },
      instructionSources: ["/Users/fixture-user/.codex/AGENTS.md"],
    };
    MockTransport.turnStartResult = {
      thread: { id: "thread-title-helper" },
      turn: {
        id: "turn-title-helper",
        output: [{ type: "text", text: JSON.stringify({ title: "Paul Revere story" }) }],
      },
    };
    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    await expect(
      client.generateTitle({
        prompt: "Name the thread from this prompt",
        promptVersion: "thread-title-v1",
        schema: {
          type: "object",
          required: ["title"],
          properties: { title: { type: "string" } },
        },
        schemaName: "thread_title",
        timeoutMs: 5_000,
      }),
    ).resolves.toMatchObject({
      status: "ok",
      object: { title: "Paul Revere story" },
      helperThreadId: "thread-title-helper",
      helperTurnId: "turn-title-helper",
    });

    const requests = MockTransport.instances.at(-1)!.sentMessages.map(
      (message) => JSON.parse(message) as { method?: string; params?: unknown },
    );
    expect(requests.map((request) => request.method)).toContain("turn/start");
    expect(requests).toContainEqual(
      expect.objectContaining({
        method: "thread/unsubscribe",
        params: { threadId: "thread-title-helper" },
      }),
    );
    expect(codexClientLogWarn).toHaveBeenCalledWith(
      "codex helper thread retained global instruction source",
      {
        threadId: "thread-title-helper",
        instructionSourceCount: 1,
      },
    );

    await client.close();
  });

  it("warns once per connection when helper threads retain one global instruction source, keeps warning for multiple sources, and resets after close", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });
    const runHelper = (threadId: string, instructionSources: string[]) => {
      MockTransport.threadStartResult = {
        thread: { id: threadId },
        instructionSources,
      };
      MockTransport.turnStartResult = {
        thread: { id: threadId },
        turn: {
          id: `turn-${threadId}`,
          output: [{ type: "text", text: JSON.stringify({ title: `Title ${threadId}` }) }],
        },
      };
      return client.generateTitle({
        prompt: "Name the thread from this prompt",
        promptVersion: "thread-title-v1",
        schema: {
          type: "object",
          required: ["title"],
          properties: { title: { type: "string" } },
        },
        schemaName: "thread_title",
        timeoutMs: 5_000,
      });
    };

    try {
      codexClientLogWarn.mockClear();
      codexClientLogDebug.mockClear();

      await expect(runHelper("helper-1", ["/Users/fixture-user/.codex/AGENTS.md"])).resolves.toMatchObject({
        status: "ok",
        helperThreadId: "helper-1",
      });
      await expect(runHelper("helper-2", ["/Users/fixture-user/.codex/AGENTS.md"])).resolves.toMatchObject({
        status: "ok",
        helperThreadId: "helper-2",
      });

      const singleSourceWarns = codexClientLogWarn.mock.calls.filter(
        ([message]) => message === "codex helper thread retained global instruction source",
      );
      expect(singleSourceWarns).toEqual([
        [
          "codex helper thread retained global instruction source",
          { threadId: "helper-1", instructionSourceCount: 1 },
        ],
      ]);
      expect(codexClientLogDebug).toHaveBeenCalledWith(
        "codex helper thread retained global instruction source",
        { threadId: "helper-2", instructionSourceCount: 1 },
      );

      // Unexpected additional instruction sources (> 1) must still warn every time.
      await expect(
        runHelper("helper-3", ["/Users/fixture-user/.codex/AGENTS.md", "/repo/AGENTS.md"]),
      ).resolves.toMatchObject({
        status: "ok",
        helperThreadId: "helper-3",
      });
      expect(codexClientLogWarn).toHaveBeenCalledWith(
        "codex helper thread retained global instruction source",
        { threadId: "helper-3", instructionSourceCount: 2 },
      );

      // Closing resets per-connection warning deduplication for the next connection.
      await client.close();
      codexClientLogWarn.mockClear();
      codexClientLogDebug.mockClear();

      await expect(runHelper("helper-4", ["/Users/fixture-user/.codex/AGENTS.md"])).resolves.toMatchObject({
        status: "ok",
        helperThreadId: "helper-4",
      });
      expect(codexClientLogWarn).toHaveBeenCalledWith(
        "codex helper thread retained global instruction source",
        { threadId: "helper-4", instructionSourceCount: 1 },
      );
    } finally {
      await client.close();
    }
  });

  it("rejects any MCP tools that survive the helper thread overlay", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.threadStartResult = {
      thread: { id: "thread-title-helper" },
      instructionSources: [],
    };
    MockTransport.threadMcpServerStatusResult = {
      data: [{ name: "managed-server", tools: { search: {} } }],
      nextCursor: null,
    };
    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    await expect(
      client.generateTitle({
        prompt: "Name the thread from this prompt",
        promptVersion: "thread-title-v1",
        schema: {
          type: "object",
          required: ["title"],
          properties: { title: { type: "string" } },
        },
        schemaName: "thread_title",
        timeoutMs: 5_000,
      }),
    ).resolves.toEqual({
      status: "failed",
      reason: "codex_title_helper_mcp_tools_present",
    });

    const requests = MockTransport.instances.at(-1)!.sentMessages.map(
      (message) => JSON.parse(message) as { method?: string; params?: unknown },
    );
    expect(requests.map((request) => request.method)).not.toContain("turn/start");
    expect(requests).toContainEqual(
      expect.objectContaining({
        method: "thread/unsubscribe",
        params: { threadId: "thread-title-helper" },
      }),
    );

    await client.close();
  });

  it("fails closed when Codex omits the helper instruction-source signal", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.threadStartResult = {
      thread: { id: "thread-title-helper" },
    };
    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    await expect(
      client.generateTitle({
        prompt: "Name the thread from this prompt",
        promptVersion: "thread-title-v1",
        schema: {
          type: "object",
          required: ["title"],
          properties: { title: { type: "string" } },
        },
        schemaName: "thread_title",
        timeoutMs: 5_000,
      }),
    ).resolves.toEqual({
      status: "failed",
      reason: "codex_title_thread_start_missing_instruction_sources",
    });

    const methods = MockTransport.instances.at(-1)!.sentMessages.map(
      (message) => (JSON.parse(message) as { method?: string }).method,
    );
    expect(methods).not.toContain("turn/start");
    expect(methods).toContain("thread/unsubscribe");

    await client.close();
  });

  it("unsubscribes and releases helper tracking when a title turn fails", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.threadStartResult = {
      thread: { id: "thread-title-helper" },
      instructionSources: [],
    };
    MockTransport.turnStartResult = {
      turn: { id: "turn-title-helper" },
    };
    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });
    const titlePromise = client.generateTitle({
      prompt: "Name the thread from this prompt",
      promptVersion: "thread-title-v1",
      schema: {
        type: "object",
        required: ["title"],
        properties: { title: { type: "string" } },
      },
      schemaName: "thread_title",
      timeoutMs: 5_000,
    });
    const transport = await waitForLatestTransportRequest("turn/start");

    transport.emitInbound({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: {
        threadId: "thread-title-helper",
        turn: {
          id: "turn-title-helper",
          status: "failed",
          error: { message: "helper model failed" },
        },
      },
    });

    await expect(titlePromise).resolves.toEqual({
      status: "failed",
      reason: "codex_title_turn_failed",
    });
    const requests = transport.sentMessages.map(
      (message) => JSON.parse(message) as { method?: string; params?: unknown },
    );
    expect(requests).toContainEqual(
      expect.objectContaining({
        method: "thread/unsubscribe",
        params: { threadId: "thread-title-helper" },
      }),
    );
    const tracking = client as unknown as {
      helperThreadIds: Set<string>;
      helperThreadPredicates: Map<string, unknown>;
      completedHelperTurnResults: Map<string, unknown>;
      helperTurnTitleObjects: Map<string, unknown>;
      helperTurnTokenUsage: Map<string, unknown>;
    };
    expect(tracking.helperThreadIds.size).toBe(0);
    expect(tracking.helperThreadPredicates.size).toBe(0);
    expect(tracking.completedHelperTurnResults.size).toBe(0);
    expect(tracking.helperTurnTitleObjects.size).toBe(0);
    expect(tracking.helperTurnTokenUsage.size).toBe(0);

    await client.close();
  });

  it("unsubscribes and releases helper tracking when a title turn times out", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.threadStartResult = {
      thread: { id: "thread-title-helper" },
      instructionSources: [],
    };
    MockTransport.turnStartResult = {
      turn: { id: "turn-title-helper" },
    };
    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    await expect(
      client.generateTitle({
        prompt: "Name the thread from this prompt",
        promptVersion: "thread-title-v1",
        schema: {
          type: "object",
          required: ["title"],
          properties: { title: { type: "string" } },
        },
        schemaName: "thread_title",
        timeoutMs: 1,
      }),
    ).resolves.toEqual({
      status: "failed",
      reason: "codex_title_turn_timeout",
    });

    const transport = MockTransport.instances.at(-1)!;
    const requests = transport.sentMessages.map(
      (message) => JSON.parse(message) as { method?: string; params?: unknown },
    );
    expect(requests).toContainEqual(
      expect.objectContaining({
        method: "thread/unsubscribe",
        params: { threadId: "thread-title-helper" },
      }),
    );
    const tracking = client as unknown as {
      helperThreadIds: Set<string>;
      helperThreadPredicates: Map<string, unknown>;
      helperTurnWaiters: Map<string, unknown>;
    };
    expect(tracking.helperThreadIds.size).toBe(0);
    expect(tracking.helperThreadPredicates.size).toBe(0);
    expect(tracking.helperTurnWaiters.size).toBe(0);

    await client.close();
  });

  it("uses helper title item completions when turn completion omits items", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.threadStartResult = {
      thread: {
        id: "thread-title-helper",
      },
      instructionSources: [],
    };
    MockTransport.turnStartResult = {
      thread: {
        id: "thread-title-helper",
      },
      turn: {
        id: "turn-title-helper",
      },
    };

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => []
    });

    const titlePromise = client.generateTitle({
      prompt: "Name the thread from this prompt",
      promptVersion: "thread-title-v1",
      schema: {
        type: "object",
        required: ["title"],
        properties: {
          title: { type: "string" },
        },
      },
      schemaName: "thread_title",
      timeoutMs: 5_000,
    });

    const transport = await waitForLatestTransportRequest("thread/start");

    transport!.emitInbound({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId: "thread-title-helper",
        turnId: "turn-title-helper",
        item: {
          type: "agentMessage",
          id: "message-title-helper",
          text: JSON.stringify({
            title: "Animated jaguar tea button",
          }),
          phase: "final_answer",
        },
      },
    });
    transport!.emitInbound({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: {
        threadId: "thread-title-helper",
        turn: {
          id: "turn-title-helper",
          items: [],
          status: "completed",
        },
      },
    });

    await expect(titlePromise).resolves.toEqual({
      status: "ok",
      object: {
        title: "Animated jaguar tea button",
      },
      helperThreadId: "thread-title-helper",
      helperTurnId: "turn-title-helper",
      model: "gpt-5.6-luna",
      reasoningEffort: "low",
    });

    await client.close();
  });

  it("uses helper title notifications that arrive before the turn/start response", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.threadStartResult = {
      thread: {
        id: "thread-title-helper",
      },
      instructionSources: [],
    };
    MockTransport.turnStartResult = {
      thread: {
        id: "thread-title-helper",
      },
      turn: {
        id: "turn-title-helper",
      },
    };
    MockTransport.turnStartPreResponseNotification = {
      jsonrpc: "2.0",
      method: "turn/completed",
      params: {
        threadId: "thread-title-helper",
        turnId: "turn-title-helper",
        output: [
          {
            type: "text",
            text: JSON.stringify({
              title: "Early helper title",
            }),
          },
        ],
      },
    };

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => []
    });

    await expect(
      client.generateTitle({
        prompt: "Name the thread from this prompt",
        promptVersion: "thread-title-v1",
        schema: {
          type: "object",
          required: ["title"],
          properties: {
            title: { type: "string" },
          },
        },
        schemaName: "thread_title",
        timeoutMs: 5_000,
      })
    ).resolves.toEqual({
      status: "ok",
      object: {
        title: "Early helper title",
      },
      helperThreadId: "thread-title-helper",
      helperTurnId: "turn-title-helper",
      model: "gpt-5.6-luna",
      reasoningEffort: "low",
    });

    await client.close();
  });

  it.each(["turn response", "turn notification", "review response"])(
    "skips new thread history until the first %s",
    async (firstTurnSignal) => {
      const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
      const threadId = "thread-awaiting-env-setup";
      MockTransport.threadStartResult = { thread: { id: threadId, turns: [] } };
      MockTransport.readThreadResultByThreadId.set(threadId, {
        thread: { id: threadId, turns: [] },
      });
      const missingRollout = {
        code: -32600,
        message: `invalid paginated history lineage for ${threadId}: missing source rollout`,
      };
      MockTransport.threadTurnsListTransientErrorsByRequest.set(`${threadId}:`, [missingRollout]);
      const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });

      try {
        await client.startThread({});
        const transport = MockTransport.instances.at(-1)!;
        transport.sentMessages.length = 0;

        // A setup failure leaves the thread in this state until the operator
        // retries or continues. Repeated transcript loads must send no RPCs.
        for (let index = 0; index < 2; index += 1) {
          await expect(client.readThread({ threadId })).resolves.toMatchObject({
            entries: [], messages: [],
            pagination: { supportsPagination: false, hasPreviousPage: false },
          });
        }
        expect(transport.sentMessages).toHaveLength(0);

        MockTransport.threadTurnsListTransientErrorsByRequest.delete(`${threadId}:`);
        MockTransport.threadTurnsListResultByRequest.set(`${threadId}:`, {
          data: [{ id: "turn-first", status: "completed", items: [] }],
          nextCursor: null,
        });
        MockTransport.threadItemsListResultByRequest.set(`${threadId}:turn-first:`, {
          data: [{ turnId: "turn-first", item: { id: "reply-first", type: "agentMessage", text: "First reply" } }],
          nextCursor: null,
        });
        if (firstTurnSignal === "turn response") {
          MockTransport.turnStartResult = { threadId, turn: { id: "turn-first" } };
          await client.startTurn({ threadId, input: [{ type: "text", text: "Continue anyway" }] });
        } else if (firstTurnSignal === "review response") {
          MockTransport.reviewStartResult = { reviewThreadId: threadId, turn: { id: "turn-first" } };
          await client.startReview({ threadId, target: { type: "uncommittedChanges" } });
        } else {
          const notifications: AppServerNotification[] = [];
          client.onNotification((notification) => { notifications.push(notification); });
          transport.emitInbound({ method: "turn/started", params: {
            threadId, turn: { id: "turn-first", status: "inProgress" },
          } });
          await vi.waitFor(() => expect(notifications.some((notification) => notification.method === "turn/started")).toBe(true));
        }

        const replay = await client.readThread({ threadId });
        expect(replay.messages.map((message) => message.text)).toContain("First reply");
        const methods = transport.sentMessages.map((message) => JSON.parse(message).method);
        expect(methods).toContain("thread/read");
        expect(methods).toContain("thread/turns/list");
      } finally {
        await client.close();
      }
    },
  );

  it("reads fork history before its first new turn and preserves missing-lineage errors", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const threadId = "thread-fork";
    MockTransport.readThreadResultByThreadId.set(threadId, {
      thread: { id: threadId, turns: [] },
    });
    MockTransport.threadTurnsListTransientErrorsByRequest.set(`${threadId}:`, [{
      code: -32600,
      message: `invalid paginated history lineage for ${threadId}: missing source rollout`,
    }]);
    const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
    try {
      await client.forkThread({ threadId: "thread-parent" });
      await expect(client.readThread({ threadId })).rejects.toThrow("missing source rollout");
    } finally {
      await client.close();
    }
  });

  it("treats unmaterialized new threads as empty transcripts", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.readThreadErrorByThreadId.set("thread-empty", {
      code: -32600,
      message:
        "thread 019d9901-ad06-7173-8df9-cd35c38d42ff is not materialized yet; includeTurns is unavailable before first user message"
    });

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => []
    });

    const replay = await client.readThread({
      threadId: "thread-empty"
    });

    expect(replay).toEqual({
      entries: [],
      messages: [],
      pagination: {
        supportsPagination: false,
        hasPreviousPage: false
      }
    });

    await client.close();
  });

  it("treats unmaterialized turns-list reads as empty transcripts", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const threadId = "thread-empty-turns-list";
    MockTransport.readThreadResultByThreadId.set(threadId, {
      thread: { id: threadId, turns: [] },
    });
    MockTransport.threadTurnsListTransientErrorsByRequest.set(`${threadId}:`, [
      {
        code: -32600,
        message: "thread/turns/list is unavailable before first user message",
      },
    ]);

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    const replay = await client.readThread({ threadId });

    expect(replay).toEqual({
      entries: [],
      messages: [],
      pagination: {
        supportsPagination: false,
        hasPreviousPage: false,
      },
    });

    await client.close();
  });

  it("retries thread reads while new session metadata is temporarily unreadable", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const threadId = "thread-transient-metadata-read";
    MockTransport.readThreadTransientErrorsByThreadId.set(threadId, [
      {
        code: -32603,
        message:
          `failed to read thread: thread-store internal error: failed to read session metadata /tmp/rollout-${threadId}.jsonl`,
      },
    ]);
    MockTransport.readThreadResultByThreadId.set(threadId, {
      thread: {
        id: threadId,
        turns: [],
      },
    });

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    await expect(client.readThread({ threadId })).resolves.toMatchObject({
      entries: [],
      messages: [],
    });

    const transport = MockTransport.instances.at(-1);
    const readRequests = transport?.sentMessages
      .map((message) => JSON.parse(message) as { method?: string })
      .filter((message) => message.method === "thread/read");
    expect(readRequests).toHaveLength(2);

    await client.close();
  });

  it("best-effort resumes an existing thread before starting a turn", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => []
    });

    const result = await client.startTurn({
      threadId: "thread-2",
      input: [{ type: "text", text: "Reply to the existing thread" }],
      cwd: "/repo/app/.worktrees/thread-2/app",
      model: "gpt-5.4",
      codexEnvironmentRuntime: {
        environmentId: "env",
        environmentName: "Env",
        executionTarget: "local",
        cwd: "/repo/app/.worktrees/thread-2/app",
        shellEnvironment: {
          ELECTRON_RENDERER_URL: "http://localhost:5175",
          PATH: "/Users/fixture-user/.nvm/versions/node/v24.14.1/bin:/usr/bin",
          NVM_DIR: "/Users/fixture-user/.nvm",
        },
      },
    });

    expect(result).toEqual({
      threadId: "thread-2",
      turnId: "turn-1"
    });

    const transport = MockTransport.instances.at(-1);
    expect(transport).toBeDefined();

    const rpcMethods = transport!.sentMessages.map((message) => {
      const payload = JSON.parse(message) as { method?: string };
      return payload.method;
    });

    expect(rpcMethods).toContain("thread/resume");
    expect(rpcMethods).toContain("turn/start");

    const resumeIndex = rpcMethods.indexOf("thread/resume");
    const startIndex = rpcMethods.indexOf("turn/start");
    expect(resumeIndex).toBeGreaterThan(-1);
    expect(startIndex).toBeGreaterThan(resumeIndex);
    const resumePayload = transport!.sentMessages
      .map((message) => JSON.parse(message) as { method?: string; params?: unknown })
      .find((payload) => payload.method === "thread/resume");
    const turnStartPayload = transport!.sentMessages
      .map((message) => JSON.parse(message) as { method?: string; params?: unknown })
      .find((payload) => payload.method === "turn/start");
    expect(resumePayload?.params).toMatchObject({
      threadId: "thread-2",
      cwd: "/repo/app/.worktrees/thread-2/app",
      config: {
        "shell_environment_policy.set.PATH":
          "/Users/fixture-user/.nvm/versions/node/v24.14.1/bin:/usr/bin",
        "shell_environment_policy.set.NVM_DIR": "/Users/fixture-user/.nvm",
      },
    });
    expect(
      (resumePayload?.params as { config?: Record<string, unknown> } | undefined)?.config?.[
        "shell_environment_policy.set.ELECTRON_RENDERER_URL"
      ],
    ).toBeUndefined();
    expect(turnStartPayload?.params).toMatchObject({
      threadId: "thread-2",
      cwd: "/repo/app/.worktrees/thread-2/app",
    });

    await client.close();
  });

  it("does not resend dynamic tools when resuming or starting a turn", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    await client.startTurn({
      threadId: "thread-2",
      input: [{ type: "text", text: "Reply to the existing thread" }],
    });

    const transport = MockTransport.instances.at(-1);
    expect(transport).toBeDefined();
    const resumePayload = transport!.sentMessages
      .map((message) => JSON.parse(message) as { method?: string; params?: unknown })
      .find((payload) => payload.method === "thread/resume");
    const turnStartPayload = transport!.sentMessages
      .map((message) => JSON.parse(message) as { method?: string; params?: unknown })
      .find((payload) => payload.method === "turn/start");

    expect(resumePayload?.params).toEqual({ threadId: "thread-2", excludeTurns: true });
    expect(turnStartPayload?.params).toMatchObject({ threadId: "thread-2" });
    expect(resumePayload?.params).not.toHaveProperty("dynamicTools");
    expect(turnStartPayload?.params).not.toHaveProperty("dynamicTools");

    await client.close();
  });

  it("passes GPT-5.6 max and ultra reasoning efforts through to turn/start", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    await client.startTurn({
      threadId: "thread-2",
      input: [{ type: "text", text: "Use maximum reasoning" }],
      model: "gpt-5.6-terra",
      reasoningEffort: "max",
    });
    await client.startTurn({
      threadId: "thread-2",
      input: [{ type: "text", text: "Use delegated maximum reasoning" }],
      model: "gpt-5.6-terra",
      reasoningEffort: "ultra",
    });

    const transport = MockTransport.instances.at(-1);
    expect(transport).toBeDefined();
    const turnStartPayloads = transport!.sentMessages
      .map((message) => JSON.parse(message) as { method?: string; params?: unknown })
      .filter((payload) => payload.method === "turn/start");

    expect(turnStartPayloads.map((payload) => payload.params)).toEqual([
      expect.objectContaining({
        model: "gpt-5.6-terra",
        effort: "max",
      }),
      expect.objectContaining({
        model: "gpt-5.6-terra",
        effort: "ultra",
      }),
    ]);

    await client.close();
  });

  it("enables default-mode request_user_input in Codex thread/resume config", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    await client.startTurn({
      threadId: "thread-2",
      input: [{ type: "text", text: "Reply to the existing thread" }],
      defaultModeRequestUserInput: true,
    });

    const transport = MockTransport.instances.at(-1);
    expect(transport).toBeDefined();
    const resumePayload = transport!.sentMessages
      .map((message) => JSON.parse(message) as { method?: string; params?: unknown })
      .find((payload) => payload.method === "thread/resume");
    const turnPayload = transport!.sentMessages
      .map((message) => JSON.parse(message) as { method?: string; params?: unknown })
      .find((payload) => payload.method === "turn/start");

    expect(resumePayload?.params).toMatchObject({
      threadId: "thread-2",
      config: {
        "features.default_mode_request_user_input": true,
      },
    });
    expect(turnPayload?.params).not.toHaveProperty("config");

    await client.close();
  });

  it("sends Fast mode as Codex priority serviceTier when resuming an existing thread", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => []
    });

    await client.startTurn({
      threadId: "thread-2",
      input: [{ type: "text", text: "Reply quickly" }],
      model: "gpt-5.5",
      fastMode: true,
      codexEnvironmentRuntime: {
        environmentId: "env",
        environmentName: "Env",
        executionTarget: "local",
        shellEnvironment: {
          PATH: "/Users/fixture-user/.nvm/versions/node/v24.14.1/bin:/usr/bin",
        },
      },
    });

    const transport = MockTransport.instances.at(-1);
    expect(transport).toBeDefined();
    const requests = transport!.sentMessages.map(
      (message) =>
        JSON.parse(message) as {
          method?: string;
          params?: Record<string, unknown>;
        },
    );
    expect(requests).toContainEqual(
      expect.objectContaining({
        method: "thread/resume",
        params: expect.objectContaining({
          model: "gpt-5.5",
          serviceTier: "priority",
          config: {
            allow_login_shell: false,
            "features.shell_snapshot": false,
            "shell_environment_policy.set.PATH":
              "/Users/fixture-user/.nvm/versions/node/v24.14.1/bin:/usr/bin",
          },
        }),
      }),
    );
    expect(requests).toContainEqual(
      expect.objectContaining({
        method: "turn/start",
        params: expect.objectContaining({
          model: "gpt-5.5",
          serviceTier: "priority",
        }),
      }),
    );

    await client.close();
  });

  it("sends an explicit serviceTier clear when Fast mode is unchecked on an existing thread", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    await client.startTurn({
      threadId: "thread-2",
      input: [{ type: "text", text: "Reply without fast" }],
      model: "gpt-5.5",
      serviceTier: "fast",
      fastMode: false,
    });

    const transport = MockTransport.instances.at(-1);
    expect(transport).toBeDefined();
    const requests = transport!.sentMessages.map(
      (message) =>
        JSON.parse(message) as {
          method?: string;
          params?: Record<string, unknown>;
        },
    );
    expect(requests).toContainEqual(
      expect.objectContaining({
        method: "thread/resume",
        params: expect.objectContaining({
          model: "gpt-5.5",
          serviceTier: null,
        }),
      }),
    );
    expect(requests).toContainEqual(
      expect.objectContaining({
        method: "turn/start",
        params: expect.objectContaining({
          model: "gpt-5.5",
          serviceTier: null,
        }),
      }),
    );

    await client.close();
  });

  it.each([
    { fastMode: true, serviceTier: undefined, expectedTier: "priority" },
    { fastMode: false, serviceTier: "priority", expectedTier: null },
    { fastMode: false, serviceTier: "flex", expectedTier: "flex" },
    { fastMode: false, serviceTier: "ultrafast", expectedTier: "ultrafast" },
    { fastMode: true, serviceTier: "ultrafast", expectedTier: "ultrafast" },
    { fastMode: undefined, serviceTier: undefined, expectedTier: undefined },
  ])("uses only serviceTier for start, resume, and fork with $fastMode / $serviceTier", async ({
    fastMode,
    serviceTier,
    expectedTier,
  }) => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });
    const config = { model_reasoning_effort: "high" };
    const settings = { fastMode, serviceTier, config };

    await client.startThread(settings);
    await client.startTurn({
      ...settings,
      threadId: "thread-2",
      input: [{ type: "text", text: "Continue." }],
    });
    await client.forkThread({ ...settings, threadId: "thread-2" });

    const requests = MockTransport.instances.at(-1)!.sentMessages.map(
      (message) => JSON.parse(message) as {
        method?: string;
        params?: Record<string, unknown>;
      },
    );
    for (const method of ["thread/start", "thread/resume", "thread/fork"]) {
      const request = requests.find((entry) => entry.method === method);
      expect(request, method).toBeDefined();
      expect(request!.params?.config, method).toEqual(config);
      expect(request!.params?.serviceTier, method).toBe(expectedTier);
    }
    expect(requests.find((entry) => entry.method === "turn/start")?.params?.serviceTier)
      .toBe(expectedTier);

    await client.close();
  });

  it("does not pass image filenames to Codex as adjacent text context", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    await client.startTurn({
      threadId: "thread-2",
      input: [
        {
          type: "image",
          name: "pwrsagent-workspace-setup-in-progress-high.png",
          url: "data:image/png;base64,AQID",
        },
      ],
    });

    const transport = MockTransport.instances.at(-1);
    expect(transport).toBeDefined();
    const turnStartPayload = transport!.sentMessages
      .map((message) => JSON.parse(message) as { method?: string; params?: { input?: unknown } })
      .find((payload) => payload.method === "turn/start");
    expect(turnStartPayload?.params?.input).toEqual([
      {
        type: "image",
        url: "data:image/png;base64,AQID",
      },
    ]);

    await client.close();
  });

  it("forwards approvalPolicy and sandboxPolicy on every turn/start so per-thread permission profile refreshes", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    await client.startTurn({
      threadId: "thread-mode-toggle",
      input: [{ type: "text", text: "Run this with default-mode permissions" }],
      approvalPolicy: "on-request",
      sandbox: "workspace-write",
    });

    const transport = MockTransport.instances.at(-1);
    expect(transport).toBeDefined();

    const turnStartPayload = transport!.sentMessages
      .map((message) => JSON.parse(message) as { method?: string; params?: unknown })
      .find((payload) => payload.method === "turn/start");
    expect(turnStartPayload?.params).toMatchObject({
      threadId: "thread-mode-toggle",
      approvalPolicy: "on-request",
      sandboxPolicy: {
        type: "workspaceWrite",
        writableRoots: [],
        networkAccess: false,
        excludeTmpdirEnvVar: false,
        excludeSlashTmp: false,
      },
    });

    await client.close();
  });

  it("encodes danger-full-access as the dangerFullAccess SandboxPolicy variant on turn/start", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    await client.startTurn({
      threadId: "thread-full-access",
      input: [{ type: "text", text: "Run this with full-access permissions" }],
      approvalPolicy: "never",
      sandbox: "danger-full-access",
    });

    const transport = MockTransport.instances.at(-1);
    expect(transport).toBeDefined();

    const turnStartPayload = transport!.sentMessages
      .map((message) => JSON.parse(message) as { method?: string; params?: unknown })
      .find((payload) => payload.method === "turn/start");
    expect(turnStartPayload?.params).toMatchObject({
      threadId: "thread-full-access",
      approvalPolicy: "never",
      sandboxPolicy: { type: "dangerFullAccess" },
    });

    await client.close();
  });

  it.each([false, true].flatMap(tools => [false, true].map(enabled => ({ tools, enabled }))))(
    "never starts after a busy Token Miser resume (catalog=$tools, enabled=$enabled)",
    async ({ tools, enabled }) => {
      const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
      // The provider rejection must prevent turn/start for every request shape.
      const threadId = "2e345678-1234-4234-8234-123456789abc";
      MockTransport.threadResumeError = {
        code: -32600,
        message: `cannot change PwrAgent Token Miser activation while thread ${threadId} has an active turn`,
      };
      const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
      try {
        await expect(client.startTurn({
          threadId, input: [{ type: "text", text: "Continue" }],
          ...(tools ? { dynamicTools: [] } : {}),
          pwrdrvrTokenMiser: enabled ? { version: 1, enabled: true } : null,
        })).rejects.toMatchObject({ name: "CodexThreadBusyBeforeStartError" });
        const methods = MockTransport.instances.at(-1)!.sentMessages.map((message) => JSON.parse(message).method);
        expect(methods).toContain("thread/resume");
        expect(methods).not.toContain("turn/start");
      } finally {
        await client.close();
      }
    },
  );

  it.each([undefined, []])("preserves an active-writer conflict without attempting turn/start (tools: %s)", async (dynamicTools) => {
    const message = "thread shared-thread already has an active writer";
    MockTransport.threadResumeError = { code: -32600, message };
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    try {
      await expect(client.startTurn({
        threadId: "shared-thread",
        input: [{ type: "text", text: "Continue through the local harness." }],
        dynamicTools,
      })).rejects.toThrow(message);
      const methods = MockTransport.instances.at(-1)!.sentMessages
        .map((message) => JSON.parse(message).method);
      expect(methods).toContain("thread/resume");
      expect(methods).not.toContain("turn/start");
    } finally {
      await client.close();
    }
  });

  it("refreshes an environment selected after creation but before the first turn", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.serverCapabilitiesResult = {
      codeModeOutputReducer: { protocolVersion: 1, dynamicToolsResumeField: "dynamicTools" },
    };
    const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
    try {
      const { threadId } = await client.startThread({ cwd: "/fixture" });
      await client.startTurn({
        threadId,
        input: [{ type: "text", text: "Use selected environment" }],
        codexEnvironmentRuntime: {
          environmentId: "env", environmentName: "Env", executionTarget: "local",
          shellEnvironment: { PATH: "/fixture/node/bin" },
        },
      });
      const requests = MockTransport.instances.flatMap((transport) => transport.sentMessages)
        .map((message) => JSON.parse(message));
      expect(requests.find((request) => request.method === "thread/resume")?.params.config)
        .toMatchObject({ "shell_environment_policy.set.PATH": "/fixture/node/bin" });
    } finally {
      await client.close();
    }
  });

  it.each([false, true])("defers first-turn environment changes on stock Codex (capability RPC unavailable: %s)", async (unavailable) => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
    if (unavailable) {
      vi.spyOn(client, "readServerCapabilities").mockRejectedValue(new Error("Method not found"));
    }
    const notifications: AppServerNotification[] = [];
    client.onNotification((notification) => { notifications.push(notification); });
    try {
      const { threadId } = await client.startThread({ cwd: "/fixture" });
      const runtime = {
        environmentId: "env", environmentName: "Env", executionTarget: "local" as const,
        shellEnvironment: { PATH: "/fixture/node/bin" },
      };
      MockTransport.threadResumeError = { message: "no rollout before the first turn" };
      await expect(client.startTurn({
        threadId, input: [{ type: "text", text: "First turn" }], codexEnvironmentRuntime: runtime,
      })).resolves.toMatchObject({ turnId: "turn-1" });
      const firstRequests = MockTransport.instances.flatMap((transport) => transport.sentMessages)
        .map((message) => JSON.parse(message));
      expect(firstRequests.some((request) => request.method === "thread/resume")).toBe(false);
      expect(firstRequests.filter((request) => request.method === "turn/start")).toEqual([
        expect.objectContaining({ params: expect.objectContaining({ threadId }) }),
      ]);
      expect(notifications).toContainEqual({
        method: "warning",
        params: { threadId, message: expect.stringContaining("selected environment will apply from the next turn") },
      });
      MockTransport.threadResumeError = undefined;
      await client.startTurn({
        threadId, input: [{ type: "text", text: "Next turn" }], codexEnvironmentRuntime: runtime,
      });
      const requests = MockTransport.instances.flatMap((transport) => transport.sentMessages)
        .map((message) => JSON.parse(message));
      expect(requests.find((request) => request.method === "thread/resume")?.params.config)
        .toMatchObject({ "shell_environment_policy.set.PATH": "/fixture/node/bin" });
    } finally {
      await client.close();
    }
  });

  it("does not start a turn when resuming its shell environment fails", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.threadResumeError = { message: "resume failed" };
    const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
    try {
      await expect(client.startTurn({
        threadId: "thread-2",
        input: [{ type: "text", text: "Use selected environment" }],
        codexEnvironmentRuntime: {
          environmentId: "env",
          environmentName: "Env",
          executionTarget: "local",
          shellEnvironment: { PATH: "/fixture/node/bin" },
        },
      })).rejects.toThrow("resume failed");
      expect(MockTransport.instances.flatMap((transport) => transport.sentMessages)
        .map((message) => JSON.parse(message).method)).not.toContain("turn/start");
    } finally {
      await client.close();
    }
  });

  it("still emits the per-turn permission overrides on turn/start when thread/resume fails", async () => {
    // The defense-in-depth behavior: thread/resume primes codex's
    // per-thread profile, but if it fails (rare race or transient
    // codex error) the turn/start payload must still carry the
    // approvalPolicy + sandboxPolicy override so codex doesn't run
    // the turn under whatever stale profile was on the thread.
    // This was the bug Codex Assistant flagged on May 7 — silent
    // .catch() on resume meant a Full-Access toggle could land turn
    // execution under Default-Access permissions.
    MockTransport.threadResumeError = {
      code: -32000,
      message: "transient codex error",
    };
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    await client.startTurn({
      threadId: "thread-resume-fails",
      input: [{ type: "text", text: "Resume fails but turn still goes out" }],
      approvalPolicy: "never",
      sandbox: "danger-full-access",
    });

    const transport = MockTransport.instances.at(-1);
    const turnStartPayload = transport!.sentMessages
      .map((message) => JSON.parse(message) as { method?: string; params?: unknown })
      .find((payload) => payload.method === "turn/start");
    expect(turnStartPayload?.params).toMatchObject({
      threadId: "thread-resume-fails",
      approvalPolicy: "never",
      sandboxPolicy: { type: "dangerFullAccess" },
    });

    await client.close();
  });

  it("does not start a turn when a required dynamic tool refresh fails", async () => {
    MockTransport.threadResumeError = {
      code: -32000,
      message: "dynamic tool refresh failed",
    };
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    await expect(client.startTurn({
      threadId: "thread-stale-tools",
      input: [{ type: "text", text: "Do not use stale tools." }],
      dynamicTools: [],
    })).rejects.toThrow("dynamic tool refresh failed");

    const requests = MockTransport.instances.at(-1)!.sentMessages.map(
      (message) => JSON.parse(message) as {
        method?: string;
        params?: Record<string, unknown>;
      },
    );
    expect(
      requests.find((request) => request.method === "thread/resume")?.params,
    ).toMatchObject({
      threadId: "thread-stale-tools",
      dynamicTools: [],
    });
    expect(requests.map((request) => request.method)).not.toContain("turn/start");

    await client.close();
  });

  it("updates a newly created thread workspace before its first rollout exists", async () => {
    MockTransport.requireLoadedThreads = true;
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });
    try {
      const { threadId } = await client.startThread({ cwd: "/repo/source" });
      MockTransport.threadResumeError = { message: "no rollout before the first turn" };
      await expect(client.updateThreadWorkspace({
        threadId,
        cwd: "/repo/destination",
      })).resolves.toEqual({ threadId });
      const requests = MockTransport.instances.flatMap((transport) => transport.sentMessages)
        .map((message) => JSON.parse(message) as { method?: string; params?: unknown });
      expect(requests.find((request) => request.method === "thread/settings/update")?.params)
        .toEqual({ threadId, cwd: "/repo/destination" });
      expect(requests.map((request) => request.method)).not.toContain("thread/resume");
      expect(requests.map((request) => request.method)).not.toContain("turn/start");
    } finally {
      await client.close();
    }
  });

  it("resumes an unloaded thread at the handoff destination before updating its workspace", async () => {
    MockTransport.requireLoadedThreads = true;
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    await client.updateThreadWorkspace({
      threadId: "thread-workspace",
      cwd: " /Users/example/project/.worktrees/thread-workspace ",
    });

    const transport = MockTransport.instances.at(-1);
    expect(transport).toBeDefined();
    const requests = transport!.sentMessages.map(
      (message) => JSON.parse(message) as { method?: string; params?: unknown },
    );
    expect(requests).toContainEqual(
      expect.objectContaining({
        method: "thread/settings/update",
        params: {
          threadId: "thread-workspace",
          cwd: "/Users/example/project/.worktrees/thread-workspace",
        },
      }),
    );
    expect(requests.filter((request) =>
      ["thread/resume", "thread/settings/update"].includes(request.method ?? ""),
    ).map((request) => request.method)).toEqual(["thread/resume", "thread/settings/update"]);
    expect(requests.find((request) => request.method === "thread/resume")?.params)
      .toMatchObject({ threadId: "thread-workspace", cwd: "/Users/example/project/.worktrees/thread-workspace" });
    expect(requests.map((request) => request.method)).not.toContain("turn/start");

    await client.close();
  });

  it("does not update workspace settings or start a turn when handoff resume fails", async () => {
    MockTransport.threadResumeError = {
      code: -32600,
      message: "thread not found: thread-workspace",
    };
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });
    try {
      await expect(client.updateThreadWorkspace({
        threadId: "thread-workspace",
        cwd: "/repo/destination",
      })).rejects.toThrow("thread not found: thread-workspace");
      const methods = MockTransport.instances.at(-1)!.sentMessages.map(
        (message) => (JSON.parse(message) as { method?: string }).method,
      );
      expect(methods).toContain("thread/resume");
      expect(methods).not.toContain("thread/settings/update");
      expect(methods).not.toContain("turn/start");
    } finally {
      await client.close();
    }
  });

  it("translates a pinned PR target to native custom instructions without leaking its discriminant", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
    const headCommit = "b".repeat(40);
    const baseCommit = "a".repeat(40);
    try {
      await client.startReview({
        threadId: "thread-2",
        target: {
          type: "pullRequest", url: "https://github.com/fixture/project/pull/1",
          snapshot: {
            pullRequest: { provider: "github.com", org: "fixture", repo: "project", number: 1, url: "https://github.com/fixture/project/pull/1" },
            headCommit, baseCommit, mergeBaseCommit: baseCommit, capturedAt: 1,
          },
        },
      });
      const request = MockTransport.instances.at(-1)!.sentMessages
        .map((message) => JSON.parse(message))
        .find((message) => message.method === "review/start");
      expect(request.params.target).toEqual({
        type: "custom", instructions: expect.stringContaining(`git diff --no-ext-diff ${baseCommit} ${headCommit}`),
      });
      expect(request.params.target.instructions).toContain(`git show '${headCommit}:path/to/file'`);
    } finally {
      await client.close();
    }
  });

  it.each([
    ["0.165.0", true],
    ["0.166.0-alpha.5", true],
    ["0.166.0-alpha.6", false],
    ["0.166.0", false],
    ["0.174.0", false],
  ] as const)("uses detached review delivery only on a compatible server (%s)", async (version, acceptsDetached) => {
    MockTransport.serverVersion = version;
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
    try {
      const review = client.startReview({
        threadId: "thread-2", target: { type: "uncommittedChanges" }, delivery: "detached",
      });
      if (acceptsDetached) {
        await review;
        expect(MockTransport.instances.at(-1)!.sentMessages.map((message) => JSON.parse(message)))
          .toContainEqual(expect.objectContaining({ method: "review/start", params: expect.objectContaining({ delivery: "detached" }) }));
      } else {
        await expect(review).rejects.toThrow("separate review thread");
        const methods = MockTransport.instances.at(-1)!.sentMessages.map((message) => JSON.parse(message).method);
        expect(methods).not.toContain("thread/resume");
        expect(methods).not.toContain("review/start");
      }
    } finally {
      await client.close();
    }
  });

  it("best-effort resumes an existing thread before starting a review", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => []
    });

    const result = await client.startReview({
      threadId: "thread-2",
      target: { type: "baseBranch", branch: "main" },
      delivery: "inline",
      model: "gpt-5.5",
      reasoningEffort: "high",
      fastMode: true,
      cwd: "/Users/example/project",
      codexEnvironmentRuntime: {
        environmentId: "env",
        environmentName: "Env",
        executionTarget: "local",
        shellEnvironment: {
          PATH: "/Users/example/project/.venv/bin:/usr/bin",
          VIRTUAL_ENV: "/Users/example/project/.venv",
        },
      },
      config: {
        features: {
          code_mode: {
            output_reducer: {
              descriptor_path: "/tmp/token-miser/code-mode-reducer.json",
            },
          },
        },
      },
    });

    expect(result).toEqual({
      threadId: "thread-2",
      reviewThreadId: "thread-2",
      turnId: "turn-review-1",
    });

    const transport = MockTransport.instances.at(-1);
    expect(transport).toBeDefined();
    const requests = transport!.sentMessages.map(
      (message) => JSON.parse(message) as { method?: string; params?: unknown }
    );
    expect(requests.map((request) => request.method)).toContain("thread/resume");
    expect(requests).toContainEqual(
      expect.objectContaining({
        method: "thread/resume",
        params: expect.objectContaining({
          threadId: "thread-2",
          model: "gpt-5.5",
          serviceTier: "priority",
          cwd: "/Users/example/project",
          "config": {
            allow_login_shell: false,
            features: {
              code_mode: {
                output_reducer: {
                  descriptor_path: "/tmp/token-miser/code-mode-reducer.json",
                },
              },
              shell_snapshot: false,
            },
            "shell_environment_policy.set.PATH":
              "/Users/example/project/.venv/bin:/usr/bin",
            "shell_environment_policy.set.VIRTUAL_ENV":
              "/Users/example/project/.venv",
          },
        }),
      }),
    );
    expect(requests).toContainEqual(
      expect.objectContaining({
        method: "thread/settings/update",
        params: {
          threadId: "thread-2",
          model: "gpt-5.5",
          effort: "high",
          serviceTier: "priority",
        },
      }),
    );
    expect(requests).toContainEqual(
      expect.objectContaining({
        method: "review/start",
        params: {
          threadId: "thread-2",
          target: { type: "baseBranch", branch: "main" },
          delivery: "inline",
        },
      })
    );

    await client.close();
  });

  describe("fresh native voice admission on stock Codex", () => {
    function deferred() {
      let resolve!: () => void;
      const promise = new Promise<void>((done) => { resolve = done; });
      return { promise, resolve };
    }

    const dynamicTools: DynamicToolSpec[] = [{
      type: "function", name: "fixture_status", description: "Contrived status tool", inputSchema: { type: "object" },
    }];
    const settings = { cwd: "/sample/voice-manager", approvalPolicy: "on-request", sandbox: "workspace-write" };

    it("uses the acknowledged initial catalog and awaits current effective settings without resume", async () => {
      MockTransport.serverVersion = "0.160.0";
      const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
      const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
      try {
        const { threadId } = await client.startThread({ ...settings, dynamicTools });
        expect(await client.prepareFreshNativeVoiceThread({
          ...settings, threadId, dynamicTools, model: "sample-model", reasoningEffort: "high", serviceTier: "fast",
          approvalPolicy: "never", sandbox: "danger-full-access",
        })).toBe(true);
        const requests = MockTransport.instances.flatMap((transport) => transport.sentMessages.map((message) => JSON.parse(message)));
        expect(requests.find((request) => request.method === "thread/settings/update")?.params).toMatchObject({
          threadId, model: "sample-model", effort: "high", serviceTier: "priority", approvalPolicy: "never", sandboxPolicy: { type: "dangerFullAccess" },
        });
        expect(requests.some((request) => ["thread/resume", "turn/start", "thread/realtime/start"].includes(request.method))).toBe(false);
      } finally { await client.close(); }
    });

    it("reuses admitted catalog proof after an owned realtime handoff and stop on stock 0.160", async () => {
      MockTransport.serverVersion = "0.160.0";
      const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
      const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
      try {
        const { threadId } = await client.startThread({ ...settings, dynamicTools });
        const admission = { ...settings, threadId, dynamicTools };
        expect(await client.prepareFreshNativeVoiceThread(admission)).toBe(true);
        const realtime = { threadId, version: "v3" as const, outputModality: "audio" as const,
          transport: { type: "webrtc" as const, sdp: "v=0\r\nsample" } };
        await client.startRealtime(realtime);
        const transport = MockTransport.instances.at(-1)!;
        transport.emitInbound({ method: "turn/started", params: { threadId, turn: { id: "voice-handoff", status: "inProgress" } } });
        transport.emitInbound({ method: "turn/completed", params: { threadId, turn: { id: "voice-handoff", status: "completed" } } });
        await client.stopRealtime(threadId);
        expect(await client.prepareFreshNativeVoiceThread({ ...admission, model: "updated-model", reasoningEffort: "high", approvalPolicy: "never", sandbox: "danger-full-access" })).toBe(true);
        await client.startRealtime(realtime);
        await client.stopRealtime(threadId);
        const requests = MockTransport.instances.flatMap((item) => item.sentMessages.map((message) => JSON.parse(message)));
        expect(requests.filter((request) => request.method === "thread/start")).toHaveLength(1);
        expect(requests.filter((request) => request.method === "thread/realtime/start")).toHaveLength(2);
        expect(requests.filter((request) => request.method === "thread/settings/update")).toHaveLength(2);
        expect(requests.filter((request) => request.method === "thread/settings/update").at(-1)?.params).toMatchObject({ model: "updated-model", effort: "high", approvalPolicy: "never", sandboxPolicy: { type: "dangerFullAccess" } });
        expect(requests.some((request) => request.method === "thread/resume")).toBe(false);
        expect(await client.prepareFreshNativeVoiceThread({ ...admission, dynamicTools: [] })).toBe(false);
      } finally { await client.close(); }
    });

    it.each(["turn/started", "thread/closed", "reset"])("revokes admitted proof on unowned %s", async (event) => {
      const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
      const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
      try {
        const { threadId } = await client.startThread({ ...settings, dynamicTools });
        const admission = { ...settings, threadId, dynamicTools };
        expect(await client.prepareFreshNativeVoiceThread(admission)).toBe(true);
        if (event === "reset") await client.close();
        else MockTransport.instances.at(-1)!.emitInbound({ method: event, params: { threadId, turn: { id: "unknown-turn", status: "inProgress" } } });
        expect(await client.prepareFreshNativeVoiceThread(admission)).toBe(false);
      } finally { await client.close(); }
    });

    it("revokes admitted proof before a failed catalog refresh", async () => {
      const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
      const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
      try {
        const { threadId } = await client.startThread({ ...settings, dynamicTools });
        const admission = { ...settings, threadId, dynamicTools };
        expect(await client.prepareFreshNativeVoiceThread(admission)).toBe(true);
        MockTransport.threadResumeError = { message: "Sample refresh failed" };
        await expect(client.refreshThreadTools(admission)).rejects.toThrow("Sample refresh failed");
        expect(await client.prepareFreshNativeVoiceThread(admission)).toBe(false);
      } finally { await client.close(); }
    });

    it.each([
      ["catalog", "settings"], ["catalog", "review"],
      ["environment", "settings"], ["environment", "review"],
    ] as const)("revokes admitted proof before review changes %s when %s fails", async (mutation, failure) => {
      MockTransport.serverCapabilitiesResult = {
        codeModeOutputReducer: { protocolVersion: 1, dynamicToolsResumeField: "dynamicTools" },
      };
      const runtime = {
        environmentId: "sample-env", environmentName: "Sample environment", executionTarget: "local" as const,
        cwd: settings.cwd, shellEnvironment: { SAMPLE_TOOLCHAIN: "original" },
      };
      const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
      const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
      try {
        const { threadId } = await client.startThread({ ...settings, dynamicTools, codexEnvironmentRuntime: runtime });
        const admission = { ...settings, threadId, dynamicTools, codexEnvironmentRuntime: runtime };
        expect(await client.prepareFreshNativeVoiceThread(admission)).toBe(true);
        await client.startRealtime({ threadId, version: "v3", outputModality: "audio", transport: { type: "webrtc", sdp: "v=0\r\nsample" } });
        const transport = MockTransport.instances.at(-1)!;
        transport.emitInbound({ method: "turn/started", params: { threadId, turn: { id: "voice-handoff", status: "inProgress" } } });
        transport.emitInbound({ method: "turn/completed", params: { threadId, turn: { id: "voice-handoff", status: "completed" } } });
        await client.stopRealtime(threadId);
        if (failure === "settings") MockTransport.threadSettingsUpdateError = "Sample settings rejected.";
        else {
          const send = transport.send.bind(transport);
          vi.spyOn(transport, "send").mockImplementation((message) => {
            const request = JSON.parse(message);
            if (request.method === "review/start") {
              transport.sentMessages.push(message);
              transport.emitInbound({ id: request.id, error: { code: -32000, message: "Sample review rejected." } });
            } else send(message);
          });
        }
        await expect(client.startReview({
          ...settings, threadId, target: { type: "uncommittedChanges" }, model: "updated-model", reasoningEffort: "high",
          ...(mutation === "catalog" ? { dynamicTools: [{ ...dynamicTools[0], name: "fixture_changed" }] } : {}),
          codexEnvironmentRuntime: mutation === "environment"
            ? { ...runtime, shellEnvironment: { SAMPLE_TOOLCHAIN: "changed" } } : runtime,
        })).rejects.toThrow(failure === "settings" ? "Sample settings rejected" : "Sample review rejected");
        const requests = transport.sentMessages.map((message) => JSON.parse(message));
        expect(requests.filter((request) => request.method === "thread/resume")).toHaveLength(1);
        expect(requests.find((request) => request.method === "thread/resume")?.params).toMatchObject(mutation === "catalog"
          ? { dynamicTools: [{ ...dynamicTools[0], name: "fixture_changed" }] }
          : { config: { "shell_environment_policy.set.SAMPLE_TOOLCHAIN": "changed" } });
        MockTransport.threadSettingsUpdateError = undefined;
        const settingsCount = requests.filter((request) => request.method === "thread/settings/update").length;
        expect(await client.prepareFreshNativeVoiceThread(admission)).toBe(false);
        expect(transport.sentMessages.map((message) => JSON.parse(message))
          .filter((request) => request.method === "thread/settings/update")).toHaveLength(settingsCount);
      } finally { await client.close(); }
    });

    it("restores a persisted director catalog on stock without claiming current catalog proof", async () => {
      MockTransport.serverVersion = "0.160.0";
      const updating = deferred();
      const finishUpdate = deferred();
      const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
      const client = new CodexAppServerClient({
        command: "codex", directoryResolver: async () => [],
        connectionObserver: { onMessage: async (event) => {
          if (event.direction === "outbound" && event.envelope.method === "thread/settings/update") {
            updating.resolve();
            await finishUpdate.promise;
          }
        } },
      });
      try {
        let settled = false;
        const resume = client.resumeNativeVoiceThread({
          ...settings, threadId: "persisted-director", model: "updated-model", reasoningEffort: "high", serviceTier: "fast",
          approvalPolicy: "never", sandbox: "danger-full-access",
        });
        void resume.then(() => { settled = true; });
        await updating.promise;
        expect(settled).toBe(false);
        finishUpdate.resolve();
        await resume;
        const requests = MockTransport.instances.flatMap((item) => item.sentMessages.map((message) => JSON.parse(message)));
        const restored = requests.find((request) => request.method === "thread/resume");
        expect(restored.params).toMatchObject({ threadId: "persisted-director", cwd: settings.cwd });
        expect(restored.params).not.toHaveProperty("dynamicTools");
        expect(restored.params).not.toHaveProperty("baseInstructions");
        expect(restored.params).not.toHaveProperty("developerInstructions");
        const updated = requests.find((request) => request.method === "thread/settings/update");
        expect(updated.params).toMatchObject({ model: "updated-model", effort: "high", serviceTier: "priority", approvalPolicy: "never", sandboxPolicy: { type: "dangerFullAccess" } });
        expect(requests.indexOf(updated)).toBeGreaterThan(requests.indexOf(restored));
        expect(requests.some((request) => ["thread/start", "turn/start", "thread/realtime/start"].includes(request.method))).toBe(false);
        expect(await client.prepareFreshNativeVoiceThread({ ...settings, threadId: "persisted-director", dynamicTools })).toBe(false);
      } finally { finishUpdate.resolve(); await client.close(); }
    });

    it.each(["active", "resume", "settings"])("rejects persisted voice restoration on %s failure", async (failure) => {
      const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
      const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
      try {
        if (failure === "active") MockTransport.readThreadResultByThreadId.set("persisted-director", { thread: { id: "persisted-director", status: { type: "active" } } });
        if (failure === "resume") MockTransport.threadResumeError = { message: "Sample resume rejected" };
        if (failure === "settings") MockTransport.threadSettingsUpdateError = "Sample settings rejected";
        await expect(client.resumeNativeVoiceThread({ ...settings, threadId: "persisted-director", model: "sample-model" }))
          .rejects.toThrow(failure === "active" ? "current turn" : `Sample ${failure} rejected`);
        const requests = MockTransport.instances.flatMap((item) => item.sentMessages.map((message) => JSON.parse(message)));
        expect(requests.some((request) => request.method === "thread/realtime/start")).toBe(false);
        expect(requests.some((request) => request.method === "thread/resume")).toBe(failure !== "active");
        expect(requests.some((request) => request.method === "thread/settings/update")).toBe(failure === "settings");
      } finally { await client.close(); }
    });

    it.each([false, true])("awaits settings acknowledgment and rechecks ownership (invalidated: %s)", async (invalidate) => {
      const updating = deferred();
      const finishUpdate = deferred();
      const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
      const client = new CodexAppServerClient({
        command: "codex", directoryResolver: async () => [],
        connectionObserver: {
          onMessage: async (event) => {
            if (event.direction === "outbound" && event.envelope.method === "thread/settings/update") {
              updating.resolve();
              await finishUpdate.promise;
            }
          },
        },
      });
      try {
        const { threadId } = await client.startThread({ ...settings, dynamicTools });
        let settled = false;
        const admission = client.prepareFreshNativeVoiceThread({ ...settings, threadId, dynamicTools, serviceTier: null });
        void admission.then(() => { settled = true; });
        await updating.promise;
        expect(settled).toBe(false);
        if (invalidate) {
          MockTransport.instances.at(-1)!.emitInbound({ method: "turn/started", params: { threadId, turn: { id: "sample-turn", status: "inProgress" } } });
        }
        finishUpdate.resolve();
        expect(await admission).toBe(!invalidate);
        const requests = MockTransport.instances.flatMap((transport) => transport.sentMessages.map((message) => JSON.parse(message)));
        expect(requests.find((request) => request.method === "thread/settings/update")?.params.serviceTier).toBeNull();
      } finally { finishUpdate.resolve(); await client.close(); }
    });

    it("rejects changed catalogs, environment, workspace and input policy without updating settings", async () => {
      const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
      const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
      try {
        const { threadId } = await client.startThread({ ...settings, dynamicTools });
        for (const drift of [
          { dynamicTools: [] }, { cwd: "/sample/changed" }, { defaultModeRequestUserInput: true },
          { codexEnvironmentRuntime: { environmentId: "changed", environmentName: "Changed", executionTarget: "local" as const, cwd: settings.cwd, shellEnvironment: { SAMPLE_PATH: "changed" } } },
        ]) {
          expect(await client.prepareFreshNativeVoiceThread({ ...settings, threadId, dynamicTools, ...drift })).toBe(false);
        }
        const requests = MockTransport.instances.flatMap((transport) => transport.sentMessages.map((message) => JSON.parse(message)));
        expect(requests.some((request) => request.method === "thread/settings/update")).toBe(false);
      } finally { await client.close(); }
    });

    it("fails admission when a settings update is rejected", async () => {
      const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
      const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
      try {
        const { threadId } = await client.startThread({ ...settings, dynamicTools });
        MockTransport.threadSettingsUpdateError = "Sample settings rejected.";
        await expect(client.prepareFreshNativeVoiceThread({ ...settings, threadId, dynamicTools, reasoningEffort: "high" })).rejects.toThrow("Sample settings rejected");
      } finally { await client.close(); }
    });

    it.each([
      ["catalog", "input"], ["catalog", "turn"],
      ["environment", "input"], ["environment", "turn"],
    ] as const)("invalidates fresh voice proof before a first-turn %s refresh when %s fails", async (refresh, failure) => {
      MockTransport.serverCapabilitiesResult = {
        codeModeOutputReducer: { protocolVersion: 1, dynamicToolsResumeField: "dynamicTools" },
      };
      const runtime = {
        environmentId: "sample-env", environmentName: "Sample environment", executionTarget: "local" as const,
        cwd: settings.cwd, shellEnvironment: { SAMPLE_TOOLCHAIN: "original" },
      };
      const changedTools: DynamicToolSpec[] = [{ ...dynamicTools[0], name: "fixture_changed" }];
      const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
      const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
      try {
        const { threadId } = await client.startThread({ ...settings, dynamicTools, codexEnvironmentRuntime: runtime });
        const transport = MockTransport.instances.at(-1)!;
        const send = transport.send.bind(transport);
        if (failure === "turn") {
          vi.spyOn(transport, "send").mockImplementation((message) => {
            const request = JSON.parse(message);
            if (request.method === "turn/start") {
              transport.sentMessages.push(message);
              transport.emitInbound({ id: request.id, error: { code: -32000, message: "Sample turn rejected." } });
            } else {
              send(message);
            }
          });
        }
        await expect(client.startTurn({
          ...settings, threadId, input: [{ type: "text", text: "Contrived first turn" }],
          codexEnvironmentRuntime: refresh === "environment"
            ? { ...runtime, shellEnvironment: { SAMPLE_TOOLCHAIN: "changed" } }
            : runtime,
          ...(refresh === "catalog" ? { dynamicTools: changedTools } : {}),
          ...(failure === "input" ? { onInputTextPrepared: () => { throw new Error("Sample input preparation failed."); } } : {}),
        })).rejects.toThrow(failure === "input" ? "Sample input preparation failed" : "Sample turn rejected");

        const requests = transport.sentMessages.map((message) => JSON.parse(message));
        expect(requests.filter((request) => request.method === "thread/resume")).toHaveLength(1);
        expect(requests.find((request) => request.method === "thread/resume")?.params).toMatchObject(refresh === "catalog"
          ? { dynamicTools: changedTools }
          : { config: { "shell_environment_policy.set.SAMPLE_TOOLCHAIN": "changed" } });
        expect(requests.some((request) => request.method === "turn/start")).toBe(failure === "turn");
        // Reverting the selection cannot resurrect the pre-resume catalog or
        // environment proof, even though no coding turn was acknowledged.
        expect(await client.prepareFreshNativeVoiceThread({
          ...settings, threadId, dynamicTools, codexEnvironmentRuntime: runtime,
        })).toBe(false);
        expect(transport.sentMessages.map((message) => JSON.parse(message))
          .some((request) => request.method === "thread/settings/update")).toBe(false);
      } finally { await client.close(); }
    });

    it("invalidates first-turn ownership on app-server reset even for the same ID", async () => {
      const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
      const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
      try {
        const { threadId } = await client.startThread({ ...settings, dynamicTools });
        await client.close();
        expect(await client.prepareFreshNativeVoiceThread({ ...settings, threadId, dynamicTools })).toBe(false);
      } finally { await client.close(); }
    });

    it("does not trust persisted IDs or forked threads", async () => {
      const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
      const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
      try {
        expect(await client.prepareFreshNativeVoiceThread({ ...settings, threadId: "persisted-manager", dynamicTools })).toBe(false);
        const { threadId } = await client.forkThread({ threadId: "persisted-manager", ...settings });
        expect(await client.prepareFreshNativeVoiceThread({ ...settings, threadId, dynamicTools })).toBe(false);
      } finally { await client.close(); }
    });

    it.each(["turn/started", "thread/closed"])("invalidates proof when %s arrives outside a local turn start", async (method) => {
      const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
      const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
      try {
        const { threadId } = await client.startThread({ ...settings, dynamicTools });
        MockTransport.instances.at(-1)!.emitInbound({ method, params: { threadId, turn: { id: "sample-turn", status: "inProgress" } } });
        expect(await client.prepareFreshNativeVoiceThread({ ...settings, threadId, dynamicTools })).toBe(false);
      } finally { await client.close(); }
    });
  });

  it("refreshes an existing thread catalog without inference or instruction overrides", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
    const dynamicTools: DynamicToolSpec[] = [{
      type: "function", name: "fixture_manager", description: "Contrived manager tool", inputSchema: { type: "object" }, deferLoading: false,
    }];
    try {
      await client.refreshThreadTools({ threadId: "fixture-existing", dynamicTools });
      const requests = MockTransport.instances.flatMap((transport) => transport.sentMessages.map((message) => JSON.parse(message)));
      expect(requests).toContainEqual(expect.objectContaining({ method: "thread/read", params: { threadId: "fixture-existing", includeTurns: false } }));
      const resume = requests.find((request) => request.method === "thread/resume");
      expect(resume.params).toMatchObject({ threadId: "fixture-existing", dynamicTools });
      expect(resume.params).not.toHaveProperty("baseInstructions");
      expect(resume.params).not.toHaveProperty("developerInstructions");
      expect(requests.some((request) => request.method === "turn/start")).toBe(false);
    } finally { await client.close(); }
  });

  it("updates loaded voice thread settings and resumes environment overrides without inference", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
    try {
      await client.refreshThreadTools({
        threadId: "sample-voice-thread", dynamicTools: [], model: "sample-model", reasoningEffort: "high",
        cwd: "/sample/project", serviceTier: "flex", approvalPolicy: "on-request", sandbox: "workspace-write",
        codexEnvironmentRuntime: { environmentId: "sample-env", environmentName: "Sample environment", executionTarget: "local", cwd: "/sample/project", shellEnvironment: { SAMPLE_TOOLCHAIN: "enabled" } },
      });
      const requests = MockTransport.instances.flatMap((transport) => transport.sentMessages.map((message) => JSON.parse(message)));
      expect(requests.find((request) => request.method === "thread/resume").params).toMatchObject({
        threadId: "sample-voice-thread", dynamicTools: [], model: "sample-model", cwd: "/sample/project", serviceTier: "flex",
        approvalPolicy: "on-request", sandbox: "workspace-write",
        config: { "shell_environment_policy.set.SAMPLE_TOOLCHAIN": "enabled" },
      });
      const settings = requests.find((request) => request.method === "thread/settings/update");
      expect(settings.params).toMatchObject({
        threadId: "sample-voice-thread", model: "sample-model", effort: "high", cwd: "/sample/project", serviceTier: "flex",
        approvalPolicy: "on-request", sandboxPolicy: { type: "workspaceWrite" },
      });
      expect(requests.indexOf(settings)).toBeGreaterThan(requests.findIndex((request) => request.method === "thread/resume"));
      expect(requests.some((request) => request.method === "turn/start")).toBe(false);
    } finally { await client.close(); }
  });

  it("rejects voice preparation when live thread settings cannot be applied", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
    MockTransport.threadSettingsUpdateError = "Sample settings rejected.";
    try {
      await expect(client.refreshThreadTools({ threadId: "sample-voice-thread", dynamicTools: [], model: "sample-model", reasoningEffort: "high" }))
        .rejects.toThrow("Sample settings rejected.");
      const requests = MockTransport.instances.flatMap((transport) => transport.sentMessages.map((message) => JSON.parse(message)));
      expect(requests.some((request) => request.method === "thread/realtime/start" || request.method === "turn/start")).toBe(false);
    } finally { await client.close(); }
  });

  it("rejects catalog refresh while the runtime reports an active turn", async () => {
    MockTransport.readThreadResultByThreadId.set("fixture-active", { thread: { id: "fixture-active", status: { type: "active" } } });
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
    try {
      await expect(client.refreshThreadTools({ threadId: "fixture-active", dynamicTools: [] })).rejects.toThrow("current turn");
      const requests = MockTransport.instances.flatMap((transport) => transport.sentMessages.map((message) => JSON.parse(message)));
      expect(requests.some((request) => request.method === "thread/resume")).toBe(false);
    } finally { await client.close(); }
  });

  it("does not conceal a failed catalog refresh", async () => {
    MockTransport.threadResumeError = { message: "fixture refresh failed" };
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
    try {
      await expect(client.refreshThreadTools({ threadId: "fixture-failed", dynamicTools: [] })).rejects.toThrow("fixture refresh failed");
    } finally { await client.close(); }
  });

  it("refreshes dynamic tools before a pending first native review", async () => {
    MockTransport.threadStartResult = {
      thread: {
        id: "thread-first-review",
      },
    };
    const dynamicTools: DynamicToolSpec[] = [
      {
        type: "namespace",
        name: "pwragent",
        description: "PwrAgent tools.",
        tools: [
          {
            type: "function",
            name: "read_token_miser_output",
            description: "Read selected Token Miser output.",
            inputSchema: {
              type: "object",
              additionalProperties: false,
            },
            deferLoading: false,
          },
        ],
      },
    ];
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    const thread = await client.startThread({ dynamicTools: [] });
    await client.startReview({
      threadId: thread.threadId,
      target: { type: "baseBranch", branch: "main" },
      dynamicTools,
    });

    const requests = MockTransport.instances.at(-1)!.sentMessages.map(
      (message) => JSON.parse(message) as {
        method?: string;
        params?: Record<string, unknown>;
      },
    );
    expect(
      requests.find((request) => request.method === "thread/resume")?.params,
    ).toMatchObject({
      threadId: "thread-first-review",
      dynamicTools,
    });
    expect(requests.map((request) => request.method)).toContain("review/start");

    await client.close();
  });

  it("does not start a review when a required dynamic tool refresh fails", async () => {
    MockTransport.threadResumeError = {
      code: -32000,
      message: "review dynamic tool refresh failed",
    };
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
    });

    await expect(client.startReview({
      threadId: "thread-stale-review-tools",
      target: { type: "baseBranch", branch: "main" },
      dynamicTools: [],
    })).rejects.toThrow("review dynamic tool refresh failed");

    const requests = MockTransport.instances.at(-1)!.sentMessages.map(
      (message) => JSON.parse(message) as {
        method?: string;
        params?: Record<string, unknown>;
      },
    );
    expect(
      requests.find((request) => request.method === "thread/resume")?.params,
    ).toMatchObject({
      threadId: "thread-stale-review-tools",
      dynamicTools: [],
    });
    expect(requests.map((request) => request.method)).not.toContain("review/start");

    await client.close();
  });

  it("rejects review/start responses that omit a real turn id", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.reviewStartResult = {
      reviewThreadId: "thread-2",
    };

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => []
    });

    await expect(
      client.startReview({
        threadId: "thread-2",
        target: { type: "baseBranch", branch: "main" },
        delivery: "inline",
      })
    ).rejects.toThrow("codex app server review/start did not return turnId");

    await client.close();
  });

  it("maps plan-mode turns onto supported model and reasoning overrides", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.threadResumeResult = {
      thread: {
        id: "thread-2"
      },
      model: "gpt-5.4",
      reasoningEffort: "high"
    };

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => []
    });

    const result = await client.startTurn({
      threadId: "thread-2",
      input: [{ type: "text", text: "Plan the fix" }],
      collaborationMode: {
        mode: "plan",
        settings: {
          developerInstructions: null
        }
      }
    });

    expect(result).toEqual({
      threadId: "thread-2",
      turnId: "turn-1"
    });

    const transport = MockTransport.instances.at(-1);
    expect(transport).toBeDefined();
    const startPayload = transport!.sentMessages
      .map((message) => JSON.parse(message) as { method?: string; params?: unknown })
      .find((payload) => payload.method === "turn/start");

    expect(startPayload?.params).toMatchObject({
      threadId: "thread-2",
      input: [{ type: "text", text: "Plan the fix" }],
      model: "gpt-5.4",
      effort: "high"
    });

    await client.close();
  });

  it("falls back to the requested thread and a pending turn id when turn/start omits ids", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.turnStartResult = {};

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => []
    });

    const result = await client.startTurn({
      threadId: "thread-2",
      input: [{ type: "text", text: "Reply even if turn/start omits ids" }],
      model: "gpt-5.4"
    });

    expect(result).toEqual({
      threadId: "thread-2",
      turnId: "pending:thread-2"
    });

    await client.close();
  });

  it("normalizes legacy runId turn/start responses", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.turnStartResult = {
      threadId: "thread-2",
      runId: "turn-legacy"
    };

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => []
    });

    const result = await client.startTurn({
      threadId: "thread-2",
      input: [{ type: "text", text: "Reply with the legacy id" }],
      model: "gpt-5.4"
    });

    expect(result).toEqual({
      threadId: "thread-2",
      turnId: "turn-legacy"
    });

    await client.close();
  });

  it("best-effort resumes an existing thread before interrupting a turn", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => []
    });

    const result = await client.interruptTurn({
      threadId: "thread-2",
      turnId: "turn-1"
    });

    expect(result).toEqual({
      threadId: "thread-2",
      turnId: "turn-1"
    });

    const transport = MockTransport.instances.at(-1);
    expect(transport).toBeDefined();

    const rpcMethods = transport!.sentMessages.map((message) => {
      const payload = JSON.parse(message) as { method?: string };
      return payload.method;
    });

    expect(rpcMethods).toContain("thread/resume");
    expect(rpcMethods).toContain("turn/interrupt");

    const resumeIndex = rpcMethods.indexOf("thread/resume");
    const interruptIndex = rpcMethods.indexOf("turn/interrupt");
    expect(resumeIndex).toBeGreaterThan(-1);
    expect(interruptIndex).toBeGreaterThan(resumeIndex);

    await client.close();
  });

  it("treats turn/interrupt timeouts as a best-effort success", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.turnInterruptResponseMode = "timeout";

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => [],
      requestTimeoutMs: 10
    });

    await expect(
      client.interruptTurn({
        threadId: "thread-2",
        turnId: "turn-1"
      })
    ).resolves.toEqual({
      threadId: "thread-2",
      turnId: "turn-1"
    });

    await client.close();
  });

  it.each([null, "session", "always"])("normalizes MCP elicitation and preserves the %s grant on the wire", async (persist) => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => []
    });

    await client.getInitializeResult();

    const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
    client.onRequest((request) => {
      requests.push(request as { method: string; params: Record<string, unknown> });
      return {
        action: "accept",
        content: {},
        _meta: persist ? { persist } : null
      };
    });

    const transport = MockTransport.instances.at(-1);
    expect(transport).toBeDefined();

    transport!.emitInbound({
      jsonrpc: "2.0",
      id: "0",
      method: "mcpServer/elicitation/request",
      params: {
        threadId: "thread-mcp",
        turnId: "turn-mcp",
        serverName: "playwright",
        mode: "form",
        _meta: {
          codex_approval_kind: "mcp_tool_call",
          persist: ["session", "always"],
          tool_description: "List, create, close, or select a browser tab.",
          tool_params: {
            action: "list"
          },
          tool_params_display: [
            {
              label: "action",
              value: "list"
            }
          ]
        },
        message: "Allow the playwright MCP server to run tool \"browser_tabs\"?",
        requestedSchema: {
          type: "object",
          properties: {}
        }
      }
    });

    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(requests).toEqual([
      {
        method: "mcpServer/elicitation/request",
        params: expect.objectContaining({
          threadId: "thread-mcp",
          turnId: "turn-mcp",
          requestId: "0",
          serverName: "playwright",
          mode: "form",
          message: "Allow the playwright MCP server to run tool \"browser_tabs\"?",
          requestedSchema: {
            type: "object",
            properties: {}
          },
          _meta: expect.objectContaining({
            persist: ["session", "always"],
            tool_description: "List, create, close, or select a browser tab."
          })
        })
      }
    ]);
    expect(
      transport!.sentMessages
        .map((message) => JSON.parse(message) as { id?: string; result?: unknown })
        .find((message) => message.id === "0")
    ).toEqual({
      jsonrpc: "2.0",
      id: "0",
      result: {
        action: "accept",
        content: {},
        _meta: persist ? { persist } : null
      }
    });

    await client.close();
  });

  it.each([1, 2])("does not infer native approval identity from %i preceding MCP tool items", async (itemCount) => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
    await client.getInitializeResult();
    const wire = nativeCodexMcpApprovalFixture();
    const requests: AppServerPendingRequestNotification[] = [];
    client.onRequest((request) => {
      requests.push(request);
      return buildAutomationMcpConsent({ request, serverNames: ["fixture-server"], toolAllowlist: ["lookup"] })
        ?? { action: "cancel", content: null, _meta: null };
    });
    const transport = MockTransport.instances.at(-1)!;
    for (let index = 0; index < itemCount; index += 1) {
      const params: ItemStartedNotification = {
        threadId: "fixture-thread", turnId: "fixture-turn", startedAtMs: 1_700_000_000_000,
        item: {
          type: "mcpToolCall", id: `fixture-call-${index}`, server: "fixture-server", tool: index === 0 ? "lookup" : "write",
          status: "inProgress", arguments: { id: "fixture" }, environmentId: null, appContext: null, mcpAppUi: null,
          pluginId: null, readOnlyHint: null, result: null, error: null, durationMs: null,
        },
      };
      transport.emitInbound({ jsonrpc: "2.0", method: "item/started", params });
    }
    transport.emitInbound({ jsonrpc: "2.0", ...wire });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(requests).toEqual([{ method: wire.method, params: { ...wire.params, requestId: "41" } }]);
    expect(transport.sentMessages.map((message) => JSON.parse(message)).find((message) => message.id === 41))
      .toEqual({ jsonrpc: "2.0", id: 41, result: { action: "cancel", content: null, _meta: null } });
    await client.close();
  });

  it("logs each MCP elicitation request without its parameter values", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => []
    });

    await client.getInitializeResult();
    client.onRequest(() => ({ action: "decline", content: null, _meta: null }));
    codexClientLogInfo.mockClear();

    const transport = MockTransport.instances.at(-1);
    expect(transport).toBeDefined();

    transport!.emitInbound({
      jsonrpc: "2.0",
      id: "cua-1",
      method: "mcpServer/elicitation/request",
      params: {
        threadId: "thread-mcp",
        turnId: "turn-mcp",
        serverName: "cua_repl",
        mode: "form",
        _meta: {
          codex_approval_kind: "mcp_tool_call",
          connector_id: "computer-use",
          connector_name: "Computer Use",
          persist: ["session", "always"],
          tool_params: { app: "com.example.Editor" },
          tool_params_display: [{ name: "app", display_name: "App", value: "Editor" }]
        },
        message: "Allow Computer Use to use \"Editor\"?",
        requestedSchema: { type: "object", properties: {} }
      }
    });
    transport!.emitInbound({
      jsonrpc: "2.0",
      id: "pw-1",
      method: "mcpServer/elicitation/request",
      params: {
        threadId: "thread-mcp",
        turnId: "turn-mcp",
        serverName: "playwright",
        mode: "form",
        _meta: {
          codex_approval_kind: "mcp_tool_call",
          persist: "session",
          riskLevel: "high",
          tool_params: { url: "https://example.test/?token=secret-value" },
          tool_params_display: [{ label: "url", value: "https://example.test/?token=secret-value" }]
        },
        message: "Allow playwright to open https://example.test/?token=secret-value?",
        requestedSchema: { type: "object", properties: {} }
      }
    });

    await new Promise((resolve) => setTimeout(resolve, 0));

    const logged = codexClientLogInfo.mock.calls.filter(
      ([event]) => event === "MCP elicitation request"
    );
    expect(logged).toEqual([
      ["MCP elicitation request", {
        threadId: "thread-mcp",
        turnId: "turn-mcp",
        requestId: "cua-1",
        serverName: "cua_repl",
        mode: "form",
        approvalKind: "mcp_tool_call",
        connectorId: "computer-use",
        connectorName: "Computer Use",
        riskLevel: undefined,
        persist: ["session", "always"],
        paramNames: ["app"],
        metaKeys: [
          "codex_approval_kind",
          "connector_id",
          "connector_name",
          "persist",
          "tool_params",
          "tool_params_display",
        ],
        message: "Allow Computer Use to use \"Editor\"?",
      }],
      ["MCP elicitation request", {
        threadId: "thread-mcp",
        turnId: "turn-mcp",
        requestId: "pw-1",
        serverName: "playwright",
        mode: "form",
        approvalKind: "mcp_tool_call",
        connectorId: undefined,
        connectorName: undefined,
        riskLevel: "high",
        persist: ["session"],
        paramNames: ["url"],
        metaKeys: ["codex_approval_kind", "persist", "riskLevel", "tool_params", "tool_params_display"],
      }],
    ]);
    expect(JSON.stringify(logged)).not.toContain("secret-value");

    await client.close();
  });

  it("preserves URL-mode MCP elicitation requests", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => []
    });

    await client.getInitializeResult();

    const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
    client.onRequest((request) => {
      requests.push(request as { method: string; params: Record<string, unknown> });
      return {
        action: "cancel",
        content: null,
        _meta: null
      };
    });

    const transport = MockTransport.instances.at(-1);
    expect(transport).toBeDefined();

    transport!.emitInbound({
      jsonrpc: "2.0",
      id: "mcp-url-1",
      method: "mcpServer/elicitation/request",
      params: {
        threadId: "thread-mcp",
        turnId: null,
        serverName: "github",
        mode: "url",
        _meta: null,
        message: "Authorize GitHub access in the browser.",
        url: "https://example.test/oauth/start?state=secret-state",
        elicitationId: "elicitation-1"
      }
    });

    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(requests).toEqual([
      {
        method: "mcpServer/elicitation/request",
        params: expect.objectContaining({
          threadId: "thread-mcp",
          turnId: null,
          requestId: "mcp-url-1",
          serverName: "github",
          mode: "url",
          message: "Authorize GitHub access in the browser.",
          url: "https://example.test/oauth/start?state=secret-state",
          elicitationId: "elicitation-1",
          _meta: null
        })
      }
    ]);

    await client.close();
  });

  it("normalizes approval requests from rpc envelope ids and nested thread metadata", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => []
    });

    await client.getInitializeResult();

    const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
    client.onRequest((request) => {
      requests.push(request as { method: string; params: Record<string, unknown> });
      return { decision: "decline" };
    });

    const transport = MockTransport.instances.at(-1);
    expect(transport).toBeDefined();

    transport!.emitInbound({
      jsonrpc: "2.0",
      id: "rpc-approval-1",
      method: "turn/requestApproval",
      params: {
        thread: {
          id: "thread-2"
        },
        turn: {
          id: "turn-7"
        },
        reason: "command requires approval: npm view dive",
        command: "npm view dive"
      }
    });

    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(requests).toEqual([
      {
        method: "turn/requestApproval",
        params: expect.objectContaining({
          threadId: "thread-2",
          turnId: "turn-7",
          requestId: "rpc-approval-1",
          reason: "command requires approval: npm view dive",
          command: "npm view dive"
        })
      }
    ]);

    await client.close();
  });

  it("normalizes legacy exec command approval ids for notification handling", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");

    const client = new CodexAppServerClient({
      command: "codex",
      directoryResolver: async () => []
    });

    await client.getInitializeResult();

    const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
    client.onRequest((request) => {
      requests.push(request as { method: string; params: Record<string, unknown> });
      return { decision: "decline" };
    });

    const transport = MockTransport.instances.at(-1);
    expect(transport).toBeDefined();

    transport!.emitInbound({
      jsonrpc: "2.0",
      id: "rpc-legacy-approval-1",
      method: "execCommandApproval",
      params: {
        conversationId: "thread-legacy-1",
        callId: "call-1",
        approvalId: "approval-legacy-1",
        command: ["date"],
        cwd: "/tmp",
        reason: "requires approval",
        parsedCmd: []
      }
    });

    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(requests).toEqual([
      {
        method: "execCommandApproval",
        params: expect.objectContaining({
          threadId: "thread-legacy-1",
          requestId: "approval-legacy-1",
          approvalId: "approval-legacy-1",
          callId: "call-1",
          command: ["date"],
          cwd: "/tmp",
          reason: "requires approval",
          parsedCmd: []
        })
      }
    ]);

    await client.close();
  });

  it.each(["0.174.0", "0.171.0-pwragent.4"])("isolates the ephemeral Director subscription on %s and reconciles a lost terminal event", async (version) => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    MockTransport.serverVersion = version;
    const client = new CodexAppServerClient({ command: "codex" });
    const threadId = "director-worker";
    const thread = { id: threadId, ephemeral: true, path: null, status: { type: "idle" } };
    MockTransport.threadStartResult = { thread };
    MockTransport.preResponseNotificationsByMethod.set("thread/start", [
      { method: "thread/started", params: { thread } },
      { method: "thread/status/changed", params: { threadId, status: { type: "idle" } } },
    ]);
    MockTransport.readThreadResultByThreadId.set(threadId, { thread });
    MockTransport.preResponseNotificationsByMethod.set("thread/unsubscribe", [
      { method: "thread/closed", params: { threadId } },
    ]);
    const ordinary = vi.fn();
    const ordinaryRequest = vi.fn();
    const notify = vi.fn();
    const request = vi.fn(async () => ({ success: true, contentItems: [] }));
    const idle = vi.fn();
    client.onNotification(ordinary);
    client.onRequest(ordinaryRequest);
    try {
      const worker = await client.startDirectorWorker({ cwd: "/sample/director", approvalPolicy: "on-request" }, { notify, request, idle });
      const transport = MockTransport.instances.at(-1)!;
      const requests = () => transport.sentMessages.map((message) => JSON.parse(message));
      expect(worker.threadId).toBe(threadId);
      expect(client.getSubscribedThreadCount()).toBe(0);
      expect(requests()).toContainEqual(expect.objectContaining({
        method: "thread/start", params: expect.objectContaining({
          ephemeral: true, approvalPolicy: "on-request", config: expect.objectContaining({ thread_unload_delay_secs: 0 }),
        }),
      }));
      await expect(client.readThreadSummary(threadId)).rejects.toThrow("Director voice workers");
      const { liveMessageMetadata } = client as unknown as { liveMessageMetadata: ReadonlyMap<string, unknown> };
      const ordinaryCacheScan = vi.spyOn(liveMessageMetadata, Symbol.iterator);
      transport.emitInbound({ method: "turn/started", params: { threadId, turn: { id: "earlier-turn" } } });
      transport.emitInbound({ method: "turn/completed", params: { threadId, turn: { id: "earlier-turn", status: "completed" } } });
      await vi.waitFor(() => expect(notify).toHaveBeenCalledWith(expect.objectContaining({ method: "turn/completed" })));
      expect(ordinaryCacheScan).not.toHaveBeenCalled();
      ordinaryCacheScan.mockRestore();
      notify.mockClear();
      transport.emitInbound({ method: "turn/started", params: { threadId, turn: { id: "director-turn" } } });
      await vi.waitFor(() => expect(notify).toHaveBeenCalledWith(expect.objectContaining({ method: "turn/started" })));
      transport.emitInbound({ id: "director-tool", method: "item/tool/call", params: {
        threadId, turnId: "director-turn", tool: "example", arguments: {},
      } });
      await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
      expect(ordinaryRequest).not.toHaveBeenCalled();
      expect(ordinary).not.toHaveBeenCalled();
      await worker.stop();
      await worker.retire();
      expect(idle).toHaveBeenCalledOnce();
      expect(requests().filter(({ method }) => method === "thread/unsubscribe")).toHaveLength(1);
      transport.emitInbound({ method: "turn/completed", params: { threadId, turn: { id: "director-turn", status: "completed" } } });
      transport.emitInbound({ method: "warning", params: { threadId: "user-thread", message: "User work" } });
      await vi.waitFor(() => expect(ordinary).toHaveBeenCalledOnce());
      expect(ordinary).toHaveBeenCalledWith(expect.objectContaining({ params: expect.objectContaining({ threadId: "user-thread" }) }));
      expect(notify).not.toHaveBeenCalledWith(expect.objectContaining({ method: "turn/completed" }));
    } finally {
      await client.close();
    }
  });

  it.each([
    ["an older Codex that says nothing", {}, false],
    ["a Codex that still gives it this machine", { environments: [{ environmentId: "local" }] }, false],
    ["a Codex that confirms it", { environments: [] }, true],
  ])("starts a tools-only Director worker only when it has no machine: %s", async (_name, reported, starts) => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({ command: "codex" });
    const threadId = "phone-worker";
    const thread = { id: threadId, ephemeral: true, path: null, status: { type: "idle" }, ...reported };
    MockTransport.threadStartResult = { thread };
    MockTransport.readThreadResultByThreadId.set(threadId, { thread });
    MockTransport.preResponseNotificationsByMethod.set("thread/unsubscribe", [{ method: "thread/closed", params: { threadId } }]);
    try {
      const worker = client.startDirectorWorker({ cwd: "/sample/director", toolsOnly: true }, { notify: vi.fn(), request: vi.fn(), idle: vi.fn() });
      if (starts) await (await worker).speak("Approved.");
      else await expect(worker).rejects.toThrow("Update Codex");
      const requests = MockTransport.instances.at(-1)!.sentMessages.map((message) => JSON.parse(message));
      const start = requests.find(({ method }) => method === "thread/start").params;
      expect(start).toMatchObject({ environments: [], ephemeral: true, config: { web_search: "disabled", features: { apps: false, image_generation: false } } });
      expect(start).not.toHaveProperty("toolsOnly");
      expect(requests.filter(({ method }) => method === "thread/unsubscribe")).toHaveLength(starts ? 0 : 1);
      expect(requests.filter(({ method }) => method === "thread/realtime/appendSpeech").map(({ params }) => params)).toEqual(starts ? [{ threadId, text: "Approved." }] : []);
    } finally {
      await client.close();
    }
  });

  it("keeps realtime traffic isolated, uses protocol fields, and disconnects voice on close", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient();
    const ordinary = vi.fn();
    const realtime = vi.fn();
    const disconnected = vi.fn();
    const off = client.onRealtimeEvent(realtime);
    client.onRealtimeDisconnect(disconnected);
    client.onNotification(ordinary);
    await client.startRealtime({ threadId: "voice-fixture", version: "v3", outputModality: "audio", transport: { type: "webrtc", sdp: "v=0\r\nfixture" } });
    const transport = MockTransport.instances.at(-1)!;
    codexClientLogWarn.mockClear();
    codexClientLogDebug.mockClear();
    transport.emitInbound({ method: "thread/realtime/transcript/delta", params: { threadId: "voice-fixture", role: "user", delta: "Hello" } });
    await vi.waitFor(() => expect(realtime).toHaveBeenCalledOnce());
    expect(ordinary).not.toHaveBeenCalled();
    // Spoken words stay memory-only: realtime payloads never reach the log,
    // not even the one-time shape record an unmodeled method gets.
    for (const log of [codexClientLogWarn, codexClientLogDebug]) {
      expect(JSON.stringify(log.mock.calls)).not.toContain("Hello");
    }
    await client.appendRealtimeText("voice-fixture", "Check progress.");
    await client.appendRealtimeText("voice-fixture", "[Camera observation] Neutral visible cue.", "developer");
    await client.stopRealtime("voice-fixture");
    const requests = transport.sentMessages.map((message) => JSON.parse(message));
    expect(requests).toContainEqual(expect.objectContaining({ method: "thread/realtime/appendText", params: { threadId: "voice-fixture", text: "Check progress.", role: "user" } }));
    expect(requests).toContainEqual(expect.objectContaining({ method: "thread/realtime/appendText", params: { threadId: "voice-fixture", text: "[Camera observation] Neutral visible cue.", role: "developer" } }));
    expect(requests.some((request) => request.method === "turn/interrupt")).toBe(false);
    off();
    transport.emitInbound({ method: "thread/realtime/sdp", params: { threadId: "voice-fixture", sdp: "ignored" } });
    await client.close();
    expect(realtime).toHaveBeenCalledOnce();
    expect(disconnected).toHaveBeenCalled();
    const connects = transport.connectCount;
    await client.stopRealtime("voice-fixture");
    expect(transport.connectCount).toBe(connects);
  });


  describe("replaced app server generation", () => {
    async function generationFixture() {
      const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
      const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
      await client.getInitializeResult();
      const transport = MockTransport.instances.at(-1)!;
      const sent = () => transport.sentMessages.map((message) => JSON.parse(message) as { method?: string; params?: { threadId?: string } });
      return { client, transport, sent };
    }

    it("reports the file it was launched from with the version the server reported", async () => {
      const { client, transport } = await generationFixture();
      transport.processInfo = {
        pid: 4242,
        startedAt: 0,
        executable: { command: "/opt/homebrew/bin/codex", realPath: "/opt/homebrew/Caskroom/codex/0.160.0/codex", ino: 7, version: "0.160.0" },
      } as typeof transport.processInfo;
      expect(client.readAppServerExecutable()).toEqual(expect.objectContaining({
        command: "/opt/homebrew/bin/codex",
        realPath: "/opt/homebrew/Caskroom/codex/0.160.0/codex",
        version: MockTransport.serverVersion,
      }));
      await client.close();
      expect(client.readAppServerExecutable()).toBeUndefined();
    });

    it("reports whether a Codex process is running or starting, without starting one", async () => {
      const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
      const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
      expect(client.hasAppServerProcess()).toBe(false);
      const starting = client.getInitializeResult();
      expect(client.hasAppServerProcess()).toBe(true);
      await starting;
      expect(client.hasAppServerProcess()).toBe(true);
      await client.close();
      expect(client.hasAppServerProcess()).toBe(false);
      await client.getInitializeResult();
      expect(await client.retireAppServerWhenIdle({ isThreadBusy: () => false })).toEqual({ kind: "retired" });
      expect(client.hasAppServerProcess()).toBe(false);
    });

    it("retires only once nothing depends on the process, and never starts Codex again", async () => {
      const { client, transport } = await generationFixture();
      const idle = { isThreadBusy: () => false };
      transport.emitInbound({ method: "turn/started", params: {
        threadId: "thread-busy", turn: { id: "turn-busy", status: "inProgress" },
      } });
      await vi.waitFor(async () => expect(await client.retireAppServerWhenIdle(idle))
        .toEqual({ kind: "busy", blocker: "running-turn" }));
      expect(client.threadDependsOnAppServer("thread-busy")).toBe(true);
      transport.emitInbound({ method: "turn/completed", params: {
        threadId: "thread-busy", turn: { id: "turn-busy", status: "completed" },
      } });
      await vi.waitFor(() => expect(client.threadDependsOnAppServer("thread-busy")).toBe(false));

      expect(await client.retireAppServerWhenIdle({ ...idle, blocker: () => "pool-request" }))
        .toEqual({ kind: "busy", blocker: "pool-request" });
      transport.loadedThreads.add("thread-codex-active");
      MockTransport.threadStatusByThreadId.set("thread-codex-active", { type: "active" });
      try {
        expect(await client.retireAppServerWhenIdle(idle))
          .toEqual({ kind: "busy", blocker: "codex-active-thread" });
      } finally {
        MockTransport.threadStatusByThreadId.delete("thread-codex-active");
        transport.loadedThreads.delete("thread-codex-active");
      }
      expect(transport.closeCount).toBe(0);

      expect(await client.retireAppServerWhenIdle(idle)).toEqual({ kind: "retired" });
      expect(transport.closeCount).toBe(1);
      const connects = transport.connectCount;
      await expect(client.getInitializeResult()).rejects.toThrow(/retired/);
      await expect(client.listThreads()).rejects.toThrow(/retired/);
      expect(transport.connectCount).toBe(connects);
      expect(await client.retireAppServerWhenIdle(idle)).toEqual({ kind: "retired" });
    });

    it("waits for owner work on a thread this process has loaded", async () => {
      const { client, transport } = await generationFixture();
      await client.startTurn({ threadId: "thread-queued", input: [] });
      transport.emitInbound({ method: "turn/completed", params: {
        threadId: "thread-queued", turn: { id: "turn-1", status: "completed" },
      } });
      await vi.waitFor(() => expect(client.threadDependsOnAppServer("thread-queued")).toBe(false));
      let busy = true;
      expect(await client.retireAppServerWhenIdle({ isThreadBusy: (threadId) => busy && threadId === "thread-queued" }))
        .toEqual({ kind: "busy", blocker: "registry-work" });
      busy = false;
      expect(await client.retireAppServerWhenIdle({ isThreadBusy: () => busy }))
        .toEqual({ kind: "retired" });
      await client.close();
    });

    it("releases a thread to another generation only when no work holds it here", async () => {
      const { client, transport, sent } = await generationFixture();
      await client.startTurn({ threadId: "thread-moving", input: [] });
      transport.emitInbound({ method: "turn/started", params: {
        threadId: "thread-moving", turn: { id: "turn-moving", status: "inProgress" },
      } });
      await vi.waitFor(() => expect(client.threadDependsOnAppServer("thread-moving")).toBe(true));
      expect(await client.releaseThread("thread-moving")).toBe(false);
      expect(sent().some((message) => message.method === "thread/unsubscribe")).toBe(false);

      transport.emitInbound({ method: "turn/completed", params: {
        threadId: "thread-moving", turn: { id: "turn-moving", status: "completed" },
      } });
      await vi.waitFor(() => expect(client.threadDependsOnAppServer("thread-moving")).toBe(false));
      const subscribed = client.getSubscribedThreadCount();
      expect(await client.releaseThread("thread-moving")).toBe(true);
      expect(sent()).toContainEqual(expect.objectContaining({
        method: "thread/unsubscribe",
        params: { threadId: "thread-moving" },
      }));
      expect(client.getSubscribedThreadCount()).toBe(subscribed - 1);
      // Nothing subscribed, nothing to release.
      expect(await client.releaseThread("thread-moving")).toBe(false);
      await client.close();
    });
  });

  describe("idle app server recycle", () => {
    const MINUTE = 60_000;
    const settings = {
      enabled: true,
      idleMs: 20 * MINUTE,
      maxUptimeMs: 8 * 60 * MINUTE,
      maxChildProcesses: 64,
      maxOpenFds: 1_024,
      maxOwnRssBytes: Math.round(1.5 * 1024 * 1024 * 1024),
      turnSilentWatchdogMs: 120_000,
      minUptimeMs: 30 * MINUTE,
    };
    const quiescent = () => true;

    async function recycleFixture(children = 557, options: Partial<ConstructorParameters<
      typeof import("../codex-app-server/desktop-client").CodexAppServerClient
    >[0]> = {}) {
      let now = 0;
      const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
      const { withCodexRequestActivity } = await import("../codex-app-server/request-activity");
      const client = new CodexAppServerClient({
        command: "codex",
        directoryResolver: async () => [],
        now: () => now,
        sampleAppServerProcessTree: async () => ({ childProcessCount: children }),
        ...options,
      });
      await client.getInitializeResult();
      const transport = MockTransport.instances.at(-1)!;
      const initializeCount = () => transport.sentMessages
        .filter((message) => JSON.parse(message).method === "initialize").length;
      return {
        client,
        transport,
        initializeCount,
        withCodexRequestActivity,
        advance: (ms: number) => { now += ms; },
      };
    }

    it("replaces an idle server that leaked child processes; the next request starts a fresh one", async () => {
      const { client, transport, initializeCount, advance } = await recycleFixture(557);
      transport.stopReport = { descendants: 557, orphansReaped: 3 };
      advance(45 * MINUTE);

      const outcome = await client.maybeRecycleIdleAppServer({ settings, isQuiescent: quiescent });

      expect(outcome).toEqual({
        kind: "recycled",
        record: expect.objectContaining({
          reasons: ["child-processes"],
          pid: 4242,
          uptimeMs: 45 * MINUTE,
          idleMs: 45 * MINUTE,
          childProcessCount: 557,
          orphansReaped: 3,
        }),
      });
      expect(transport.closeCount).toBe(1);
      expect(codexClientLogInfo).toHaveBeenCalledWith(
        "Codex app server recycled while idle",
        expect.objectContaining({ reasons: ["child-processes"], childProcessCount: 557 }),
      );
      expect(client.getAppServerRecycleStatus()).toEqual(expect.objectContaining({
        recycleCount: 1,
        lastCheck: expect.objectContaining({ outcome: "recycled" }),
      }));
      // Lazy restart: nothing starts until something needs Codex.
      expect(initializeCount()).toBe(1);
      await client.getInitializeResult();
      expect(initializeCount()).toBe(2);
      await client.close();
    });

    it("replaces an idle server past its uptime limit even with few children", async () => {
      const { client, transport, advance } = await recycleFixture(3);
      advance(8 * 60 * MINUTE);
      const outcome = await client.maybeRecycleIdleAppServer({ settings, isQuiescent: quiescent });
      expect(outcome).toEqual({
        kind: "recycled",
        record: expect.objectContaining({ reasons: ["uptime"], childProcessCount: 3 }),
      });
      expect(transport.closeCount).toBe(1);
      await client.close();
    });

    it("postpones recycling when the operator reads an old thread", async () => {
      const { client, transport, advance } = await recycleFixture(3);
      advance(8 * 60 * MINUTE);
      await client.readThread({ threadId: "thread-2", includeTurns: false });
      advance(5 * MINUTE);

      expect(await client.maybeRecycleIdleAppServer({ settings, isQuiescent: quiescent }))
        .toEqual({ kind: "not-idle", idleMs: 5 * MINUTE });
      expect(transport.closeCount).toBe(0);
      advance(15 * MINUTE);
      expect(await client.maybeRecycleIdleAppServer({ settings, isQuiescent: quiescent }))
        .toEqual(expect.objectContaining({ kind: "recycled" }));
      await client.close();
    });

    it("does not postpone recycling for a background thread read or account poll", async () => {
      const { client, transport, advance, withCodexRequestActivity } = await recycleFixture(3);
      advance(8 * 60 * MINUTE);
      await withCodexRequestActivity({ countsAsActivity: false }, async () => {
        await client.readThread({ threadId: "thread-2", includeTurns: false });
        await client.readAccount();
        await client.readRateLimits();
      });

      expect(await client.maybeRecycleIdleAppServer({ settings, isQuiescent: quiescent }))
        .toEqual(expect.objectContaining({
          kind: "recycled",
          record: expect.objectContaining({ idleMs: 8 * 60 * MINUTE }),
        }));
      expect(transport.closeCount).toBe(1);
      await client.close();
    });

    it("does not postpone recycling for idle-thread unsubscribe probes", async () => {
      const { client, transport, advance } = await recycleFixture(3);
      MockTransport.threadStatusByThreadId.set("thread-2", { type: "idle" });
      await client.startTurn({ threadId: "thread-2", input: [] });
      advance(8 * 60 * MINUTE);
      expect(await client.unsubscribeIdleThreads({ idleMs: 10 * MINUTE, isThreadBusy: () => false }))
        .toEqual(["thread-2"]);

      expect(await client.maybeRecycleIdleAppServer({ settings, isQuiescent: quiescent }))
        .toEqual(expect.objectContaining({ kind: "recycled" }));
      expect(transport.closeCount).toBe(1);
      await client.close();
    });

    it("keeps a concurrent operator read active while a background poll awaits its response", async () => {
      let started!: () => void;
      let finish!: () => void;
      const polling = new Promise<void>((resolve) => { started = resolve; });
      const response = new Promise<void>((resolve) => { finish = resolve; });
      const { client, transport, advance, withCodexRequestActivity } = await recycleFixture(3, {
        connectionObserver: {
          onMessage: async (event) => {
            if (event.direction === "outbound" && event.envelope.method === "account/read") {
              started();
              await response;
            }
          },
        },
      });
      advance(8 * 60 * MINUTE);
      const poll = withCodexRequestActivity({ countsAsActivity: false }, () => client.readAccount());
      await polling;
      advance(MINUTE);
      await client.readThread({ threadId: "thread-2", includeTurns: false });
      advance(10 * MINUTE);
      finish();
      await poll;
      advance(9 * MINUTE);
      expect(await client.maybeRecycleIdleAppServer({ settings, isQuiescent: quiescent }))
        .toEqual({ kind: "not-idle", idleMs: 19 * MINUTE });
      expect(transport.closeCount).toBe(0);
      advance(MINUTE);
      expect(await client.maybeRecycleIdleAppServer({ settings, isQuiescent: quiescent }))
        .toEqual(expect.objectContaining({ kind: "recycled" }));
      await client.close();
    });

    it("starts the idle window when a slow operator read settles", async () => {
      let started!: () => void;
      let finish!: () => void;
      const reading = new Promise<void>((resolve) => { started = resolve; });
      const response = new Promise<void>((resolve) => { finish = resolve; });
      const { client, transport, advance } = await recycleFixture(3, {
        connectionObserver: {
          onMessage: async (event) => {
            if (event.direction === "outbound" && event.envelope.method === "thread/read") {
              started();
              await response;
            }
          },
        },
      });
      advance(8 * 60 * MINUTE);
      const read = client.readThread({ threadId: "thread-2", includeTurns: false });
      await reading;
      advance(25 * MINUTE);
      expect(await client.maybeRecycleIdleAppServer({ settings, isQuiescent: quiescent }))
        .toEqual({ kind: "busy", blocker: "in-flight-request" });
      finish();
      await read;
      advance(5 * MINUTE);
      expect(await client.maybeRecycleIdleAppServer({ settings, isQuiescent: quiescent }))
        .toEqual({ kind: "not-idle", idleMs: 5 * MINUTE });
      expect(transport.closeCount).toBe(0);
      await client.close();
    });

    it("cancels a recycle if an operator read arrives during process sampling", async () => {
      const { client, transport, advance } = await recycleFixture(3);
      advance(8 * 60 * MINUTE);
      const sample = await client.readAppServerProcessSample();
      let sampled!: () => void;
      let finish!: () => void;
      const sampling = new Promise<void>((resolve) => { sampled = resolve; });
      const response = new Promise<void>((resolve) => { finish = resolve; });
      vi.spyOn(client, "readAppServerProcessSample").mockImplementationOnce(async () => {
        sampled();
        await response;
        return sample;
      });
      const recycle = client.maybeRecycleIdleAppServer({ settings, isQuiescent: quiescent });
      await sampling;
      advance(MINUTE);
      await client.readThread({ threadId: "thread-2", includeTurns: false });
      finish();

      expect(await recycle).toEqual({ kind: "busy", blocker: "app-server-activity" });
      expect(transport.closeCount).toBe(0);
      await client.close();
    });

    it("leaves a young or healthy server running", async () => {
      const { client, transport, advance } = await recycleFixture(3);
      advance(45 * MINUTE);
      expect(await client.maybeRecycleIdleAppServer({ settings, isQuiescent: quiescent }))
        .toEqual(expect.objectContaining({ kind: "healthy" }));
      const young = await recycleFixture(557);
      young.advance(25 * MINUTE);
      expect(await young.client.maybeRecycleIdleAppServer({ settings, isQuiescent: quiescent }))
        .toEqual(expect.objectContaining({ kind: "healthy" }));
      expect(transport.closeCount).toBe(0);
      expect(young.transport.closeCount).toBe(0);
      await client.close();
      await young.client.close();
    });

    it("measures the idle window from the last message Codex sent", async () => {
      const { client, transport, advance } = await recycleFixture();
      advance(40 * MINUTE);
      transport.emitInbound({ method: "thread/status/changed", params: {
        threadId: "thread-2", status: { type: "idle" },
      } });
      await new Promise<void>((resolve) => setImmediate(resolve));
      advance(5 * MINUTE);
      expect(await client.maybeRecycleIdleAppServer({ settings, isQuiescent: quiescent }))
        .toEqual({ kind: "not-idle", idleMs: 5 * MINUTE });
      advance(15 * MINUTE);
      expect(await client.maybeRecycleIdleAppServer({ settings, isQuiescent: quiescent }))
        .toEqual(expect.objectContaining({ kind: "recycled" }));
      await client.close();
    });

    it("never restarts while a turn runs", async () => {
      const { client, transport, advance } = await recycleFixture();
      transport.emitInbound({ method: "turn/started", params: {
        threadId: "thread-busy", turn: { id: "turn-busy", status: "inProgress" },
      } });
      advance(10 * 60 * MINUTE);
      await vi.waitFor(async () => expect(
        await client.maybeRecycleIdleAppServer({ settings, isQuiescent: quiescent }),
      ).toEqual({ kind: "busy", blocker: "running-turn" }));
      expect(transport.closeCount).toBe(0);

      transport.emitInbound({ method: "turn/completed", params: {
        threadId: "thread-busy", turn: { id: "turn-busy", status: "completed" },
      } });
      await vi.waitFor(async () => expect(
        await client.maybeRecycleIdleAppServer({ settings, isQuiescent: quiescent }),
      ).toEqual(expect.objectContaining({ kind: "not-idle" })));
      advance(21 * MINUTE);
      expect(await client.maybeRecycleIdleAppServer({ settings, isQuiescent: quiescent }))
        .toEqual(expect.objectContaining({ kind: "recycled" }));
      await client.close();
    });

    it("never restarts while an approval waits for the operator", async () => {
      const { client, transport, advance } = await recycleFixture();
      let answer!: (value: unknown) => void;
      const requests: unknown[] = [];
      client.onRequest((request) => {
        requests.push(request);
        return new Promise((resolve) => { answer = resolve; });
      });
      transport.emitInbound({
        jsonrpc: "2.0",
        id: "approval-1",
        method: "item/commandExecution/requestApproval",
        params: { threadId: "thread-2", turnId: "turn-7", itemId: "call-1", command: "ls" },
      });
      await vi.waitFor(() => expect(requests).toHaveLength(1));
      advance(10 * 60 * MINUTE);
      expect(await client.maybeRecycleIdleAppServer({ settings, isQuiescent: quiescent }))
        .toEqual({ kind: "busy", blocker: "pending-server-request" });
      expect(transport.closeCount).toBe(0);

      answer({ decision: "accept" });
      await vi.waitFor(async () => expect(
        await client.maybeRecycleIdleAppServer({ settings, isQuiescent: quiescent }),
      ).toEqual(expect.objectContaining({ kind: "not-idle" })));
      advance(21 * MINUTE);
      expect(await client.maybeRecycleIdleAppServer({ settings, isQuiescent: quiescent }))
        .toEqual(expect.objectContaining({ kind: "recycled" }));
      await client.close();
    });

    it("asks Codex before stopping and keeps a server with an active thread", async () => {
      const { client, transport, advance } = await recycleFixture();
      transport.loadedThreads.add("thread-quiet");
      MockTransport.threadStatusByThreadId.set("thread-quiet", {
        type: "active", activeFlags: ["waitingOnUserInput"],
      } as { type: string });
      advance(45 * MINUTE);
      expect(await client.maybeRecycleIdleAppServer({ settings, isQuiescent: quiescent }))
        .toEqual({ kind: "busy", blocker: "codex-active-thread" });
      expect(transport.closeCount).toBe(0);

      MockTransport.threadStatusByThreadId.set("thread-quiet", { type: "idle" });
      expect(await client.maybeRecycleIdleAppServer({ settings, isQuiescent: quiescent }))
        .toEqual(expect.objectContaining({ kind: "recycled" }));
      await client.close();
    });

    it("re-checks the owner's quiescence at the barrier, right before stopping", async () => {
      const { client, transport, advance } = await recycleFixture();
      advance(45 * MINUTE);
      let checks = 0;
      // Idle when the check starts; a turn is reserved before the barrier.
      const outcome = await client.maybeRecycleIdleAppServer({
        settings,
        isQuiescent: () => ++checks === 1,
      });
      expect(outcome).toEqual({ kind: "busy", blocker: "registry-work" });
      expect(checks).toBe(2);
      expect(transport.closeCount).toBe(0);
      expect(client.getAppServerRecycleStatus()).toEqual({
        recycleCount: 0,
        lastCheck: expect.objectContaining({ outcome: "busy", blocker: "registry-work" }),
      });
      await client.close();
    });

    it("does nothing when no server is running", async () => {
      const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
      const client = new CodexAppServerClient({ command: "codex", directoryResolver: async () => [] });
      expect(await client.maybeRecycleIdleAppServer({ settings, isQuiescent: quiescent }))
        .toEqual({ kind: "not-running" });
      expect(await client.readAppServerProcessSample()).toBeUndefined();
      expect(MockTransport.instances.at(-1)!.connectCount).toBe(0);
      await client.close();
    });

    it("recycles an idle server that exceeded its own-RSS ceiling and records ownRssBytes", async () => {
      const ownRssBytes = settings.maxOwnRssBytes + 4096;
      const { client, transport, advance } = await recycleFixture(2, {
        sampleAppServerProcessTree: async () => ({ childProcessCount: 2, ownRssBytes }),
      });
      advance(45 * MINUTE);

      const outcome = await client.maybeRecycleIdleAppServer({ settings, isQuiescent: quiescent });
      expect(outcome).toEqual({
        kind: "recycled",
        record: expect.objectContaining({ reasons: ["own-rss"], ownRssBytes }),
      });
      expect(transport.closeCount).toBe(1);
      await client.close();
    });

    it("detects a 120s silent hang after turn/start acceptance and retires cleanly without hurting progressing turns", async () => {
      const { client, transport, advance } = await recycleFixture(2);
      const failed: Array<{ threadId?: string; turnId?: string }> = [];
      client.onNotification((event) => {
        if (event.method === "turn/failed") {
          const params = event.params as { threadId?: string; turnId?: string };
          failed.push({ threadId: params.threadId, turnId: params.turnId });
        }
      });

      const started = await client.startTurn({ threadId: "thread-2", input: [] });
      advance(119_999);
      expect(client.inspectAppServerSilentWatchdog({ timeoutMs: 120_000 })).toEqual({
        kind: "blocked",
        reason: "process-active",
      });

      advance(1);
      expect(client.inspectAppServerSilentWatchdog({ timeoutMs: 120_000 })).toEqual({
        kind: "silent-hang",
        silentMs: 120_000,
        hungTurns: [{ threadId: started.threadId, turnId: started.turnId, silentMs: 120_000 }],
      });

      const retired = await client.retireHungAppServer({ timeoutMs: 120_000 });
      expect(retired).toEqual({ kind: "retired", hungTurns: 1 });
      expect(transport.closeCount).toBe(1);
      expect(failed).toEqual([{ threadId: started.threadId, turnId: started.turnId }]);
      await client.close();
    });

    it("never marks an accepted turn silently hung once post-acceptance progress arrives", async () => {
      const { client, transport, advance } = await recycleFixture(2);
      const started = await client.startTurn({ threadId: "thread-2", input: [] });
      transport.emitInbound({
        method: "item/started",
        params: {
          threadId: started.threadId,
          turnId: started.turnId,
          item: { id: "cmd-1", type: "commandExecution" },
        },
      });
      await vi.waitFor(() => expect(
        client.inspectAppServerSilentWatchdog({ timeoutMs: 120_000 }),
      ).toEqual({ kind: "blocked", reason: "active-progress" }));
      advance(10 * MINUTE);
      expect(await client.retireHungAppServer({ timeoutMs: 120_000 })).toEqual({ kind: "healthy" });
      expect(transport.closeCount).toBe(0);
      await client.close();
    });

    // Scaling bound F8: skips process-tree sampling before minUptimeMs and passes includeDescendants: false for own-RSS checks.
    it("skips sampleAppServerProcessTree before minUptimeMs and forwards includeDescendants: false", async () => {
      const sampler = vi.fn(async (_process, options?: { includeDescendants?: boolean }) => ({
        ...(options?.includeDescendants !== false ? { childProcessCount: 4 } : {}),
        ownRssBytes: 256 * 1024 * 1024,
      }));
      const { client, advance } = await recycleFixture(4, { sampleAppServerProcessTree: sampler });
      advance(10 * MINUTE);
      const young = await client.readAppServerProcessSample({
        includeDescendants: false,
        minUptimeMs: 30 * MINUTE,
      });
      expect(young).toMatchObject({ uptimeMs: 10 * MINUTE });
      expect(young?.ownRssBytes).toBeUndefined();
      expect(sampler).not.toHaveBeenCalled();

      advance(25 * MINUTE);
      const mature = await client.readAppServerProcessSample({
        includeDescendants: false,
        minUptimeMs: 30 * MINUTE,
      });
      expect(mature).toMatchObject({ uptimeMs: 35 * MINUTE, ownRssBytes: 256 * 1024 * 1024 });
      expect(mature?.childProcessCount).toBeUndefined();
      expect(sampler).toHaveBeenCalledTimes(1);
      expect(sampler).toHaveBeenCalledWith(expect.any(Object), { includeDescendants: false });
      await client.close();
    });

    // Counterexample (review P2): thread/closed clears orphaned watchdog entries so they neither
    // trigger a false silent-hang retirement nor permanently mask hangs on another thread.
    it("clears silent-watchdog turn entries on thread/closed for both silent and progressing turns", async () => {
      const { client, transport, advance } = await recycleFixture(2);

      // 1. Silent turn whose thread closes must NOT trigger a false 120s silent-hang retirement.
      const silentTurn = await client.startTurn({ threadId: "thread-2", input: [] });
      transport.emitInbound({ method: "thread/closed", params: { threadId: silentTurn.threadId } });
      await vi.waitFor(() => expect(
        client.inspectAppServerSilentWatchdog({ timeoutMs: 120_000 }),
      ).toEqual({ kind: "healthy" }));
      advance(5 * MINUTE);
      expect(client.inspectAppServerSilentWatchdog({ timeoutMs: 120_000 })).toEqual({ kind: "healthy" });

      // 2. Progressing turn whose thread closes must NOT stay in turns and mask a later hung thread.
      const progressingTurn = await client.startTurn({ threadId: "thread-2", input: [] });
      transport.emitInbound({
        method: "item/started",
        params: {
          threadId: progressingTurn.threadId,
          turnId: progressingTurn.turnId,
          item: { id: "cmd-1", type: "commandExecution" },
        },
      });
      await vi.waitFor(() => expect(
        client.inspectAppServerSilentWatchdog({ timeoutMs: 120_000 }),
      ).toEqual({ kind: "blocked", reason: "active-progress" }));
      transport.emitInbound({ method: "thread/closed", params: { threadId: progressingTurn.threadId } });
      await vi.waitFor(() => expect(
        client.inspectAppServerSilentWatchdog({ timeoutMs: 120_000 }),
      ).toEqual({ kind: "healthy" }));

      const hungTurn = await client.startTurn({ threadId: "thread-3", input: [] });
      advance(120_000);
      expect(client.inspectAppServerSilentWatchdog({ timeoutMs: 120_000 })).toEqual({
        kind: "silent-hang",
        silentMs: 120_000,
        hungTurns: [{ threadId: hungTurn.threadId, turnId: hungTurn.turnId, silentMs: 120_000 }],
      });
      await client.close();
    });

    // Counterexample (review P2): startFactoryBuilderTurn returning an immediate terminal status
    // must not record an orphaned watchdog entry.
    it("does not record a silent-watchdog entry when startFactoryBuilderTurn returns an immediate terminal turn", async () => {
      const { client, transport, advance } = await recycleFixture(2);
      const threadId = "factory-worker-1";
      const cwd = "/repo/factory";
      const permissionProfile = "pwragent-factory-builder";
      let session: Record<string, unknown> = { permissions: permissionProfile, cwd, modelProvider: "openai", approvalPolicy: "never" };
      const metadata = { id: threadId, status: { type: "idle" }, historyMode: "paginated", ephemeral: false };
      transport.respond = (method, params) => {
        if (method === "server/capabilities/read") return { result: { codeModeOutputReducer: { protocolVersion: 1, dynamicToolsResumeField: "dynamicTools" } } };
        if (method === "config/read") return { result: { config: { mcp_servers: {} } } };
        if (method === "thread/read") return { result: { thread: { ...metadata, turns: [] } } };
        if (method === "thread/unsubscribe") return { result: { status: "notSubscribed" } };
        if (method === "thread/resume") {
          if (params.permissions) {
            transport.notify("thread/status/changed", { threadId, status: { type: "notLoaded" } });
            session = params;
          }
          return {
            result: {
              ...session,
              cwd,
              runtimeWorkspaceRoots: [cwd],
              modelProvider: "openai",
              approvalPolicy: "never",
              thread: { ...metadata, environments: [] },
              activePermissionProfile: { id: permissionProfile },
            },
          };
        }
        if (method === "mcpServerStatus/list") return { result: { data: [], nextCursor: null } };
        if (method === "turn/start") {
          return { result: { threadId, turn: { id: "factory-turn-1", status: "completed" } } };
        }
      };

      const started = await client.startFactoryBuilderTurn({
        threadId,
        cwd,
        input: [{ type: "text", text: "build" }],
        permissionProfile,
        onBeforeStart: async () => true,
      });
      expect(started).toEqual({ threadId, turnId: "factory-turn-1" });
      advance(5 * MINUTE);
      expect(client.inspectAppServerSilentWatchdog({ timeoutMs: 120_000 })).toEqual({ kind: "healthy" });
      await client.close();
    });
  });

  describe("idle thread unsubscribe", () => {
    const MINUTE = 60_000;
    const idleMs = 10 * MINUTE;

    function deferred() {
      let resolve!: () => void;
      const promise = new Promise<void>((done) => { resolve = done; });
      return { promise, resolve };
    }

    async function idleFixture(
      options: Partial<ConstructorParameters<
        typeof import("../codex-app-server/desktop-client").CodexAppServerClient
      >[0]> = {},
    ) {
      let now = 0;
      const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
      const client = new CodexAppServerClient({
        command: "codex",
        directoryResolver: async () => [],
        now: () => now,
        ...options,
      });
      await client.getInitializeResult();
      const transport = MockTransport.instances.at(-1)!;
      const sent = () => transport.sentMessages.map((message) => JSON.parse(message) as {
        method?: string;
        params?: { threadId?: string };
      });
      const open = async (threadId: string) => {
        MockTransport.threadStatusByThreadId.set(threadId, { type: "idle" });
        await client.startTurn({ threadId, input: [] });
      };
      return {
        client,
        transport,
        sent,
        open,
        advance: (ms: number) => { now += ms; },
      };
    }

    it("releases idle threads so Codex can unload them, and the loaded count stops growing", async () => {
      const { client, transport, sent, open, advance } = await idleFixture();
      for (let round = 0; round < 3; round += 1) {
        for (let index = 0; index < 5; index += 1) await open(`thread-${round}-${index}`);
        expect(transport.loadedThreads.size).toBe(5);
        advance(idleMs - 1);
        expect(await client.unsubscribeIdleThreads({ idleMs, isThreadBusy: () => false })).toEqual([]);
        advance(1);
        const released = await client.unsubscribeIdleThreads({ idleMs, isThreadBusy: () => false });
        expect(released).toHaveLength(5);
        // Before this change every thread stayed loaded: 15 after three rounds.
        expect(transport.loadedThreads.size).toBe(0);
        expect(client.getSubscribedThreadCount()).toBe(0);
      }
      expect(sent().filter((request) => request.method === "thread/unsubscribe")).toHaveLength(15);
      expect(codexClientLogInfo).toHaveBeenCalledWith(
        "unsubscribed idle Codex threads",
        { count: 5, stillSubscribed: 0 },
      );

      // Next use resumes the thread, which reloads it.
      await open("thread-0-0");
      expect(transport.loadedThreads).toEqual(new Set(["thread-0-0"]));
      const resumes = sent().filter((request) =>
        request.method === "thread/resume" && request.params?.threadId === "thread-0-0");
      expect(resumes).toHaveLength(2);
      await client.close();
    });

    it("releases a thread stopped by a system error, which runs nothing", async () => {
      const { client, transport, open, advance } = await idleFixture();
      await open("thread-error");
      MockTransport.threadStatusByThreadId.set("thread-error", { type: "systemError" });
      advance(idleMs);

      expect(await client.unsubscribeIdleThreads({ idleMs, isThreadBusy: () => false }))
        .toEqual(["thread-error"]);
      expect(transport.loadedThreads.size).toBe(0);
      await client.close();
    });

    it.each([
      { parentThreadId: "thread-parent" },
      { source: { subAgent: { thread_spawn: { parent_thread_id: "thread-parent" } } } },
    ])("keeps sub-agents without re-reading them on later sweeps: %j", async (metadata) => {
      const { client, transport, sent, open, advance } = await idleFixture();
      await open("thread-child");
      MockTransport.threadStatusByThreadId.delete("thread-child");
      MockTransport.readThreadResultByThreadId.set("thread-child", {
        thread: { id: "thread-child", status: { type: "idle" }, ...metadata },
      });
      await open("thread-idle");
      advance(idleMs);
      const sweep = () => client.unsubscribeIdleThreads({
        idleMs, isThreadBusy: () => false, limit: 1,
      });
      const childReads = () => sent().filter((request) =>
        request.method === "thread/read" && request.params?.threadId === "thread-child");
      const readsBefore = childReads().length;

      expect(await sweep()).toEqual([]);
      expect(childReads()).toHaveLength(readsBefore + 1);
      // A cached child does not consume the pass's candidate limit either.
      expect(await sweep()).toEqual(["thread-idle"]);
      for (let pass = 0; pass < 3; pass += 1) {
        advance(idleMs);
        expect(await sweep()).toEqual([]);
      }
      // Viewing the child again preserves its known parent relationship.
      await open("thread-child");
      advance(idleMs);
      expect(await sweep()).toEqual([]);
      expect(childReads()).toHaveLength(readsBefore + 1);
      expect(transport.loadedThreads).toEqual(new Set(["thread-child"]));
      expect(client.getSubscribedThreadCount()).toBe(1);
      expect(sent().filter((request) =>
        request.method === "thread/unsubscribe" && request.params?.threadId === "thread-child"))
        .toEqual([]);
      await client.close();
    });

    it("forgets a kept sub-agent when Codex closes it", async () => {
      const { client, transport, sent, open, advance } = await idleFixture();
      await open("thread-child");
      MockTransport.threadStatusByThreadId.delete("thread-child");
      MockTransport.readThreadResultByThreadId.set("thread-child", {
        thread: { id: "thread-child", status: { type: "idle" }, parentThreadId: "thread-parent" },
      });
      advance(idleMs);
      expect(await client.unsubscribeIdleThreads({ idleMs, isThreadBusy: () => false })).toEqual([]);

      transport.emitInbound({ method: "thread/closed", params: { threadId: "thread-child" } });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(client.getSubscribedThreadCount()).toBe(0);
      // A fresh subscription must classify the runtime from its new read.
      await open("thread-child");
      advance(idleMs);
      expect(await client.unsubscribeIdleThreads({ idleMs, isThreadBusy: () => false }))
        .toEqual(["thread-child"]);
      expect(sent().filter((request) => request.method === "thread/read")).toHaveLength(2);
      await client.close();
    });

    it("forgets kept sub-agents when the server resets", async () => {
      const { client, open, advance } = await idleFixture();
      await open("thread-child");
      MockTransport.threadStatusByThreadId.delete("thread-child");
      MockTransport.readThreadResultByThreadId.set("thread-child", {
        thread: { id: "thread-child", status: { type: "idle" }, parentThreadId: "thread-parent" },
      });
      advance(idleMs);
      expect(await client.unsubscribeIdleThreads({ idleMs, isThreadBusy: () => false })).toEqual([]);

      await client.close();
      await open("thread-child");
      advance(idleMs);
      expect(await client.unsubscribeIdleThreads({ idleMs, isThreadBusy: () => false }))
        .toEqual(["thread-child"]);
      await client.close();
    });

    it("does not cache a sub-agent closed while its sweep read is in flight", async () => {
      const reading = deferred();
      const finishRead = deferred();
      let blockRead = false;
      const { client, transport, open, advance } = await idleFixture({
        connectionObserver: {
          onMessage: async (event) => {
            if (blockRead && event.direction === "outbound" && event.envelope.method === "thread/read") {
              blockRead = false;
              reading.resolve();
              await finishRead.promise;
            }
          },
        },
      });
      await open("thread-child");
      MockTransport.threadStatusByThreadId.delete("thread-child");
      MockTransport.readThreadResultByThreadId.set("thread-child", {
        thread: { id: "thread-child", status: { type: "idle" }, parentThreadId: "thread-parent" },
      });
      advance(idleMs);
      blockRead = true;
      const sweep = client.unsubscribeIdleThreads({ idleMs, isThreadBusy: () => false });
      await reading.promise;
      transport.emitInbound({ method: "thread/closed", params: { threadId: "thread-child" } });
      await new Promise<void>((resolve) => setImmediate(resolve));
      finishRead.resolve();
      expect(await sweep).toEqual([]);
      await open("thread-child");
      advance(idleMs);
      expect(await client.unsubscribeIdleThreads({ idleMs, isThreadBusy: () => false }))
        .toEqual(["thread-child"]);
      await client.close();
    });

    it("keeps threads with a turn, a waiting approval, owner-tracked work, or Codex activity", async () => {
      const { client, transport, open, advance } = await idleFixture();
      for (const threadId of ["thread-turn", "thread-approval", "thread-owner", "thread-active", "thread-idle"]) {
        await open(threadId);
      }
      transport.emitInbound({ method: "turn/started", params: {
        threadId: "thread-turn", turn: { id: "turn-live", status: "inProgress" },
      } });
      const requests: unknown[] = [];
      client.onRequest((request) => {
        requests.push(request);
        return new Promise(() => undefined);
      });
      transport.emitInbound({
        jsonrpc: "2.0",
        id: "approval-1",
        method: "item/commandExecution/requestApproval",
        params: { threadId: "thread-approval", turnId: "turn-7", itemId: "call-1", command: "ls" },
      });
      await vi.waitFor(() => expect(requests).toHaveLength(1));
      MockTransport.threadStatusByThreadId.set("thread-active", {
        type: "active", activeFlags: ["waitingOnUserInput"],
      } as { type: string });
      advance(idleMs);

      const released = await client.unsubscribeIdleThreads({
        idleMs,
        isThreadBusy: (threadId) => threadId === "thread-owner",
      });

      expect(released).toEqual(["thread-idle"]);
      expect([...transport.loadedThreads].sort()).toEqual([
        "thread-active", "thread-approval", "thread-owner", "thread-turn",
      ]);
      // Codex's report of activity restarts that thread's idle clock.
      advance(idleMs - 1);
      MockTransport.threadStatusByThreadId.set("thread-active", { type: "idle" });
      expect(await client.unsubscribeIdleThreads({
        idleMs,
        isThreadBusy: (threadId) => threadId === "thread-owner",
      })).toEqual([]);
      await client.close();
    });

    it("replays the resume of an operation whose thread was released mid-flight", async () => {
      const updating = deferred();
      const finishUpdate = deferred();
      let firstUpdate = true;
      const { client, sent, advance } = await idleFixture({
        connectionObserver: {
          onMessage: async (event) => {
            if (firstUpdate && event.direction === "outbound" && event.envelope.method === "thread/settings/update") {
              firstUpdate = false;
              updating.resolve();
              await finishUpdate.promise;
            }
          },
        },
      });
      MockTransport.threadStatusByThreadId.set("thread-2", { type: "idle" });
      const review = client.startReview({
        threadId: "thread-2",
        target: { type: "uncommittedChanges" },
        model: "gpt-5.4",
        reasoningEffort: "high",
      });
      await updating.promise;
      advance(idleMs);
      const sweep = client.unsubscribeIdleThreads({ idleMs, isThreadBusy: () => false });
      finishUpdate.resolve();
      expect(await sweep).toEqual(["thread-2"]);
      await review;
      expect(sent().map((request) => request.method).slice(-4)).toEqual([
        "thread/unsubscribe", "thread/resume", "thread/settings/update", "review/start",
      ]);
      await client.close();
    });

    it("resumes again after Codex closes a thread on its own", async () => {
      const { client, transport, sent, open } = await idleFixture();
      await open("thread-2");
      transport.emitInbound({ method: "thread/closed", params: { threadId: "thread-2" } });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(client.getSubscribedThreadCount()).toBe(0);
      await open("thread-2");
      expect(sent().filter((request) => request.method === "thread/resume")).toHaveLength(2);
      await client.close();
    });
  });

  // Replays what Codex 0.163.0-pwragent.1 emitted for a Responses API
  // content-filter block (see the fixture's `source`). Codex words it as a
  // stream reconnect and a recovered block leaves no thread/read item, so
  // before this rule the operator saw nothing that named the block.
  describe("provider content-filter blocks", () => {
    async function replayLive(notifications: readonly unknown[]) {
      const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
      const client = new CodexAppServerClient();
      const seen: AppServerNotification[] = [];
      client.onNotification((notification) => { seen.push(notification); });
      await client.readRateLimits();
      const transport = MockTransport.instances.at(-1)!;
      for (const notification of notifications) transport.emitInbound(notification);
      await vi.waitFor(() => expect(seen.some((n) =>
        n.method === "turn/completed" || n.method === "turn/failed")).toBe(true));
      await client.close();
      return seen;
    }

    function blockEntries(entries: readonly AppServerThreadEntry[]) {
      return entries.filter((entry) => entry.type === "activity" && entry.id.startsWith("response-block"));
    }

    it("tags the retry Codex reports as a reconnect with the content-filter block", async () => {
      const { recoveredBlock } = contentFilterCapture;
      const seen = await replayLive(recoveredBlock.notifications);
      const errors = seen.filter((n) => n.method === "error");
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatchObject({
        params: {
          willRetry: true,
          error: { message: "Reconnecting... 1/2", block: "contentFilter" },
        },
      });
      const signal = readProviderResponseBlockNotification(errors[0]!);
      const turnId = recoveredBlock.threadRead.thread.turns[0]!.id;
      expect(signal).toEqual({ block: "contentFilter", turnEnded: false, turnId });
      expect(buildProviderResponseBlockEntry({ ...signal!, turnId })).toMatchObject({
        id: `response-block-${turnId}`,
        tone: "warning",
        summary: expect.stringMatching(/^Blocked by content filter: /),
      });
      expect(seen.find((n) => n.method === "turn/completed")).toMatchObject({
        params: { turn: { status: "completed" } },
      });
    });

    it("names a block that ended the turn, live and after a reload", async () => {
      const { turnEndingBlock } = contentFilterCapture;
      const seen = await replayLive(turnEndingBlock.notifications);
      const turnId = turnEndingBlock.threadRead.thread.turns[0]!.id;
      expect(seen.filter((n) => n.method === "error").map((n) => readProviderResponseBlockNotification(n)))
        .toEqual([
          { block: "contentFilter", turnEnded: false, turnId },
          { block: "contentFilter", turnEnded: true, turnId },
        ]);
      expect(seen.find((n) => n.method === "turn/failed")).toMatchObject({
        params: { turnId, turn: { status: "failed", error: { block: "contentFilter" } } },
      });

      const { extractThreadReplayFromReadResult } = await import("../codex-app-server/desktop-client");
      const replay = extractThreadReplayFromReadResult(turnEndingBlock.threadRead);
      expect(blockEntries(replay.entries)).toEqual([expect.objectContaining({
        id: `response-block-${turnId}`,
        summary: "Blocked by content filter: The model provider's content filter blocked the response, and the turn ended.",
        turn: expect.objectContaining({ id: turnId, status: "failed" }),
      })]);
    });

    it("finds no record of a recovered block in thread/read", async () => {
      // The protocol gap: only the live notification can show this block.
      const { extractThreadReplayFromReadResult } = await import("../codex-app-server/desktop-client");
      const replay = extractThreadReplayFromReadResult(contentFilterCapture.recoveredBlock.threadRead);
      expect(blockEntries(replay.entries)).toEqual([]);
    });
  });

  describe("model routing notifications", () => {
    // Codex 0.164's text and error code for a response withheld until the
    // account signs in again with a hardware key (captured with thread/read).
    const hardwareKeyMessage =
      "You’re approved for Daybreak Blue, but this response cannot be shown as this session"
      + " was not authenticated with one of your authorized hardware keys. Please"
      + " re-authenticate with your hardware key and try your request again.";

    async function startClient() {
      await installTestOwnerHost();
      const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
      const client = new CodexAppServerClient({
        command: "codex",
        directoryResolver: async () => [],
      });
      await client.getInitializeResult();
      const seen: AppServerNotification[] = [];
      client.onNotification((notification) => { seen.push(notification); });
      const transport = MockTransport.instances.at(-1)!;
      const emit = (method: string, params: Record<string, unknown>) =>
        transport.emitInbound({ jsonrpc: "2.0", method, params });
      return { client, seen, emit, transport };
    }

    it("reports the safety hold Codex 0.164 sent without switching to the faster model", async () => {
      const { client, seen, emit, transport } = await startClient();
      const sentBefore = transport.sentMessages.length;
      // The payload 1.4.12 logged as unknown, with fixture ids.
      emit("model/safetyBuffering/updated", {
        threadId: "thread-1",
        turnId: "turn-1",
        model: "gpt-6.2-sol",
        useCases: ["cyber"],
        reasons: ["probes"],
        showBufferingUi: true,
        fasterModel: "gpt-6-luna",
      });
      await vi.waitFor(() => expect(seen).toHaveLength(1));
      expect(seen).toEqual([{
        method: "turn/safetyBuffering/updated",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          model: "gpt-6.2-sol",
          buffering: true,
          fasterModel: "gpt-6-luna",
        },
      }]);
      expect(codexClientLogWarn).not.toHaveBeenCalledWith(
        "unknown codex notification",
        expect.anything(),
      );
      // Nothing is sent back: no model change, retry, or interrupt.
      expect(transport.sentMessages.slice(sentBefore)).toEqual([]);
      await client.close();
    });

    it.each(["constructor", "__proto__", "toString"])(
      "delivers model verification notifications for untracked thread %s",
      async (threadId) => {
        const { client, seen, emit } = await startClient();
        const notifications = [threadId, "-"].map((id) => ({
          threadId: id,
          turnId: "-",
          verifications: ["trustedAccessForCyber"],
        }));
        try {
          for (const params of notifications) {
            emit("model/verification", params);
          }
          await new Promise<void>((resolve) => setImmediate(resolve));
          expect(seen).toEqual(notifications.map((params) => ({
            method: "turn/verificationRequested",
            params,
          })));
        } finally {
          await client.close();
        }
      },
    );

    it("gives each routing notification its own meaning, whatever the payload", async () => {
      const { client, seen, emit, transport } = await startClient();
      const id = fc.stringMatching(/^[a-z0-9-]{1,12}$/);
      const model = fc.stringMatching(/^[a-z0-9.-]{1,16}$/);
      const notice = fc.oneof(
        fc.record({
          kind: fc.constant("buffering" as const),
          threadId: id,
          turnId: id,
          model,
          showBufferingUi: fc.boolean(),
          fasterModel: fc.option(model, { nil: null }),
        }),
        fc.record({
          kind: fc.constant("reroute" as const),
          threadId: id,
          turnId: id,
          fromModel: model,
          toModel: model,
          reason: fc.constantFrom("highRiskCyberActivity", "aFutureReason"),
        }),
        fc.record({
          kind: fc.constant("verification" as const),
          threadId: id,
          turnId: id,
          verifications: fc.array(
            fc.constantFrom("trustedAccessForCyber", "aFutureVerification"),
            { minLength: 1, maxLength: 3 },
          ),
        }),
      );
      await fc.assert(fc.asyncProperty(fc.array(notice, { minLength: 1, maxLength: 6 }), async (inputs) => {
        seen.length = 0;
        const sentBefore = transport.sentMessages.length;
        for (const input of inputs) {
          if (input.kind === "buffering") {
            emit("model/safetyBuffering/updated", {
              threadId: input.threadId,
              turnId: input.turnId,
              model: input.model,
              useCases: [],
              reasons: [],
              showBufferingUi: input.showBufferingUi,
              fasterModel: input.fasterModel,
            });
          } else if (input.kind === "reroute") {
            emit("model/rerouted", {
              threadId: input.threadId,
              turnId: input.turnId,
              fromModel: input.fromModel,
              toModel: input.toModel,
              reason: input.reason,
            });
          } else {
            emit("model/verification", {
              threadId: input.threadId,
              turnId: input.turnId,
              verifications: input.verifications,
            });
          }
        }
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(seen).toHaveLength(inputs.length);
        // Oracle: the App Server schema's meaning of each method.
        expect(seen).toEqual(inputs.map((input) => {
          if (input.kind === "buffering") {
            return {
              method: "turn/safetyBuffering/updated",
              params: {
                threadId: input.threadId,
                turnId: input.turnId,
                model: input.model,
                buffering: input.showBufferingUi,
                ...(input.fasterModel ? { fasterModel: input.fasterModel } : {}),
              },
            };
          }
          if (input.kind === "reroute") {
            return {
              method: "turn/modelRerouted",
              params: {
                threadId: input.threadId,
                turnId: input.turnId,
                fromModel: input.fromModel,
                toModel: input.toModel,
                reason: input.reason,
              },
            };
          }
          return {
            method: "turn/verificationRequested",
            params: {
              threadId: input.threadId,
              turnId: input.turnId,
              verifications: [...new Set(input.verifications)],
            },
          };
        }));
        // A hint, a reroute, or a verification request never makes the
        // client change the thread's model or retry the turn.
        expect(transport.sentMessages.slice(sentBefore)).toEqual([]);
      }), { numRuns: 60 });
      await client.close();
    });

    it("drops a routing notification that names no turn", async () => {
      const { client, seen, emit } = await startClient();
      emit("model/rerouted", { threadId: "thread-1", fromModel: "a", toModel: "b", reason: "x" });
      emit("model/verification", { threadId: "thread-1", turnId: "turn-1", verifications: [] });
      emit("model/safetyBuffering/updated", { threadId: "thread-1", turnId: "turn-1", model: "a" });
      emit("warning", { threadId: "thread-1", message: "sentinel" });
      await vi.waitFor(() => expect(seen).toHaveLength(1));
      expect(seen[0]).toMatchObject({ method: "warning" });
      await client.close();
    });

    function failTurn(
      emit: (method: string, params: Record<string, unknown>) => void,
      error: Record<string, unknown>,
    ) {
      emit("turn/completed", {
        threadId: "thread-1",
        turn: { id: "turn-1", status: "failed", items: [], error },
      });
    }

    it("offers a fresh sign-in when Codex withholds a response for hardware-key authentication", async () => {
      const { client, seen, emit } = await startClient();
      failTurn(emit, { message: hardwareKeyMessage, codexErrorInfo: "cyberPolicy", additionalDetails: null });
      await vi.waitFor(() => expect(seen).toHaveLength(1));
      expect(seen[0]).toMatchObject({
        method: "turn/failed",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          // The provider's instruction is shown as written.
          turn: { error: { message: hardwareKeyMessage, recovery: "codexHardwareKeySignIn" } },
        },
      });
      await client.close();
    });

    it.each([
      ["another cyber policy refusal", { message: "This request violates the cyber policy.", codexErrorInfo: "cyberPolicy" }],
      ["the same text without the policy code", { message: hardwareKeyMessage, codexErrorInfo: "other" }],
      ["a logged-out account", { message: "Your access token could not be refreshed. Please log out and sign in again.", codexErrorInfo: "unauthorized" }],
    ])("does not offer hardware-key sign-in for %s", async (_label, error) => {
      const { client, seen, emit } = await startClient();
      failTurn(emit, error);
      await vi.waitFor(() => expect(seen).toHaveLength(1));
      const failed = seen[0] as Extract<AppServerNotification, { method: "turn/failed" }>;
      expect(failed.method).toBe("turn/failed");
      expect(failed.params.turn.error.recovery).toBeUndefined();
      await client.close();
    });
  });
});
