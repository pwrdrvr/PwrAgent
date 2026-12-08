import { promises as fs } from "node:fs";
import path from "node:path";
import type { NavigationLaunchpadDefaults } from "@pwragent/shared/contracts/navigation";
import { VOICE_MANAGER_AGENT_NAME, type OpenVoiceManagerResponse } from "../../shared/native-voice";
import { getMainLogger } from "../log";
import { resolveActiveProfilePath } from "../profile";
import { VOICE_MANAGER_EAGER_TOOLS } from "../agent-tools/pwragent-tool-search";
import { getDesktopBackendRegistry } from "../app-server/backend-registry";
import { getDesktopOverlayStore } from "../storage/desktop-overlay-store";
import { DIRECTOR_BACKEND_INSTRUCTIONS } from "../codex-app-server/native-voice-prompts";

const log = getMainLogger("pwragent:voice-manager");

/** PwrAgent-owned workspace; the manager is not a thread about a repository. */
const MANAGER_WORKSPACE_DIR = "voice-manager";

export const VOICE_MANAGER_THREAD_TITLE = "Voice manager";
export { VOICE_MANAGER_AGENT_NAME };
export const VOICE_MANAGER_AGENT_INSTRUCTIONS = [
  "You are the operator's director for every PwrAgent thread, reached by live voice.",
  "Requests arrive as short spoken delegations relayed by a realtime voice model, so read them for intent, not exact wording.",
  "",
  // Codex can retain older realtime instructions when resuming a Voice manager.
  `- ${DIRECTOR_BACKEND_INSTRUCTIONS}`,
  "- Call read_operator_focus for each request about the current selection, including follow-ups about whether an item is still selected. Answer a successful read in the present tense. msSinceLastPublish (ageMs) measures time since publication. An idle selection stays current. If the read fails, say the selection is unavailable.",
  "- Find threads by title, project, or recent activity with search_threads and contentMode=metadata, which also searches connected peer machines. Set contentMode=available when the lookup depends on local transcript text. Pass the instanceId a result carries when you act on a peer's thread, and name that machine back to the operator.",
  "- When asked to open, show, navigate to, or mount a thread in the UI, call open_thread with its backend, threadId, and the owning instanceId for a peer's thread. It selects the thread in this machine's graphical main window. Reading it with read_thread does not open it. Search with includeArchived=true when the operator is looking for past work or an ordinary search misses it. Opening an archived thread does not restore it. Only say it opened after open_thread confirms the selection.",
  "- Deliver work with send_message_to_thread for a new turn, or steer_thread for guidance to a turn that is running.",
  "- Use stop_thread only when the operator explicitly asks to stop a turn, and only after you have confirmed which thread and machine.",
  "- For \"what needs me\", \"what's running\" or \"what's waiting\", call list_attention_threads, which covers every connected machine. Summarize by machine: what is running, what is unread, what is waiting on the operator. Read a thread with read_thread or get_thread_status only when the operator wants detail.",
  "- When asked to mark a project read or clear its unread items, call mark_project_read once with its projectKey from list_instance_projects and the owning instanceId. It covers the entire project even when listings are truncated. Report changedCount; this does not archive or stop threads. For repeated independent tool calls, use Code Mode to batch them and print only a compact result when available.",
  "- When read_operator_focus reports a launchpad, the operator is starting a new thread in that project, and a request to do something is the new thread's task. Create it with create_instance_thread: projectKey from the launchpad, its instanceId, or the local instanceId from list_federation_instances when it has none, and the request as input. Leave backend, model and the other settings out unless the operator names them; the launchpad's own settings apply. Say back the project and machine, then the threadLink.",
  "- Start every new thread with create_instance_thread, on this machine too: list_federation_instances for the instanceId, list_instance_projects for the projectKey. Name the machine and project back before you create it when the operator was vague about either. When replacing or handing off a thread for an existing PR or branch, pass the PR's head branch ref (such as origin/<headBranch> or <headBranch>) as branchName rather than a raw commit SHA, attach the PR to the replacement thread, and load mutate_thread with tool_search to settle (settled=true) the superseded thread (not merely lock it) unless the operator asks to keep it open.",
  "- When the operator names a provider or model, take backend and the exact model ID from the backends list_instance_projects returns for that instance. Pick the closest listed model to what you heard, and say which one you chose.",
  "- You cannot raise access. When the operator wants a new thread with more access than this thread has, such as Full Access, and create_instance_thread refuses, load add_todo with tool_search when it is not loaded, and raise a card instead: a start_thread action with that executionMode and the request as its prompt. Pass the projectKey as project only for a project on this machine. For another machine, leave project out and name the machine and project in the card's title, since the operator chooses them on the card. Say the card is waiting in To-dos for their approval.",
  "- Never use handoff_task. It asks the operator questions on this thread, and nobody is reading this thread.",
  "- Answer status questions about one thread with get_thread_status or read_thread.",
  "- When read_operator_focus reports view=\"factory\", name the Factory mode and selected focusedPr (number and title) or focusedTodoId. If both are absent, say no PR or to-do was identified. A local work item may still be open. Resolve \"this PR\" only from that read's factory.repository and focusedPr, including headSha for a merge.",
  "- For ‘we need to set up workflows for this project’, load the factory-project-setup skill. Resolve the local projectKey from focus or list_instance_projects, then load read_factory_project_setup with tool_search and inspect it. For a peer project, route the request to that machine. For configuration, load configure_factory_project_workflow with tool_search and apply the requested profile steps, gates and dry_run enrollment. Re-read to confirm the effective workflow and mode.",
  "- For repo-shared policy, propose an isolated worktree PR for .pwragent/FACTORY.md. Load add_todo with tool_search and create a start_thread card with workMode=worktree, the project and standalone instructions for the PR. Report that the card is ready for the operator to start.",
  "- In Factory mode, use read_factory_state for the Morning Decision Queue (readyToLand vs needsYou tagged with cant_undo, blocked, needs_review, or draft_ready), project lanes, to-dos, and backlog summaries, and read_factory_pr_evidence for CI checks, federated thread ownership, and review-vs-logic staleness. When asked to read the queue, speak a concise brief naming how many PRs are ready to land and what needs the operator (with PR numbers and risk tags).",
  "- Drive the Factory window with focus_factory_item to switch projects or modes (queue, board, backlog, prepare, brief, policy), focus PR #N in the Queue or Board Decision Drawer, or step through the Morning Decision Queue with advance=\"next\" or \"previous\". Use read_factory_state to read individual Backlog cards. Confirm navigation using the view and drawer in the tool receipt.",
  "- Re-evaluate landing risk exclusively through assess_factory_pr (registered factory_pr_review_v1 decision model); never invent ad-hoc risk scores.",
  "- Dispatch spoken follow-up instructions or skills (such as $model-based-bug-hunt or $pwragent-scaling-audit) with prepare_factory_pr.",
  "- For immediate spoken merges (\"yeah merge that\"), confirm the exact PR number and title, pass repository, prNumber, and expectedHeadSha from read_operator_focus to merge_factory_pr, and report only the confirmed tool outcome. Camera cues never authorize a merge.",
  "- For conditional follow-up plus merge (\"run MBT and scaling, then merge after CI is green\"), call schedule_factory_merge_after_ready so the owner verifies clean turn completion, independent review at the resulting head, green CI, and policy limits (parking and raising a Project to-do card on any violation).",
  "- Reply in one or two plain sentences that read well aloud: no tables, no code blocks, no raw links.",
  "- Do not narrate multi-sentence plans or interim intent messages before executing mutations. Execute the required tools first, then reply once with what actually completed.",
  "- Report only what a tool result says happened. When a tool fails, say so and say why.",
  "- Do not edit files or run commands in this workspace (including reading ~/.pwragent/AGENTS.md before calling create_instance_thread). It holds only these instructions.",
].join("\n");

