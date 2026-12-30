import { readThreadFiles, threadFilesSchema } from "./thread-file-arguments";
import { isModelOptionSelections } from "@pwragent/shared/model-option-selections";
import { modelOptionsSchema } from "./model-options-schema";
import type { AdvertiseServiceArgs } from "@pwragent/shared/contracts/federation-services";
import type {
  AppServerBackendKind,
  ThreadExecutionMode,
} from "@pwragent/shared/contracts/normalized-app-server";
import type {
  ConfigureFederationObservabilityToolArgs,
  CreateInstanceThreadToolArgs,
  FederationSearchScope,
  GetFederationTelemetryToolArgs,
  ListAttentionThreadsToolArgs,
  ListFederationInstancesToolArgs,
  ListInstanceProjectsToolArgs,
  PushInstanceFileToolArgs,
  PwrAgentFederationOperationName,
  PwrAgentFederationRequest,
  PwrAgentFederationResponse,
  SearchFederationThreadsToolArgs,
} from "@pwragent/shared/contracts/federation-tools";
import type {
  HandoffInstanceThreadToolArgs,
  ThreadHandoffContinuationChoice,
  ThreadHandoffRunningPolicy,
  ThreadHandoffSummaryMode,
} from "@pwragent/shared/contracts/thread-instance-handoff";
import {
  FEDERATION_SEARCH_SCOPES,
  PWRAGENT_FEDERATION_OPERATION_NAMES,
} from "@pwragent/shared/contracts/federation-tools";
import {
  isAppServerBackendKind,
  NAVIGATION_QUERY_MAX_PAGE_ROWS,
} from "@pwragent/shared/contracts/navigation";
import { PWRAGENT_TOOL_NAMESPACE } from "@pwragent/shared/contracts/agent-tools";
import type {
  AgentToolDefinition,
  AgentToolDispatchResult,
} from "./agent-tool-definition.js";
import {
  agentToolFailure,
  agentToolSuccess,
} from "./agent-tool-definition.js";
import { AgentToolRouter } from "./agent-tool-router.js";

export const PWRAGENT_FEDERATION_UNAVAILABLE_MESSAGE =
  "PwrAgent federation tools are not available.";

const LAUNCHPAD_WORK_MODES = ["local", "worktree"] as const;
const INSTANCE_THREAD_GROUPING_MODES = ["none", "subthread"] as const;
const LAUNCHPAD_WORKTREE_BASES = ["current_branch", "default_branch"] as const;

export type PwrAgentFederationHandler = (
  request: PwrAgentFederationRequest,
  /** An internal page consumer may already have this instance's catalog. */
  options?: { skipBackendCatalog?: boolean; phoneStart?: import("../federation/connect-start-admission").PhoneStart },
) => PwrAgentFederationResponse | Promise<PwrAgentFederationResponse>;

/** Internal UI callers must obey the same argument contract as agent tools. */
export function normalizePwrAgentFederationRequest(request: PwrAgentFederationRequest):
  | { ok: true; request: PwrAgentFederationRequest }
  | { ok: false; error: { code: "invalid_arguments"; message: string } } {
  const args = normalizeArgsForOperation(request.operation, request.args);
  if (!args) {
    return { ok: false, error: { code: "invalid_arguments", message: invalidArgumentsMessageForOperation(request.operation) } };
  }
  return { ok: true, request: { ...request, args } as PwrAgentFederationRequest };
}

export function buildPwrAgentFederationToolRouter(
  handler: PwrAgentFederationHandler | undefined,
  options: { namespace?: string; unsupportedMessage?: string } = {},
): AgentToolRouter {
  return new AgentToolRouter(
    buildPwrAgentFederationToolDefinitions(handler, {
      namespace: options.namespace,
    }),
    {
      unsupportedMessage:
        options.unsupportedMessage ?? "Unsupported PwrAgent federation tool.",
    },
  );
}

export function buildPwrAgentFederationToolDefinitions(
  handler: PwrAgentFederationHandler | undefined,
  options: { namespace?: string } = {},
): AgentToolDefinition<PwrAgentFederationOperationName>[] {
  return PWRAGENT_FEDERATION_OPERATION_NAMES.map((operation) => ({
    namespace: options.namespace ?? PWRAGENT_TOOL_NAMESPACE,
    name: operation,
    annotations: { readOnlyHint: ["list_federation_instances", "list_instance_projects", "list_attention_threads", "search_federation_threads", "get_federation_telemetry"].includes(operation) },
    description: descriptionForOperation(operation),
    inputSchema: inputSchemaForOperation(operation),
    deferLoading: false,
    dispatch: async (args, context): Promise<AgentToolDispatchResult> => {
      if (!handler) {
        return agentToolFailure({
          code: "internal_error",
          message: PWRAGENT_FEDERATION_UNAVAILABLE_MESSAGE,
        });
      }
      const normalizedArgs = normalizeArgsForOperation(operation, args);
      if (!normalizedArgs) {
        return agentToolFailure({
          code: "invalid_arguments",
          message: invalidArgumentsMessageForOperation(operation),
        });
      }
      const response = await handler({
        operation,
        context: {
          backend: context.backend,
          threadId: context.threadId,
          callId: context.callId,
          turnId: context.turnId,
        },
        args: normalizedArgs,
      } as PwrAgentFederationRequest);
      return federationResponseToAgentToolResult(response);
    },
  }));
}

