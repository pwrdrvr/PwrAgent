import { isDreamingBuilderKey } from "@pwragent/shared/automation-savings";
import { WorkflowEventWaits } from "./workflow-event-waits";
import { withModelProviderSlot as withConflictWorkerSlot } from "../model-provider-slot";
import { WorkflowTasks, WorkflowTurnFailed } from "./workflow-tasks";
import { previewWorkflowRun } from "./workflow-run-preview";
import { effectiveSetup } from "@pwragent/shared/workflow-setup";
import { factoryAgent, isTurnRouteSelector } from "@pwragent/shared/turn-routing";
import { isPromptValues, type PromptReceipt } from "@pwragent/shared/prompt-template";
import { checkPromptData, promptReceipt, PromptSkipped } from "../saved-prompts/prompt-template-service";
import { isLightweightHelperModel } from "@pwragent/shared/helper-models";
import { savingsRequest } from "@pwragent/shared/automation-savings";
import { deliverForge, forgeFingerprint, forgeInput, sameSelection, type ForgeDelivery } from "./forge-delivery";
import { ForgeFeedback } from "./forge-feedback";
import type { WorkflowForgeContext } from "@pwragent/owner-core/workflow-graph-engine";
import type { WorkflowDesktopRequest, WorkflowForgeEvent } from "@pwragent/shared/workflow-setup";
import type { WorkflowDelivery } from "../storage/desktop-workflow-graph-storage";
import { computeNextAutomationRunAt } from "../automations/automation-schedule";
import { checkWorkflowData, configureWorkflow, connectorNodes, redactWorkflowData } from "./workflow-setup";
import { AUTOMATION_EVALUATION_RETRY_MS } from "../automations/automation-scheduler";
import { DEFAULT_MERGE_CONFLICT_WORKFLOW, type MergeConflictWorkflowSettings } from "@pwragent/shared/contracts/settings";
import type { MergeConflictDispatch } from "../pr-status/pr-auto-dispatch";
import { withConflictWorktree } from "./merge-conflict-git";
import { findDatabaseMigrationChecker } from "./database-migration-check";
import { conflictControls } from "./merge-conflict-graph";
import { resolveConflict } from "./merge-conflict-runner";
import { correctionProjects, draftRule } from "@pwragent/owner-core/dreaming-corrections";
import { readAutomationSavings, readDreaming } from "../automation-savings/summary";
import { catalogMatches, mappedInput } from "./workflow-event-match";
import { deliveries } from "./workflow-event-adapters";
import { WorkflowEventEndpoints } from "./workflow-event-endpoint";
import { workflowEventCatalog, type WorkflowEventDelivery } from "@pwragent/shared/workflow-event-catalog";
import { eventInput, messageSource } from "./workflow-events";
import { workflowEventKey, type WorkflowInbound, type WorkflowSetup } from "@pwragent/shared/workflow-setup";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import {
  StaleWorkflowCheckpoint, WorkflowEngine, workflowSummary, suppressedScript, type WorkflowActor, type WorkflowRun,
} from "@pwragent/owner-core/workflow-graph-engine";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import {
  patchWorkflowGraph, validateWorkflowGraph, workflowCheck, workflowKey, workflowNumber, workflowObject, type WorkflowData,
} from "@pwragent/shared/workflow-graph";
import { checkAgentAccessRequest } from "../agent-tools/agent-access-ceiling";
import { isWorkflowOperation, validateWorkflowRequest, type WorkflowHandler } from "../agent-tools/pwragent-workflow-graph-agent-tools";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import { readTurnStatus } from "../app-server/backend-registry-notifications";
import { getMainLogger } from "../log";
import { isProcessAlive } from "../profile";
import { forgeReads, ScriptService } from "../scripts/script-service";
import { workflowGraphStorage } from "../storage/desktop-workflow-graph-storage";
import { recurringSpend } from "@pwragent/owner-core/dreaming-study";
import type { DreamingCandidate, DreamingRequest, DreamingResult } from "@pwragent/shared/automation-savings";
import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import { isAppServerBackendKind, type ThreadOverlayState } from "@pwragent/shared/contracts/navigation";
import { verifiedDraft, testDraft } from "./dreaming-controls";
import { correctionOffer, dreamingOffer } from "../thread-todos/dreaming-offer";
import {
  builderCards, citeDreamingKnowledge, dreamingProject, dreamingProposals, dreamingScope,
  registeredDreamingProjects, savedDreamingSources, type DreamingDirectories,
} from "./dreaming-builders";
import { dreamingBatch } from "./dreaming-corrections";
import { dreamingReflection, guidanceOffer, validateDreamingReflection } from "./dreaming-reflection";
import { correctionCards } from "./dreaming-targets";
import { dreamingCards, dreamingDecision } from "./dreaming-workflow";
import { builtinWorkflows } from "./builtin-workflows";
import { eventReceipt } from "./pr-event-workflows";
import type { WorkflowObservation, WorkflowWait as Wait } from "./workflow-evidence";

const log = getMainLogger("pwragent:workflows");
type WorkflowScheduling = {
  inboundEnabled?: () => boolean;
  available: () => boolean;
  eventsEnabled?: () => boolean;
  changed: () => void;
  legacyConflict?: () => MergeConflictWorkflowSettings | undefined;
};
type TerminalListener = (event: AgentEvent) => void;
type Observe = (actor: WorkflowActor, node: Wait) => Promise<WorkflowObservation>;

export { withConflictWorkerSlot };

export class WorkflowService {
  private readonly subscriptions = new WorkflowEventWaits();

  eventWaits(actor: WorkflowActor, event: WorkflowEventDelivery, current = () => true) {
    return this.subscriptions.deliver(actor, event, async () => {
      await this.authorize(actor);
      return !this.stopped && (this.scheduling?.eventsEnabled?.() ?? true);
    }, current);
  }

  private readonly endpoints = new WorkflowEventEndpoints(() => this.catalogEnabled(),
    (actor, event, current) => this.receiveEvent(actor, event, current));

  private readonly feedback = new ForgeFeedback();
  private stopped = false;
  private previewTail?: { key: unknown; started: boolean; result: Promise<DreamingResult> };
  private readonly active = new Map<string, WorkflowEngine>();
  private readonly terminals = new Map<string, Set<TerminalListener>>();
  private unsubscribeTerminals?: () => void;

  private readonly pending = new Map<string, {
    revision: number; reason: "checkpoint_unavailable" | "persistence_failed";
  }>();

  private readonly tasks: WorkflowTasks;

  constructor(
    private readonly host: DesktopBackendRegistry,
    private readonly observe: Observe,
    private readonly factoryAllowed: (actor: WorkflowActor) => boolean,
    private readonly canonicalize: (url: string) => string,
    private readonly store = workflowGraphStorage(builtinWorkflows),
    private readonly scripts = new ScriptService(host),
    private readonly directories: DreamingDirectories = async () => [],
  ) {
    this.tasks = new WorkflowTasks(store, host, async (actor, args) => { await this.authorize(actor, args); },
      (turn, signal) => this.wait(turn, { type: "wait", when: "turn_completed", turnId: turn.turnId }, signal),
      Date.now, (entry, previous) => {
        const { actor, taskId, status } = entry;
        const payload = { taskId, status, before: { status: previous }, after: { status }, changed: ["status"] };
        void this.publishEvent(actor, "swarm:task.updated", taskId + ":" + status, payload)
          .catch(() => log.warn("Workflow task event not admitted"));
      });
  }

  private unsubscribeEvents?: () => void;
  private scheduling?: WorkflowScheduling;

  start(scheduling?: WorkflowScheduling) {
    workflowCheck(!this.stopped, "owner stopped");
    this.scheduling = scheduling;
    this.unsubscribeEvents?.();
    const enabled = () => !this.stopped && (scheduling?.eventsEnabled?.() ?? true);
    this.unsubscribeEvents = !enabled() ? undefined : this.host.onEvent?.(({ backend, notification, federationTarget }) => {
      if (!enabled() || federationTarget?.scope === "remote" || notification.method !== "turn/completed"
        || readTurnStatus(notification.params.turn) !== "completed") return;
      const { threadId, turnId } = notification.params;
      if (!threadId || !turnId) return;
      const source = { backend, threadId, turnId };
      const selector = workflowEventKey({ kind: "turn_completed", enabled: true, input: {}, turnId });
      void this.dispatchEvents(selector, createHash("sha256").update(selector).digest("hex"), enabled, Date.now, source)
        .catch(() => log.warn("Workflow event lookup failed"));
      for (const row of this.store.setup.event(source, turnId)) {
        void this.deliver(row, Date.now, enabled).catch(() => {
          log.warn("Workflow completion binding was not admitted");
        });
      }
    });
    this.host.workflowHandler = this.handle;
    this.tasks.recover(isProcessAlive);
    const runs = this.store.recover(isProcessAlive, (id, revision, pending) => {
      log.warn("Workflow checkpoint unavailable", { id, revision, pending });
      if (pending) this.pending.set(id, { revision, reason: "checkpoint_unavailable" });
    });
    for (const run of runs) this.launch(run, this.engine(run.actor, run.forge, run.source === "inbound_message" || run.source === "event"));
  }

