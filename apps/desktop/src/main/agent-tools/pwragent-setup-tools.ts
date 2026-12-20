import { PWRAGENT_TOOL_NAMESPACE } from "@pwragent/shared/contracts/agent-tools";
import type { AppServerThreadSummary } from "@pwragent/shared/contracts/normalized-app-server";
import type { SetupProposalRequester } from "@pwragent/shared/setup-proposal";
import { redactSecretStringValue } from "../util/redact-mcp-tool-args";
import { agentToolFailure, agentToolSuccess, type AgentToolCallContext, type AgentToolDefinition } from "./agent-tool-definition";

export type SetupProposalBridge = {
  requester: SetupProposalRequester;
  readThread: (caller: Pick<AgentToolCallContext, "backend" | "threadId">) =>
    Pick<AppServerThreadSummary, "linkedDirectories"> | undefined;
};

const projectKey = {
  type: "string", minLength: 1, maxLength: 512, pattern: "^directory:.+",
  description: "Exact linked directory:… key. Optional for discovery when only one project is linked.",
};
const proposalId = {
  type: "string", pattern: "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$",
};
const uuid = new RegExp(proposalId.pattern);
const operations = {
  setup_discover: "Inspect how to configure PwrAgent on this machine, including settings changes, prerequisites and the Agent candidate (possibly none). Read only.",
  setup_request: "Request one Setup Proposal for operator review from this thread. Does not approve, grant access or apply settings.",
  setup_status: "Read this thread's Setup Proposal status and actual settings readback by proposal ID.",
} as const satisfies Record<`setup_${keyof Pick<SetupProposalRequester, "discover" | "request" | "status">}`, string>;

export function setupTools(bridge?: SetupProposalBridge): AgentToolDefinition[] {
  if (!bridge) return [];
  return Object.entries(operations).map(([name, description]) => {
    const status = name === "setup_status";
    const field = status ? "proposalId" : "projectKey";
    const required = name !== "setup_discover";
    return {
      name, description, namespace: PWRAGENT_TOOL_NAMESPACE, deferLoading: true, scriptAvailable: false,
      annotations: { readOnlyHint: name !== "setup_request" },
      inputSchema: {
        type: "object", properties: status ? {
          proposalId, version: { type: "integer", minimum: 1, description: "Exact version named by a setup report. Omit for current status." },
        } : { projectKey },
        required: required ? [field] : [], additionalProperties: false,
      },
      async dispatch(args, context) {
        if (context.source === "script" || !context.turnId) {
          return agentToolFailure({ code: "forbidden", message: "Setup requires a live thread turn." });
        }
        const { backend, threadId, turnId } = context;
        const caller = { backend, threadId, turnId };
        const provided = Object.hasOwn(args, field);
        const value = provided ? args[field] : undefined;
        if (Object.keys(args).some(key => key !== field && !(status && key === "version"))
          || ((required || provided) && (typeof value !== "string" || !value || value !== value.trim()))) {
          return agentToolFailure({ code: "invalid_arguments", message: "Expected only " + field + "." });
        }
        try {
          if (status) {
            if (typeof value !== "string" || !uuid.test(value)) {
              return agentToolFailure({ code: "invalid_arguments", message: "Expected a proposal UUID." });
            }
            if (Object.hasOwn(args, "version")) {
              const version = args.version;
              if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) {
                return agentToolFailure({ code: "invalid_arguments", message: "Expected a positive proposal version." });
              }
              return agentToolSuccess(await bridge.requester.status(caller, value, version));
            }
            return agentToolSuccess(await bridge.requester.status(caller, value));
          }
          // Use the owning checkout, never a worktree CWD, a role, or the first of several links.
          const links = bridge.readThread(caller)?.linkedDirectories ?? [];
          const keys = new Set<string>();
          for (const { path } of links) {
            if (path) keys.add("directory:" + path);
          }
          const key = value ?? (keys.size === 1 ? keys.values().next().value : undefined);
          if (typeof key !== "string" || key !== key.trim() || key.length > projectKey.maxLength || !keys.has(key)) {
            return agentToolFailure({
              code: "invalid_arguments",
              message: keys.size ? "Select an exact linked projectKey." : "Link a project to this thread first.",
              data: { projectKeys: [...keys] },
            });
          }
          return agentToolSuccess(name === "setup_request"
            ? await bridge.requester.request(caller, key)
            : await bridge.requester.discover(caller, key));
        } catch (error) {
          return agentToolFailure({ code: "setup_failed", message: error instanceof Error
            ? redactSecretStringValue(error.message).slice(0, 512) : "Setup request failed." });
        }
      },
    };
  });
}
