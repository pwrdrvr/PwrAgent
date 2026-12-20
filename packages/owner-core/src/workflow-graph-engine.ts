import type { PromptReceipt } from "@pwragent/shared/prompt-template";
import { setImmediate as yieldToOwner } from "node:timers/promises";
import { createHash, randomUUID } from "node:crypto";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import {
  validateWorkflowValue, workflowJsonAnswer, workflowRetryTools, workflowWaitsForEvent, WorkflowReadFailed,
  checkWorkflowTool, workflowReference, workflowAnswer, workflowTypedValue, workflowCheck, workflowKey, workflowObject,
  type WorkflowAction, type WorkflowData, type WorkflowGraph, type WorkflowNode,
} from "@pwragent/shared/workflow-graph";

import { workflowEventWhere, type WorkflowEventDelivery } from "@pwragent/shared/workflow-event-catalog";
import { effectiveSetup, type WorkflowTaskStatus, type WorkflowStepLinks, type WorkflowOriginReceipt } from "@pwragent/shared/workflow-setup";
import { workflowStepPreview } from "./workflow-step-preview";
import { decisionSpend } from "./automation-savings-ledger";

export type WorkflowActor = { backend: AppServerBackendKind; threadId: string; turnId: string };
export type WorkflowRequest = {
  template?: string;
  renderedSha256?: string;
  selector?: string;
  backend?: string;
  model?: string;
  reasoningEffort?: string;
  scriptRevision?: string;
  effective?: { backend: string; model: string; reasoningEffort?: string; skipped?: string[] };
};
export type WorkflowStep = WorkflowStepLinks & {
  attempt?: number;
  retryOfSeq?: number;
  retryAt?: number;
  eventDigest?: string;
  routes?: import("@pwragent/shared/turn-routing").TurnRouteDecision[];
  prompts?: PromptReceipt[];
  port?: string;
  replayedFrom?: string;
  // Set only when the owner failed to save a reservation before dispatch.
  undispatched?: true;
  recovered?: number;
  inputShape?: string;
  inputPreview?: string;
  outputPreview?: string;
  answerStatus?: "valid" | "invalid";
  outputShape?: string;
  iteration?: number;
  journaled?: true;
  accounting?: {
    scriptSteps?: import("@pwragent/shared/scripts").ScriptStepReceipt[];
    itemIndex?: number;
    taskId?: string;
    taskStatus?: WorkflowTaskStatus;
    replayed?: true;
    units: number;
    measuredMicros: number;
    promptCacheSavedMicros?: number;
    estimatedMicros: number;
    tokens: number;
    turn?: WorkflowActor;
    requested?: WorkflowRequest;
  }[];
  seq: number;
  slug: string;
  version: number;
  node: string;
  status: "running" | "waiting" | "approval" | "succeeded" | "failed" | "cancelled";
  started: number;
  deadline: number;
  micros: number;
};
type Frame = {
  slug: string;
  version: number;
  input: string;
  setup?: WorkflowData;
  outputs: Record<string, string>;
  trail: string[];
  cycles: Record<string, number>;
  count: number;
  micros: number;
  node: string;
  step?: WorkflowStep;
  // A returned value whose transition failed to commit. Never dispatch it again.
  returned?: string;
};
export type WorkflowForgeContext = {
  event: import("@pwragent/shared/workflow-setup").WorkflowForgeEvent;
  feedbackRevision?: string;
  project: string;
  repository: { host: string; provider: "github" | "gitlab"; owner: string; repo: string };
  prKey: string;
  owner: Pick<WorkflowActor, "backend" | "threadId">;
};
export type WorkflowRun = WorkflowOriginReceipt & {
  id: string;
  actor: WorkflowActor;
  forge?: WorkflowForgeContext;
  migrationCheck?: import("@pwragent/shared/forge-routing").MigrationEvidence;
  source?: "event" | "forge" | "manual" | "schedule" | "inbound_message" | "turn_completed" | "retry";
  setupRevision?: number;
  attempt?: number;
  retryOf?: string;
  retryFrom?: "entry" | "failed_step";
  failedStepRetry?: boolean;
  requiresIncident?: boolean;
  revision: number;
  frames: Frame[];
  iterations?: Record<string, number>;
  status: WorkflowStep["status"];
  count: number;
  micros: number;
  completion?: string;
  exit?: string;
  error?: string;
};
export type WorkflowSummary = WorkflowOriginReceipt & Pick<WorkflowRun, "id" | "prKey" | "source" | "setupRevision" | "retryOf" | "count" | "micros" | "status" | "exit" | "error" | "completion">
  & Pick<WorkflowRun, "attempt" | "retryFrom" | "failedStepRetry" | "migrationCheck">
  & { slug: string; version: number; node: string; rootNode?: string; activeChild?: { slug: string; version: number; node: string; seq?: number } };

export class StaleWorkflowCheckpoint extends Error {}
export class WorkflowTaskCancelled extends Error {}
export class WorkflowTaskTimeout extends Error {}

export function workflowStepId(step: WorkflowStep, root: string) {
  return step.slug === root ? step.node : step.slug + "@" + step.version + "/" + step.node;
}

