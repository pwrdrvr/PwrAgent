import { PWRAGENT_THREAD_REVIEW_OPERATION_NAMES } from "@pwragent/shared/contracts/thread-reviews";
import { PWRAGENT_THREAD_TODO_OPERATION_NAMES } from "@pwragent/shared/contracts/thread-todos";
import { PWRAGENT_TERMINAL_OUTPUT_TOOL_NAMES } from "./pwragent-terminal-output-tools";

/**
 * Advisory and local resource-checkout coordination tools. Excludes
 * `resource_checkout_publish` (publishes an operator binding to peers),
 * `resource_checkout_execute` (runs provider workloads with cost caps) and
 * `resource_checkout_handoff` (delegates to and messages another thread),
 * which remain operator-gated.
 */
export const PWRAGENT_ADVISORY_RESOURCE_CHECKOUT_TOOLS = [
  "resource_checkout_discover",
  "resource_checkout_status",
  "resource_checkout_acquire",
  "resource_checkout_action",
  "resource_checkout_wait",
] as const;

/**
 * Current-thread metadata and Agent-memory tools whose target is always
 * resolved from the authenticated calling thread context, never arguments.
 */
export const PWRAGENT_CURRENT_THREAD_METADATA_TOOLS = [
  "rename_current_thread",
  "agent_memory",
] as const;

/**
 * Current-thread review scheduling tool. Always scoped to the authenticated
 * calling thread, governed by PwrAgent's per-turn admission, per-thread review
 * budget, review-fix refusal, and provider automation policy redirect, and
 * already callable without prompting on Codex. Plan mode in Claude still asks
 * because `readOnlyHint` is false.
 */
export const PWRAGENT_CURRENT_THREAD_REVIEW_START_TOOLS = [
  "start_review",
] as const;

/**
 * Routine, self-governed PwrAgent tools scoped to the calling thread or
 * advisory local coordination. Both ACP (`pwragentToolSkipsAgentApproval`)
 * and Claude (`claudeAllowedTools`) auto-approve this exact set when served
 * by PwrAgent's own MCP server, matching Codex where they run as dynamic
 * tools without prompting.
 *
 * Cross-thread mutations (`mutate_thread`, `send_message_to_thread`,
 * `start_thread`, `handoff_task`, `resource_checkout_handoff`), provider
 * workload execution (`resource_checkout_execute`), profile/app/connection
 * mutations, and all external MCP servers remain operator-gated.
 */
export const PWRAGENT_AUTO_APPROVED_SELF_GOVERNED_TOOLS: readonly string[] = [
  ...PWRAGENT_THREAD_TODO_OPERATION_NAMES,
  ...PWRAGENT_THREAD_REVIEW_OPERATION_NAMES,
  ...PWRAGENT_CURRENT_THREAD_REVIEW_START_TOOLS,
  ...PWRAGENT_ADVISORY_RESOURCE_CHECKOUT_TOOLS,
  ...PWRAGENT_CURRENT_THREAD_METADATA_TOOLS,
  ...PWRAGENT_TERMINAL_OUTPUT_TOOL_NAMES,
];