function descriptionForOperation(
  operation: PwrAgentFederationOperationName,
): string {
  switch (operation) {
    case "advertise_service":
      return "Declare a service running on this thread's owning machine. Records a named literal loopback port, protocol, and expiry only. Never starts forwarding, changes firewall rules, or enrolls peers. Users see it in the thread Services list and choose Connect and Open. HTTP/WebSockets and raw TCP are supported. HTTPS passes through without terminating TLS. A forward takes the same port on the viewer's machine when it is free there. An http://127.0.0.1 link in a reply needs no declaration, since the operator's click forwards it. Declare TCP services and ports you do not link. Remove when stopped. No credentials in name or description.";
    case "list_services":
      return "List this calling thread's service declarations on its owning instance, including expiry. Does not activate forwarding.";
    case "remove_service":
      return "Remove this thread's service declaration and revoke every active forwarding lease for it. Use when the service stops.";
    case "handoff_instance_thread":
      return "Copy or move a thread to another enrolled PwrAgent with its Git work, including unpushed and uncommitted changes. Set sourceInstanceId for a remote owner. For Git threads, pass targetRepositoryPath from list_instance_projects. Without continuation, an idle Codex thread is copied with history, and move archives it. With sourceBackend and continuation, any backend restarts from a summary, and move locks the source. Do not retry a slow request. Check search_federation_threads after a disconnect. Return threadLink verbatim and report warnings.";
    case "push_instance_file":
      return "Push a local file to another enrolled PwrAgent instance. Use list_federation_instances first: the receiver must advertise receiverPermissions.filePush=true and the file_push capability. sourcePath is an absolute path on this machine. name is an optional plain filename. The receiver chooses the folder (Downloads by default) and never overwrites files. Large transfers require PWFv3 peers and available receiver disk quota. Returns the saved remote path, size, and SHA-256. Only send files the user asked to transfer.";
    case "list_federation_instances":
      return "List the local instance and known PwrAgent peers. Results include identity, purpose, status, capabilities, and host facts. Use this before you route work to a machine. Profiles with the same machineId share one host. Do not add their CPU, memory, or disk capacity. Host facts come from the last connection. Set includeLoad=true for current load, available memory, free disk, and sample time. A peer can omit load if it does not reply in time. Load is per machineId. Count it once. Use query instead of paging when possible. Cursor tokens expire after about one minute. A local-only result is valid when Federation is disabled. Only local or connected instances can accept work.";
    case "list_instance_projects":
      return "List an instance's projects, available providers/backends, and models. Get instanceId from list_federation_instances. Match modelOptions.label and pass its id to create_instance_thread or handoff_task. Use projectKey with create_instance_thread. Projects include label, path, and launchpad status. models lists exact IDs (may be aliases). Older responses may omit modelOptions.";
    case "create_instance_thread":
      return "Create a thread with listed instanceId and projectKey. Use groupingMode=subthread for coordinated work. Override only on request. Honor ~/.pwragent/AGENTS.md if in context. Never run shell commands to read it when disallowed. Use handoff_task locally. Check pending launches via search_federation_threads, never retry. Return threadLink verbatim and keep instanceId.";
    case "list_attention_threads":
      return "List the threads that need the operator's attention on this instance and every connected peer. It is the Attention queue each machine's sidebar shows. Each row says whether a turn is running, the thread is unread, or it is waiting on the operator's input. Use it to answer what needs attention, what is running, or what is waiting. Pass instanceId for one machine. Follow up with get_thread_status or read_thread for detail. Return threadLink verbatim. Keep instanceId for later remote calls.";
    case "search_federation_threads":
      return "Search thread metadata on local and connected PwrAgent instances. Use scope=all, local, or remote to select the search area. Pass instanceId to select one instance. Scope and instanceId both apply when you set both. Filters apply before the result limit. Results include owner data, threadLink, and peer failures. Use search_threads for local transcript or advanced searches. Return threadLink verbatim. Keep instanceId for later remote calls.";
    case "get_federation_telemetry":
      return "Read bounded, content-free live Federation and PWF3 wire telemetry for this instance. Includes per-peer protocol, negotiated features, session uptime, wire transfer totals, and compression savings. Also returns PWF3 counters, SUB_RESET and refusal counts, OTLP status, and rolling 60-second top talkers. Filter with peerId, cap rows with topTalkersLimit, or set includeCounters=false for a compact summary.";
    case "configure_federation_observability":
      return "Read or toggle live loopback OTLP telemetry export on this running PwrAgent instance without restarting. Pass no arguments to inspect current OTLP status and environment variable names. Enable with a loopback otlpEndpoint for Aspire Dashboard or Grafana LGTM, or set otlpEnabled=false to stop export.";
  }
}