export interface WorkflowStore {
  consumedEvent?(run: WorkflowRun, digest: string): boolean;
  journalComplete?(run: WorkflowRun, step: WorkflowStep, count: number): boolean;
  get(slug: string, version?: number): WorkflowGraph;
  write(value: unknown): string;
  read(key: string): unknown;
  // Compare and advance revision atomically. A stale writer may never start work.
  save(run: WorkflowRun, ...steps: WorkflowStep[]): void;
  // A single receipt can be committed without rewriting the entire fan-out.
  admitTurn(run: WorkflowRun, step: WorkflowStep, index: number): void;
}

type Admission = (step: WorkflowStep, index: number) => void;
type Gate = Extract<WorkflowNode, { type: "wait" | "approval" }>;
export type WorkflowOrigin = {
  capabilityFree?: true;
  runId: string; slug: string; nodeId: string;
  iteration: number; itemIndex: number; version: number; taskId?: string;
};
export type WorkflowAccounting = NonNullable<WorkflowStep["accounting"]>[number];
export type WorkflowPorts = {
  subscribe?: (name: string, receive: (event: WorkflowEventDelivery) => void) => () => void;
  // Only an owner with a durable per-item journal may resume an action.
  journaled?: true;
  completion?: (run: WorkflowRun) => string | undefined;
  // Only the publishing host can attest that a terminal write is in flight.
  publicationStarted?: (node: WorkflowNode) => boolean;
  // A host-managed sequence may substitute one owner turn across many internal steps.
  accounting?: (node: WorkflowAction) => { units: number; measuredMicros: number; promptCacheSavedMicros?: number; estimatedMicros: number; tokens: number };
  action: (
    node: WorkflowAction, args: WorkflowData, signal: AbortSignal,
    accepted: (turn: WorkflowActor, effective?: WorkflowRequest["effective"]) => void, step: WorkflowStep, origin: WorkflowOrigin,
    reportSpend: (usage: { estimatedMicros: number; measuredMicros: number; promptCacheSavedMicros?: number; tokens: number }) => void,
    receipt: WorkflowAccounting,
    reportRoute?: (decision: import("@pwragent/shared/turn-routing").TurnRouteDecision, item?: WorkflowStep) => void,
  ) => Promise<unknown>;
  gate: (node: Gate, signal: AbortSignal) => Promise<"ok" | "approved" | "rejected" | WorkflowData>;
  now: () => number;
  sleep: (ms: number, signal: AbortSignal) => Promise<void>;
};

function frame(graph: WorkflowGraph, input: WorkflowData, store: WorkflowStore, values: WorkflowData = {}): Frame {
  const { effective, missing } = effectiveSetup(graph.setup ?? {}, values);
  workflowCheck(!missing.length, "missing setup " + missing.join(", "));
  workflowObject(input, Object.keys(graph.inputs));
  for (const [key, type] of Object.entries(graph.inputs)) {
    const value = input[key];
    workflowCheck(Object.hasOwn(input, key) && value !== null
      && (Array.isArray(value) ? "array" : typeof value) === type, "input " + key);
  }
  return {
    slug: graph.slug, version: graph.version, node: graph.nodes[0]!.id,
    input: store.write(input), setup: effective, outputs: {}, trail: [], cycles: {}, count: 0, micros: 0,
  };
}

// Receipt metadata describes payloads without retaining arguments or output.
function shape(value: unknown) {
  if (Array.isArray(value)) return "array (" + value.length + ")";
  if (value === null || value === undefined) return "none";
  if (typeof value === "object") return "object (" + Object.keys(value).length + " fields)";
  return typeof value;
}

function lookup(value: unknown, path: string[]): unknown {
  for (const part of path) {
    workflowCheck(value !== null && typeof value === "object"
      && Object.hasOwn(value, workflowKey(part)), "missing field " + part);
    value = (value as WorkflowData)[part];
  }
  return value;
}

function matches(node: Extract<WorkflowNode, { type: "match" }>, actual: unknown) {
  if (node.op === "eq" || node.op === "ne") {
    workflowCheck(typeof actual === typeof node.value || node.value === null, "predicate type");
    return (actual === node.value) === (node.op === "eq");
  }
  workflowCheck(typeof actual === "number" && typeof node.value === "number", "numeric predicate");
  switch (node.op) {
    case "gt": return actual > node.value;
    case "lt": return actual < node.value;
    case "gte": return actual >= node.value;
    case "lte": return actual <= node.value;
  }
}

// Only an owner can suppress the rest of a classification branch.
export const suppressedScript = Symbol("suppressed script");
type Result = { port: string; value: unknown; suppressed?: boolean };
type Task = { suppressed?: boolean; action: WorkflowAction; args: WorkflowData; micros: number; origin: WorkflowOrigin };
function task(action: WorkflowAction, args: WorkflowData, origin: WorkflowOrigin): Task {
  if (action.type === "tool") checkWorkflowTool(action.name);
  let micros = 0;
  if (action.type === "agent_turn") micros = Math.ceil(action.costUsd * 1e6);
  if (action.type === "script" && action.inference === "bounded") micros = 100_000;
  if (action.type === "decision") {
    workflowObject(args, ["decisionId", "name", "input", "inputs", "version", "definition"]);
    workflowCheck((args.input !== undefined) !== (args.inputs !== undefined), "decision input");
    if (args.inputs !== undefined) workflowCheck(Array.isArray(args.inputs) && args.inputs.length
      && args.inputs.length <= 256, "batch size");
    micros = 1000 * (Array.isArray(args.inputs) ? args.inputs.length : 1);
  }
  return { action, args, micros, origin };
}