  stop() {
    this.stopped = true;
    this.endpoints.stop();
    this.feedback.stop();
    this.tasks.stop();
    this.unsubscribeEvents?.();
    this.scheduling = undefined;
    if (this.host.workflowHandler === this.handle) this.host.workflowHandler = undefined;
    for (const engine of this.active.values()) engine.suspend();
  }

  private draftEnvironment() {
    let catalog: ReturnType<DesktopBackendRegistry["readBackendModelOptions"]> | undefined;
    return {
      workflow: (slug: string) => this.store.get(slug),
      catalog: () => catalog ??= this.host.readBackendModelOptions("codex"),
    };
  }

  private readonly projectFor = (backend: string, threadId: string) => dreamingProject(this.host, backend, threadId);

  private reflectionOptions(projects: ReadonlySet<string>, signal: AbortSignal) {
    const store = this.host.assignedAgents?.store;
    if (!store) return;
    return {
      store, signal,
      isRegistered: (key: string) => !this.stopped && this.host.assignedAgents?.store === store && projects.has(key),
      suppressed: (keys: string[]) => this.store.savings().guidanceOutcomes(keys),
    };
  }

  private async scanDreaming(input: unknown, signal: AbortSignal) {
    const savings = this.store.savings();
    const selection = await dreamingScope(input, this.directories);
    const { scope } = selection;
    let profileSpend: DreamingCandidate[] = [];
    let ranked: ReturnType<typeof dreamingProposals> = { proposals: [], sampled: false };
    const result = await readDreaming(savings, true, undefined, rows => {
      profileSpend = recurringSpend(rows.filter(row => !row.backend && !row.threadId
        && row.source !== "tool" && row.source !== "role"));
      ranked = dreamingProposals(this.host, savings, rows, selection);
    }, this.projectFor);
    signal.throwIfAborted();
    const options = scope.projectKey && this.reflectionOptions(selection.projects, signal);
    const guidance = scope.projectKey && options ? await dreamingReflection(scope.projectKey, options) : [];
    if (guidance.length) await dreamingScope(scope, this.directories);
    signal.throwIfAborted();
    // Do not send project evidence to a classifier. Preserve the legacy
    // profile spend lane when it has no actionable local destination.
    const spend = selection.key ? [] : profileSpend;
    const report = scope.targetProjectKey ? undefined
      : await dreamingBatch(this.host, savings, Date.now(), signal, spend, scope.projectKey, selection.projects);
    const cards = [...report?.repeats ?? [], ...builderCards(ranked.proposals, scope), ...guidance.map(guidanceOffer)];
    return { result, batch: report?.inputs ?? [], cards, ranked, scope, report, guidance };
  }

  private async previewDreaming(input: unknown): Promise<DreamingResult> {
    const { result, batch, ranked, scope, report, guidance } = await this.scanDreaming(input, AbortSignal.timeout(30_000));
    const candidates = batch.map(item => "rule" in item ? {
      slug: [correctionProjects(item), draftRule(item.rule)!.replaceAll("**", "")].filter(Boolean).join(" · "),
      source: item.source, runs: item.runs, tokens: 0, micros: 0,
    } : item);
    return { ...result, preview: { ...scope, guidance, candidates: [...candidates, ...report?.recurrences ?? []],
      estimatedUsd: batch.length / 1000, coverage: report?.coverage, omittedFindings: report?.omittedFindings,
      proposals: ranked.proposals, sampled: ranked.sampled || result.preview!.sampled || !!report?.sampled } };
  }

  async dreaming(request: DreamingRequest, readTodo: (id: string) => ThreadTodo | undefined,
    viewer?: "operator"): Promise<DreamingResult> {
    const result = await this.dreamingResult(request, readTodo, viewer);
    if (viewer !== "operator") return result;
    workflowCheck(!this.stopped, "owner stopped");
    const ledger = this.store.savings();
    const reviewSources = request.action === "status" || request.action === "preview"
      ? savedDreamingSources(this.host, ledger, result.scans) : [];
    return { ...result, ...(reviewSources.length ? { reviewSources } : {}),
      evaluations: result.evaluations.length ? ledger.linkTrackedRepairs(result.evaluations) : result.evaluations };
  }

  private async dreamingResult(request: DreamingRequest, readTodo: (id: string) => ThreadTodo | undefined,
    viewer?: "operator"): Promise<DreamingResult> {
    workflowCheck(!this.stopped, "owner stopped");
    if (request.action === "preview") {
      // Serialize the entire preview, including provider reads after the
      // savings worker exits. Late callers share the next fresh snapshot.
      const { projectKey, targetProjectKey } = request;
      workflowCheck((projectKey === undefined || typeof projectKey === "string" && projectKey.length > 0)
        && (targetProjectKey === undefined || typeof targetProjectKey === "string" && targetProjectKey.length > 0),
      "Dreaming scope");
      const key = JSON.stringify([projectKey, targetProjectKey]);
      const tail = this.previewTail;
      const present = (result: DreamingResult) => viewer === "operator" && projectKey
        ? citeDreamingKnowledge(result, this.host.dreamingKnowledge, this.directories, () => !this.stopped)
        : result;
      if (tail && !tail.started && tail.key === key) return present(structuredClone(await tail.result));
      const start = () => {
        scan.started = true;
        workflowCheck(!this.stopped, "owner stopped");
        return this.previewDreaming({ projectKey, targetProjectKey });
      };
      const result = (tail?.result ?? Promise.resolve()).then(start, start).finally(() => {
        if (this.previewTail === scan) this.previewTail = undefined;
      });
      const scan = { key, started: false, result };
      this.previewTail = scan;
      return present(await result);
    }
    const savings = this.store.savings();
    if (request.action === "status") return readDreaming(savings, false, undefined, undefined, this.projectFor);
    workflowCheck(request.action === "run" || request.action === "test" || request.action === "track", "action");
    const { backend, threadId } = request.actor;
    workflowCheck(isAppServerBackendKind(backend) && typeof threadId === "string" && threadId.length > 0, "agent");
    const actor = { backend, threadId, turnId: randomUUID() };
    await this.authorize(actor);
    workflowCheck(!this.stopped, "owner stopped");
    if (request.action === "run") {
      await this.trigger(actor, "dreaming", undefined, { projectKey: request.projectKey, targetProjectKey: request.targetProjectKey });
      return readDreaming(savings, false, undefined, undefined, this.projectFor);
    }
    const { todoId } = request;
    workflowCheck(typeof todoId === "string" && todoId.length > 0, "proposal");
    const todo = readTodo(todoId);
    if (request.action === "track" && todo && isDreamingBuilderKey(todo.key)) {
      workflowCheck(todo.id === todoId, "proposal identity");
      const adoption = savings.builderAdoption(todo, actor);
      const projectKey = (todo.targetProject ?? todo.sourceProject)?.key;
      workflowCheck(projectKey, "Dreaming destination");
      await dreamingScope({ projectKey }, this.directories);
      workflowCheck(!this.stopped, "owner stopped");
      return readDreaming(savings, false, adoption, undefined, this.projectFor);
    }
    const { draft, source, slug } = await verifiedDraft(todo, actor, this.draftEnvironment());
    const test = await testDraft(draft, this.host.turnRouting);
    if (request.action === "track") {
      workflowCheck(test.passed && !this.stopped, "Test this draft before tracking.");
      return { ...await readDreaming(savings, false, { id: todoId, source, slug }, undefined, this.projectFor), test };
    }
    return { ...await readDreaming(savings, false, undefined, undefined, this.projectFor), test };
  }

  private checkDreamingAccess(actor: WorkflowActor, projectKey: unknown, tool: "dreaming_preview" | "workflow_trigger") {
    const access = this.host.assignedAgents?.store.liveAccess(actor);
    workflowCheck(!access?.tools || access.tools.includes(tool), "Dreaming is outside this role");
    const role = access?.role;
    if (role?.scope === "project") {
      // A target is the destination for profile evidence, never a scope filter.
      workflowCheck(role.projectKey && role.projectKey === projectKey, "Choose the assigned Dreaming project");
    }
    return role?.id;
  }

