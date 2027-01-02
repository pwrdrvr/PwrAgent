import { createHash, randomUUID } from "node:crypto";
import { withAcpReplayReadScope } from "../diagnostics/acp-replay-diagnostics";
import { canonicalJson } from "@pwragent/shared/openai-decisions";
import { factoryAgent } from "@pwragent/shared/turn-routing";
import { suppressedScript, WorkflowTaskCancelled, WorkflowTaskTimeout, workflowStepId } from "@pwragent/owner-core/workflow-graph-engine";
import type {
  WorkflowAccounting, WorkflowActor, WorkflowForgeContext, WorkflowPorts, WorkflowRequest,
} from "@pwragent/owner-core/workflow-graph-engine";
import { isAppServerBackendKind } from "@pwragent/shared/contracts/navigation";
import { finalTurnOutputText } from "@pwragent/shared/turn-output";
import { WorkflowReadFailed, workflowCheck, workflowKey, workflowNumber, workflowObject, type WorkflowData } from "@pwragent/shared/workflow-graph";
import type { WorkflowTaskDetail, WorkflowTaskStatus } from "@pwragent/shared/workflow-setup";
import { getMainLogger } from "../log";
import { workflowScriptJournal, type ScriptJournal } from "./workflow-script-journal";
import type { ScriptPolicy } from "../scripts/script-access";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import { assistantOutputForTurn } from "../app-server/thread-transcript-helpers";
import type { WorkflowEntry, WorkflowGraphStore } from "../storage/desktop-workflow-graph-storage";

type Submitting = (pending: boolean) => void;
type TaskAction = (...args: [...Parameters<WorkflowPorts["action"]>, journal?: ScriptJournal, submitting?: Submitting]) => ReturnType<WorkflowPorts["action"]>;
type Start = (signal: AbortSignal, accepted: (turn: WorkflowActor, effective?: WorkflowRequest["effective"]) => void,
  redirect: (todoId?: string) => void, entry: WorkflowEntry, submitting: Submitting) => Promise<unknown>;
type Active = { stop: AbortController; result: Promise<WorkflowEntry>; handle: Promise<WorkflowEntry> };

function detail(entry: WorkflowEntry): WorkflowTaskDetail {
  const { taskId, status, runId, stepId, iteration, itemIndex, version, deadline, turn, redirectedToTodo, todoId } = entry;
  const trace = entry.evidence?.routes?.at(-1)?.trace;
  return { taskId, status, runId, stepId, iteration, itemIndex, version, deadline, turn, redirectedToTodo, todoId,
    ...(trace ? { modelRoute: trace } : {}) };
}

function ended(status: WorkflowTaskStatus) {
  return status !== "dispatching" && status !== "running";
}

export class WorkflowTurnFailed extends Error {}

class UnconfirmedTurn extends Error {
  constructor(readonly mayBeRunning: boolean) { super("Worker outcome unavailable"); }
}

export class WorkflowTasks {
  private readonly deadlines = new Map<string, NodeJS.Timeout>();
  private readonly active = new Map<string, Active>();
  private readonly scriptAdmissions = new Map<string, {
    parent: WorkflowEntry;
    labelId: string;
    listener: (turn: WorkflowActor, taskId: string) => void;
  }>();

  constructor(
    private readonly store: WorkflowGraphStore,
    private readonly host: DesktopBackendRegistry,
    private readonly authorize: (actor: WorkflowActor, args?: WorkflowData) => Promise<void>,
    private readonly wait: (turn: WorkflowActor, signal: AbortSignal) => Promise<unknown>,
    private readonly now = Date.now,
    private readonly onTransition?: (entry: WorkflowEntry, previous: WorkflowTaskStatus) => void,
  ) {}

  private transition(entry: WorkflowEntry, status: WorkflowTaskStatus, patch: Partial<WorkflowEntry>, admitted?: () => void) {
    let changed = false;
    const next = this.store.transitionTask(entry, status, patch, () => {
      changed = true;
      admitted?.();
    });
    if (changed && next.kind !== "action" && entry.status !== next.status) this.onTransition?.(next, entry.status);
    return next;
  }

