import { useId, useState } from "react";
import type { FederationCapability } from "@pwragent/shared/contracts/federation";

// An empty label marks wire negotiation or an encoding detail that grants no
// action of its own, so the list leaves it out.
const FEDERATION_CAPABILITY_LABELS: Record<FederationCapability, string> = {
  pwf3_ready_v1: "",
  peer_roles_v1: "receiver-enforced peer access",
  member_role_declaration_v1: "declare its own containment",
  outpost_model_sync_v1: "sync host proxy providers to Outposts",
  outpost_self_update_v1: "update Outpost package remotely",
  outpost_host_policy_v1: "show Outpost host policy",
  contained_messaging_upload_v1: "send scoped messaging attachments",
  remote_window: "open a remote workspace",
  thread_navigation: "browse and create threads",
  navigation_snapshot_deltas: "exchange compact navigation updates",
  navigation_page_deltas_v1: "", // Wire encoding for an existing navigation grant.
  navigation_range_revalidation_v1: "", // Batches pages of an existing navigation grant.
  navigation_group_invalidations: "receive thread group membership changes",
  navigation_thread_filter_v2: "",
  thread_search_filter_v1: "",
  thread_grouping: "reorder and collapse sub-threads",
  // Owner-validated grouping negotiation; thread_grouping grants the action.
  thread_parent_mutation_v1: "",
  // Archive promotion negotiation; thread_grouping grants the action.
  archive_subthread_promotion_v1: "",
  thread_detail: "read transcripts",
  turn_control: "prompt, steer, and interrupt",
  durable_turn_requests_v1: "reconcile durable prompt receipts",
  durable_steer_requests_v1: "reconcile durable steering receipts",
  scheduled_actions: "schedule and manage messages",
  pending_request_control: "handle approvals and questions",
  environment_actions: "run environments and scripts",
  remote_project_management_v1: "request project management on an owner",
  launchpad_metadata: "read launchpad Git metadata",
  federated_search: "search remote threads",
  messaging_route: "route messaging threads",
  messaging_destinations: "retain messaging destinations",
  messaging_files: "use messaging file and PDF tools",
  messaging_original_attachments_v1: "export original messaging attachments",
  pwrsnap_connection: "read PwrSnap availability",
  gateway_relay: "reach sibling instances",
  // Directory split-horizon negotiation; grants no remote action of its own.
  peer_directory_split_horizon_v1: "",
  remote_pty: "remote terminal protocol",
  // Protocol support only; the receiver-permissions line says whether the
  // peer allows it.
  service_forward_v1: "port forwarding protocol",
  service_forward_v2: "fast port forwarding protocol",
  file_push: "file push protocol",
  thread_handoff: "transfer existing threads",
  thread_handoff_continuation_v1: "continue threads from a handoff summary",
  file_pull: "file pull protocol",
  event_subscriptions: "stream explicitly subscribed events",
  turn_input_blobs: "transfer turn attachments",
  resumable_blobs: "resume binary file transfers",
  // Transport negotiation is informational, not a remote action.
  transport_brotli: "",
  shutdown_notice: "receive shutdown notices",
  navigation_directory_set_events: "announce directory changes",
  thread_todos: "To-dos and tracked reviews",
  thread_todo_feed: "stream To-do changes",
  // Handoff dispatch fields are negotiation, not a remote action.
  thread_todo_dispatch_target: "",
  thread_todo_message: "",
  thread_todo_start_from_message: "",
  // Plan cards for handoffs ride on turn_control, which the operator grants.
  thread_todo_plan: "",
  // Placement of a handoff's thread is negotiation, not a remote action.
  thread_todo_placement: "",
  thread_todo_placement_sibling: "",
  // Storing an Access pick rides on turn_control, which the operator grants.
  thread_todo_access: "",
  operator_requests: "operator request queue",
  operator_questions: "dismiss async questions",
  thread_mcp_connections: "Thread MCP connections",
  thread_job_monitor_control: "Change thread Job Monitor settings",
  turn_queue_reorder: "reorder queued messages",
  turn_queue_pause: "pause queued messages",
  // Negotiated support for a dismissal authorized by turn_control.
  sub_agent_failure_dismissal: "",
  // Display read sizes are negotiation, not a remote action.
  thread_display_bulk_reads: "",
  turn_assistant_reply: "read a turn's reply images",
  thread_pr_watch_control_v1: "stop and start PR watches",
  thread_pull_request_merge_v1: "merge pull requests",
  thread_dependencies_v1: "manage Continue After waits",
  thread_settle_snooze: "settle threads",
  thread_git_actions_v1: "switch branches and commit & push",
  // Keeping a contact's attribution is negotiation, not a remote action.
  thread_dependency_provenance_v1: "",
  // Recording a prerequisite's notice rides on thread_dependencies_v1 and turn_control.
  thread_dependency_notices_v1: "",
  thread_dependency_turns_v1: "",
  // Recording why a wait is held rides on thread_dependencies_v1 and turn_control.
  thread_dependency_holds_v1: "",
  // Showing a hold on its own thread is the owner's display, not a remote action.
  thread_dependency_requests_v1: "",
  project_forge_automation: "pause project forge activity",
  thread_pull_request_auto_fix_v1: "switch Auto-fix for one pull request",
  thread_research: "view and control Research runs",
  // Reading and dismissing notices is authorized by thread_detail and
  // turn_control.
  agent_notifications: "",
  // Reading and deciding setup proposals requires pending_request_control and
  // turn_control, plus this capability for protocol negotiation.
  setup_proposals: "review and decide setup proposals",
  // Screenshots on an answer ride on pending_request_control.
  questionnaire_answer_images_v1: "",
  // Federated Factory reads and actions ride on thread_navigation and turn_control.
  factory_federation_v1: "",
  factory_federation_v2: "",
  factory_federation_v3: "",
  factory_verify_retry: "",
  // Host build diagnostics on PWF3 directory entries are negotiation, not a remote action.
  host_build_identity_v1: "",
  // Rides on turn_control, which the operator grants, as merging does.
  messaging_binding_revoke_v1: "unbind messaging conversations",
};