async function dispatch(
  ports: WorkflowPorts, task: Task, signal: AbortSignal, step: WorkflowStep, admitted: Admission,
): Promise<Result> {
  signal.throwIfAborted();
  const { action, args, micros, origin } = task;
  const accounting = step.accounting ??= [];
  origin.iteration = step.iteration ?? 1;
  const receipt: typeof accounting[number] = { units: 0, measuredMicros: 0, estimatedMicros: micros, tokens: 0 };
  if (ports.journaled) {
    receipt.itemIndex = origin.itemIndex;
    // The reservation is a cap. The script bridge reports actual admission.
    if (action.type === "script" || action.type === "decision") receipt.estimatedMicros = 0;
  }
  if (action.type === "script" && action.pin?.revision) receipt.requested = { scriptRevision: action.pin?.revision };
  if (action.type === "agent_turn" && !action.target) {
    const { template, selector, backend, model, reasoningEffort } = action;
    receipt.requested = { template, selector, backend, model, reasoningEffort };
  }
  // A timeout can close the step before action() settles. Attach the single
  // receipt at admission and update it in place as actual costs arrive.
  let index: number | undefined;
  const attach = () => {
    if (index === undefined) {
      index = receipt.itemIndex ?? accounting.length;
      accounting[index] = receipt;
    }
    return index;
  };
  let value: unknown;
  try {
    value = await ports.action(action, args, signal, (turn, effective) => {
      if (ports.accounting) Object.assign(receipt, ports.accounting(action), { units: 0 });
      if (effective && receipt.requested) receipt.requested.effective = effective;
      receipt.turn = turn;
      admitted(step, attach());
    }, step, origin, usage => {
      Object.assign(receipt, usage);
      attach();
    }, receipt, (decision, item = step) => {
      if (signal.aborted) return;
      const route = structuredClone(decision);
      if (route.trace) route.trace.itemIndex = origin.itemIndex;
      (item.routes ??= []).push(route);
    });
  } catch (error) {
    // A host may reject an already priced response at its post-call budget gate.
    if (receipt.taskId || (receipt.replayed && (receipt.measuredMicros || receipt.estimatedMicros || receipt.tokens))) attach();
    const usage = !receipt.turn && ports.accounting?.(action);
    if (usage && (usage.measuredMicros || usage.tokens)) {
      Object.assign(receipt, usage, { units: 0 });
      attach();
    }
    throw error;
  }
  attach();
  if (action.type === "script" && value === suppressedScript) {
    // A prior paid decision in the same script still counts.
    task.suppressed = !receipt.estimatedMicros && !receipt.tokens && !receipt.measuredMicros;
    return { port: "ok", value: { skipped: true }, suppressed: true };
  }
  if (action.type === "agent_turn" && !receipt.turn && (value as { skipped?: boolean })?.skipped === true) {
    task.suppressed = true;
    receipt.estimatedMicros = 0;
    return { port: "ok", value };
  }
  if (action.type !== "decision") {
    // An accepted task may finish with only text and a backend turn ID.
    // Keep the owner admission identity even across result replay.
    if (action.type === "agent_turn" && receipt.taskId) {
      value = { ...workflowObject(value), taskId: receipt.taskId };
    }
    if ((action.type === "agent_turn" && (action.answerSchema || action.answerJsonSchema))
      || (action.type === "script" && action.answerJsonSchema)) {
      try {
        if (action.type === "agent_turn" && action.answerSchema) value = workflowAnswer(value, action.answerSchema);
        else value = workflowJsonAnswer(value, action.answerJsonSchema!);
        step.answerStatus ??= "valid";
      } catch (error) {
        step.answerStatus = "invalid";
        throw error;
      }
    }
    // Returning a handle is not a successful substitution. The journal
    // credits this exact admission when the worker actually succeeds.
    receipt.units = action.type === "agent_turn" && action.waitForCompletion === false ? 0 : 1;
    if (ports.accounting) Object.assign(receipt, ports.accounting(action));
    return { port: "ok", value };
  }
  Object.assign(receipt, decisionSpend(value, micros));
  const port = String(lookup(value, action.path.split(".")));
  workflowCheck(action.ports.includes(port), "decision result");
  if (Array.isArray(args.inputs)) {
    const count = (value as { succeeded?: number }).succeeded;
    if (typeof count === "number" && Number.isInteger(count) && count >= 0 && count <= args.inputs.length) receipt.units = count;
  } else {
    receipt.units = 1;
  }
  return { port, value };
}

async function join(
  ports: WorkflowPorts, node: Extract<WorkflowNode, { type: "foreach" }>, tasks: Task[], signal: AbortSignal, step: WorkflowStep,
  admitted: Admission, replay: boolean,
) {
  let cursor = 0;
  let failed = false;
  const results: (Result | { failed: true })[] = [];
  async function worker() {
    while (cursor < tasks.length) {
      signal.throwIfAborted();
      // A worker may resume in a microtask before the deadline timer fires.
      // Expiry stops the entire join, including in collect mode.
      if (!replay && ports.now() >= step.deadline) throw new Error("timeout");
      const index = cursor++;
      try {
        results[index] = await dispatch(ports, tasks[index]!, signal, step, admitted);
      } catch (error) {
        if (error instanceof WorkflowTaskTimeout || error instanceof WorkflowTaskCancelled) throw error;
        failed = true;
        results[index] = { failed: true };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(tasks.length, node.concurrency) }, worker));
  signal.throwIfAborted();
  if (failed && node.failure === "fail") throw new Error("Fan-out failed");
  if (failed) step.recovered = results.filter(result => "failed" in result).length;
  return { port: failed ? "partial" : "ok", value: results };
}