  stop() {
    for (const timer of this.deadlines.values()) clearTimeout(timer);
    this.deadlines.clear();
    for (const active of this.active.values()) active.stop.abort("shutdown");
  }

  recover(alive: (pid: number) => boolean) {
    for (const entry of this.store.pendingTasks(alive)) {
      if (entry.kind === "action" && entry.script && this.store.canResumeScript(entry)) continue;
      if (entry.scriptTask && entry.scriptParent && this.store.canResumeScript(entry)
        && this.store.scriptHandoff(entry.actor, entry.taskId)) continue;
      if (entry.status === "dispatching" || entry.kind === "action") {
        this.transition(entry, "unknown", {});
      } else if (entry.deadline <= this.now() || entry.detached || entry.kind === "handoff") {
        this.watch(entry);
      } else {
        // A missing or damaged run checkpoint must not disable the deadline
        // of an already admitted worker. Normal recovery takes over in watch.
        const timer = setTimeout(() => {
          this.deadlines.delete(entry.taskId);
          try {
            this.inspect(entry.actor, entry.taskId, true);
          } catch {
            getMainLogger("pwragent:workflows").warn("Unable to expire recovered task");
          }
        }, entry.deadline - this.now());
        this.deadlines.set(entry.taskId, timer.unref());
      }
    }
  }

  inspect(actor: WorkflowActor, id: unknown, cancel: boolean) {
    workflowCheck(typeof id === "string", "task ID");
    let entry = this.store.task(actor, id);
    workflowCheck(entry.kind !== "action", "task");
    const expired = this.now() >= entry.deadline;
    if (!cancel && expired && !ended(entry.status)) return detail({ ...entry, status: "timeout" });
    if (cancel && !ended(entry.status)) {
      const active = this.active.get(entry.taskId);
      const status = expired ? "timeout" : "cancelled";
      if (active) active.stop.abort(status);
      else {
        // Admission is the only possible intermediate transition. If its
        // compare-and-set wins, retry against the newly admitted turn.
        let interrupt: WorkflowActor | undefined;
        for (let attempt = 0; attempt < 2 && !ended(entry.status); attempt++) {
          entry = this.transition(entry, status, {}, () => {
            if (entry.kind === "child" && entry.turn) this.host.assignedAgents?.store.finish(entry.turn, status);
            interrupt = entry.turn;
          });
        }
        if (interrupt) this.interrupt(interrupt);
      }
      entry = this.store.task(actor, id);
    }
    return detail(entry);
  }

  private interrupt(turn: WorkflowActor) {
    void this.host.interruptTurn(turn).catch(() => undefined);
  }

  private async check(entry: WorkflowEntry) {
    await this.authorize(entry.actor);
    if (entry.project) {
      const roots = await this.host.resolveThreadFileAccessRoots(entry.actor.backend, entry.actor.threadId);
      workflowCheck(roots.includes(entry.project), "worker project access");
      if (entry.assigned && entry.turn) {
        const cwd = await this.host.resolveThreadWorkspaceCwd(entry.turn.backend, entry.turn.threadId);
        workflowCheck(cwd === entry.project, "assigned worker project changed");
      }
    }
  }

  private async resume(entry: WorkflowEntry, signal: AbortSignal) {
    const turn = entry.turn!;
    let completed = false;
    const waiting = new AbortController();
    try {
      await this.check(entry);
      signal.throwIfAborted();
      await this.wait(turn, AbortSignal.any([signal, waiting.signal]));
      completed = true;
      waiting.abort();
      signal.throwIfAborted();
      await this.check(entry);
      const cursors = new Set<string>();
      let before: string | undefined;
      for (let page = 0; page < 32; page++) {
        signal.throwIfAborted();
        const { replay } = await withAcpReplayReadScope(
          { caller: "internal-automation", resource: "data" },
          () => this.host.readThread({
            backend: turn.backend, threadId: turn.threadId, limit: 100, before,
            viewOnly: true, preserveAutomaticArchive: true, countsAsActivity: false, includeAccounting: false,
          }),
          { overrideCaller: true },
        );
        if (replay.entries.some(item => item.turn?.id === turn.turnId && item.turn.status === "failed")) {
          throw new WorkflowTurnFailed();
        }
        const text = finalTurnOutputText(assistantOutputForTurn(replay, turn.turnId));
        if (text !== undefined) return { ...turn, text };
        before = replay.pagination?.previousCursor;
        if (!replay.pagination?.hasPreviousPage || !before || cursors.has(before)) break;
        cursors.add(before);
      }
      throw new UnconfirmedTurn(false);
    } catch (error) {
      if (error instanceof WorkflowTurnFailed) throw error;
      throw new UnconfirmedTurn(!completed);
    } finally {
      waiting.abort();
    }
  }