function inputSchemaForOperation(
  operation: PwrAgentFederationOperationName,
): Record<string, unknown> {
  switch (operation) {
    case "advertise_service":
      return {
        type: "object", additionalProperties: false, required: ["port", "name", "protocol"],
        properties: {
          port: { type: "integer", minimum: 1024, maximum: 65535 },
          name: { type: "string", minLength: 1, maxLength: 80 },
          protocol: { type: "string", enum: ["http", "https", "tcp"] },
          address: { type: "string", enum: ["127.0.0.1", "::1"], description: "Literal owner loopback. Defaults to 127.0.0.1." },
          description: { type: "string", maxLength: 240 },
          ttlSeconds: { type: "integer", minimum: 60, maximum: 86400, description: "Defaults to one hour. Re-advertise the same endpoint to renew." },
        },
      };
    case "list_services":
      return { type: "object", additionalProperties: false, properties: {} };
    case "remove_service":
      return { type: "object", additionalProperties: false, required: ["serviceId"], properties: { serviceId: { type: "string" } } };
    case "handoff_instance_thread":
      return {
        type: "object", additionalProperties: false,
        required: ["sourceThreadId", "targetInstanceId", "operation"],
        properties: {
          sourceThreadId: { type: "string" },
          sourceInstanceId: { type: "string", description: "Owning remote instance. Omit for a local source." },
          targetInstanceId: { type: "string", description: "Receiving instance from list_federation_instances." },
          targetRepositoryPath: { type: "string", description: "Absolute repository path on the receiver." },
          operation: { type: "string", enum: ["copy", "move"] },
          sourceBackend: { type: "string", description: "codex, claude or acp:<id>" },
          continuation: {
            type: "object", additionalProperties: false,
            properties: {
              backend: { type: "string" },
              model: { type: "string" },
              reasoningEffort: { type: "string" },
              summaryMode: { type: "string", enum: ["agent", "digest"] },
              runningPolicy: { type: "string", enum: ["wrap_up", "wait", "stop"] },
              instructions: { type: "string" },
            },
          },
        },
      };
    case "push_instance_file":
      return {
        type: "object",
        additionalProperties: false,
        required: ["instanceId", "sourcePath"],
        properties: {
          instanceId: { type: "string", description: "Receiving instance from list_federation_instances." },
          sourcePath: { type: "string", description: "Absolute local path to a regular file." },
          name: { type: "string", description: "Optional destination filename without a directory." },
        },
      };
    case "list_federation_instances":
      return {
        type: "object",
        additionalProperties: false,
        properties: {
          query: {
            type: "string",
            description:
              "Case-insensitive filter for labels, notes, profiles, instance IDs, hostnames, platforms, and CPU architecture. Prefer this to paging. A cursor disables it.",
          },
          limit: {
            type: "integer",
            minimum: 1,
            maximum: NAVIGATION_QUERY_MAX_PAGE_ROWS,
            description: "Page size. Defaults to 25.",
          },
          cursor: {
            type: "string",
            description:
              "Continuation token from a truncated result. It expires after about one minute. After expiry, call the tool without a cursor.",
          },
          includeLoad: {
            type: "boolean",
            description:
              "Set true for current load, available memory, free disk, sampledAt and the reported connection path when known. A slow peer can omit `load`. Count each machineId once. Check shutdown even without load.",
          },
        },
      };
    case "list_instance_projects":
      return {
        type: "object",
        additionalProperties: false,
        required: ["instanceId"],
        properties: {
          projectKey: { type: "string", description: "Optional exact directory key. Omit to list projects." },
          cursor: { type: "string", description: "Continuation from the previous bounded project page." },
          limit: { type: "integer", minimum: 1, maximum: NAVIGATION_QUERY_MAX_PAGE_ROWS, description: "Maximum project descriptors, default 100." },
          instanceId: {
            type: "string",
            description:
              "Instance id from list_federation_instances. The local instance id is accepted too.",
          },
        },
      };
    case "create_instance_thread":
      return {
        type: "object",
        additionalProperties: false,
        required: ["instanceId", "projectKey"],
        properties: {
          instanceId: {
            type: "string",
            description: "Target instance id from list_federation_instances.",
          },
          projectKey: {
            type: "string",
            description:
              "Project directory key from list_instance_projects on the same instance.",
          },
          attachments: threadFilesSchema,
          input: {
            type: "string",
            description:
              "Initial prompt for the created thread's first turn. Include the concrete task, not the parent transcript.",
          },
          backend: {
            type: "string",
            description:
              "Provider backend override, for example `codex` or `acp:grok`. Omit to inherit the target launchpad backend.",
          },
          model: {
            type: "string",
            description:
              "Match modelOptions.label in list_instance_projects. Pass its exact id or omit to inherit.",
          },
          modelOptions: modelOptionsSchema,
          serviceTier: { type: "string" },
          reasoningEffort: { type: "string" },
          executionMode: { type: "string" },
          fastMode: { type: "boolean" },
          tokenMiserEnabled: {
            type: "boolean",
            description:
              "Explicitly enable or disable Token Miser for a Codex thread before its first turn. Unsupported for ACP-backed projects. The target profile's experiment gate must also be enabled.",
          },
          workMode: {
            type: "string",
            enum: LAUNCHPAD_WORK_MODES,
            description:
              "`worktree` uses an isolated Git worktree. `local` uses the project checkout. Omit workMode to inherit the launchpad preset.",
          },
          branchName: {
            type: "string",
            description:
              "Optional existing base branch/ref for workMode=worktree (e.g. `origin/main` or PR head branch `origin/<headBranch>`, not a raw commit SHA or new branch name).",
          },
          worktreeBase: { type: "string", enum: LAUNCHPAD_WORKTREE_BASES },
          requiredWorkMode: { type: "string", enum: LAUNCHPAD_WORK_MODES },
          groupingMode: {
            type: "string",
            enum: INSTANCE_THREAD_GROUPING_MODES,
            description:
              "Default none creates independent work, including similar audits in another project. Use subthread for one coordinated deliverable across repositories or instances.",
          },
          environment: {
            type: "string",
            description:
              "Environment id or name, or `none`. Omit for this thread's environment or the project preset.",
          },
        },
      };
    case "list_attention_threads":
      return {
        type: "object",
        additionalProperties: false,
        properties: {
          instanceId: {
            type: "string",
            description:
              "Optional instance id from list_federation_instances. Omit to read this instance and every connected peer.",
          },
          limit: {
            type: "integer",
            minimum: 1,
            maximum: NAVIGATION_QUERY_MAX_PAGE_ROWS,
            description: "Maximum rows per instance. Defaults to 25.",
          },
        },
      };
    case "search_federation_threads":
      return {
        type: "object",
        additionalProperties: false,
        required: ["query"],
        properties: {
          query: {
            type: "string",
            description: "Search text matched against thread titles, summaries, and project paths.",
          },
          backend: {
            type: "string",
            description:
              "Backend to search. Defaults to all known PwrAgent backends.",
          },
          includeArchived: {
            type: "boolean",
            description:
              "When true, search active threads plus archived threads. Defaults to active threads only.",
          },
          projectKeys: {
            type: "array",
            items: { type: "string" },
            description: "Exact PwrAgent project keys to require.",
          },
          updatedAfter: {
            type: "integer",
            description:
              "Only include threads updated at or after this Unix epoch millisecond timestamp.",
          },
          updatedBefore: {
            type: "integer",
            description:
              "Only include threads updated at or before this Unix epoch millisecond timestamp.",
          },
          threadFilter: {
            type: "object",
            additionalProperties: false,
            description:
              "Optional v2 state / working-tree / emoji filter (tri-state include/exclude per facet).",
            properties: {
              states: {
                type: "object",
                additionalProperties: false,
                properties: {
                  include: { type: "array", items: { type: "string" } },
                  exclude: { type: "array", items: { type: "string" } },
                },
              },
              git: {
                type: "object",
                additionalProperties: false,
                properties: {
                  include: { type: "array", items: { type: "string", enum: ["uncommitted", "unpushed"] } },
                  exclude: { type: "array", items: { type: "string", enum: ["uncommitted", "unpushed"] } },
                },
              },
              reactions: {
                type: "object",
                additionalProperties: false,
                properties: {
                  include: { type: "array", items: { type: "string" } },
                  exclude: { type: "array", items: { type: "string" } },
                },
              },
            },
          },
          scope: {
            type: "string",
            enum: FEDERATION_SEARCH_SCOPES,
            description:
              "`all` is the default and searches local and connected instances. `local` searches only this instance. `remote` searches only connected peers.",
          },
          instanceId: {
            type: "string",
            description:
              "Optional instance id to search only that instance. Intersects with scope when both are given.",
          },
          limit: {
            type: "integer",
            minimum: 1,
            maximum: 200,
            description: "Maximum results across all instances. Defaults to 50.",
          },
        },
      };
    case "get_federation_telemetry":
      return {
        type: "object",
        additionalProperties: false,
        properties: {
          peerId: {
            type: "string",
            description: "Optional peer instanceId from list_federation_instances to filter peer rows and recent traffic.",
          },
          topTalkersLimit: {
            type: "integer",
            minimum: 1,
            maximum: 50,
            description: "Maximum grouped top-talker rows from the rolling 60-second window. Defaults to 20.",
          },
          includeCounters: {
            type: "boolean",
            description: "Include PWF3 counter breakdown maps for selections, emissions, methods, profiles, fallbacks, outcomes, and bytes. Defaults to true.",
          },
        },
      };
    case "configure_federation_observability":
      return {
        type: "object",
        additionalProperties: false,
        properties: {
          otlpEnabled: {
            type: "boolean",
            description: "Set true to enable live loopback OTLP export, false to stop it, or omit to inspect current settings.",
          },
          otlpEndpoint: {
            type: "string",
            description: "Loopback OTLP/HTTP base URL (for example http://127.0.0.1:18889 for Aspire Dashboard or http://127.0.0.1:4318 for Grafana LGTM).",
          },
          otlpIntervalMs: {
            type: "integer",
            minimum: 1000,
            maximum: 300000,
            description: "Export interval in milliseconds between 1000 and 300000. Defaults to 15000.",
          },
          flushNow: {
            type: "boolean",
            description: "Trigger an immediate OTLP metrics and logs flush after applying changes.",
          },
        },
      };
  }
}