  private async authorize(
    actor: WorkflowActor, args: WorkflowData = {},
    snapshot?: ThreadOverlayState,
  ) {
    const mode = await this.host.resolveAgentCallerExecutionMode(snapshot ? { ...actor, overlay: snapshot } : actor);
    if (checkAgentAccessRequest(mode, { executionMode: "full-access" }) || mode !== "full-access"
      || checkAgentAccessRequest(mode, args)) {
      throw new Error("Workflow requires a full-access Agent");
    }
    const agent = snapshot ? snapshot.agent : await this.host.getThreadAgentMetadata(actor);
    if (agent) return agent.name;
    throw new Error("Workflow requires a full-access Agent");
  }

  private inboundEnabled() {
    return !this.stopped && (this.scheduling?.eventsEnabled?.() ?? true) && !!this.scheduling?.inboundEnabled?.();
  }

  private catalogEnabled() {
    return !this.stopped && !!this.scheduling && (this.scheduling.eventsEnabled?.() ?? true);
  }

  async publishEvent(actor: WorkflowActor, eventName: string, id: string, payload: WorkflowData) {
    if (!this.catalogEnabled()) return;
    workflowCheck(eventName === "swarm:task.updated" || eventName.startsWith("app.row."), "owner event");
    const [event] = deliveries({ eventName, payload }, id);
    // Owner notifications already have an authenticated origin. Resolve
    // Agent permissions only for matching waits or a candidate admission.
    await this.deliverEvent(actor, event!, () => this.catalogEnabled());
  }

  private async receiveEvent(actor: WorkflowActor, event: WorkflowEventDelivery, current: () => boolean) {
    await this.authorize(actor);
    if (current()) await this.deliverEvent(actor, event, current);
  }

  private async deliverEvent(actor: WorkflowActor, event: WorkflowEventDelivery, current: () => boolean) {
    const { eventName, fingerprint } = event;
    const selector = workflowEventKey({ kind: "event", eventName, enabled: true, input: {} });
    const rows = this.store.setup.eventCandidates(selector, actor);
    await this.eventWaits(actor, event, current);
    if (!rows.length || !current()) return;
    await this.dispatchEvents(selector, fingerprint, current, Date.now, actor, undefined, event, rows);
  }

  private async dispatchEvents(selector: string, fingerprint: string, enabled: () => boolean,
    clock: () => number, source?: WorkflowActor, message?: WorkflowInbound, event?: WorkflowEventDelivery,
    rows = this.store.setup.eventCandidates(selector, source)) {
    let failed = false;
    for (const row of rows) {
      try {
        if (!enabled()) return;
        const saved = this.store.read(row.file) as WorkflowSetup;
        // The first matching rule owns the input and cooldown. A broader
        // overlap cannot bypass its cooldown or launch a second run.
        const rule = saved.triggers?.find(candidate => candidate.enabled && workflowEventKey(candidate) === selector
          && (candidate.kind !== "event" || event && catalogMatches(candidate, event))
          && (candidate.kind !== "inbound_message" || message?.text.startsWith(candidate.prefix ?? "")));
        if (!rule) continue;
        const [backend, threadId] = JSON.parse(row.scope) as [WorkflowActor["backend"], string];
        const actor = { backend, threadId, turnId: randomUUID() };
        await this.authorize(actor);
        const engine = this.engine(actor, undefined, !!message || !!event);
        const run = this.store.setup.admitEvent(row, selector, rule, fingerprint, clock(), () => {
          if (!enabled()) return;
          const graph = this.store.get(row.slug, row.version);
          const input = rule.kind === "event" ? mappedInput(graph, rule, event!) : eventInput(graph, rule, message);
          return engine.create(graph, input, actor, saved.values,
            { source: rule.kind, setupRevision: row.revision });
        });
        if (run) this.launch(run, engine);
      } catch {
        failed = true;
        log.warn("Workflow event not admitted");
      }
    }
    if (event && failed) throw new Error("Workflow event not admitted");
  }

  readonly schedules = {
    inbound: async (event: WorkflowInbound, permitted: () => boolean, clock: () => number = Date.now) => {
      const source = messageSource(event);
      if (source) await this.dispatchEvents(source.selector, source.fingerprint,
        () => this.inboundEnabled() && permitted(), clock, undefined, source.dynamic);
    },
    next: () => this.stopped ? undefined : this.store.setup.next(),
    evaluate: (now: number, available: () => boolean, clock: () => number = () => now) => {
      const rows = this.store.setup.due(now);
      if (rows.length) return this.deliverSchedules(rows, clock, available);
    },
  };

  private async deliverSchedules(rows: WorkflowDelivery[], clock: () => number, available: () => boolean) {
    for (const row of rows) {
      if (!available() || this.stopped) return;
      try {
        await this.deliver(row, clock, available);
      } catch {
        if (this.stopped || !available()) return;
        this.store.setup.retryAfter(row, clock() + AUTOMATION_EVALUATION_RETRY_MS);
        log.warn("Workflow schedule not admitted");
      }
    }
  }

  private async deliver(row: WorkflowDelivery, clock: () => number, available: () => boolean) {
    const [backend, threadId] = JSON.parse(row.scope) as [WorkflowActor["backend"], string];
    const actor = { backend, threadId, turnId: randomUUID() };
    await this.authorize(actor);
    if (this.stopped || !available()) return;
    // Permission checks may span sleep or a wall-clock adjustment. Coalesce
    // on the original grid using admission time, and never claim early.
    const now = clock();
    if (row.next_at !== null && now < row.next_at) return;
    const engine = this.engine(actor);
    const run = this.store.setup.admitDelivery(actor, row, ({ schedule }) => computeNextAutomationRunAt(
      schedule.kind === "interval" ? { ...schedule, anchorAt: row.next_at! } : schedule, now,
    ), (saved, binding) => engine.create(this.store.get(row.slug, saved.version), binding.input, actor, saved.values,
      { setupRevision: saved.revision, source: binding.kind }));
    if (run) this.launch(run, engine);
  }

  scriptWorkbench(request: import("@pwragent/shared/script-workbench").ScriptWorkbenchRequest) {
    workflowCheck(!this.stopped, "owner stopped");
    return this.scripts.desktop(this.host, request);
  }

  async desktop(request: WorkflowDesktopRequest) {
    const { actor, operation, args } = request;
    if (operation === "workflow_run_preview") {
      workflowCheck(!this.stopped && actor && isAppServerBackendKind(actor.backend)
        && typeof actor.threadId === "string" && actor.threadId.trim(), "local Agent");
      const caller = { backend: actor.backend, threadId: actor.threadId, turnId: randomUUID() };
      await this.authorize(caller);
      const graph = this.store.get(workflowKey(args.slug), workflowNumber(args.version));
      const read = () => this.store.setup.read(caller, graph.slug, graph.version);
      const saved = read();
      workflowCheck(args.setupRevision === saved.revision, "setup conflict. Refresh before previewing.");
      const { effective } = effectiveSetup(graph.setup ?? {}, saved.values);
      const grants = () => this.host.assignedAgents?.store.tools(caller, { liveAssignment: true });
      const initial = grants();
      const allowed = initial && new Set(initial);
      const plan = await previewWorkflowRun(graph, effective, caller, this.host, this.scripts, allowed);
      await this.authorize(caller);
      const live = grants();
      const current = live && new Set(live);
      workflowCheck(allowed ? current && current.size === allowed.size && [...current].every(name => allowed.has(name))
        : !current, "access changed. Preview the workflow again.");
      workflowCheck(!this.stopped && read().revision === saved.revision, "setup changed. Refresh before previewing.");
      return plan;
    }
    if (operation === "workflow_event_endpoint") {
      workflowCheck(!this.stopped && actor && isAppServerBackendKind(actor.backend)
        && typeof actor.threadId === "string" && actor.threadId.trim(), "local Agent");
      workflowObject(args, ["action"]);
      const owner = { backend: actor.backend, threadId: actor.threadId, turnId: randomUUID() };
      return this.endpoints.configure(owner, args.action, async () => { await this.authorize(owner); });
    }
    if (operation === "workflow_receipt_check") {
      workflowCheck(actor && isAppServerBackendKind(actor.backend) && typeof actor.threadId === "string"
        && actor.threadId.trim() && typeof args.runId === "string", "local run");
      const owner = { backend: actor.backend, threadId: actor.threadId, turnId: randomUUID() };
      await this.authorize(owner);
      return !this.stopped && this.store.hasRun(owner, args.runId);
    }
    if (operation === "workflow_pr_runs") {
      workflowCheck(!this.stopped && typeof args.prKey === "string" && args.prKey.length <= 2048, "PR key");
      // Desktop-only jump list. Never trust graph inputs to establish a PR link.
      // The full run read separately reauthorizes the selected Agent.
      const runs = this.store.prRuns(args.prKey);
      const access = new Map<string, boolean>();
      for (const { actor } of runs) {
        const key = JSON.stringify(actor);
        if (access.has(key)) continue;
        try {
          await this.authorize({ ...actor, turnId: randomUUID() });
          access.set(key, true);
        } catch {
          access.set(key, false);
        }
      }
      return runs.filter(row => access.get(JSON.stringify(row.actor)));
    }
    workflowCheck(isWorkflowOperation(operation) && ["workflow_list", "workflow_get", "workflow_setup", "workflow_runs", "workflow_trigger",
      "workflow_cancel", "workflow_retry", "workflow_validate", "workflow_versions", "workflow_task_get", "workflow_task_cancel",
      "workflow_copy", "workflow_upsert", "workflow_patch_node"].includes(operation), "desktop operation");
    const publicRead = ["workflow_list", "workflow_get", "workflow_versions", "workflow_validate"].includes(operation);
    workflowCheck(publicRead || (actor && isAppServerBackendKind(actor.backend)
      && typeof actor.threadId === "string" && actor.threadId.trim()), "local Agent");
    validateWorkflowRequest(operation, args);
    return this.handle(operation, args, {
      backend: actor?.backend ?? "codex", threadId: actor?.threadId ?? "", transport: "mcp",
    });
  }