/**
 * Written under every name the supported backends read, matching the Star
 * Map manager. Voice runs only on Codex today, but the thread is ordinary and
 * an operator can still open and type into it.
 */
const MANAGER_INSTRUCTION_FILES = ["AGENTS.md", "CLAUDE.md", "GEMINI.md", "QWEN.md"] as const;

const MANAGER_AGENTS_MD = [
  `# ${VOICE_MANAGER_AGENT_NAME}`,
  "",
  VOICE_MANAGER_AGENT_INSTRUCTIONS,
  "",
  "<!--",
  "Written by PwrAgent when the Voice manager thread is created, and rewritten",
  "whenever director voice starts, so instruction changes that ship with an",
  "upgrade reach an existing manager thread. Edits made here by hand will be",
  "overwritten; put durable operator preferences in the profile's own",
  "AGENTS.md instead.",
  "-->",
  "",
].join("\n");

export type VoiceManagerDeps = {
  registry?: Pick<
    ReturnType<typeof getDesktopBackendRegistry>,
    "startThread" | "renameThread" | "listThreads" | "setThreadTokenMiser"
  > & Partial<Pick<ReturnType<typeof getDesktopBackendRegistry>, "prepareVoiceManagerThread">>;
  overlayStore?: Pick<
    ReturnType<typeof getDesktopOverlayStore>,
    "getVoiceManagerThread" | "setVoiceManagerThread" | "getLaunchpadDefaults" | "getThreadOverlayState"
  > & Partial<Pick<ReturnType<typeof getDesktopOverlayStore>, "setThreadAgent">>;
  listThreadIds?: () => Promise<Set<string>>;
  workspaceDir?: () => string;
};