  // Install the deadline and cancellation handler before crossing the owner
  // boundary. A detached task outlives its step and retains its own deadline.
  private watch(
    original: WorkflowEntry, start?: Start, accepted?: Parameters<WorkflowPorts["action"]>[3],
    parent?: AbortSignal, receipt = original.receipt, evidence = original.evidence,
  ): Active {
    const live = this.active.get(original.taskId);
    if (live) return live;
    clearTimeout(this.deadlines.get(original.taskId));
    this.deadlines.delete(original.taskId);
    let entry = original;
    const stop = new AbortController();
    const handle = Promise.withResolvers<WorkflowEntry>();
    const result = Promise.withResolvers<WorkflowEntry>();
    const active = { stop, handle: handle.promise, result: result.promise };
    this.active.set(entry.taskId, active);
    const signal = stop.signal;
    const reservation = receipt?.estimatedMicros;
    // Abort can settle the journal synchronously, before the provider
    // responds and the route has a terminal failure classification.
    let submitting = false;
    const abort = () => stop.abort(parent?.reason);
    const timer = setTimeout(() => stop.abort("timeout"), Math.max(0, entry.deadline - this.now()));
    timer.unref();
    const finish = (status: WorkflowTaskStatus, patch: Partial<WorkflowEntry> = {}) => {
      if (!this.active.delete(entry.taskId)) return false;
      let transitioned = false;
      clearTimeout(timer);
      parent?.removeEventListener("abort", abort);
      try {
        if (signal.reason !== "shutdown") {
          // Keep the reservation if an attempted start may have reached the provider.
          if (receipt && entry.kind === "child" && !entry.turn && !(signal.aborted && submitting)
            && evidence?.routes?.at(-1)?.trace?.stopped !== "unconfirmed") receipt.estimatedMicros = 0;
          entry = this.transition(entry, status, { ...patch, receipt, evidence }, () => {
            transitioned = true;
            if (!start && entry.kind === "child" && entry.turn) this.host.assignedAgents?.store.finish(entry.turn, status);
          });
        }
        handle.resolve(entry);
        result.resolve(entry);
      } catch (error) {
        handle.reject(error);
        result.reject(error);
      } finally {
        if (patch.result && patch.result !== entry.result) this.store.discardTaskResult(patch.result);
      }
      return transitioned;
    };
    // There are two independent consumers. A detached caller only reads handle.
    void result.promise.catch(() => undefined);
    void handle.promise.catch(() => undefined);
    signal.addEventListener("abort", () => {
      const won = finish(signal.reason === "timeout" ? "timeout" : "cancelled");
      if (won && (!start || entry.kind === "handoff") && entry.turn && signal.reason !== "shutdown") this.interrupt(entry.turn);
    }, { once: true });
    parent?.addEventListener("abort", abort, { once: true });
    if (parent?.aborted) abort();
    if (entry.deadline <= this.now()) stop.abort("timeout");
    if (signal.aborted) return active;
    if (entry.turn) handle.resolve(entry);
    const admit = (turn: WorkflowActor, effective?: WorkflowRequest["effective"]) => {
      if (!signal.aborted) {
        if (receipt) {
          receipt.turn = turn;
          if (effective && receipt.requested) receipt.requested.effective = effective;
        }
        const admitted = this.transition(entry, "running", { turn, receipt, evidence }, () => accepted?.(turn, effective));
        // The script journal holds this action object too. Admission and
        // revoking replay permission must advance the same state for finish.
        if (entry.kind === "action") Object.assign(entry, admitted);
        else entry = admitted;
        // Another owner can cancel through the shared profile while the
        // provider is still accepting the request.
        if (entry.status === "cancelled" || entry.status === "timeout") stop.abort(entry.status);
      }
      if (signal.aborted) {
        if (signal.reason === "shutdown") signal.throwIfAborted();
        this.store.lateAdmission(entry, turn, () => {
          if (receipt && reservation !== undefined) receipt.estimatedMicros = reservation;
          accepted?.(turn, effective);
        });
        // The normal worker adapters interrupt after admission, including
        // when their signal was already aborted while starting the turn.
        if (entry.kind === "handoff") this.interrupt(turn);
        return;
      }
      workflowCheck(entry.status === "running", "task no longer active");
      if (entry.detached) parent?.removeEventListener("abort", abort);
      handle.resolve(entry);
    };
    const redirect = (todoId?: string) => finish("redirected_to_todo", { redirectedToTodo: true, todoId });
    void Promise.resolve().then(() => {
      signal.throwIfAborted();
      return start ? start(signal, admit, redirect, entry, pending => { submitting = pending; }) : this.resume(entry, signal);
    }).then(value => {
      if (signal.aborted || ended(entry.status)) return;
      if (this.now() >= entry.deadline) return stop.abort("timeout");
      // The metadata transaction points only to an already flushed private
      // payload. Never put prompts, answers or exception bodies in SQLite.
      const skip = entry.kind === "child" && !entry.turn && value && typeof value === "object"
        && "skipped" in value && value.skipped === true;
      if (skip && receipt) {
        delete receipt.taskId;
        delete receipt.taskStatus;
        receipt.estimatedMicros = 0;
      }
      // Inline notifications may omit turnId and replay has additional
      // transport fields. Publish the same admitted turn on either path.
      if (entry.kind === "child" && !entry.assigned && entry.turn) {
        value = { text: workflowObject(value).text, turnId: entry.turn.turnId };
      }
      // Keep owner suppression outside the guest-controlled value. Symbols
      // disappear in JSON and a guest may itself return { suppressed: true }.
      const result = entry.detached && !skip ? undefined
        : this.store.write(value === suppressedScript ? { suppressed: true } : { value });
      finish("completed", { result, ...(skip ? { kind: "action" } : {}) });
    }).catch(error => {
      if (signal.aborted) return;
      if (this.now() >= entry.deadline) return stop.abort("timeout");
      if (error instanceof UnconfirmedTurn) {
        const won = finish("unknown");
        if (won && error.mayBeRunning && entry.turn) this.interrupt(entry.turn);
      } else if (error instanceof WorkflowReadFailed) finish("failed", { readFailedAt: error.failedAt });
      else finish("failed");
    });
    return active;
  }