  private get tasksAvailable() {
    return isWorkflowOperation("workflow_task_get") && isWorkflowOperation("workflow_task_cancel");
  }

  private get pinsAvailable() {
    return this.scripts.supportsWorkflowPins === true;
  }

  readonly handle: WorkflowHandler = async (operation, args, caller) => {
    workflowCheck(!this.stopped, "owner stopped");
    // Retry a failed terminal write on demand if SQLite was also unavailable.
    if (operation !== "dreaming_preview"
      && (operation !== "workflow_setup" || !["read", "catalog", "validate", "preview"].includes(String(args.action)))) {
      for (const id of this.pending.keys()) this.reconcile(id);
    }
    const actor = { backend: caller.backend, threadId: caller.threadId, turnId: caller.turnId ?? randomUUID() };
    const version = args.version === undefined ? undefined : workflowNumber(args.version);
    const id = args.runId as string;
    switch (operation) {
      case "dreaming_preview": {
        await this.authorize(actor);
        const role = this.checkDreamingAccess(actor, args.projectKey, operation);
        const result = await this.dreaming({ action: "preview", projectKey: args.projectKey as string | undefined,
          targetProjectKey: args.targetProjectKey as string | undefined }, () => undefined);
        await this.authorize(actor);
        workflowCheck(!this.stopped && !caller.signal?.aborted
          && role === this.checkDreamingAccess(actor, args.projectKey, operation), "Dreaming access changed");
        const { projectKey, targetProjectKey, proposals, guidance, sampled, coverage, omittedFindings,
          estimatedUsd, candidates } = result.preview!;
        return { projectKey, targetProjectKey, proposals, guidance, sampled, coverage, omittedFindings, estimatedUsd, candidates };
      }
      case "automation_savings_summary": return readAutomationSavings(args, this.store.savings());
      case "workflow_list": return this.store.list();
      case "workflow_versions": return this.store.versions(workflowKey(args.slug));
      case "workflow_get": return redactWorkflowData(this.store.get(workflowKey(args.slug), version));
      case "workflow_validate":
        validateWorkflowGraph(args.graph, this.tasksAvailable);
        checkWorkflowData(args.graph);
        return { valid: true };
    }
    await this.authorize(actor, args);
    caller.signal?.throwIfAborted();
    workflowCheck(!this.stopped, "owner stopped");
    switch (operation) {
      case "workflow_task_get":
      case "workflow_task_cancel":
        return this.tasks.inspect(actor, args.taskId, operation === "workflow_task_cancel");
      case "workflow_task_start":
        workflowCheck(caller.turnId, "stable caller turn");
        return this.tasks.start(actor, args, caller.signal, caller.scriptRouting);
      case "workflow_runs": {
        const history = this.store.runs(actor, id, args.slug === undefined ? undefined : workflowKey(args.slug),
          savingsRequest({ days: 7, baseline: args.baseline ?? "regular" }).baseline,
          args.beforeSeq === undefined ? undefined : workflowNumber(args.beforeSeq, 10_001));
        const summary = history.runs[0];
        if (!id || summary?.exit !== "proposed" || !summary.completion) return history;
        const key = this.store.load(actor, id).frames[0]?.outputs.plan;
        const proposal = key && workflowObject(this.store.read(key)).proposal;
        return typeof proposal === "string" ? { ...history, proposal: redactWorkflowData(proposal.slice(0, 4096)) } : history;
      }
      case "workflow_setup": {
        if (args.action === "catalog") return workflowEventCatalog;
        const graph = this.store.get(workflowKey(args.slug), workflowNumber(version));
        const preview = configureWorkflow(this.store, actor, args, {
          tasks: this.tasksAvailable,
          events: this.catalogEnabled(),
          inbound_message: this.inboundEnabled(),
          schedule: this.scheduling?.available() ?? false,
          forge: this.scheduling?.eventsEnabled?.() ?? true,
          turn_completed: !!this.unsubscribeEvents && (this.scheduling?.eventsEnabled?.() ?? true),
          scriptPins: this.pinsAvailable,
        }, () => this.scheduling?.changed(), this.scheduling?.legacyConflict?.(), graph);
        if (args.action === "preview" && preview.binding?.kind === "forge" && preview.binding.event === "merge-conflict"
          && preview.effective.requireDatabaseMigrationCheck === true && graph.nodes.some(node => node.type === "tool" && node.name === "merge_conflict_push")) {
          preview.availability.databaseMigrationCheck = !!await findDatabaseMigrationChecker();
        }
        if (!this.pinsAvailable) return preview;
        try {
          const { nodes, incomplete } = connectorNodes(graph, (slug, childVersion) => this.store.get(slug, childVersion));
          const connectors = await this.scripts.connectors(actor, nodes,
            async () => (await this.host.readThreadMcpConnections(actor)).connectionIds);
          if (connectors.length) preview.connectors = connectors;
          if (incomplete) preview.connectorsUnavailable = true;
          return preview;
        } catch {
          // A setup edit may already be committed. Keep its receipt intact.
          return { ...preview, connectorsUnavailable: true };
        }
      }
      case "workflow_copy": {
        const graph = this.store.get(workflowKey(args.slug), workflowNumber(version));
        checkWorkflowData(graph);
        validateWorkflowGraph(graph, this.tasksAvailable);
        return this.store.publish({ ...graph, id: workflowKey(args.newId), slug: workflowKey(args.newSlug), version: 1 });
      }
      case "workflow_upsert":
        checkWorkflowData(args.graph);
        return this.store.publish(validateWorkflowGraph(args.graph, this.tasksAvailable));
      case "workflow_patch_node": {
        const graph = this.store.get(workflowKey(args.slug), workflowNumber(version));
        const next = patchWorkflowGraph(graph, args, this.tasksAvailable);
        checkWorkflowData(next);
        return this.store.publish(next);
      }
      case "workflow_cancel": {
        const run = this.store.load(actor, id);
        const active = this.active.get(run.id);
        workflowCheck(active, "inactive or foreign run");
        active.cancel();
        return { cancelling: id };
      }
      case "workflow_retry": {
        const run = this.store.load(actor, id);
        const from = args.from === undefined ? "entry" : args.from;
        workflowCheck(from === "entry" || from === "failed_step", "retry starting point");
        workflowCheck(run.source !== "event", "catalog events cannot be replayed manually");
        workflowCheck(run.source !== "inbound_message", "message events cannot be replayed manually");
        workflowCheck(run.forge?.event !== "merge-conflict", "unsafe retry. Merge stages require a live Forge incident.");
        const engine = this.engine(actor, run.forge);
        return this.launch(engine.retry(run, actor, from), engine);
      }
      case "workflow_trigger":
        return this.trigger(actor, workflowKey(args.slug), version, workflowObject(args.input ?? {}), args.setupRevision);
    }
  };

  private forgeEnabled() {
    return !this.stopped && (this.scheduling?.eventsEnabled?.() ?? true);
  }

  matchForge(event: WorkflowForgeEvent, project: string) {
    if (this.forgeEnabled()) return this.store.setup.matchForge(event, project);
  }