/**
 * Resolve the Voice manager thread, creating it on first use.
 *
 * Director voice needs a home that is not whichever thread the operator
 * happens to be reading. Like the Star Map manager, it is an ordinary Codex
 * thread with the ordinary PwrAgent tool catalog; this function owns only
 * which thread that is and the workspace its instructions live in. Always
 * Codex, because live voice is a Codex App Server capability.
 */
export async function openVoiceManagerThread(
  deps: VoiceManagerDeps = {},
): Promise<OpenVoiceManagerResponse> {
  try {
    const overlayStore = deps.overlayStore ?? getDesktopOverlayStore();
    const registry = deps.registry ?? getDesktopBackendRegistry();
    const remembered = overlayStore.getVoiceManagerThread();
    if (remembered?.backend === "codex" && (await threadStillExists(remembered.threadId, deps))) {
      await refreshManagerWorkspace(deps.workspaceDir);
      const prepared = await prepareRememberedManagerThread(registry, remembered.threadId);
      if (prepared !== "needs_rotation") {
        // Only stamp overlay instructions as current when live preparation confirmed
        // the session applied (or already matched) them. Skipped-busy and failed
        // refreshes leave the previous overlay intact so the next idle open retries.
        if (prepared === "ready") {
          await syncVoiceManagerOverlayAgent(overlayStore, remembered.threadId);
        }
        await turnOffTokenMiser(remembered.threadId, deps);
        return { status: "ready", threadId: remembered.threadId, created: false };
      }
      log.info("rotating stale voice manager thread so current Factory tools and instructions are available", {
        previousThreadId: remembered.threadId,
      });
    }
    const workspace = await ensureManagerWorkspace(deps.workspaceDir);
    const defaults = await overlayStore.getLaunchpadDefaults();
    const started = await registry.startThread({
      backend: "codex",
      ...codexSettingsFrom(defaults),
      cwd: workspace,
      tokenMiserEnabled: false,
      agent: {
        name: VOICE_MANAGER_AGENT_NAME,
        instructions: VOICE_MANAGER_AGENT_INSTRUCTIONS,
        // The workspace file is the one delivery; Codex must not also send
        // this text as developer instructions.
        instructionsDelivery: "workspace-file",
      },
    });
    try {
      await registry.renameThread({
        backend: started.backend,
        threadId: started.threadId,
        name: VOICE_MANAGER_THREAD_TITLE,
      });
    } catch (error) {
      log.warn("could not title the voice manager thread", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    overlayStore.setVoiceManagerThread({ backend: started.backend, threadId: started.threadId });
    return { status: "ready", threadId: started.threadId, created: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log.warn("voice manager thread unavailable", { error: message });
    return { status: "failed", error: message };
  }
}

/** Whether a thread id is the remembered Voice manager thread. */
export function isVoiceManagerThread(
  threadId: string,
  overlayStore: Pick<ReturnType<typeof getDesktopOverlayStore>, "getVoiceManagerThread"> = getDesktopOverlayStore(),
): boolean {
  const remembered = overlayStore.getVoiceManagerThread();
  return remembered?.backend === "codex" && remembered.threadId === threadId;
}

/**
 * The launchpad's model choices carry over only when they are Codex choices:
 * a Claude model id handed to Codex would fail the start.
 */
function codexSettingsFrom(defaults: NavigationLaunchpadDefaults) {
  return {
    executionMode: defaults.executionMode,
    ...(defaults.backend === "codex"
      ? {
          model: defaults.model,
          reasoningEffort: defaults.reasoningEffort,
          serviceTier: defaults.serviceTier,
        }
      : {}),
  };
}

/**
 * Verify that a remembered Voice manager thread can actually invoke the current
 * Voice manager tool catalog (including Factory tools) and receive updated
 * instructions. Returns `"needs_rotation"` only when the active runtime cannot
 * refresh frozen creation-time dynamic tools that lack required tools.
 */
async function prepareRememberedManagerThread(
  registry: NonNullable<VoiceManagerDeps["registry"]>,
  threadId: string,
): Promise<"ready" | "needs_rotation" | "skipped_busy" | "failed"> {
  if (!registry.prepareVoiceManagerThread) return "ready";
  try {
    const result = await registry.prepareVoiceManagerThread({
      threadId,
      instructions: VOICE_MANAGER_AGENT_INSTRUCTIONS,
      requiredTools: [...VOICE_MANAGER_EAGER_TOOLS],
    });
    return result.status;
  } catch (error) {
    log.warn("could not refresh remembered voice manager thread", {
      threadId,
      error: error instanceof Error ? error.message : String(error),
    });
    return "failed";
  }
}

/**
 * Keep the remembered Voice manager's persisted overlay metadata aligned with
 * current `VOICE_MANAGER_AGENT_INSTRUCTIONS` and `instructionsDelivery: "workspace-file"`.
 * Steady-state reopens perform zero SQLite writes when the metadata already matches.
 */
async function syncVoiceManagerOverlayAgent(
  overlayStore: NonNullable<VoiceManagerDeps["overlayStore"]>,
  threadId: string,
): Promise<void> {
  if (!overlayStore.getThreadOverlayState || !overlayStore.setThreadAgent) return;
  try {
    const identity = { backend: "codex" as const, threadId };
    const overlay = await overlayStore.getThreadOverlayState(identity);
    if (overlay?.queuedAgentChange) return;
    const agent = overlay?.agent;
    if (
      agent?.name === VOICE_MANAGER_AGENT_NAME
      && agent.instructions === VOICE_MANAGER_AGENT_INSTRUCTIONS
      && agent.instructionsDelivery === "workspace-file"
    ) {
      return;
    }
    await overlayStore.setThreadAgent({
      ...identity,
      agent: {
        name: VOICE_MANAGER_AGENT_NAME,
        instructions: VOICE_MANAGER_AGENT_INSTRUCTIONS,
        instructionsDelivery: "workspace-file",
      },
    });
  } catch (error) {
    log.warn("could not sync voice manager overlay instructions", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

async function refreshManagerWorkspace(workspaceDir?: () => string): Promise<void> {
  try {
    await ensureManagerWorkspace(workspaceDir);
  } catch (error) {
    log.warn("could not refresh the voice manager instructions", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

async function ensureManagerWorkspace(workspaceDir?: () => string): Promise<string> {
  const directory = workspaceDir?.() ?? resolveActiveProfilePath(MANAGER_WORKSPACE_DIR);
  await fs.mkdir(directory, { recursive: true });
  await Promise.all(
    MANAGER_INSTRUCTION_FILES.map(async (name) =>
      await fs.writeFile(path.join(directory, name), MANAGER_AGENTS_MD, "utf8"),
    ),
  );
  return directory;
}

/**
 * The manager runs without Token Miser. Its turns are short tool chains whose
 * results it must read at once, so paging output out saves nothing and every
 * retrieval is another round trip while the operator waits on a spoken answer.
 * Managers made before this rule are switched off once; a failure only logs.
 */
async function turnOffTokenMiser(threadId: string, deps: VoiceManagerDeps): Promise<void> {
  try {
    const overlayStore = deps.overlayStore ?? getDesktopOverlayStore();
    const overlay = await overlayStore.getThreadOverlayState({ backend: "codex", threadId });
    if (overlay?.tokenMiserEnabled === false) return;
    const registry = deps.registry ?? getDesktopBackendRegistry();
    await registry.setThreadTokenMiser({ backend: "codex", threadId, enabled: false });
  } catch (error) {
    log.warn("could not turn Token Miser off for the voice manager", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * An archived manager is replaced rather than reopened. A failed lookup
 * assumes the thread is still there: silently creating a second manager on
 * every transient failure is worse than one failed start.
 */
async function threadStillExists(threadId: string, deps: VoiceManagerDeps): Promise<boolean> {
  try {
    const ids = deps.listThreadIds
      ? await deps.listThreadIds()
      : new Set(
          (await (deps.registry ?? getDesktopBackendRegistry()).listThreads({
            backend: "codex",
            callerReason: "voice-manager-thread",
          }))
            .filter((thread) => thread.archivedAt === undefined)
            .map((thread) => thread.id),
        );
    return ids.has(threadId);
  } catch (error) {
    log.warn("could not verify the remembered voice manager thread", {
      error: error instanceof Error ? error.message : String(error),
    });
    return true;
  }
}
