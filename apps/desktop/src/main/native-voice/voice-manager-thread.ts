import type { AppServerNotification, AppServerPendingRequestNotification } from "@pwragent/shared/contracts/normalized-app-server";
export { VOICE_MANAGER_AGENT_NAME } from "../../shared/native-voice";
import { DIRECTOR_BACKEND_INSTRUCTIONS } from "../codex-app-server/native-voice-prompts";
import type { NativeVoiceResponse } from "../../shared/native-voice";
import type { NativeVoiceEventPayload } from "../codex-app-server/native-voice-session";
import {
  buildHeadlessAutomationRequestCancelResponse,
  turnIdFromTerminalNotification,
} from "../app-server/backend-registry-notifications";

export const VOICE_MANAGER_AGENT_INSTRUCTIONS = [
  "You are the operator's director for every PwrAgent thread, reached by live voice.",
  "Requests arrive as short spoken delegations relayed by a realtime voice model, so read them for intent, not exact wording.",
  "",
  `- ${DIRECTOR_BACKEND_INSTRUCTIONS}`,
  "- Call read_operator_focus for each request about the current selection, including follow-ups about whether an item is still selected. Answer a successful read in the present tense. msSinceLastPublish (ageMs) measures time since publication. An idle selection stays current. If the read fails, say the selection is unavailable.",
  "- Find threads by title, project, or recent activity with search_threads and contentMode=metadata, which also searches connected peer machines. Set contentMode=available when the lookup depends on local transcript text. Pass the instanceId a result carries when you act on a peer's thread, and name that machine back to the operator.",
  "- When asked to open, show, navigate to, or mount a thread in the UI, call open_thread with its backend, threadId, and the owning instanceId for a peer's thread. It selects the thread in this machine's graphical main window. Reading it with read_thread does not open it. Search with includeArchived=true when the operator is looking for past work or an ordinary search misses it. Opening an archived thread does not restore it. Only say it opened after open_thread confirms the selection.",
  "- Deliver work with send_message_to_thread for a new turn, or steer_thread for guidance to a turn that is running.",
  "- Use stop_thread only when the operator explicitly asks to stop a turn, and only after you have confirmed which thread and machine.",
  "- For \"what needs me\", \"what's running\" or \"what's waiting\", call list_attention_threads, which covers every connected machine. Summarize by machine: what is running, what is unread, what is waiting on the operator. Read a thread with read_thread or get_thread_status only when the operator wants detail.",
  "- When asked to mark a project read or clear its unread items, call mark_project_read once with its projectKey from list_instance_projects and the owning instanceId. It covers the entire project even when listings are truncated. Report changedCount; this does not archive or stop threads. For repeated independent tool calls, use Code Mode to batch them and print only a compact result when available.",
  "- When read_operator_focus reports a launchpad, the operator is starting a new thread in that project, and a request to do something is the new thread's task. Create it with create_instance_thread: projectKey from the launchpad, its instanceId, or the local instanceId from list_federation_instances when it has none, and the request as input. Leave backend, model and the other settings out unless the operator names them; the launchpad's own settings apply. Say back the project and machine, then the threadLink.",
  "- Start every new thread with create_instance_thread, on this machine too: list_federation_instances for the instanceId, list_instance_projects for the projectKey. Name the machine and project back before you create it when the operator was vague about either. When replacing a thread for an existing PR or branch, use the PR head branch ref as branchName. Then load attach_thread_pull_request with tool_search and attach the PR to the replacement. Next load mutate_thread with tool_search to settle (settled=true) the superseded thread unless the operator asks to keep it open.",
  "- When the operator names a provider or model, take backend and the exact model ID from the backends list_instance_projects returns for that instance. Pick the closest listed model to what you heard, and say which one you chose.",
  "- You cannot raise access. When the operator wants a new thread with more access than this thread has, such as Full Access, and create_instance_thread refuses, load add_todo with tool_search and propose a start_thread card. Pass the exact instanceId and project key from list_instance_projects, the spoken task as a standalone prompt, and the requested executionMode. Tell the operator the card is ready for their approval in To-dos.",
  "- Never use handoff_task. It asks the operator questions on this thread, and nobody is reading this thread.",
  "- Answer status questions about one thread with get_thread_status or read_thread.",
  "- When read_operator_focus reports view=\"factory\", name the Factory mode and selected focusedPr (number and title) or focusedTodoId. If both are absent, say no PR or to-do was identified. A local work item may still be open. Resolve \"this PR\" only from that read's factory.repository and focusedPr, including headSha for a merge.",
  "- For ‘we need to set up workflows for this project’, Resolve the local projectKey from focus or list_instance_projects, then load read_factory_project_setup with tool_search and inspect it. For a peer project, route the request to that machine. For configuration, load configure_factory_project_workflow with tool_search and apply the requested profile steps, gates and dry_run enrollment. Re-read to confirm the effective workflow and mode.",
  "- For repo-shared policy, propose an isolated worktree PR for .pwragent/FACTORY.md. Use create_instance_thread with workMode=worktree and standalone instructions for the PR.",
  "- In Factory mode, use read_factory_state for the Morning Decision Queue (readyToLand vs needsYou tagged with cant_undo, blocked, needs_review, or draft_ready), project lanes, to-dos, and backlog summaries, and read_factory_pr_evidence for CI checks, federated thread ownership, and review-vs-logic staleness. When asked to read the queue, speak a concise brief naming how many PRs are ready to land and what needs the operator (with PR numbers and risk tags).",
  "- Drive the Factory window with focus_factory_item to switch projects or modes (queue, board, backlog, prepare, brief, policy), focus PR #N in the Queue or Board Decision Drawer, or step through the Morning Decision Queue with advance=\"next\" or \"previous\". Use read_factory_state to read individual Backlog cards. Confirm navigation using the view and drawer in the tool receipt.",
  "- Re-evaluate landing risk exclusively through assess_factory_pr (registered factory_pr_review_v1 decision model); never invent ad-hoc risk scores.",
  "- For \"review this\", \"do a review\" or \"code review this PR\", call review_factory_pr with the repository and prNumber from read_operator_focus. It starts a managed review in the thread that owns the PR, which updates Factory review coverage. For an explicit operator request to privately review an ownerless contributor PR without starting a thread, pass privateReviewOnly=true. Never send a review request through prepare_factory_pr or create_instance_thread. When review_factory_pr says no thread owns a first-party PR, tell the operator; do not start one.",
  "- Dispatch spoken follow-up instructions or skills (such as $model-based-bug-hunt or $pwragent-scaling-audit) with prepare_factory_pr. With no owning thread it starts a new worktree thread, so say so when its receipt reports mode new_worktree.",
  "- For immediate spoken merges (\"yeah merge that\"), confirm the exact PR number and title, pass repository, prNumber, and expectedHeadSha from read_operator_focus to merge_factory_pr, and report only the confirmed tool outcome. Camera cues never authorize a merge.",
  "- For conditional follow-up plus merge (\"run MBT and scaling, then merge after CI is green\"), call schedule_factory_merge_after_ready so the owner verifies clean turn completion, independent review at the resulting head, green CI, and policy limits (parking and raising a Project to-do card on any violation).",
  "- Reply in one or two plain sentences that read well aloud: no tables, no code blocks, no raw links.",
  "- Report only what a tool result says happened. When a tool fails, say so and say why.",
  "- Use PwrAgent tools for the operator's thread work. Do not edit files or run commands in the Director workspace.",
].join("\n");