  forgeRouting() {
    workflowCheck(!this.stopped, "workflow service unavailable");
    const legacy = this.scheduling?.legacyConflict?.();
    return {
      legacy: legacy?.enabled ? legacy.workflowSlug : undefined,
      eventsEnabled: this.forgeEnabled(),
      select: this.store.setup.forgeSelection(),
      inspect: async (match: ForgeDelivery["match"], overlay: ThreadOverlayState, prKey?: string) => {
        const name = await this.authorize({ ...match.actor, turnId: randomUUID() }, {}, overlay);
        const graph = this.store.get(match.slug, match.version);
        const conflict = match.binding.event === "merge-conflict"
          && graph.nodes.some(node => node.type === "tool" && node.name.startsWith("merge_conflict_"));
        const required = conflict && graph.nodes.some(node => node.type === "tool" && node.name === "merge_conflict_push")
          && conflictControls(graph, match.values).requireDatabaseMigrationCheck;
        const migration = required ? {
          installed: !!await findDatabaseMigrationChecker(),
          previous: prKey ? this.store.previousMigrationCheck(prKey, match.actor, match.slug) : undefined,
        } : undefined;
        return { name, conflict, migration };
      },
    };
  }

  private selected({ context }: ForgeDelivery) {
    return this.matchForge(context.event, context.project);
  }

  async observeFeedback(event: ForgeDelivery) {
    const { pr, match, context } = event;
    const actor = { ...match.actor, turnId: randomUUID() };
    await this.feedback.observe({
      key: JSON.stringify([context.prKey, context.project, match.actor, match.slug, match.revision]),
      since: match.since, number: pr.number, repository: context.repository,
      call: async (name, args, signal) => {
        await this.authorize(actor);
        workflowCheck(await event.canAdmit() && sameSelection(this.selected(event), match), "review binding");
        return this.host.callScriptTool(actor, name, args, signal);
      },
      deliver: async feedback => {
        // Only acknowledge a durable run (including a duplicate). If the
        // owner or PR moved during admission, let the next scan try again.
        workflowCheck(await this.dispatchForge({ ...event, feedback }), "review admission");
      },
    });
  }

  async dispatchForge(event: ForgeDelivery) {
    const { match } = event;
    const context = event.feedback
      ? { ...event.context, feedbackRevision: event.feedback.revision }
      : event.context;
    const actor = { ...match.actor, turnId: randomUUID() };
    const engine = this.engine(actor, context);
    const run = await deliverForge(event, {
      select: () => this.selected(event),
      authorize: async () => { await this.authorize(actor); },
      prior: key => this.store.forgeRun(key),
      claim: (key, current) => this.store.admitForge(key, current, () => {
        const graph = this.store.get(match.slug, match.version);
        return engine.create(graph, forgeInput(graph, event), actor, match.values,
          { source: "forge", setupRevision: match.revision, forge: context, headSha: event.pr.headSha, prOwner: context.owner });
      }),
    });
    if (run) return this.launch(run, engine);
    // A crash can leave the Auto-fix lease open after the workflow has
    // committed. Consume that lease without refund-and-retry or a parent turn.
    const prior = this.store.forgeRun(forgeFingerprint(event));
    if (prior) return { id: prior, duplicate: true };
  }

  async runConflict(input: MergeConflictDispatch, settings: MergeConflictWorkflowSettings, event?: ForgeDelivery) {
    const { backend, threadId } = event?.match.actor ?? input;
    const actor = { backend, threadId, turnId: randomUUID() };
    let requireDatabaseMigrationCheck = false;
    if (event) {
      const { match } = event;
      const graph = this.store.get(match.slug, match.version);
      if (!graph.nodes.some(n => n.type === "tool" && n.name.startsWith("merge_conflict_"))) {
        workflowCheck(!input.recovery, "PR Late requires a conflict resolver with verified publication");
        const result = await this.dispatchForge(event);
        return result ? "Merge conflict workflow · " + match.slug + " · " + result.id : null;
      }
      requireDatabaseMigrationCheck = conflictControls(graph, match.values).requireDatabaseMigrationCheck;
      // Legacy model pins belong only to their named resolver. A new copy
      // starts from the live catalog and its own selectors.
      if (settings.workflowSlug !== match.slug) settings = DEFAULT_MERGE_CONFLICT_WORKFLOW;
      settings = { ...settings, enabled: true, workflowSlug: match.slug };
      const admit = event.canAdmit;
      const recoveryAdmission = input.recovery && input.canAdmit;
      input = { ...input, canAdmit: async () => {
        await this.authorize(actor);
        if (!await admit() || this.stopped) return false;
        // PR admission checks the owner, not the bound Agent. That Agent can
        // lose its project while the owner awaits a lease or workspace check.
        const roots = await this.host.resolveThreadFileAccessRoots(actor.backend, actor.threadId);
        if (!roots.includes(event.context.project) || (recoveryAdmission && !await recoveryAdmission())) return false;
        return !this.stopped && sameSelection(this.selected(event), match);
      } };
    }
    workflowCheck(settings.enabled && !this.stopped && await input.canAdmit(), "incident admission");
    const unavailable = new Map<string, string[]>();
    return withConflictWorktree({ ...input, requireDatabaseMigrationCheck, signRebase: Boolean(input.recovery) }, tree => resolveConflict(this.store, actor, input, tree, settings, {
      render: async (name, vars, record) => {
        const { service } = await this.host.promptTemplateOwner({
          ...actor, transport: "mcp", ...(event ? { scriptProject: event.context.project } : {}),
        }, false);
        return service.render(name, { vars, record });
      },
      ready: () => this.host.isResearchDecisionsReady(),
      model: async tier => {
        const skipped: string[] = [];
        for (const candidate of new Set([backend, "codex" as const, "claude" as const])) {
          const catalog = await this.host.readBackendModelOptions(candidate).catch(() => undefined);
          const models = catalog?.models ?? [];
          const strong = tier === "highRisk";
          const selected = models.find(m => strong ? /opus|astra|pro\b/i.test(m.id) : isLightweightHelperModel(m.id))
            ?? models.find(m => isLightweightHelperModel(m.id) !== strong) ?? models[0];
          if (!selected) {
            skipped.push(candidate + " has no available models");
            continue;
          }
          unavailable.set(candidate + "/" + selected.id, skipped);
          const effort = strong ? "high" : "low";
          const efforts = selected.reasoningEfforts ?? catalog?.reasoningEfforts;
          return { backend: candidate, model: selected.id,
            reasoningEffort: selected.supportsReasoning && efforts?.includes(effort) ? effort : undefined };
        }
        throw new Error("No available resolver model");
      },
      invoke: (args, signal) => this.host.callScriptTool(actor, "decisions_invoke", args, signal),
      notice: (id, text) => this.host.recordWorkflowCompletion(input, id, text),
      turn: async (model, role, prompt, signal, accepted, selector, routed) => {
        const routing = { callerKind: "workflow", role, stepKind: role, selector, provenance: "forge",
          projectKey: "directory:" + (event?.context.project ?? input.cwd) };
        const target = await this.host.turnRouting?.handoff(routing, model.backend, model) ?? model;
        const skipped = unavailable.get(model.backend + "/" + model.model);
        const automationRunId = randomUUID();
        return withConflictWorkerSlot(this.host, target.backend, automationRunId, signal, async bindProviderSlot => {
          const recovery = input.recovery;
          const highRisk = role === "high-risk-resolver";
          if (recovery) {
            workflowCheck(target.backend === model.backend && target.model === model.model
              && target.reasoningEffort === model.reasoningEffort
              && !("routedApiKeyId" in target && target.routedApiKeyId !== undefined)
              && (!highRisk || !isLightweightHelperModel(model.model)), "attested resolver model");
          }
          workflowCheck(await input.canAdmit(), "worker admission");
          signal.throwIfAborted();
          const result = await this.terminal(automationRunId, signal, "worker", async () => {
            const turn = await this.host.startAutomationHeadlessTurn({
              ...target, agentBackend: backend, agentThreadId: threadId, cwd: tree.cwd, input: [{ type: "text", text: prompt }],
              automationRunId, bindProviderSlot, automationName: "Merge conflict " + role, suppressBindingBroadcast: true,
              factoryPin: recovery && {
                model: model.model, reasoningEffort: model.reasoningEffort, worktreePath: tree.cwd,
                authorize: async () => {
                  signal.throwIfAborted();
                  workflowCheck(await input.canAdmit(), "worker admission");
                  await recovery.admitTurn(model.model, model.backend, highRisk);
                  signal.throwIfAborted();
                },
              },
              routing,
            });
            const child = { backend: turn.backend, threadId: turn.headlessThreadId, turnId: turn.turnId };
            routed?.(turn.effectiveModel ?? { ...target, model: target.model ?? model.model }, skipped);
            accepted(child);
            return child;
          }, ({ notification }) => {
            if (notification.method !== "thread/turnQueue/updated") return;
            const p = notification.params;
            if (p.automationRunId !== automationRunId || p.status !== "terminal") return;
            workflowCheck(p.terminalStatus === "turn/completed" && !p.errorMessage, "turn outcome");
            return { text: p.finalText ?? "" };
          });
          return String(result.text);
        });
      },
    }, this.active, event ? {
      version: event.match.version, revision: event.match.revision, values: event.match.values,
      input: forgeInput(this.store.get(event.match.slug, event.match.version), event),
      runScript: (slug, data, signal, pin) => this.scripts.workflow(actor, slug, data, signal, pin, undefined, event.context),
    } : undefined));
  }