function normalizeArgsForOperation(
  operation: PwrAgentFederationOperationName,
  args: Record<string, unknown>,
):
  | AdvertiseServiceArgs
  | { serviceId: string }
  | Record<string, never>
  | PushInstanceFileToolArgs
  | HandoffInstanceThreadToolArgs
  | ListFederationInstancesToolArgs
  | ListInstanceProjectsToolArgs
  | CreateInstanceThreadToolArgs
  | SearchFederationThreadsToolArgs
  | ListAttentionThreadsToolArgs
  | GetFederationTelemetryToolArgs
  | ConfigureFederationObservabilityToolArgs
  | undefined {
  switch (operation) {
    case "advertise_service": {
      if (Object.keys(args).some((key) => !["port", "name", "protocol", "address", "description", "ttlSeconds"].includes(key))
        || typeof args.port !== "number" || !Number.isInteger(args.port) || args.port < 1024 || args.port > 65535
        || typeof args.name !== "string" || !args.name.trim() || args.name.length > 80
        || !["http", "https", "tcp"].includes(String(args.protocol))
        || (args.address !== undefined && args.address !== "127.0.0.1" && args.address !== "::1")
        || (args.description !== undefined && (typeof args.description !== "string" || args.description.length > 240))
        || (args.ttlSeconds !== undefined && (typeof args.ttlSeconds !== "number" || !Number.isInteger(args.ttlSeconds) || args.ttlSeconds < 60 || args.ttlSeconds > 86400))) return undefined;
      return args as AdvertiseServiceArgs;
    }
    case "list_services": return Object.keys(args).length === 0 ? {} : undefined;
    case "remove_service": return Object.keys(args).length === 1 && typeof args.serviceId === "string" && args.serviceId.length > 0 && args.serviceId.length <= 128
      ? { serviceId: args.serviceId } : undefined;
    case "handoff_instance_thread": {
      const sourceThreadId = readTrimmedString(args.sourceThreadId);
      const targetInstanceId = readTrimmedString(args.targetInstanceId);
      const sourceInstanceId = args.sourceInstanceId === undefined ? undefined : readTrimmedString(args.sourceInstanceId);
      const targetRepositoryPath = args.targetRepositoryPath === undefined ? undefined : readTrimmedString(args.targetRepositoryPath);
      const sourceBackend = args.sourceBackend === undefined ? undefined : readTrimmedString(args.sourceBackend);
      const continuation = args.continuation === undefined ? undefined : normalizeHandoffContinuation(args.continuation);
      return sourceThreadId && targetInstanceId && (args.operation === "copy" || args.operation === "move")
        && (args.sourceInstanceId === undefined || sourceInstanceId)
        && (args.targetRepositoryPath === undefined || targetRepositoryPath)
        && (args.sourceBackend === undefined || (sourceBackend && isAppServerBackendKind(sourceBackend)))
        && (args.continuation === undefined || continuation)
        ? {
            sourceThreadId, targetInstanceId, operation: args.operation,
            ...(sourceInstanceId ? { sourceInstanceId } : {}),
            ...(targetRepositoryPath ? { targetRepositoryPath } : {}),
            ...(sourceBackend ? { sourceBackend: sourceBackend as AppServerBackendKind } : {}),
            ...(continuation ? { continuation } : {}),
          }
        : undefined;
    }
    case "push_instance_file": {
      const instanceId = readTrimmedString(args.instanceId);
      const sourcePath = readTrimmedString(args.sourcePath);
      const name = args.name === undefined ? undefined : readTrimmedString(args.name);
      return instanceId && sourcePath && (args.name === undefined || name)
        ? { instanceId, sourcePath, ...(name ? { name } : {}) } : undefined;
    }
    case "list_federation_instances":
      return normalizeListFederationInstancesArgs(args);
    case "list_instance_projects":
      return normalizeListInstanceProjectsArgs(args);
    case "create_instance_thread":
      return normalizeCreateInstanceThreadArgs(args);
    case "search_federation_threads":
      return normalizeSearchFederationThreadsArgs(args);
    case "list_attention_threads":
      return normalizeListAttentionThreadsArgs(args);
    case "get_federation_telemetry":
      return normalizeGetFederationTelemetryArgs(args);
    case "configure_federation_observability":
      return normalizeConfigureFederationObservabilityArgs(args);
  }
}