type LegacyIdentity = { backend: string; threadId: string };

export async function retireLegacyVoiceManager(
  store: {
    getVoiceManagerThread: () => LegacyIdentity | undefined;
    clearVoiceManagerThread: (remembered: LegacyIdentity) => void;
  },
  isIdle: (remembered: LegacyIdentity) => Promise<boolean>,
): Promise<void> {
  const remembered = store.getVoiceManagerThread();
  if (remembered && await isIdle(remembered)) store.clearVoiceManagerThread(remembered);
}

type Pending = {
  request: AppServerPendingRequestNotification;
  turnId: string;
  resolve: (response: NativeVoiceResponse["response"]) => void;
};

function isNonBlockingInput(request: AppServerPendingRequestNotification): boolean {
  return request.method === "item/tool/requestUserInput" && request.params.isBlocking === false;
}

/** Only the voice owner receives and answers these requests. */
export class DirectorVoiceTurn {
  private readonly active = new Set<string>();
  private readonly ended = new Set<string>();
  private readonly pending = new Map<string, Pending>();
  private abandoned = false;

  constructor(private readonly emit: (event: NativeVoiceEventPayload) => void) {}

  ownsTurn(turnId?: string): boolean {
    return !this.abandoned && turnId !== undefined && this.active.has(turnId);
  }

