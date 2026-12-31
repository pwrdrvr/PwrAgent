import { scriptSdkTool, type ScriptSdkHandler } from "./pwragent-script-sdk-tool";
import type { AgentToolDefinition } from "./agent-tool-definition";
import { setupTools, type SetupProposalBridge } from "./pwragent-setup-tools";
import { assignedAgentTools, type AssignedAgentHandler } from "./pwragent-assigned-agent-tools";
import { workflowTools, type WorkflowHandler } from "./pwragent-workflow-graph-agent-tools";
import { scriptTools, type ScriptHandler } from "./pwragent-script-agent-tools";
import { allowsForgeHint, forgeEntryPoints } from "./pwragent-capability-orientation";
import { buildResourceCheckoutToolDefinitions, type CheckoutToolHandler, type CheckoutToolMode } from "./pwragent-resource-checkout-agent-tools";
import type { ForgeReadHandler } from "./pwragent-forge-agent-tools";
import { buildForgeToolDefinitions, type ForgePrToolHandler } from "./pwragent-forge-pr-agent-tools";
import {
  buildTerminalOutputToolDefinitions,
  type TerminalOutputToolHandler,
} from "./pwragent-terminal-output-tools";
import type { TokenMiserFocusedSummaries } from "../token-miser/token-miser-focused";
import type { AgentToolCatalogId, AgentToolCatalogSummary } from "@pwragent/shared/contracts/agent-tools";
import type { ForgeAgentToolPolicy } from "@pwragent/shared/contracts/forge-agent-tools";
import { PWRAGENT_TOOL_NAMESPACE } from "@pwragent/shared/contracts/agent-tools";
import { buildTurnRoutingTools, type RoutingTools } from "./pwragent-turn-routing-agent-tools";
import type { DynamicToolSpec } from "@pwrdrvr/codex-app-server-protocol/v2";
import {
  buildAutomationInspectionToolDefinitions,
  type AutomationInspectionHandler,
} from "../automations/automation-inspection-agent-tools.js";
import {
  buildPwrAgentAppToolDefinitions,
  type PwrAgentAppManagementHandler,
} from "./pwragent-app-agent-tools.js";
import {
  buildPwrAgentThreadToolDefinitions,
  type PwrAgentThreadInspectionHandler,
} from "./pwragent-thread-agent-tools.js";
import {
  buildPwrAgentMessagingToolDefinitions,
  type PwrAgentMessagingHandler,
} from "./pwragent-messaging-agent-tools.js";
import { buildMessagingWorkingUpdatesToolDefinitions, type MessagingWorkingUpdatesHandler } from "./messaging-working-updates-agent-tools.js";
import {
  buildPwrAgentThreadOrchestrationToolDefinitions,
  type PwrAgentThreadOrchestrationHandler,
} from "./pwragent-thread-orchestration-agent-tools.js";
import {
  buildPwrAgentTaskMonitorToolDefinitions,
  type PwrAgentTaskMonitorHandler,
} from "./pwragent-task-monitor-agent-tools.js";
import {
  buildPwrAgentFederationToolRouter,
  type PwrAgentFederationHandler,
} from "./pwragent-federation-agent-tools.js";
import {
  buildPwrAgentMcpConnectionToolDefinitions,
  type PwrAgentMcpConnectionHandler,
} from "./pwragent-mcp-connection-agent-tools.js";
import {
  buildPwrAgentStarMapToolRouter,
  type PwrAgentStarMapHandler,
} from "./pwragent-star-map-agent-tools.js";
import {
  buildPwrAgentThreadTodoToolRouter,
  type PwrAgentThreadTodoHandler,
} from "./pwragent-thread-todo-agent-tools.js";
import {
  buildPwrAgentOpenAIDecisionsToolRouter,
  type PwrAgentOpenAIDecisionsHandler,
} from "./pwragent-openai-decisions-agent-tools.js";
import {
  buildPwrAgentFactoryToolRouter,
  type PwrAgentFactoryHandler,
} from "./pwragent-factory-agent-tools.js";
import { buildPwrAgentToolGuideDefinition } from "./pwragent-tool-guide.js";
import { buildCurrentTurnInputSourceTool, type CurrentTurnInputSourceHandler } from "./current-turn-input-source-tool";
import { buildPromptTemplateToolDefinitions, type PromptTemplateOwner } from "./pwragent-prompt-template-agent-tools";
import { AgentToolRouter } from "./agent-tool-router.js";
import { buildTokenMiserToolDefinitions } from "./token-miser-agent-tools.js";
import type { TokenMiserStore } from "../token-miser/token-miser-store.js";
import { buildMcpContextToolDefinition, buildMcpGatewayToolDefinitions } from "./pwragent-mcp-gateway-tools.js";
import { buildResearchToolDefinitions, type ResearchAgentHandler } from "./pwragent-research-agent-tools";
import type { McpGatewayToolService } from "../mcp-connections/mcp-gateway-tool-service.js";