export function workflowSummary(run: WorkflowRun): WorkflowSummary {
  const { id, count, micros, status, exit, error } = run;
  const { slug, version } = run.frames[0]!;
  const leaf = run.frames.at(-1)!;
  return { id, slug, version, count, micros, status, exit, error, ...(run.completion ? { completion: run.completion } : {}),
    attempt: run.attempt, forgeProvider: run.forge?.repository.provider, forgeHost: run.forge?.repository.host,
    headSha: run.headSha, prOwner: run.prOwner, feedbackRevision: run.forge?.feedbackRevision,
    prKey: run.forge?.prKey ?? run.prKey, source: run.source, setupRevision: run.setupRevision, retryOf: run.retryOf, retryFrom: run.retryFrom,
    ...(run.migrationCheck && { migrationCheck: run.migrationCheck }),
    failedStepRetry: run.source === "event" ? undefined : run.failedStepRetry, node: leaf.node,
    ...(run.frames.length > 1 && { rootNode: run.frames[0]!.node }),
    activeChild: run.frames.length > 1 ? { slug: leaf.slug, version: leaf.version, node: leaf.node, seq: leaf.step?.seq } : undefined };
}

export class WorkflowEngine {
  private readonly graphs = new Map<string, {
    graph: WorkflowGraph;
    requiresIncident: boolean;
    capabilityFree: boolean;
    aliases: Map<string, string>;
    nodes: Map<string, WorkflowNode>;
    edges: Map<string, WorkflowGraph["edges"][number]>;
  }>();
  private readonly controller = new AbortController();
  // Only the admitting owner can consume a gate's initial revision. A loaded
  // checkpoint (even in this process) still needs a compare-and-advance claim.
  private readonly freshGates = new WeakSet<WorkflowStep>();

  constructor(private readonly store: WorkflowStore, private readonly ports: WorkflowPorts) {}

  create(graph: WorkflowGraph, input: WorkflowData, actor: WorkflowActor,
    setup: WorkflowData = {}, receipt: WorkflowOriginReceipt & Pick<WorkflowRun, "forge" | "prKey" | "source" | "setupRevision" | "retryOf"> = {}): WorkflowRun {
    const run: WorkflowRun = {
      id: randomUUID(), actor, ...receipt, attempt: receipt.retryOf ? undefined : 1, revision: 0, frames: [frame(graph, input, this.store, setup)],
      count: 0, micros: 0, status: "running",
    };
    this.store.save(run);
    return run;
  }

  private retryPolicy(run: WorkflowRun & { forge?: { event: string } }) {
    if (run.source === "event") return { entry: false, step: false };
    const leaf = run.frames.at(-1)!;
    const node = this.index(leaf).nodes.get(leaf.node);
    // The incident owner alone holds the transient checkout and push grant.
    const incident = run.requiresIncident || run.forge?.event === "merge-conflict"
      || run.frames.some(f => this.index(f).requiresIncident);
    // Absence of a turn receipt cannot prove that a dispatch had no effect.
    // A child reservation is safe only before the first charge in that child.
    const safe = node && (leaf.step?.undispatched || node.type === "wait" || node.type === "approval" || node.type === "match" || node.type === "validate"
      || (node.type === "sub_workflow" && leaf.step?.seq === run.count));
    return {
      entry: !incident && !leaf.returned && (!leaf.step || safe),
      step: !incident && run.status === "failed" && run.error !== "recursion" && !!leaf.step && !!(safe || leaf.returned),
    };
  }

  retry(source: WorkflowRun, actor: WorkflowActor, from: "entry" | "failed_step"): WorkflowRun {
    workflowCheck(source.status === "failed" || source.status === "cancelled", "retry status");
    workflowCheck(actor.backend === source.actor.backend && actor.threadId === source.actor.threadId, "retry owner");
    const policy = this.retryPolicy(source);
    workflowCheck(from === "entry" ? policy.entry : from === "failed_step" && source.failedStepRetry && policy.step,
      "unsafe retry. Check the prior run and its effects.");
    const run: WorkflowRun = {
      ...source, attempt: source.attempt === undefined ? undefined : source.attempt + 1,
      id: randomUUID(), revision: 0, actor, source: "retry", retryOf: source.id, retryFrom: from,
      status: "running", error: undefined, exit: undefined, completion: undefined, failedStepRetry: undefined,
    };
    if (source.iterations) run.iterations = from === "entry" ? {} : { ...source.iterations };
    if (from === "entry") {
      const root = source.frames[0]!;
      run.frames = [frame(this.index(root).graph, workflowObject(this.store.read(root.input)), this.store, root.setup)];
      run.count = 0;
      run.micros = 0;
      this.store.save(run);
      return run;
    }

    // Reuse the existing visit and reservation, including every ancestor's
    // loop, step and cost budgets. Only an explicit attempt renews deadlines.
    run.frames = structuredClone(source.frames);
    const started = this.ports.now();
    let deadline = Infinity;
    const steps = run.frames.map((f, index) => {
      const node = this.index(f).nodes.get(f.node);
      const step = f.step;
      workflowCheck(node && step && step.node === f.node && step.slug === f.slug && step.version === f.version,
        "retry checkpoint");
      const child = run.frames[index + 1];
      workflowCheck(!child || (node.type === "sub_workflow" && node.slug === child.slug
        && node.version === child.version), "retry child");
      step.started = started;
      deadline = Math.min(deadline, started + node.timeoutMs);
      step.deadline = deadline;
      step.status = node.type === "wait" ? "waiting" : node.type === "approval" ? "approval" : "running";
      if (f.returned) step.replayedFrom ??= source.id;
      return step;
    });
    run.status = steps.at(-1)!.status;
    this.store.save(run, ...steps);
    if (run.status === "waiting" || run.status === "approval") this.freshGates.add(steps.at(-1)!);
    return run;
  }