/**
 * The labels of the remote actions a peer advertises, capitalized,
 * alphabetized and deduplicated. Capabilities without a label are negotiation details.
 */
export function federationCapabilityLabels(
  capabilities: readonly FederationCapability[],
): string[] {
  const labels = new Set<string>();
  for (const capability of capabilities) {
    const label = FEDERATION_CAPABILITY_LABELS[capability];
    // Unknown names never reach here (the contract filters them), but a
    // lookup miss still reads as no action rather than as "undefined".
    if (label) labels.add(label.charAt(0).toUpperCase() + label.slice(1));
  }
  return [...labels].sort((left, right) =>
    left.localeCompare(right, undefined, { sensitivity: "base" }),
  );
}

/**
 * A peer's advertised remote actions. A current peer advertises dozens, so
 * they sit behind a disclosure that starts closed and follows the peer's
 * access and actions, where opening it moves nothing the operator acts on.
 */
export function FederationPeerCapabilities(props: {
  peerLabel: string;
  capabilities: readonly FederationCapability[];
}) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const labels = federationCapabilityLabels(props.capabilities);
  if (labels.length === 0) {
    return <span>Capabilities: no remote actions advertised</span>;
  }
  return (
    <div className="federation-peer-capabilities">
      <button
        className="federation-peer-capabilities__toggle"
        type="button"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((current) => !current)}
      >
        <span className="federation-peer-capabilities__chevron" aria-hidden="true" />
        <span>Capabilities</span>
        {/* Keeps the words apart in the accessible name in every engine. */}
        {" "}
        <span className="federation-peer-capabilities__count">
          {labels.length === 1 ? "1 remote action" : `${labels.length} remote actions`}
        </span>
      </button>
      <ul
        id={panelId}
        className="federation-peer-capabilities__list"
        aria-label={`Capabilities of ${props.peerLabel}`}
        hidden={!open}
      >
        {labels.map((label) => <li key={label}>{label}</li>)}
      </ul>
    </div>
  );
}