export type ResolvedAgentToolCatalog = {
  id: AgentToolCatalogId;
  summary: AgentToolCatalogSummary;
  scriptEnabled?: boolean;
  dynamicTools: DynamicToolSpec[];
  router: AgentToolRouter;
};

type McpLookupCatalog = Pick<ResolvedAgentToolCatalog, "id" | "router">;
let forgeDeclarations: ReturnType<typeof buildForgeToolDefinitions> | undefined;
let orchestrationDeclarations: McpLookupCatalog | undefined;

// Ordinary parent threads only. The wiring selects managed review and
// monitor catalogs first. Keep outline dispatch in its owning RBAC catalog.
export function resolveParentMcpLookup(
  scope: "orientation" | "file_outline",
  fileOutlineTool: import("./agent-tool-definition").AgentToolDefinition | undefined,
  forgePolicy?: ForgeAgentToolPolicy,
  setupProposals?: SetupProposalBridge,
): McpLookupCatalog[] {
  const catalogs: McpLookupCatalog[] = [];
  if (fileOutlineTool) {
    catalogs.push({ id: "thread_inspection", router: new AgentToolRouter([fileOutlineTool]) });
  }
  if (scope === "orientation") {
    // Share only handler-free declarations. Per-thread visibility is still
    // checked by the server on each read, and outline availability is live.
    forgeDeclarations ??= buildForgeToolDefinitions({}).filter(({ name }) => forgeEntryPoints.includes(name));
    const visible = forgePolicy ? forgeDeclarations.filter(({ name }) => allowsForgeHint(name, forgePolicy)) : forgeDeclarations;
    if (visible.length) catalogs.push({ id: "forge", router: new AgentToolRouter(visible) });
    catalogs.push({ id: "app_management", router: new AgentToolRouter([
      buildPwrAgentToolGuideDefinition(), ...setupTools(setupProposals),
    ]) });
    orchestrationDeclarations ??= { id: "thread_orchestration", router: new AgentToolRouter([
      ...buildPwrAgentThreadOrchestrationToolDefinitions(undefined),
      ...buildPwrAgentTaskMonitorToolDefinitions(undefined, "parent"),
    ]) };
    catalogs.push(orchestrationDeclarations);
  }
  return catalogs;
}