  suspend() {
    this.controller.abort("shutdown");
  }

  cancel() {
    this.controller.abort();
  }

  private index(f: Frame) {
    const key = f.slug + ":" + f.version;
    if (!this.graphs.has(key)) {
      const graph = this.store.get(f.slug, f.version);
      const requiresIncident = graph.slug === "pr-merge-conflict-resolution" || graph.nodes.some(node => {
        const action = node.type === "foreach" ? node.action : node;
        return action.type === "tool" && (action.name.startsWith("merge_conflict_") || action.name === "merge_pull_request");
      });
      this.graphs.set(key, {
        capabilityFree: workflowWaitsForEvent(graph),
        aliases: new Map(graph.nodes.flatMap(n => n.alias ? [[n.alias, n.id] as const] : [])),
        graph, requiresIncident, nodes: new Map(graph.nodes.map((n) => [n.id, n])),
        edges: new Map(graph.edges.map((edge) => [edge.from + ":" + edge.port, edge])),
      });
    }
    return this.graphs.get(key)!;
  }

  private reserve(run: WorkflowRun, tasks: Task[], fanout: boolean) {
    const micros = tasks.reduce((sum, t) => sum + t.micros, 0);
    const count = 1 + (fanout ? tasks.length : 0);
    for (const f of run.frames) {
      const { limits } = this.index(f).graph;
      if (f.count + count > limits.maxStepsPerRun) throw new Error("maxStepsPerRun");
      if (limits.maxCostUsd !== undefined && f.micros + micros > Math.floor(limits.maxCostUsd * 1e6)) {
        throw new Error("maxCostUsd");
      }
    }
    for (const f of run.frames) {
      f.count += count;
      f.micros += micros;
    }
    run.count += count;
    run.micros += micros;
    return micros;
  }

  private prepare(f: Frame, node: WorkflowNode, run: WorkflowRun) {
    const cache = new Map<string, unknown>();
    const resolve = (path: string, item?: unknown) => {
      const [scope, ...rest] = path.split(".");
      if (scope === "setup") return lookup(f.setup, rest);
      if (scope === "item") return lookup(item, rest);
      const source = scope === "aliases" ? this.index(f).aliases.get(workflowKey(rest.shift()))
        : scope === "nodes" ? workflowKey(rest.shift()) : undefined;
      const key = scope === "input" ? f.input : source && Object.hasOwn(f.outputs, source) ? f.outputs[source] : undefined;
      workflowCheck(typeof key === "string", "reference");
      if (!cache.has(key)) cache.set(key, this.store.read(key));
      return lookup(cache.get(key), rest);
    };
    function bind(value: unknown, item?: unknown): unknown {
      if (typeof value === "string" && value.startsWith("$")) {
        const ref = workflowReference(value);
        const resolved = resolve(ref.path, item);
        return ref.type ? workflowTypedValue(resolved, ref.type) : resolved;
      }
      if (Array.isArray(value)) return value.map((v) => bind(v, item));
      if (value && typeof value === "object") {
        return Object.fromEntries(Object.entries(value).map(([key, v]) => [key, bind(v, item)]));
      }
      return value;
    }
    const origin = {
      ...(this.index(f).capabilityFree && { capabilityFree: true as const }),
      runId: run.id, slug: run.frames[0]!.slug, nodeId: node.id, version: f.version, iteration: 1 };
    const build = (action: WorkflowAction, item?: unknown) => {
      if (action.type === "agent_turn" && action.setupBindings) {
        const { template, selector } = action.setupBindings;
        const field = (key: string) => {
          const value = resolve("setup." + key);
          workflowCheck(typeof value === "string", "missing setup binding");
          return value;
        };
        if (template && action.template !== undefined) action = { ...action, template: field(template) };
        if (selector && !action.target && !action.selection) action = { ...action, selector: field(selector) };
      }
      return task(action, workflowObject(bind((action.type === "agent_turn" ? action.vars : action.args) ?? {}, item)), { ...origin, itemIndex: tasks.length });
    };
    const tasks: Task[] = [];
    switch (node.type) {
      case "foreach": {
        const items = resolve(node.items);
        workflowCheck(Array.isArray(items) && items.length <= 256, "fan-out size");
        for (const item of items) tasks.push(build(node.action, item));
        break;
      }
      case "script": case "tool": case "decision": case "agent_turn":
        tasks.push(build(node));
    }
    return { tasks, resolve, bind };
  }