  private async execute(
    claim: WorkflowEntry, start: Start, accepted?: Parameters<WorkflowPorts["action"]>[3],
    signal?: AbortSignal, receipt?: WorkflowAccounting, evidence?: WorkflowEntry["evidence"],
  ) {
    signal?.throwIfAborted();
    let entry = this.store.claimTask(claim);
    const fresh = entry === claim;
    workflowCheck(entry.fingerprint === claim.fingerprint && entry.version === claim.version, "task identity conflict");
    const capture = () => {
      if (!receipt) return;
      if (!fresh) {
        Object.assign(receipt, entry.receipt, { replayed: true });
        if (evidence) Object.assign(evidence, entry.evidence);
      }
      if (entry.kind === "child") Object.assign(receipt, { taskId: entry.taskId, taskStatus: entry.status });
    };
    capture();
    // A newly installed recovery watcher owns reauthorization and will
    // supervise the turn even when that check fails.
    const external = !fresh && !this.active.has(entry.taskId) && (entry.detached || entry.kind === "handoff");
    if (!fresh && (ended(entry.status) || !entry.turn || this.active.has(entry.taskId) || external)) await this.check(entry);
    // The live owner (or the winner of pendingTasks) already observes
    // detached workers. Reading the handle must never add another observer.
    if (external && !ended(entry.status) && entry.turn) {
      return entry.kind === "handoff" ? detail(entry) : { taskId: entry.taskId, status: "running" };
    }
    if (!ended(entry.status)) {
      const active = this.active.get(entry.taskId)
        ?? (fresh || entry.script || (entry.turn && entry.kind !== "action")
          ? this.watch(entry, fresh || entry.script ? start : undefined, accepted, signal, receipt, evidence) : undefined);
      if (!active) {
        // An unacknowledged submission can have reached the provider. Another
        // owner may still supply a receipt. Never manufacture a second task.
        if (entry.kind === "handoff") return detail(entry);
        throw new Error("interrupted");
      }
      entry = await (entry.detached ? active.handle : active.result);
      capture();
    }
    if (entry.kind === "handoff") {
      const output = entry.result && !entry.detached ? workflowObject(this.store.read(entry.result)).value : undefined;
      return { ...detail(entry), ...(output ? { output } : {}) };
    }
    if (entry.detached && entry.turn) return { taskId: entry.taskId, status: "running" };
    if (entry.status === "cancelled") throw new WorkflowTaskCancelled("cancelled");
    if (entry.status !== "completed" || !entry.result) {
      if (entry.status === "timeout") throw new WorkflowTaskTimeout("timeout");
      if (entry.status === "failed" && entry.readFailedAt !== undefined) throw new WorkflowReadFailed(entry.readFailedAt);
      throw new Error(entry.status === "unknown" ? "interrupted" : "step_failed");
    }
    const payload = workflowObject(this.store.read(entry.result));
    const value = payload.suppressed === true ? suppressedScript : payload.value;
    if (entry.kind !== "child" || !entry.turn) return value;
    return { ...workflowObject(value), taskId: entry.taskId, status: entry.status };
  }