export function resolveAgentToolCatalogs(params: {
  routingTools?: RoutingTools;
  appManagementHandler?: PwrAgentAppManagementHandler;
  currentTurnInputSource?: CurrentTurnInputSourceHandler;
  appManagementAllowed?: boolean;
  automationInspectionHandler?: AutomationInspectionHandler;
  setupProposals?: SetupProposalBridge;
  assignedAgentHandler?: AssignedAgentHandler;
  workflowHandler?: WorkflowHandler;
  scriptHandler?: ScriptHandler;
  scriptSdk?: ScriptSdkHandler;
  federationHandler?: PwrAgentFederationHandler;
  mcpConnectionHandler?: PwrAgentMcpConnectionHandler;
  mcpGatewayTools?: McpGatewayToolService;
  messagingHandler?: PwrAgentMessagingHandler;
  messagingWorkingUpdatesHandler?: MessagingWorkingUpdatesHandler;
  taskMonitorHandler?: PwrAgentTaskMonitorHandler;
  promptTemplateOwner?: PromptTemplateOwner;
  threadInspectionHandler?: PwrAgentThreadInspectionHandler;
  forgeReadHandler?: ForgeReadHandler;
  forgePrToolHandler?: ForgePrToolHandler;
  /** Omitted tools are not advertised. Without a policy every forge tool is. */
  forgeToolPolicy?: ForgeAgentToolPolicy;
  threadOrchestrationHandler?: PwrAgentThreadOrchestrationHandler;
  tokenMiserStore?: TokenMiserStore;
  tokenMiserDirectDelivery?: boolean;
  boundedCommandCapture?: import("../token-miser/bounded-command").BoundedCommandCapture;
  tokenMiserFocused?: TokenMiserFocusedSummaries;
  starMapHandler?: PwrAgentStarMapHandler;
  threadTodoHandler?: PwrAgentThreadTodoHandler;
  fileOutlineTool?: import("./agent-tool-definition").AgentToolDefinition;
  terminalOutputHandler?: TerminalOutputToolHandler;
  embeddingAgentTool?: AgentToolDefinition;
  knowledgeTools?: AgentToolDefinition[];
  projectSearchTool?: AgentToolDefinition;
  openAIDecisionsHandler?: PwrAgentOpenAIDecisionsHandler;
  factoryHandler?: PwrAgentFactoryHandler;
  researchHandler?: ResearchAgentHandler;
  researchDecisionsReady?: boolean;
  checkoutHandler?: CheckoutToolHandler;
  checkoutMode?: CheckoutToolMode;
}, options?: {
  taskMonitorRole?: "parent" | "monitor" | "all";
  jobMonitorCreationEnabled?: boolean;
  antigravityMcpContext?: boolean;
}): ResolvedAgentToolCatalog[] {
  // Keep compatibility definitions in the native catalog even when the
  // backing service is absent. They cannot fulfill a programmatic call.
  function bound<T extends import("./agent-tool-definition").AgentToolDefinition>(handler: unknown, tools: T[]) {
    return handler ? tools : tools.map(tool => ({ ...tool, scriptAvailable: false }));
  }

  const automationRouter = new AgentToolRouter([
    ...bound(params.automationInspectionHandler, buildAutomationInspectionToolDefinitions(params.automationInspectionHandler)),
    ...assignedAgentTools(params.assignedAgentHandler),
    ...workflowTools(params.workflowHandler),
    ...scriptTools(params.scriptHandler),
    ...(params.scriptSdk ? [scriptSdkTool(params.scriptSdk)] : []),
  ], { unsupportedMessage: "Unsupported PwrAgent automation tool." });
  const automationDynamicTools = automationRouter.buildDynamicToolSpecs();
  const appRouter = new AgentToolRouter([
    ...setupTools(params.setupProposals),
    ...bound(params.appManagementHandler, buildPwrAgentAppToolDefinitions(params.appManagementHandler, { advertise: params.appManagementAllowed === true })),
    ...(params.routingTools ? buildTurnRoutingTools(params.routingTools) : []),
    buildPwrAgentToolGuideDefinition(),
    ...(params.currentTurnInputSource ? [buildCurrentTurnInputSourceTool(params.currentTurnInputSource)] : []),
  ]);
  const appDynamicTools = appRouter.buildDynamicToolSpecs();
  const threadRouter = new AgentToolRouter([
    ...bound(params.threadInspectionHandler, buildPwrAgentThreadToolDefinitions(params.threadInspectionHandler)),
    ...(params.promptTemplateOwner ? buildPromptTemplateToolDefinitions(params.promptTemplateOwner) : []),
    ...params.knowledgeTools ?? [],
    ...(params.fileOutlineTool ? [params.fileOutlineTool] : []),
    ...(params.projectSearchTool ? [params.projectSearchTool] : []),
    ...bound(params.terminalOutputHandler, buildTerminalOutputToolDefinitions(params.terminalOutputHandler)),
  ], { unsupportedMessage: "Unsupported PwrAgent thread tool." });
  const threadDynamicTools = threadRouter.buildDynamicToolSpecs();
  const forgeRouter = new AgentToolRouter(buildForgeToolDefinitions({
    forgeReadHandler: params.forgeReadHandler,
    forgePrToolHandler: params.forgePrToolHandler,
    policy: params.forgeToolPolicy,
  }));
  const forgeDynamicTools = forgeRouter.buildDynamicToolSpecs();
  const messagingRouter = new AgentToolRouter([
    ...bound(params.messagingHandler, buildPwrAgentMessagingToolDefinitions(params.messagingHandler)),
    ...buildMessagingWorkingUpdatesToolDefinitions(params.messagingWorkingUpdatesHandler),
  ], { unsupportedMessage: "Unsupported PwrAgent messaging tool." });
  const messagingDynamicTools = messagingRouter.buildDynamicToolSpecs();
  const threadOrchestrationRouter = new AgentToolRouter(
    [
      ...bound(params.threadOrchestrationHandler, buildPwrAgentThreadOrchestrationToolDefinitions(
        params.threadOrchestrationHandler,
      )),
      ...buildResourceCheckoutToolDefinitions(
        options?.taskMonitorRole === "monitor" ? undefined : params.checkoutHandler,
        params.checkoutMode,
      ),
      ...buildResearchToolDefinitions(
        options?.taskMonitorRole === "monitor" ? undefined : params.researchHandler,
        { decisionsReady: params.researchDecisionsReady === true },
      ),
      ...bound(params.taskMonitorHandler, buildPwrAgentTaskMonitorToolDefinitions(
        params.taskMonitorHandler,
        options?.taskMonitorRole,
        options?.jobMonitorCreationEnabled,
      )),
    ],
  );
  const threadOrchestrationDynamicTools =
    threadOrchestrationRouter.buildDynamicToolSpecs();
  const federationRouter = buildPwrAgentFederationToolRouter(
    params.federationHandler,
  );
  const federationDynamicTools = federationRouter.buildDynamicToolSpecs();
  const mcpConnectionRouter = new AgentToolRouter([
    ...buildPwrAgentMcpConnectionToolDefinitions(params.mcpConnectionHandler),
    ...bound(params.mcpGatewayTools, buildMcpGatewayToolDefinitions(params.mcpGatewayTools, params.tokenMiserStore)),
    ...(options?.antigravityMcpContext && params.mcpGatewayTools ? [buildMcpContextToolDefinition(params.mcpGatewayTools)] : []),
  ]);
  const mcpConnectionDynamicTools = mcpConnectionRouter.buildDynamicToolSpecs();
  const tokenMiserRouter = new AgentToolRouter(
    buildTokenMiserToolDefinitions(
      params.tokenMiserStore,
      params.tokenMiserFocused,
      params.boundedCommandCapture,
      params.tokenMiserDirectDelivery ? { directDelivery: true } : undefined,
    ),
  );
  const tokenMiserDynamicTools = tokenMiserRouter.buildDynamicToolSpecs();
  const starMapRouter = buildPwrAgentStarMapToolRouter(params.starMapHandler);
  const starMapDynamicTools = starMapRouter.buildDynamicToolSpecs();
  const threadTodoRouter = buildPwrAgentThreadTodoToolRouter(
    params.threadTodoHandler,
  );
  const threadTodoDynamicTools = threadTodoRouter.buildDynamicToolSpecs();
  // Seven fixed tools for every registered decision. A registered decision is
  // an argument to decisions_invoke, never a tool of its own: Codex fixes its
  // dynamic tools at thread start, and a per-decision tool would copy its
  // prompt into every transcript that saw the catalog.
  const openAIDecisionsRouter = buildPwrAgentOpenAIDecisionsToolRouter(
    params.openAIDecisionsHandler,
  );
  const openAIDecisionsDynamicTools = openAIDecisionsRouter.buildDynamicToolSpecs();
  const embeddingsRouter = params.embeddingAgentTool ? new AgentToolRouter([params.embeddingAgentTool]) : undefined;
  const embeddingsDynamicTools = embeddingsRouter?.buildDynamicToolSpecs() ?? [];
  const factoryRouter = buildPwrAgentFactoryToolRouter(params.factoryHandler);
  const factoryDynamicTools = factoryRouter.buildDynamicToolSpecs();
  return [
    {
      id: "automation_inspection",
      dynamicTools: automationDynamicTools,
      router: automationRouter,
      summary: {
        id: "automation_inspection",
        namespace: PWRAGENT_TOOL_NAMESPACE,
        enabled: true,
        toolCount: countDynamicTools(automationDynamicTools),
        fingerprint: buildCatalogFingerprint({
          id: "automation_inspection",
          namespace: PWRAGENT_TOOL_NAMESPACE,
          tools: automationDynamicTools,
        }),
      },
    },
    {
      id: "app_management",
      dynamicTools: appDynamicTools,
      router: appRouter,
      summary: {
        id: "app_management",
        namespace: PWRAGENT_TOOL_NAMESPACE,
        enabled: true,
        toolCount: countDynamicTools(appDynamicTools),
        fingerprint: buildCatalogFingerprint({
          id: "app_management",
          namespace: PWRAGENT_TOOL_NAMESPACE,
          tools: appDynamicTools,
        }),
      },
    },
    {
      id: "thread_inspection",
      dynamicTools: threadDynamicTools,
      router: threadRouter,
      summary: {
        id: "thread_inspection",
        namespace: PWRAGENT_TOOL_NAMESPACE,
        enabled: true,
        toolCount: countDynamicTools(threadDynamicTools),
        fingerprint: buildCatalogFingerprint({
          id: "thread_inspection",
          namespace: PWRAGENT_TOOL_NAMESPACE,
          tools: threadDynamicTools,
        }),
      },
    },
    {
      id: "forge",
      dynamicTools: forgeDynamicTools,
      router: forgeRouter,
      summary: {
        id: "forge",
        namespace: PWRAGENT_TOOL_NAMESPACE,
        enabled: forgeDynamicTools.length > 0,
        toolCount: countDynamicTools(forgeDynamicTools),
        ...(params.forgeToolPolicy && !params.forgeToolPolicy.enabled
          ? { unavailableReason: "Forge tools are off in Settings → Git." }
          : {}),
        fingerprint: buildCatalogFingerprint({
          id: "forge",
          namespace: PWRAGENT_TOOL_NAMESPACE,
          tools: forgeDynamicTools,
        }),
      },
    },
    {
      id: "messaging_context",
      dynamicTools: messagingDynamicTools,
      router: messagingRouter,
      summary: {
        id: "messaging_context",
        namespace: PWRAGENT_TOOL_NAMESPACE,
        enabled: true,
        toolCount: countDynamicTools(messagingDynamicTools),
        fingerprint: buildCatalogFingerprint({
          id: "messaging_context",
          namespace: PWRAGENT_TOOL_NAMESPACE,
          tools: messagingDynamicTools,
        }),
      },
    },
    {
      id: "thread_orchestration",
      dynamicTools: threadOrchestrationDynamicTools,
      router: threadOrchestrationRouter,
      summary: {
        id: "thread_orchestration",
        namespace: PWRAGENT_TOOL_NAMESPACE,
        enabled: true,
        toolCount: countDynamicTools(threadOrchestrationDynamicTools),
        fingerprint: buildCatalogFingerprint({
          id: "thread_orchestration",
          namespace: PWRAGENT_TOOL_NAMESPACE,
          tools: threadOrchestrationDynamicTools,
        }),
      },
    },
    {
      id: "star_map",
      scriptEnabled: Boolean(params.starMapHandler),
      dynamicTools: starMapDynamicTools,
      router: starMapRouter,
      summary: {
        id: "star_map",
        namespace: PWRAGENT_TOOL_NAMESPACE,
        enabled: true,
        toolCount: countDynamicTools(starMapDynamicTools),
        fingerprint: buildCatalogFingerprint({
          id: "star_map",
          namespace: PWRAGENT_TOOL_NAMESPACE,
          tools: starMapDynamicTools,
        }),
      },
    },
    {
      id: "thread_todos",
      scriptEnabled: Boolean(params.threadTodoHandler),
      dynamicTools: threadTodoDynamicTools,
      router: threadTodoRouter,
      summary: {
        id: "thread_todos",
        namespace: PWRAGENT_TOOL_NAMESPACE,
        enabled: true,
        toolCount: countDynamicTools(threadTodoDynamicTools),
        fingerprint: buildCatalogFingerprint({
          id: "thread_todos",
          namespace: PWRAGENT_TOOL_NAMESPACE,
          tools: threadTodoDynamicTools,
        }),
      },
    },
    {
      id: "openai_decisions",
      scriptEnabled: Boolean(params.openAIDecisionsHandler),
      dynamicTools: openAIDecisionsDynamicTools,
      router: openAIDecisionsRouter,
      summary: {
        id: "openai_decisions",
        namespace: PWRAGENT_TOOL_NAMESPACE,
        enabled: Boolean(params.openAIDecisionsHandler),
        toolCount: countDynamicTools(openAIDecisionsDynamicTools),
        ...(!params.openAIDecisionsHandler
          ? { unavailableReason: "OpenAI Decisions are unavailable in this PwrAgent runtime." }
          : {}),
        fingerprint: buildCatalogFingerprint({
          id: "openai_decisions",
          namespace: PWRAGENT_TOOL_NAMESPACE,
          tools: openAIDecisionsDynamicTools,
        }),
      },
    },
    ...(embeddingsRouter ? [{
      id: "embeddings" as const,
      dynamicTools: embeddingsDynamicTools,
      router: embeddingsRouter,
      summary: {
        id: "embeddings" as const,
        namespace: PWRAGENT_TOOL_NAMESPACE,
        enabled: true,
        toolCount: countDynamicTools(embeddingsDynamicTools),
        fingerprint: buildCatalogFingerprint({
          id: "embeddings",
          namespace: PWRAGENT_TOOL_NAMESPACE,
          tools: embeddingsDynamicTools,
        }),
      },
    }] : []),
    {
      id: "factory",
      scriptEnabled: Boolean(params.factoryHandler),
      dynamicTools: factoryDynamicTools,
      router: factoryRouter,
      summary: {
        id: "factory",
        namespace: PWRAGENT_TOOL_NAMESPACE,
        enabled: Boolean(params.factoryHandler),
        toolCount: countDynamicTools(factoryDynamicTools),
        ...(!params.factoryHandler
          ? { unavailableReason: "Factory tools are unavailable in this PwrAgent runtime." }
          : {}),
        fingerprint: buildCatalogFingerprint({
          id: "factory",
          namespace: PWRAGENT_TOOL_NAMESPACE,
          tools: factoryDynamicTools,
        }),
      },
    },
    {
      id: "federation",
      scriptEnabled: Boolean(params.federationHandler),
      dynamicTools: federationDynamicTools,
      router: federationRouter,
      summary: {
        id: "federation",
        namespace: PWRAGENT_TOOL_NAMESPACE,
        enabled: true,
        toolCount: countDynamicTools(federationDynamicTools),
        fingerprint: buildCatalogFingerprint({
          id: "federation",
          namespace: PWRAGENT_TOOL_NAMESPACE,
          tools: federationDynamicTools,
        }),
      },
    },
    {
      id: "mcp_connections",
      dynamicTools: mcpConnectionDynamicTools,
      router: mcpConnectionRouter,
      summary: {
        id: "mcp_connections",
        namespace: PWRAGENT_TOOL_NAMESPACE,
        enabled: Boolean(params.mcpConnectionHandler),
        toolCount: countDynamicTools(mcpConnectionDynamicTools),
        ...(!params.mcpConnectionHandler
          ? { unavailableReason: "MCP connections are unavailable in this PwrAgent runtime." }
          : {}),
        fingerprint: buildCatalogFingerprint({
          id: "mcp_connections",
          namespace: PWRAGENT_TOOL_NAMESPACE,
          tools: mcpConnectionDynamicTools,
        }),
      },
    },
    {
      id: "token_miser",
      dynamicTools: tokenMiserDynamicTools,
      router: tokenMiserRouter,
      summary: {
        id: "token_miser",
        namespace: PWRAGENT_TOOL_NAMESPACE,
        enabled: Boolean(tokenMiserDynamicTools.length),
        toolCount: countDynamicTools(tokenMiserDynamicTools),
        ...(!tokenMiserDynamicTools.length
          ? { unavailableReason: "Token Miser is disabled." }
          : {}),
        fingerprint: buildCatalogFingerprint({
          id: "token_miser",
          namespace: PWRAGENT_TOOL_NAMESPACE,
          tools: tokenMiserDynamicTools,
        }),
      },
    },
  ];
}

function buildCatalogFingerprint(params: {
  id: AgentToolCatalogId;
  namespace: string;
  tools: DynamicToolSpec[];
}): string {
  return [
    params.id,
    params.namespace,
    ...params.tools
      .flatMap((tool) =>
        tool.type === "namespace"
          ? tool.tools.map((nestedTool) => `${tool.name}/${nestedTool.name}`)
          : [tool.name],
      )
      .sort(),
  ].join(":");
}

function countDynamicTools(tools: DynamicToolSpec[]): number {
  return tools.reduce(
    (count, tool) =>
      count + (tool.type === "namespace" ? tool.tools.length : 1),
    0,
  );
}