  private async execute(
    f: Frame, node: WorkflowNode, prepared: ReturnType<WorkflowEngine["prepare"]>, signal: AbortSignal, admitted: Admission, replay: boolean,
  ): Promise<Result> {
    const { tasks, resolve, bind } = prepared;
    switch (node.type) {
      case "validate": {
        const value = resolve(node.path);
        validateWorkflowValue(value, node.schema);
        return { port: "ok", value };
      }
      case "match": {
        const actual = resolve(node.path);
        f.step!.inputPreview = workflowStepPreview(actual);
        // Only expose public scalar setup in a predicate receipt. Event
        // payloads, model answers and free text stay out of SQLite.
        f.step!.inputShape = node.path.startsWith("setup.") && (typeof actual === "number" || typeof actual === "boolean")
          ? node.path + " = " + actual : shape(actual);
        return { port: String(matches(node, actual)), value: null };
      }
      case "foreach": return join(this.ports, node, tasks, signal, f.step!, admitted, replay);
      case "wait":
        if (node.when === "timer") {
          const remaining = f.step!.started + node.delayMs! - this.ports.now();
          if (remaining > 0) await this.ports.sleep(remaining, signal);
          return { port: "ok", value: null };
        }
        {
          const evidence = await this.ports.gate(bind(node) as Gate, signal);
          return { port: "ok", value: evidence === "ok" ? null : workflowObject(evidence) };
        }
      case "approval": {
        const port = await this.ports.gate(node, signal);
        workflowCheck(port === "approved" || port === "rejected", "approval");
        return { port, value: port };
      }
      default: return dispatch(this.ports, tasks[0]!, signal, f.step!, admitted);
    }
  }

  private finish(run: WorkflowRun, result: Result) {
    const frames = run.frames;
    // Stage the unwind without changing the durable stack. A storage failure
    // after a child returned must not turn that child into new work.
    run.frames = frames.map(f => ({ ...f, step: { ...f.step! } }));
    delete run.frames.at(-1)!.returned;
    try {
      this.advance(run, result);
    } catch (error) {
      run.frames = frames;
      delete run.exit;
      delete run.completion;
      if (error instanceof StaleWorkflowCheckpoint) throw error;
      const leaf = frames.at(-1)!;
      const node = this.index(leaf).nodes.get(leaf.node)!;
      // Gates must recheck live evidence and current approval authority.
      if (node.type !== "wait" && node.type !== "approval" && node.type !== "match" && node.type !== "validate") {
        leaf.returned ??= this.store.write(result);
      }
      throw error;
    }
  }

  private advance(run: WorkflowRun, result: Result) {
    // A popped child's return value lives only in this stack until the parent
    // consumes it. Commit the entire unwind and its step history together.
    const completed: WorkflowStep[] = [];
    for (;;) {
      const f = run.frames.at(-1)!;
      const step = f.step!;
      const edge = result.suppressed ? { exit: "skipped", to: undefined }
        : this.index(f).edges.get(f.node + ":" + result.port);
      workflowCheck(edge, "unwired result");
      step.port = result.port;
      step.outputPreview = workflowStepPreview(result.value);
      step.outputShape = result.value === null ? "port " + result.port : shape(result.value);
      if (edge.to) {
        f.outputs = { ...f.outputs, [f.node]: this.store.write(result.value ?? null) };
        f.node = edge.to;
      } else if (run.frames.length === 1) {
        run.exit = edge.exit;
        if (this.ports.completion) run.completion = this.ports.completion(run);
        run.status = "succeeded";
      } else {
        run.frames.pop();
        result = { port: "ok", value: { exit: edge.exit, result: result.value } };
      }
      step.status = "succeeded";
      delete f.step;
      completed.push(step);
      if (edge.to || run.status === "succeeded") {
        this.store.save(run, ...completed);
        return;
      }
    }
  }

  private async waitForEvent(run: WorkflowRun, node: Extract<WorkflowNode, { type: "wait" }>, step: WorkflowStep) {
    workflowCheck(node.event && this.ports.subscribe && typeof this.store.consumedEvent === "function",
      "event delivery unavailable");
    const stop = new AbortController();
    const signal = AbortSignal.any([this.controller.signal, stop.signal]);
    let resolve!: () => void;
    let reject!: (reason: unknown) => void;
    const received = new Promise<void>((ok, fail) => { resolve = ok; reject = fail; });
    let settled = false;
    const unsubscribe = this.ports.subscribe(node.event, event => {
      if (settled || signal.aborted || event.eventName !== node.event || !event.fingerprint
        || !workflowEventWhere(event.payload, node.filter ?? {})) return;
      const digest = createHash("sha256").update(JSON.stringify([event.eventName, event.fingerprint])).digest("hex");
      if (this.store.consumedEvent!(run, digest)) return;
      if (this.ports.now() >= step.deadline) {
        settled = true;
        reject(new Error("timeout"));
        return;
      }
      try {
        // Commit before acknowledging the delivery, including the one-use
        // fingerprint. No payload or header is copied into the step receipt.
        settled = true;
        step.eventDigest = digest;
        run.status = "running";
        this.finish(run, { port: "ok", value: { eventName: event.eventName, payload: event.payload } });
        resolve();
      } catch (error) {
        // finish restores the frames on rollback. Keep the original wait
        // and deadline available for redelivery unless another owner won.
        delete step.eventDigest;
        run.status = "waiting";
        if (error instanceof StaleWorkflowCheckpoint) reject(error);
        else settled = false;
        throw error;
      }
    });
    try {
      await Promise.race([received, this.ports.sleep(step.deadline - this.ports.now(), signal)
        .then(() => { throw new Error("timeout"); })]);
    } finally {
      stop.abort();
      unsubscribe();
    }
  }