  wrap(actor: WorkflowActor, forge: WorkflowForgeContext | undefined, action: TaskAction): WorkflowPorts["action"] {
    return async (node, args, signal, accepted, step, origin, spend, receipt, reportRoute) => {
      if (!step.journaled) return action(node, args, signal, accepted, step, origin, spend, receipt, reportRoute);
      const taskId = randomUUID();
      const child = node.type === "agent_turn";
      const entry: WorkflowEntry = {
        taskId, actor, status: "dispatching", kind: child ? "child" : "action", seq: step.seq,
        runId: origin.runId, stepId: workflowStepId(step, origin.slug),
        version: step.version, iteration: origin.iteration, itemIndex: origin.itemIndex,
        ...(step.attempt && { attempt: step.attempt }),
        deadline: step.deadline, detached: child && node.waitForCompletion === false, project: forge?.project,
        ...(child && (node.target || factoryAgent(node.selection?.worker)) ? { assigned: true } : {}),
      };
      // Each concurrent render owns its evidence. Never scan or persist the
      // growing sibling array on every completion.
      const evidence: NonNullable<WorkflowEntry["evidence"]> = {};
      const item = { ...step };
      for (const key of ["prompts", "routes"] as const) {
        Object.defineProperty(item, key, {
          get: () => evidence[key], set: value => { evidence[key] = value; }, enumerable: true,
        });
      }
      // Publish each item's evidence at admission, including the role
      // prompt combined during prepare. On replay there is no new admission.
      let prompts = 0;
      let routes = 0;
      const publish = () => {
        while (evidence.prompts && prompts < evidence.prompts.length) {
          (step.prompts ??= []).push(evidence.prompts[prompts++]!);
        }
        while (evidence.routes && routes < evidence.routes.length) {
          (step.routes ??= []).push(evidence.routes[routes++]!);
        }
      };
      try {
        return await this.execute(entry, (abort, admit, _redirect, current, submitting) =>
          action(node, args, abort, admit, item, { ...origin, ...(child ? { taskId } : {}) }, spend, receipt,
            decision => reportRoute?.(decision, item),
            node.type === "script" && node.pin?.revision
              ? workflowScriptJournal(this.store, current, receipt, evidence, abort, admit,
                (id, listener) => {
                  const key = this.admissionKey(actor, "s-" + id);
                  this.scriptAdmissions.set(key, { listener, parent: current, labelId: id });
                  return () => this.scriptAdmissions.delete(key);
                }, id => this.resumeScriptTask(actor, id, abort)) : undefined, submitting),
        (turn, effective) => {
          publish();
          accepted(turn, effective);
        }, signal, receipt, evidence);
      } finally {
        publish();
      }
    };
  }