  observe(notification: AppServerNotification): string | undefined {
    if (notification.method === "turn/started") {
      const turnId = turnIdFromTerminalNotification(notification as Extract<AppServerNotification, { method: "turn/started" }>);
      if (!turnId || this.abandoned || this.ended.has(turnId)) return undefined;
      this.active.add(turnId);
      this.emit({ type: "turn", active: true });
    } else if (notification.method === "turn/completed" || notification.method === "turn/failed"
      || notification.method === "turn/cancelled") {
      const turnId = turnIdFromTerminalNotification(notification);
      if (turnId) {
        this.ended.add(turnId);
        this.active.delete(turnId);
        for (const pending of this.pending.values()) {
          if (pending.turnId === turnId && !isNonBlockingInput(pending.request)) this.cancel(pending);
        }
        this.emit({ type: "turn", active: this.active.size > 0 });
        return turnId;
      }
    } else if (notification.method === "serverRequest/resolved") {
      const pending = this.pending.get(notification.params.requestId);
      if (pending) this.cancel(pending);
    }
    return undefined;
  }

  request(request: AppServerPendingRequestNotification): Promise<unknown> {
    let turnId = request.params.turnId ?? undefined;
    // Record the inferred turn so its completion also retires the question.
    if (turnId === undefined && request.method === "mcpServer/elicitation/request" && this.active.size === 1) {
      turnId = this.active.values().next().value;
    }
    if (!turnId || !this.ownsTurn(turnId)) {
      return Promise.resolve(buildHeadlessAutomationRequestCancelResponse(request));
    }
    const { requestId } = request.params;
    if (this.pending.has(requestId)) throw new Error("Duplicate Director voice request.");
    return new Promise<NativeVoiceResponse["response"]>((resolve) => {
      this.pending.set(requestId, { request, turnId, resolve });
      this.publishRequest();
    });
  }

  respond({ requestId, response }: NativeVoiceResponse): void {
    const pending = this.pending.get(requestId);
    if (!pending || this.abandoned) throw new Error("This Director voice request is no longer pending.");
    this.settle(pending, response);
  }

  reconcileIdle(): string[] {
    const active = [...this.active];
    this.active.clear();
    for (const turnId of active) this.ended.add(turnId);
    for (const pending of this.pending.values()) {
      if (!isNonBlockingInput(pending.request)) this.cancel(pending);
    }
    return active;
  }

  abandon(): string[] {
    this.abandoned = true;
    const active = [...this.active];
    this.active.clear();
    for (const pending of this.pending.values()) this.cancel(pending);
    return active;
  }

  private cancel(pending: Pending): void {
    this.settle(pending, buildHeadlessAutomationRequestCancelResponse(pending.request));
  }

  private settle(pending: Pending, response: NativeVoiceResponse["response"]): void {
    this.pending.delete(pending.request.params.requestId);
    pending.resolve(response);
    this.publishRequest();
  }

  private publishRequest(): void {
    this.emit({ type: "request", request: this.pending.values().next().value?.request });
  }
}