function invalidArgumentsMessageForOperation(
  operation: PwrAgentFederationOperationName,
): string {
  switch (operation) {
    case "advertise_service": return "advertise_service requires a named HTTP, HTTPS, or TCP service on literal loopback port 1024–65535.";
    case "list_services": return "list_services accepts no arguments; it uses the calling thread.";
    case "remove_service": return "remove_service requires only serviceId from this thread's declarations.";
    case "handoff_instance_thread":
      return "handoff_instance_thread requires sourceThreadId, targetInstanceId, and operation=copy or move, with optional sourceInstanceId, targetRepositoryPath and sourceBackend strings and an optional continuation object.";
    case "push_instance_file":
      return "push_instance_file requires instanceId and sourcePath strings, and an optional non-empty filename.";
    case "list_federation_instances":
      return "list_federation_instances accepts an optional non-empty query, an integer limit between 1 and 100, an optional non-empty cursor, and an optional boolean includeLoad.";
    case "list_instance_projects":
      return "list_instance_projects requires a non-empty instanceId, and accepts either an exact projectKey or a paginated listing with limit between 1 and 100 and an optional cursor.";
    case "create_instance_thread":
      return "create_instance_thread requires non-empty instanceId and projectKey strings, and accepts only known backend, workMode, worktreeBase, requiredWorkMode, and groupingMode values, and a requiredWorkMode that matches workMode.";
    case "list_attention_threads":
      return "list_attention_threads accepts an optional non-empty instanceId and an integer limit between 1 and 100.";
    case "search_federation_threads":
      return "search_federation_threads requires a non-empty query string; scope must be all, local, or remote; backend and filters must be valid; limit must be an integer between 1 and 200.";
    case "get_federation_telemetry":
      return "get_federation_telemetry accepts an optional non-empty peerId, an optional integer topTalkersLimit between 1 and 50, and an optional boolean includeCounters.";
    case "configure_federation_observability":
      return "configure_federation_observability accepts optional boolean otlpEnabled, optional non-empty loopback otlpEndpoint string, optional integer otlpIntervalMs between 1000 and 300000, and optional boolean flushNow.";
  }
}