  private admissionKey(actor: WorkflowActor, stepId: string) {
    return JSON.stringify([actor.backend, actor.threadId, actor.turnId, stepId]);
  }

  // The existing handoff owns the absolute deadline, cancellation and
  // observer. Reattach by the owner's opaque label ID, never delegate again.
  private async resumeScriptTask(actor: WorkflowActor, id: string, signal: AbortSignal) {
    let entry = this.store.scriptHandoff(actor, id);
    workflowCheck(entry?.kind === "handoff", "missing script handoff");
    await this.check(entry);
    signal.throwIfAborted();
    if (!entry.detached && !ended(entry.status)) {
      const active = this.active.get(entry.taskId);
      workflowCheck(active, "missing handoff observer");
      const cancel = () => active.stop.abort(signal.reason);
      signal.addEventListener("abort", cancel, { once: true });
      try {
        entry = await active.result;
      } finally {
        signal.removeEventListener("abort", cancel);
      }
    }
    signal.throwIfAborted();
    const output = entry.result && !entry.detached ? workflowObject(this.store.read(entry.result)).value : undefined;
    return { ...detail(entry), output };
  }

  async start(actor: WorkflowActor, args: WorkflowData, signal?: AbortSignal, scriptRouting?: ScriptPolicy["scriptRouting"]) {
    const { stepId, timeoutMs, waitForCompletion, ...task } = args;
    workflowCheck(waitForCompletion === undefined || typeof waitForCompletion === "boolean", "wait mode");
    workflowCheck(typeof task.task === "string" && task.task.trim(), "task description");
    const duration = workflowNumber(timeoutMs, 604_800_000);
    const key = workflowKey(stepId);
    const admission = this.scriptAdmissions.get(this.admissionKey(actor, key));
    // Only the owner can associate a handoff with a graph occurrence. Its
    // private answer then retires with that checkpoint, unlike a direct task.
    const parent = admission?.parent;
    const entry: WorkflowEntry = {
      taskId: randomUUID(), actor, kind: "handoff", seq: parent?.seq ?? 1, status: "dispatching",
      runId: parent?.runId ?? "handoff:" + actor.turnId, stepId: key, version: parent?.version ?? 1,
      iteration: parent?.iteration ?? 1, itemIndex: parent?.itemIndex ?? 0,
      ...(admission ? { scriptLabel: admission.labelId } : {}),
      deadline: this.now() + duration, detached: waitForCompletion === false,
      fingerprint: createHash("sha256").update(canonicalJson([task, duration, waitForCompletion !== false])).digest("hex"),
    };
    const evidence: NonNullable<WorkflowEntry["evidence"]> = {};
    return this.execute(entry, async (abort, admit, redirect) => {
      await this.check(entry);
      abort.throwIfAborted();
      const context = scriptRouting || task.selection ? { ...actor, scriptRouting: {
        ...(scriptRouting ?? { taskOnly: true as const, provenance: "workflow" }),
        report: (decision: import("@pwragent/shared/turn-routing").TurnRouteDecision) => {
          (evidence.routes ??= []).push(decision);
          scriptRouting?.report(decision);
        },
        recheck: async () => {
          await scriptRouting?.recheck?.();
          await this.check(entry);
          const live = this.store.task(actor, entry.taskId);
          workflowCheck(live.status === "dispatching" && live.deadline > this.now(), "task no longer active");
          abort.throwIfAborted();
        },
      } } : actor;
      const result = workflowObject(await this.host.callScriptTool(context, "handoff_task", task, abort));
      if (result.redirectedToTodo === true) {
        const todo = result.todo && typeof result.todo === "object" ? workflowObject(result.todo) : {};
        redirect(typeof todo.id === "string" ? todo.id : undefined);
        return;
      }
      const { backend, threadId, turnId } = result;
      workflowCheck(typeof backend === "string" && isAppServerBackendKind(backend) && typeof threadId === "string" && typeof turnId === "string", "handoff admission");
      const turn = { backend, threadId, turnId };
      admit(turn);
      return this.resume({ ...entry, turn }, abort);
    }, admission && (turn => admission.listener(turn, entry.taskId)), signal, undefined, evidence) as Promise<WorkflowTaskDetail & { output?: unknown }>;
  }
}