  private async trigger(actor: WorkflowActor, slug: string, version: number | undefined, input: WorkflowData,
    expectedRevision?: unknown) {
    if (slug === "dreaming") {
      const role = this.checkDreamingAccess(actor, input.projectKey, "workflow_trigger");
      const { scope } = await dreamingScope(input, this.directories);
      workflowCheck(!this.stopped, "owner stopped");
      workflowCheck(this.checkDreamingAccess(actor, scope.projectKey, "workflow_trigger") === role, "Dreaming access changed");
      if (version !== 1) input = { scope };
      else workflowCheck(!Object.keys(scope).length, "Version 1 does not support project selection");
    }
    const engine = this.engine(actor);
    const graph = this.store.get(slug, version);
    workflowCheck(!graph.nodes.some(n => n.type === "tool" && n.name.startsWith("merge_conflict_")),
      "merge stages require a live Forge incident");
    const saved = this.store.setup.read(actor, slug, graph.version);
    workflowCheck(expectedRevision === undefined || expectedRevision === saved.revision, "setup conflict. Refresh before running.");
    const run = engine.create(graph, input, actor, saved.values, { source: "manual", setupRevision: saved.revision });
    return this.launch(run, engine);
  }

  private launch(run: WorkflowRun, engine: WorkflowEngine) {
    this.active.set(run.id, engine);
    void engine.drive(run).then(result => {
      if (result.status !== "succeeded" || !result.completion) return;
      try {
        this.host.recordWorkflowCompletion(run.forge?.owner ?? run.actor, run.id, result.completion);
      } catch {
        log.warn("Workflow receipt available in run history only", { id: run.id });
      }
    }).catch((error: unknown) => {
      if (error instanceof StaleWorkflowCheckpoint) return;
      log.warn("Workflow persistence failed", { id: run.id, revision: run.revision });
      this.pending.set(run.id, { revision: run.revision, reason: "persistence_failed" });
      this.reconcile(run.id);
    }).finally(() => this.active.delete(run.id));
    return workflowSummary(run);
  }

  private reconcile(id: string) {
    const { revision, reason } = this.pending.get(id)!;
    try {
      this.store.failActive(id, revision, reason);
      this.pending.delete(id);
    } catch {
      log.warn("Workflow terminal write pending", { id, revision });
    }
  }