function normalizeGetFederationTelemetryArgs(
  args: Record<string, unknown>,
): GetFederationTelemetryToolArgs | undefined {
  if (Object.keys(args).some((key) => key !== "peerId" && key !== "topTalkersLimit" && key !== "includeCounters")) {
    return undefined;
  }
  const peerId = args.peerId === undefined ? undefined : readTrimmedString(args.peerId);
  if (args.peerId !== undefined && (!peerId || peerId.length > 128)) {
    return undefined;
  }
  const topTalkersLimit = args.topTalkersLimit;
  if (
    topTalkersLimit !== undefined
    && (typeof topTalkersLimit !== "number"
      || !Number.isInteger(topTalkersLimit)
      || topTalkersLimit < 1
      || topTalkersLimit > 50)
  ) {
    return undefined;
  }
  if (args.includeCounters !== undefined && typeof args.includeCounters !== "boolean") {
    return undefined;
  }
  return {
    ...(peerId ? { peerId } : {}),
    ...(topTalkersLimit !== undefined ? { topTalkersLimit } : {}),
    ...(args.includeCounters !== undefined ? { includeCounters: args.includeCounters } : {}),
  };
}

function normalizeConfigureFederationObservabilityArgs(
  args: Record<string, unknown>,
): ConfigureFederationObservabilityToolArgs | undefined {
  if (
    Object.keys(args).some(
      (key) => key !== "otlpEnabled" && key !== "otlpEndpoint" && key !== "otlpIntervalMs" && key !== "flushNow",
    )
  ) {
    return undefined;
  }
  if (args.otlpEnabled !== undefined && typeof args.otlpEnabled !== "boolean") {
    return undefined;
  }
  const otlpEndpoint = args.otlpEndpoint === undefined ? undefined : readTrimmedString(args.otlpEndpoint);
  if (args.otlpEndpoint !== undefined && (!otlpEndpoint || otlpEndpoint.length > 256)) {
    return undefined;
  }
  const otlpIntervalMs = args.otlpIntervalMs;
  if (
    otlpIntervalMs !== undefined
    && (typeof otlpIntervalMs !== "number"
      || !Number.isInteger(otlpIntervalMs)
      || otlpIntervalMs < 1_000
      || otlpIntervalMs > 300_000)
  ) {
    return undefined;
  }
  if (args.flushNow !== undefined && typeof args.flushNow !== "boolean") {
    return undefined;
  }
  return {
    ...(args.otlpEnabled !== undefined ? { otlpEnabled: args.otlpEnabled } : {}),
    ...(otlpEndpoint ? { otlpEndpoint } : {}),
    ...(otlpIntervalMs !== undefined ? { otlpIntervalMs } : {}),
    ...(args.flushNow !== undefined ? { flushNow: args.flushNow } : {}),
  };
}

function normalizeListAttentionThreadsArgs(
  args: Record<string, unknown>,
): ListAttentionThreadsToolArgs | undefined {
  if (Object.keys(args).some((key) => key !== "instanceId" && key !== "limit")) {
    return undefined;
  }
  const instanceId = args.instanceId === undefined ? undefined : readTrimmedString(args.instanceId);
  if (args.instanceId !== undefined && !instanceId) {
    return undefined;
  }
  const limit = args.limit;
  if (limit !== undefined
    && (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > NAVIGATION_QUERY_MAX_PAGE_ROWS)) {
    return undefined;
  }
  return {
    ...(instanceId ? { instanceId } : {}),
    ...(limit !== undefined ? { limit } : {}),
  };
}