  private scheduleRead(run: WorkflowRun, node: WorkflowNode, step: WorkflowStep, error: unknown) {
    const policy = node.retry;
    const attempt = step.attempt ?? 1;
    if (!(error instanceof WorkflowReadFailed) || !policy || node.type !== "tool"
      || !workflowRetryTools.includes(node.name) || run.requiresIncident || this.controller.signal.aborted
      || attempt >= policy.maxAttempts || step.deadline <= this.ports.now()
      || run.frames.some(frame => frame.count >= this.index(frame).graph.limits.maxStepsPerRun)) return false;
    const factor = policy.backoff === "static" ? 1 : policy.backoff === "linear" ? attempt : 2 ** (attempt - 1);
    const next = error.failedAt + Math.min(3_600_000, policy.delayMs * factor);
    if (!Number.isSafeInteger(next) || next >= step.deadline) return false;
    step.status = "failed";
    step.retryAt = next;
    run.status = "waiting";
    this.store.save(run, step);
    return true;
  }

  async drive(run: WorkflowRun) {
    const { signal } = this.controller;
    try {
      let batch = 0;
      while (["running", "waiting", "approval"].includes(run.status)) {
        if (batch++ === 8) {
          await yieldToOwner();
          batch = 1;
        }
        signal.throwIfAborted();
        const f = run.frames.at(-1)!;
        const { graph, nodes, requiresIncident } = this.index(f);
        if (requiresIncident) {
          // Keep this fence even after a nested owner's frame is popped.
          run.requiresIncident = true;
          workflowCheck(!run.retryFrom, "unsafe retry of merge stages");
        }
        const node = nodes.get(f.node)!;
        // A child result must never carry an external payload back to a
        // privileged parent. This applies equally to a recovered stack.
        workflowCheck(run.frames.length === 1 || !this.index(f).capabilityFree, "nested event wait");
        if (f.returned) {
          workflowCheck(f.step?.replayedFrom && run.retryFrom === "failed_step", "returned step");
          this.finish(run, this.store.read(f.returned) as Result);
          continue;
        }
        // The parent's reservation is durable before the child starts. Once
        // any child step was charged, never replay a missing child frame.
        if (f.step?.retryAt !== undefined) {
          const previous = f.step;
          workflowCheck(node.type === "tool" && workflowRetryTools.includes(node.name) && node.retry
            && previous.status === "failed" && previous.attempt && previous.attempt < node.retry.maxAttempts
            && !run.requiresIncident, "retry checkpoint");
          // A suspended retry owns neither a worker slot nor a fresh budget.
          // Recheck absolute time after each wake, including clock rollback.
          const due = previous.retryAt!;
          while (this.ports.now() < due) {
            await this.ports.sleep(due - this.ports.now(), signal);
            signal.throwIfAborted();
          }
          const started = this.ports.now();
          if (started >= previous.deadline) throw new Error("timeout");
          const micros = this.reserve(run, this.prepare(f, node, run).tasks, false);
          run.status = "running";
          f.step = {
            status: "running", seq: run.count, started, deadline: previous.deadline, micros,
            slug: previous.slug, version: previous.version, node: previous.node,
            iteration: previous.iteration, journaled: previous.journaled, undispatched: true,
            attempt: previous.attempt + 1, retryOfSeq: previous.seq,
            inputShape: previous.inputShape, inputPreview: previous.inputPreview,
          };
        }
        const beforeChild = node.type === "sub_workflow" && f.step?.seq === run.count;
        const undispatched = !f.step || f.step.undispatched;
        if (!undispatched && node.type !== "approval" && node.type !== "wait" && node.type !== "match" && node.type !== "validate" && !beforeChild
          && !(this.ports.journaled && f.step?.journaled && !run.requiresIncident)) {
          throw new Error("interrupted");
        }
        const prepared = this.prepare(f, node, run);
        let linkedParent: WorkflowStep | undefined;
        if (!f.step) {
          const start = f.trail.indexOf(node.id);
          if (start >= 0) {
            // Count the closing edge even when different branches lead to it.
            const cycle = f.trail.at(-1) + ":" + node.id;
            f.trail.splice(start);
            f.cycles[cycle] = (f.cycles[cycle] ?? 0) + 1;
            if (f.cycles[cycle] > graph.limits.maxIterations) throw new Error("maxIterations");
          }
          f.trail.push(node.id);
          const micros = this.reserve(run, prepared.tasks, node.type === "foreach");
          const started = this.ports.now();
          run.status = node.type === "wait" ? "waiting" : node.type === "approval" ? "approval" : "running";
          const parent = run.frames.at(-2)?.step;
          const action = node.type === "foreach" ? node.action : node;
          f.step = {
            ...(node.retry && { attempt: 1 }),
            ...(parent && { parentSeq: parent.seq }),
            ...(action.type === "script" && action.pin && { script: { ...action.pin, slug: action.slug } }),
            seq: run.count, slug: graph.slug, version: graph.version, node: f.node, started,
            deadline: Math.min(started + node.timeoutMs, run.frames.at(-2)?.step?.deadline ?? Infinity),
            status: run.status, micros,
            inputPreview: prepared.tasks.length
              ? workflowStepPreview(prepared.tasks.length === 1 ? prepared.tasks[0]!.args : prepared.tasks.slice(0, 5).map(t => t.args))
              : undefined,
            inputShape: prepared.tasks.length === 1 ? shape(prepared.tasks[0]!.args)
              : node.type === "foreach" ? prepared.tasks.length + " items" : undefined,
          };
          if (parent && parent.childSeq === undefined) {
            parent.childSeq = f.step.seq;
            linkedParent = parent;
          }
          // Incident fencing above still forbids automatic replay. A delegated
          // action needs a handle and supervision even inside such a graph.
          if (this.ports.journaled && prepared.tasks.length
            && (!run.requiresIncident || prepared.tasks[0]?.action.type === "agent_turn")) {
            const visits = run.iterations ??= {};
            const key = JSON.stringify([graph.slug, graph.version, f.node]);
            f.step.iteration = visits[key] = (visits[key] ?? 0) + 1;
            f.step.journaled = true;
          }
        }
        // A retried action must durably clear this proof before it can run.
        // On a storage failure only a known new reservation may retain it.
        delete f.step.undispatched;
        try {
          // Persist both ends in the same reservation, including during a wait.
          if (linkedParent) this.store.save(run, f.step, linkedParent);
          else if (!this.freshGates.delete(f.step)) this.store.save(run, f.step);
        } catch (error) {
          if (undispatched) f.step.undispatched = true;
          throw error;
        }
        const remaining = f.step.deadline - this.ports.now();
        // The deadline bounds execution, not recovery of an already recorded
        // outcome. An incomplete batch never gets this exemption.
        const replay = !undispatched && !!f.step.journaled && !!this.ports.journaled
          && !!this.store.journalComplete?.(run, f.step, prepared.tasks.length);
        if (!replay && remaining <= 0) throw new Error("timeout");
        if (node.type === "wait" && node.when === "event") {
          await this.waitForEvent(run, node, f.step);
          continue;
        }
        if (node.type === "sub_workflow") {
          // Dreaming owns a profile-wide admission and budget at its root.
          if (node.slug === "dreaming") throw new Error("Dreaming requires a direct trigger");
          if (run.frames.length >= 8 || run.frames.some((parent) => parent.slug === node.slug)) throw new Error("recursion");
          run.frames.push(frame(this.store.get(node.slug, node.version), workflowObject(prepared.bind(node.args ?? {})), this.store));
          continue;
        }
        const local = new AbortController();
        const combined = AbortSignal.any([signal, local.signal]);
        try {
          const execution = this.execute(f, node, prepared, combined, (step, index) => this.store.admitTurn(run, step, index), replay);
          const result = replay ? await execution : await Promise.race([
            execution,
            this.ports.sleep(remaining, combined).then(() => { throw new Error("timeout"); }),
          ]).catch((error: unknown) => {
            // After Git has accepted the push, wait for remote verification.
            // A failed push still rejects. No second execution or checkpoint.
            if (this.ports.publicationStarted?.(node)) return execution;
            throw error;
          });
          if (!this.ports.publicationStarted?.(node)) {
            signal.throwIfAborted();
            if (!replay && this.ports.now() >= f.step.deadline) throw new Error("timeout");
          }
          // A suppressed turn is not a spend. Return only its own reservation.
          for (const task of prepared.tasks) {
            if (!task.suppressed) continue;
            for (const frame of run.frames) frame.micros -= task.micros;
            run.micros -= task.micros;
            f.step.micros -= task.micros;
          }
          run.status = "running";
          this.finish(run, result);
        } catch (error) {
          if (this.scheduleRead(run, node, f.step!, error)) continue;
          // A fan-out worker can observe expiry before the timer fires.
          // Give its still-running siblings the same deadline reason.
          if (error instanceof Error && error.message === "timeout") local.abort("timeout");
          throw error;
        } finally {
          local.abort();
        }
      }
    } catch (error) {
      if (error instanceof StaleWorkflowCheckpoint) throw error;
      if (signal.reason === "shutdown") return workflowSummary(run);
      const message = error instanceof Error ? error.message : "";
      run.status = signal.aborted || error instanceof WorkflowTaskCancelled ? "cancelled" : "failed";
      delete run.exit;
      const known = ["maxIterations", "maxStepsPerRun", "maxCostUsd", "recursion", "timeout", "interrupted"];
      run.error = error instanceof WorkflowTaskCancelled ? "cancelled" : known.includes(message) ? message : "step_failed";
      if (run.status === "failed" && run.frames.at(-1)?.step && this.retryPolicy(run).step) run.failedStepRetry = true;
      this.store.save(run);
    }
    return workflowSummary(run);
  }
}