  private engine(actor: WorkflowActor, forge?: WorkflowForgeContext, inbound = false) {
    return new WorkflowEngine(this.store, {
      completion: run => eventReceipt(run, this.store),
      now: Date.now,
      sleep: (ms, signal) => sleep(ms, undefined, { signal }),
      subscribe: (event, receive) => this.subscriptions.subscribe(actor, event, receive),
      gate: async (node, signal) => {
        await this.authorize(actor);
        signal.throwIfAborted();
        if (node.type === "approval") {
          // Always ask. A graph cannot declare standing Factory authority.
          const allowed = () => node.authority !== "factory" || this.factoryAllowed(actor);
          workflowCheck(allowed(), "Factory authority");
          const answer = await this.host.workflowApproval(actor, node.message, signal);
          if (answer === "approved") {
            // Approvals can outlive the trigger turn and the original owner.
            await this.authorize(actor);
            signal.throwIfAborted();
            workflowCheck(allowed(), "Factory authority");
          }
          return answer;
        }
        return this.wait(actor, node, signal);
      },
      journaled: true,
      action: this.tasks.wrap(actor, forge, async (node, args, signal, accepted, step, origin, reportSpend, _receipt, reportRoute, journal, submitting) => {
        await this.authorize(actor, args);
        signal.throwIfAborted();
        let latest: PromptReceipt | undefined;
        const record = (receipt: PromptReceipt) => {
          latest = receipt;
          signal.throwIfAborted();
          if (origin.itemIndex !== undefined) receipt.itemIndex = origin.itemIndex;
          (step.prompts ??= []).push(receipt);
        };
        switch (node.type) {
          case "script": {
            if (inbound || origin.capabilityFree) {
              workflowCheck(this.pinsAvailable && node.pin && !node.inference, "message script pin");
              return this.scripts.workflow(actor, node.slug, args, signal, node.pin, undefined, undefined, undefined, undefined, true);
            }
            workflowCheck(!node.pin || this.pinsAvailable, "script revision pinning unavailable");
            let input = args;
            let offer: { cards: Awaited<ReturnType<WorkflowService["scanDreaming"]>>["cards"];
              openKeys: string[]; sampled: boolean } | undefined;
            if (node.slug === "dreaming-scan" && step.slug === "dreaming") {
              const started = Date.now();
              const scan = await this.scanDreaming(step.version === 1 ? {} : args.scope, signal);
              signal.throwIfAborted();
              this.store.savings().finishStudies(scan.result.evaluations, started);
              if (step.version !== 1) {
                offer = {
                  cards: scan.cards,
                  openKeys: scan.ranked.proposals.filter(p => p.status === "open").map(p => p.key),
                  sampled: scan.ranked.sampled || scan.result.preview!.sampled || !!scan.report?.sampled,
                };
              }
              input = { signals: scan.batch };
            } else if (node.slug === "dreaming-scan") {
              const savings = this.store.savings();
              const { preview } = await readDreaming(savings, true, undefined, undefined, this.projectFor);
              signal.throwIfAborted();
              input = { signals: preview!.candidates };
            }
            if (node.slug === "workflow-preflight") {
              workflowCheck(typeof args.prUrl === "string" && args.prUrl, "PR URL");
              const { pr } = await this.observe(actor, {
                type: "wait", when: "ci_passed", prUrl: args.prUrl,
              });
              workflowCheck(pr, "selected PR attachment");
              input = workflowObject(await this.host.workflowGitState(actor.backend, actor.threadId, pr));
            }
            const output = await this.scripts.workflow(actor, node.slug, input, signal, node.pin,
              node.inference === "bounded" ? reportSpend : undefined, forge, record, reportRoute, false, journal);
            if (latest?.skipped) return suppressedScript;
            if (offer) {
              const { inputs, count } = workflowObject(output);
              const buildCount = offer.cards.length;
              return { inputs, ...offer, buildCount, legacyCount: count, count: Number(count) + buildCount };
            }
            if (node.slug !== "dreaming-select") return output;
            const drafts = await dreamingCards(output, actor, this.draftEnvironment());
            if (step.slug !== "dreaming") return drafts;
            const corrections = await correctionCards(output, this.host, actor, signal);
            return { cards: [...drafts.cards, ...corrections] };
          }
          case "decision": {
            const request = step.slug === "dreaming" && step.node === "classify"
              ? dreamingDecision(args.inputs) : args;
            return this.host.callScriptTool(actor, "decisions_invoke", request, signal);
          }
          case "tool":
            workflowCheck(!node.name.startsWith("merge_conflict_"), "owner-only merge stage");
            if (step.slug === "dreaming" && step.node === "offer" && node.name === "add_todo") {
              const { evidence, ...card } = args;
              const savings = this.store.savings();
              const key = String(card.key);
              if (/^correction-[a-f0-9]{64}$/.test(key)) {
                const { root, todoId, at } = workflowObject(evidence, ["root", "todoId", "at"]);
                workflowCheck(typeof root === "string" && typeof todoId === "string" && typeof at === "number"
                  && card.action === null && (card.project === null || typeof card.project === "string"), "Repeat review");
                const project = card.project;
                const deliverable = async () => {
                  const registered = project === null || (await registeredDreamingProjects(this.directories, project)).has(project);
                  signal.throwIfAborted();
                  return registered && savings.canOfferRepeat(actor);
                };
                if (!await deliverable()) return { skipped: true, omitted: true };
                if (!savings.repeatAvailable(key, root, todoId, at)) return { duplicate: true };
                try {
                  const citations = this.store.dreamingReviewCitations(actor, origin.runId, key);
                  await correctionOffer.run({
                    actor, key, claim: id => savings.claimRepeat(key, root, todoId, at, id),
                    delivery: { runId: origin.runId, root, projectKey: project ?? undefined, citations },
                  }, () => this.host.callScriptTool(actor, node.name, {
                    key, title: card.title, detail: card.detail, ...(project ? { project } : {}),
                  }, signal));
                } catch (error) {
                  signal.throwIfAborted();
                  if (!await deliverable()) return { skipped: true, omitted: true };
                  if (!savings.repeatAvailable(key, root, todoId, at)) return { duplicate: true };
                  throw error;
                }
                return { offered: true };
              }
              if (/^reflection-[a-f0-9]{16}$/.test(key)) {
                const projectKey = card.project;
                workflowCheck(typeof projectKey === "string", "Guidance requires a registered project");
                const { projects } = await dreamingScope({ projectKey }, this.directories);
                const options = this.reflectionOptions(projects, signal);
                const { digest } = workflowObject(evidence, ["digest"]);
                workflowCheck(options && typeof digest === "string", "Guidance unavailable");
                const fresh = await validateDreamingReflection(projectKey, { key, digest }, options);
                if (!fresh) return { skipped: true };
                await dreamingScope({ projectKey }, this.directories);
                signal.throwIfAborted();
                if (!options.isRegistered(projectKey) || savings.guidanceOutcomes([key]).size) return { skipped: true };
                const { title, detail } = guidanceOffer(fresh);
                await correctionOffer.run({ actor, key, delivery: { runId: origin.runId, projectKey } },
                  () => this.host.callScriptTool(actor, node.name, { key, project: projectKey, title, detail }, signal));
                return { offered: true };
              }
              if (savings.builderOutcomes([key]).length) return { duplicate: true };
              await dreamingScope({ projectKey: card.project }, this.directories);
              signal.throwIfAborted();
              await dreamingOffer.run({ actor, card, evidence }, () => this.host.callScriptTool(actor, node.name, card, signal));
              return { offered: true };
            }
            if (step.slug === "dreaming" && step.node === "review" && node.name === "add_todo") {
              // Scope comes from the admitted scan, never the classifier or the delivering Agent.
              const { scope, ...card } = args;
              args = card;
              if (typeof card.key === "string" && card.key.startsWith("correction-")) {
                if (this.store.savings().correctionOutcomes([card.key]).length) return { duplicate: true };
                delete card.action;
                if (step.version !== 1) {
                  const { projectKey } = workflowObject(scope);
                  if (projectKey !== undefined) {
                    await dreamingScope({ projectKey }, this.directories);
                    signal.throwIfAborted();
                    card.project = projectKey;
                  }
                  const citations = this.store.dreamingReviewCitations(actor, origin.runId, card.key);
                  return correctionOffer.run({ actor, key: card.key, delivery: { runId: origin.runId, citations } },
                    () => this.host.callScriptTool(actor, node.name, card, signal));
                }
              }
            }
            if (node.name === "start_review") return this.review(actor, args, signal, accepted);
            if (forge && forgeReads.has(node.name)) args = { ...args, repository: forge.repository };
            if (node.name.startsWith("prompt_template_")) {
              const output = await this.host.callScriptTool(actor, node.name, args, signal, {
                scriptProject: forge?.project, capabilities: { tools: [node.name] },
              });
              if (node.name === "prompt_template_render") {
                const { receipt } = output as { receipt: PromptReceipt };
                record(receipt);
              }
              return output;
            }
            return this.host.callScriptTool(actor, node.name, args, signal);
          case "agent_turn": {
            const recheck = () => {
              signal.throwIfAborted();
              if (!origin.taskId) return;
              const task = this.store.task(actor, origin.taskId);
              workflowCheck(task.status === "dispatching" && task.deadline > Date.now(), "task no longer active");
            };
            const { service } = await this.host.promptTemplateOwner({
              ...actor, transport: "mcp", ...(forge ? { scriptProject: forge.project } : {}),
            }, true);
            const vars = args;
            workflowCheck(isPromptValues(vars), "prompt variables");
            let prompt: string;
            try {
              if (node.template !== undefined) {
                const allowed = this.host.assignedAgents?.store.tools(actor, { liveAssignment: true });
                workflowCheck(!allowed || allowed.includes("prompt_template_render"), "prompt tool grant");
                prompt = await service.render(node.template, { vars, record });
              } else {
                checkPromptData(node.prompt);
                prompt = node.prompt;
                record(promptReceipt(prompt));
              }
              const assigned = this.host.assignedAgents;
              const agent = node.target?.agent ?? factoryAgent(node.selection?.worker);
              if (agent) {
                workflowCheck(assigned, "assigned agent service");
                const receipt = latest;
                return await assigned.dispatch(actor, agent, prompt, vars, "workflow", signal, node.template, undefined,
                  { origin, accepted, recheck, submitting, forgeProject: forge?.project, prompt: receipt }, node.selection, reportRoute);
              }
            } catch (error) {
              if (error instanceof PromptSkipped) return { skipped: true };
              throw error;
            }
            const assigned = this.host.assignedAgents;
            const cwd = forge?.project ?? await this.host.resolveThreadWorkspaceCwd(actor.backend, actor.threadId);
            workflowCheck(cwd, "workspace");
            signal.throwIfAborted();
            const automationRunId = origin.taskId ?? randomUUID();
            const role = node.role && isTurnRouteSelector(node.role) ? node.role : undefined;
            const routing = { callerKind: "workflow", role, stepKind: role ?? "agent_turn", selector: node.selector,
              provenance: forge ? "forge" : this.host.currentTurnInputSource?.(actor) ?? "unknown", projectKey: "directory:" + cwd };
            const serviceRouting = this.host.turnRouting;
            const model = await (async () => {
              if (node.selection) {
                workflowCheck(serviceRouting, "turn routing unavailable");
                return serviceRouting.prepareSelection(routing, {
                  backend: actor.backend, callerKind: routing.callerKind, stepKind: routing.stepKind,
                  projectKey: routing.projectKey, provenance: routing.provenance,
                }, node.selection, reportRoute);
              }
              workflowCheck(node.backend, "worker backend");
              return node.selector && await serviceRouting?.handoff(routing, node.backend, node, undefined, reportRoute) || node;
            })();
            const selected = serviceRouting?.hasSelection?.(routing);
            const authorize = async () => {
              await this.authorize(actor, args);
              if (forge) {
                const roots = await this.host.resolveThreadFileAccessRoots(actor.backend, actor.threadId);
                workflowCheck(roots.includes(forge.project), "Forge project outside worker scope");
              } else {
                workflowCheck(await this.host.resolveThreadWorkspaceCwd(actor.backend, actor.threadId) === cwd, "worker workspace changed");
              }
              signal.throwIfAborted();
              if (selected) recheck();
            };
            let child: WorkflowActor | undefined;
            const startedAt = Date.now();
            const execute = (bindProviderSlot?: (threadId: string) => void) => this.terminal(automationRunId, signal, forge ? "worker" : "step", async () => {
              const turn = await this.host.startAutomationHeadlessTurn({
                backend: model.backend, agentBackend: actor.backend, agentThreadId: actor.threadId, cwd,
                input: [{ type: "text", text: prompt }], model: model.model, reasoningEffort: model.reasoningEffort, serviceTier: model.serviceTier,
                automationRunId, bindProviderSlot, automationName: "Workflow " + (node.role ?? step.node), suppressBindingBroadcast: true,
                ...(origin.taskId ? { persistWorkflowTurn: true } : {}),
                ...(selected ? { workflowAdmission: { signal, authorize, submitting } } : {}),
                routing,
              });
              const target = { backend: model.backend, threadId: turn.headlessThreadId, turnId: turn.turnId };
              const record = () => accepted(target, turn.effectiveModel);
              if (assigned) {
                assigned.store.start({ parent: actor, child: target, workflow: origin, title: node.template ?? "Workflow turn", roleSlug: node.role,
                  model: turn.effectiveModel?.model ?? model.model, agentMode: "isolated",
                  navigable: !!origin.taskId || (model.backend !== "codex" && model.backend !== "claude"),
                  status: "running", startedAt }, record);
              } else {
                record();
              }
              child = target;
              return target;
            }, ({ backend, notification }) => {
              if (backend !== model.backend || notification.method !== "thread/turnQueue/updated") return;
              const p = notification.params;
              if (p.automationRunId !== automationRunId || p.status !== "terminal") return;
              workflowCheck(p.terminalStatus === "turn/completed" && !p.errorMessage, "turn outcome");
              return { text: p.finalText ?? "", turnId: p.turnId };
            });
            try {
              const output = forge || selected
                ? await withConflictWorkerSlot(this.host, model.backend, automationRunId, signal, async bind => {
                  // The same slot and step reservation cover at most one accepted turn.
                  await authorize();
                  return execute(bind);
                })
                : await execute();
              if (child) assigned?.store.finish(child, "completed");
              return output;
            } catch (error) {
              if (child && signal.reason !== "shutdown") {
                const status = signal.reason === "timeout" ? "timeout" : signal.aborted ? "cancelled" : "failed";
                assigned?.store.finish(child, status);
              }
              throw error;
            }
          }
        }
      }),
    });
  }