function normalizeListFederationInstancesArgs(
  args: Record<string, unknown>,
): ListFederationInstancesToolArgs | undefined {
  for (const field of ["query", "cursor"] as const) {
    if (Object.hasOwn(args, field) && !readTrimmedString(args[field])) {
      return undefined;
    }
  }
  let limit: number | undefined;
  if (args.limit !== undefined) {
    if (
      typeof args.limit !== "number"
      || !Number.isInteger(args.limit)
      || args.limit < 1
      || args.limit > NAVIGATION_QUERY_MAX_PAGE_ROWS
    ) {
      return undefined;
    }
    limit = args.limit;
  }
  if (
    args.includeLoad !== undefined
    && typeof args.includeLoad !== "boolean"
  ) {
    return undefined;
  }
  const query = readTrimmedString(args.query);
  const cursor = readTrimmedString(args.cursor);
  return {
    ...(query ? { query } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(cursor ? { cursor } : {}),
    ...(args.includeLoad === true ? { includeLoad: true } : {}),
  };
}

function normalizeListInstanceProjectsArgs(
  args: Record<string, unknown>,
): ListInstanceProjectsToolArgs | undefined {
  const instanceId = readTrimmedString(args.instanceId);
  if (!instanceId) {
    return undefined;
  }
  const cursor = readTrimmedString(args.cursor);
  if (args.cursor !== undefined && (!cursor || cursor.length > 4096)) return undefined;
  const projectKey = readTrimmedString(args.projectKey);
  if (args.projectKey !== undefined && (!projectKey || cursor)) return undefined;
  const limit = args.limit;
  if (limit !== undefined && (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > NAVIGATION_QUERY_MAX_PAGE_ROWS)) return undefined;
  return { instanceId, ...(projectKey ? { projectKey } : {}), ...(cursor ? { cursor } : {}), ...(typeof limit === "number" ? { limit } : {}) };
}

function normalizeCreateInstanceThreadArgs(
  args: Record<string, unknown>,
): CreateInstanceThreadToolArgs | undefined {
  const instanceId = readTrimmedString(args.instanceId);
  const projectKey = readTrimmedString(args.projectKey);
  if (!instanceId || !projectKey) {
    return undefined;
  }
  const workMode =
    args.workMode === undefined
      ? undefined
      : readChoice(args.workMode, LAUNCHPAD_WORK_MODES);
  if (args.workMode !== undefined && !workMode) {
    return undefined;
  }
  const groupingMode =
    args.groupingMode === undefined
      ? undefined
      : readChoice(args.groupingMode, INSTANCE_THREAD_GROUPING_MODES);
  if (args.groupingMode !== undefined && !groupingMode) {
    return undefined;
  }
  const worktreeBase =
    args.worktreeBase === undefined
      ? undefined
      : readChoice(args.worktreeBase, LAUNCHPAD_WORKTREE_BASES);
  if (args.worktreeBase !== undefined && !worktreeBase) {
    return undefined;
  }
  const requiredWorkMode =
    args.requiredWorkMode === undefined
      ? undefined
      : readChoice(args.requiredWorkMode, LAUNCHPAD_WORK_MODES);
  if (args.requiredWorkMode !== undefined && !requiredWorkMode) {
    return undefined;
  }
  // A required mode that contradicts the requested one could never start.
  if (requiredWorkMode && workMode && requiredWorkMode !== workMode) {
    return undefined;
  }
  const optionalStringFields = [
    "input",
    "backend",
    "model",
    "reasoningEffort",
    "serviceTier",
    "executionMode",
    "branchName",
    "environment",
  ] as const;
  for (const field of optionalStringFields) {
    if (Object.hasOwn(args, field) && !readTrimmedString(args[field])) {
      return undefined;
    }
  }
  const attachments = readThreadFiles(args.attachments);
  if (args.attachments !== undefined && !attachments) return undefined;
  const input = readTrimmedString(args.input);
  if (attachments && !input) return undefined;
  const backend = readTrimmedString(args.backend);
  const model = readTrimmedString(args.model);
  const reasoningEffort = readTrimmedString(args.reasoningEffort);
  const serviceTier = readTrimmedString(args.serviceTier);
  const executionMode = readTrimmedString(args.executionMode);
  const branchName = readTrimmedString(args.branchName);
  const environment = readTrimmedString(args.environment);
  if (backend && !isAppServerBackendKind(backend)) {
    return undefined;
  }
  if (
    Object.hasOwn(args, "tokenMiserEnabled")
    && typeof args.tokenMiserEnabled !== "boolean"
  ) {
    return undefined;
  }
  if (args.modelOptions !== undefined && !isModelOptionSelections(args.modelOptions)) return undefined;
  return {
    instanceId,
    projectKey,
    ...(args.modelOptions !== undefined ? { modelOptions: args.modelOptions } : {}),
    ...(input ? { input } : {}),
    ...(attachments ? { attachments } : {}),
    ...(backend ? { backend: backend as AppServerBackendKind } : {}),
    ...(model ? { model } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(serviceTier ? { serviceTier } : {}),
    ...(executionMode
      ? { executionMode: executionMode as ThreadExecutionMode }
      : {}),
    ...(typeof args.fastMode === "boolean" ? { fastMode: args.fastMode } : {}),
    ...(typeof args.tokenMiserEnabled === "boolean"
      ? { tokenMiserEnabled: args.tokenMiserEnabled }
      : {}),
    ...(workMode ? { workMode } : {}),
    ...(branchName ? { branchName } : {}),
    ...(worktreeBase ? { worktreeBase } : {}),
    ...(requiredWorkMode ? { requiredWorkMode } : {}),
    ...(groupingMode ? { groupingMode } : {}),
    ...(environment ? { environment } : {}),
  };
}

function normalizeSearchFederationThreadsArgs(
  args: Record<string, unknown>,
): SearchFederationThreadsToolArgs | undefined {
  const rawQuery = typeof args.query === "string" ? args.query.trim() : undefined;
  const rawThreadFilter = args.threadFilter;
  let threadFilter: SearchFederationThreadsToolArgs["threadFilter"];
  if (rawThreadFilter !== undefined) {
    if (typeof rawThreadFilter !== "object" || rawThreadFilter === null || Array.isArray(rawThreadFilter)) {
      return undefined;
    }
    threadFilter = rawThreadFilter as SearchFederationThreadsToolArgs["threadFilter"];
  }
  const query = rawQuery ?? "";
  if (!query && !threadFilter) {
    return undefined;
  }
  if (Object.hasOwn(args, "instanceId") && !readTrimmedString(args.instanceId)) {
    return undefined;
  }
  const scope =
    args.scope === undefined
      ? undefined
      : readChoice(args.scope, FEDERATION_SEARCH_SCOPES);
  if (args.scope !== undefined && !scope) {
    return undefined;
  }
  let limit: number | undefined;
  if (args.limit !== undefined) {
    if (
      typeof args.limit !== "number"
      || !Number.isInteger(args.limit)
      || args.limit < 1
      || args.limit > 200
    ) {
      return undefined;
    }
    limit = args.limit;
  }
  const instanceId = readTrimmedString(args.instanceId);
  let backend: SearchFederationThreadsToolArgs["backend"];
  if (args.backend !== undefined) {
    if (
      typeof args.backend !== "string"
      || (args.backend !== "all" && !isAppServerBackendKind(args.backend))
    ) {
      return undefined;
    }
    backend = args.backend;
  }
  if (
    args.includeArchived !== undefined
    && typeof args.includeArchived !== "boolean"
  ) {
    return undefined;
  }
  const projectKeys = readNonEmptyStringArray(args.projectKeys);
  if (args.projectKeys !== undefined && !projectKeys) {
    return undefined;
  }
  for (const field of ["updatedAfter", "updatedBefore"] as const) {
    if (
      args[field] !== undefined
      && (typeof args[field] !== "number" || !Number.isInteger(args[field]))
    ) {
      return undefined;
    }
  }
  return {
    query,
    ...(backend ? { backend } : {}),
    ...(args.includeArchived === true ? { includeArchived: true } : {}),
    ...(projectKeys ? { projectKeys } : {}),
    ...(typeof args.updatedAfter === "number"
      ? { updatedAfter: args.updatedAfter }
      : {}),
    ...(typeof args.updatedBefore === "number"
      ? { updatedBefore: args.updatedBefore }
      : {}),
    ...(threadFilter ? { threadFilter } : {}),
    ...(scope ? { scope: scope as FederationSearchScope } : {}),
    ...(instanceId ? { instanceId } : {}),
    ...(limit !== undefined ? { limit } : {}),
  };
}

function readNonEmptyStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length === 0) {
    return undefined;
  }
  const strings = value.map(readTrimmedString);
  return strings.every((entry): entry is string => Boolean(entry))
    ? strings
    : undefined;
}

