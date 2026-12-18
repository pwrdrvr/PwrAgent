import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import type { PwrAgentThreadInspectionOperationName } from "@pwragent/shared/contracts/thread-tools";
import {
  PWRAGENT_THREAD_INSPECTION_OPERATION_NAMES,
  PWRAGENT_THREAD_TOOL_NAMESPACE,
} from "@pwragent/shared/contracts/thread-tools";
import { PWRAGENT_TOOL_NAMESPACE } from "@pwragent/shared/contracts/agent-tools";
import type {
  DynamicToolCallParams,
  DynamicToolCallResponse,
} from "@pwrdrvr/codex-app-server-protocol/v2";
import {
  readAgentDynamicToolCall,
  toDynamicToolResponse,
} from "./agent-tool-router.js";
import {
  buildPwrAgentThreadToolRouter,
  PWRAGENT_ONLY_THREAD_OPERATIONS,
  type PwrAgentThreadInspectionHandler,
} from "./pwragent-thread-agent-tools.js";

export function isPwrAgentThreadDynamicToolCall(
  call: Pick<DynamicToolCallParams, "namespace" | "tool">,
): call is DynamicToolCallParams & {
  namespace: typeof PWRAGENT_THREAD_TOOL_NAMESPACE | typeof PWRAGENT_TOOL_NAMESPACE;
  tool: PwrAgentThreadInspectionOperationName;
} {
  return (
    (call.namespace === PWRAGENT_THREAD_TOOL_NAMESPACE
      && call.tool !== "rename_current_thread"
      && !PWRAGENT_ONLY_THREAD_OPERATIONS.has(call.tool as PwrAgentThreadInspectionOperationName)) ||
    (call.namespace === PWRAGENT_TOOL_NAMESPACE &&
      PWRAGENT_THREAD_INSPECTION_OPERATION_NAMES.includes(
        call.tool as PwrAgentThreadInspectionOperationName,
      ))
  );
}

export async function handlePwrAgentThreadDynamicToolCall(params: {
  backend: AppServerBackendKind;
  call: DynamicToolCallParams;
  handler: PwrAgentThreadInspectionHandler | undefined;
}): Promise<DynamicToolCallResponse> {
  const call = isPwrAgentThreadDynamicToolCall(params.call)
    ? { ...params.call, namespace: PWRAGENT_TOOL_NAMESPACE }
    : params.call;
  return await buildPwrAgentThreadToolRouter(params.handler).handleDynamicToolCall({
    backend: params.backend,
    call,
  });
}

export function buildPwrAgentThreadDynamicToolErrorResponse(params: {
  code: "forbidden" | "internal_error" | "unsupported_operation";
  message: string;
}): DynamicToolCallResponse {
  return toDynamicToolResponse({
    ok: false,
    code: params.code,
    message: params.message,
  });
}

export function readPwrAgentThreadDynamicToolCall(request: {
  method: string;
  params: Record<string, unknown>;
}): DynamicToolCallParams | undefined {
  return readAgentDynamicToolCall(request);
}