  private wait(actor: WorkflowActor, node: Wait, signal: AbortSignal): Promise<"ok" | WorkflowData> {
    return new Promise((resolve, reject) => {
      // Subscribe before taking the snapshot, including during restart catch-up.
      let reading = false;
      let dirty = false;
      const refresh = async () => {
        if (reading) {
          dirty = true;
          return;
        }
        reading = true;
        do {
          dirty = false;
          const { state, pr } = await this.observe(actor, node);
          if (dirty) continue;
          if (state === "satisfied") {
            if (node.workspaceHead) {
              workflowCheck(pr?.headSha && pr.baseRefName && (!node.headSha || node.headSha === pr.headSha)
                && (!node.baseRefName || node.baseRefName === pr.baseRefName), "PR changed");
              resolve({ prUrl: pr.url, headSha: pr.headSha, baseRefName: pr.baseRefName });
            } else resolve("ok");
          }
          if (state === "failed") reject(new WorkflowTurnFailed("Prerequisite failed"));
        } while (dirty && !signal.aborted);
        reading = false;
      };
      const unsubscribe = this.host.onEvent(({ backend, notification, federationTarget }) => {
        if (federationTarget?.scope === "remote") return;
        if (node.when === "turn_completed") {
          if (backend !== actor.backend || (notification.method !== "turn/completed"
            && notification.method !== "turn/failed" && notification.method !== "turn/cancelled")
            || notification.params.threadId !== actor.threadId || notification.params.turnId !== node.turnId) return;
          if (notification.method !== "turn/completed") return reject(new WorkflowTurnFailed("Prerequisite failed"));
          const status = readTurnStatus(notification.params.turn);
          if (status === "completed") return resolve("ok");
          if (status === "interrupted" || status === "cancelled" || status === "failed") {
            return reject(new WorkflowTurnFailed("Prerequisite failed"));
          }
        } else if (notification.method === "pullRequest/status/updated") {
          const pr = notification.params.pr;
          if (node.prUrl && pr && typeof pr === "object" && "url" in pr && typeof pr.url === "string"
            && this.canonicalize(pr.url) !== this.canonicalize(node.prUrl)) return;
        } else if (notification.method !== "thread/pullRequests/updated"
          || backend !== actor.backend || notification.params.threadId !== actor.threadId) return;
        void refresh().catch(reject);
      });
      signal.addEventListener("abort", unsubscribe, { once: true });
      void refresh().catch(reject);
    });
  }

  private async review(actor: WorkflowActor, args: WorkflowData, signal: AbortSignal, accepted: (target: WorkflowActor) => void) {
    const { base, prUrl, headSha, baseRefName } = workflowObject(args, ["base", "prUrl", "headSha", "baseRefName"]);
    workflowCheck(typeof base === "string" && base.length, "review base");
    let expected: { prUrl: string; headSha: string; baseRefName: string } | undefined;
    if (prUrl !== undefined || headSha !== undefined || baseRefName !== undefined) {
      workflowCheck(typeof prUrl === "string" && prUrl && typeof headSha === "string" && headSha
        && typeof baseRefName === "string" && baseRefName, "review target");
      workflowCheck(base === baseRefName || base.slice(base.indexOf("/") + 1) === baseRefName, "review base changed");
      expected = { prUrl, headSha, baseRefName };
    }
    return this.terminal(JSON.stringify([actor.backend, actor.threadId]), signal, "step", async () => {
      const review = await this.host.workflowReview(actor, base, signal, expected);
      // Managed review usage is published under the parent backend.
      accepted({ backend: actor.backend, threadId: review.reviewThreadId, turnId: review.turnId });
      return { backend: review.backend, threadId: review.reviewThreadId, turnId: review.turnId };
    }, ({ backend, notification }, turnId) => {
      if (backend !== actor.backend || (notification.method !== "item/completed"
        && notification.method !== "turn/failed" && notification.method !== "turn/cancelled")
        || notification.params.threadId !== actor.threadId || notification.params.turnId !== turnId) return;
      workflowCheck(notification.method === "item/completed", "review outcome");
      const item = workflowObject(notification.params.item);
      if (item.type !== "exitedReviewMode") return;
      const data = workflowObject(item.data);
      workflowCheck(!data.couldNotRun, "review unavailable");
      if (expected) {
        const snapshot = workflowObject(workflowObject(data.context).pullRequestSnapshot);
        const pr = workflowObject(snapshot.pullRequest);
        workflowCheck(snapshot.headCommit === expected.headSha && typeof pr.url === "string"
          && this.canonicalize(pr.url) === this.canonicalize(expected.prUrl)
          && pr.baseRefName === expected.baseRefName, "review target changed");
      }
      const { findings, overall_correctness: verdict } = workflowObject(data.reviewOutput);
      workflowCheck(Array.isArray(findings) && (findings.length || verdict === "patch is correct"), "review verdict");
      return { openFindings: findings.length, findings };
    });
  }

  // Headless launches have a unique run ID before dispatch. Review turn IDs
  // arrive with admission, so scope their early events to the parent thread.
  private listenForTerminal(key: string, listener: TerminalListener) {
    const group = this.terminals.get(key) ?? new Set<TerminalListener>();
    group.add(listener);
    this.terminals.set(key, group);
    this.unsubscribeTerminals ??= this.host.onEvent((event) => {
      if (event.federationTarget?.scope === "remote") return;
      const { notification } = event;
      let route: string;
      if (notification.method === "thread/turnQueue/updated") {
        const { automationRunId, status } = notification.params;
        if (status !== "terminal" || typeof automationRunId !== "string") return;
        route = automationRunId;
      } else {
        if (notification.method === "item/completed") {
          const item = notification.params.item;
          if (!item || typeof item !== "object" || !("type" in item) || item.type !== "exitedReviewMode") return;
        } else if (notification.method !== "turn/failed" && notification.method !== "turn/cancelled") return;
        route = JSON.stringify([event.backend, notification.params.threadId]);
      }
      this.terminals.get(route)?.forEach((receive) => receive(event));
    });
    return () => {
      if (!group.delete(listener)) return;
      if (!group.size) this.terminals.delete(key);
      if (!this.terminals.size) {
        this.unsubscribeTerminals?.();
        this.unsubscribeTerminals = undefined;
      }
    };
  }

  private async terminal(
    key: string, signal: AbortSignal, lifetime: "worker" | "step", start: () => Promise<WorkflowActor>,
    result: (event: AgentEvent, turnId: string) => WorkflowData | undefined,
  ) {
    const early: AgentEvent[] = [];
    const pending: { target?: WorkflowActor } = {};
    let settled = false;
    const terminal = Promise.withResolvers<WorkflowData>();
    const observe = (event: AgentEvent) => {
      if (settled) return;
      if (!pending.target) {
        if (early.length === 64) early.shift();
        early.push(event);
        return;
      }
      try {
        const value = result(event, pending.target.turnId);
        if (value) {
          settled = true;
          if (signal.aborted) terminal.reject(signal.reason);
          else terminal.resolve(value);
        }
      } catch (error) {
        settled = true;
        terminal.reject(signal.aborted ? signal.reason : error);
      }
    };
    const unsubscribe = this.listenForTerminal(key, observe);
    const stop = () => {
      if (pending.target && !settled) {
        if (signal.reason === "shutdown" && lifetime === "step") {
          settled = true;
          terminal.reject(signal.reason);
          return;
        }
        void this.host.interruptTurn(pending.target).catch(() => {
          log.warn("Workflow interrupt failed.");
        });
        // Ordinary steps report timeout to lineage immediately. A Forge
        // worker owns a slot until its terminal event, even if interrupted.
        if (lifetime === "step") {
          settled = true;
          terminal.reject(signal.reason);
        }
      }
    };
    signal.addEventListener("abort", stop, { once: true });
    try {
      signal.throwIfAborted();
      pending.target = await start();
      for (const event of early) observe(event);
      if (signal.aborted) stop();
      early.length = 0;
      return await terminal.promise;
    } finally {
      signal.removeEventListener("abort", stop);
      unsubscribe();
    }
  }
}