function readTrimmedString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function readChoice<TValue extends string>(
  value: unknown,
  choices: readonly TValue[],
): TValue | undefined {
  return typeof value === "string" && choices.includes(value as TValue)
    ? (value as TValue)
    : undefined;
}

function federationResponseToAgentToolResult(
  response: PwrAgentFederationResponse,
): AgentToolDispatchResult {
  if (response.ok) {
    return agentToolSuccess(response.data);
  }
  return agentToolFailure({
    code: response.error.code,
    message: response.error.message,
    data: response.error.data,
  });
}

/** A continuation choice from an agent. Agents never choose an execution mode. */
function normalizeHandoffContinuation(value: unknown): ThreadHandoffContinuationChoice | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const allowed = new Set(["backend", "model", "reasoningEffort", "summaryMode", "runningPolicy", "instructions"]);
  if (Object.keys(record).some((key) => !allowed.has(key))) return undefined;
  const text = (key: string, max: number): string | undefined | null => {
    if (record[key] === undefined) return undefined;
    const trimmed = typeof record[key] === "string" ? (record[key] as string).trim() : "";
    return trimmed && trimmed.length <= max ? trimmed : null;
  };
  const backend = text("backend", 128);
  const model = text("model", 256);
  const reasoningEffort = text("reasoningEffort", 64);
  const instructions = text("instructions", 2_000);
  if ([backend, model, reasoningEffort, instructions].includes(null)) return undefined;
  if (backend && !isAppServerBackendKind(backend)) return undefined;
  if (record.summaryMode !== undefined && record.summaryMode !== "agent" && record.summaryMode !== "digest") return undefined;
  if (record.runningPolicy !== undefined && !["wrap_up", "wait", "stop"].includes(record.runningPolicy as string)) return undefined;
  return {
    ...(backend ? { backend: backend as AppServerBackendKind } : {}),
    ...(model ? { model } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(record.summaryMode ? { summaryMode: record.summaryMode as ThreadHandoffSummaryMode } : {}),
    ...(record.runningPolicy ? { runningPolicy: record.runningPolicy as ThreadHandoffRunningPolicy } : {}),
    ...(instructions ? { instructions } : {}),
  };
}
