import { setTimeout as delay } from "node:timers/promises";
import { ThreadTodoError } from "../thread-todos/thread-todo-service";
import { createHash } from "node:crypto";
import { encodeCbor } from "@pwragent/federation/pwf3/cbor";
import { CommandError, CommandReceipts, commandHash, type CommandReceiptStore } from "@pwragent/owner-core/pwf3-command-receipts";
import type { RunThreadTodoActionRequest, ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { isAppServerBackendKind } from "@pwragent/shared/contracts/navigation";
import type { Dispatch, Lookup } from "@pwragent/shared/contracts/pwf3-registry";
import { reportReplyDrift } from "../app-server/pwf3-reply-drift";
import type { OwnerCommands } from "../app-server/pwf3-domain-dispatch";
import type { DomainCommandRpc, DomainServer } from "./pwf3-domain-command-rpc";

type Start = Extract<Dispatch, { tag: "todo.action" }>;
type Client = Pick<DomainCommandRpc, "dispatch" | "receipt"> | undefined;

export function todoRevision(updatedAt: number) {
  const bytes = Buffer.alloc(16);
  bytes.writeBigUInt64BE(BigInt(updatedAt), 8);
  return bytes;
}

function promptHash(prompt: string) {
  return createHash("sha256").update(prompt, "utf8").digest();
}

function operatorText(value: string) {
  // Keep even non-ASCII diagnostics well inside the receipt's UTF-8 budget.
  return Buffer.from(value.slice(0, 2048)).toString("utf8");
}

export interface ReviewedTodoWorkflow {
  get(id: string): ThreadTodo;
  /** Refuses a card that is no longer at the revision this caller saw. */
  run(request: RunThreadTodoActionRequest, seenUpdatedAt: number): Promise<{ todo: ThreadTodo }>;
}

// Both owner entry points already hold a command receipt. Execute the
// reviewed action once and return its full progress to that receipt.
export async function runReviewedTodoStart(
  target: Start["target"], typedInput: Start["typedInput"], workflow: ReviewedTodoWorkflow,
): ReturnType<OwnerCommands["todoAction"]> {
  const { start } = typedInput;
  if (target.kind !== "thread" || !start || typedInput.actionId !== "start_thread") {
    return { state: "completed", outcome: "failed" };
  }
  try {
    const card = workflow.get(typedInput.itemId);
    if (card.backend !== target.thread.backend || card.threadId !== target.thread.threadId
      || !todoRevision(card.updatedAt).equals(typedInput.revision)
      || !(card.action?.type === "start_thread" || (card.action?.type === "send_message" && start.startNewThread))) {
      return { state: "completed", outcome: "failed" };
    }
    const prompt = card.action.prompt;
    if (!promptHash(prompt).equals(start.promptHash)) {
      return { state: "completed", outcome: "failed",
        result: { revision: typedInput.revision, result: "The proposal changed. Review the current card.", prelaunchRefusal: true } };
    }
    const { todo } = await workflow.run({
      id: card.id, seenPrompt: prompt, seenExecutionMode: start.executionMode,
      seenNativeAccessMode: start.nativeAccessMode, startOnInstanceId: start.instanceId,
      cyberAccessProgram: start.program, modelSettings: { backend: "codex", model: start.model, reasoningEffort: start.reasoningEffort },
      workMode: start.workMode, speed: start.speed, environment: start.environment, placement: start.placement,
      startNewThread: start.startNewThread, allowOpenItems: start.allowOpenItems,
    }, card.updatedAt);
    const message = todo.status === "done" ? todo.result : todo.error ?? todo.result;
    return {
      state: "completed", outcome: todo.status === "done" ? "completed" : "failed",
      result: {
        revision: todoRevision(todo.updatedAt),
        ...(todo.startedThread ? { startedThread: todo.startedThread } : {}),
        ...(message ? { result: operatorText(message) } : {}),
      },
    };
  } catch (error) {
    if (!(error instanceof ThreadTodoError)) throw error;
    return { state: "completed", outcome: "failed", result: {
      revision: typedInput.revision, result: operatorText(error.message), prelaunchRefusal: true,
    } };
  }
}

export function reviewedTodoOwner(owner: string, store: () => CommandReceiptStore,
  get: ReviewedTodoWorkflow["get"], run: ReviewedTodoWorkflow["run"],
): NonNullable<DomainServer["owner"]> {
  let receipts: CommandReceipts | undefined;
  const ledger = () => receipts ??= new CommandReceipts(owner, store(), encodeCbor, undefined, reportReplyDrift);
  return {
    read() { throw new CommandError(E.ERR_PROFILE_UNSUPPORTED); },
    receipt(request, caller) {
      if (request.tag !== "todo.action") throw new CommandError(E.ERR_PROFILE_UNSUPPORTED);
      return ledger().lookup(caller, request);
    },
    async dispatch(request, caller) {
      if (request.tag !== "todo.action" || !request.typedInput.start || request.target.kind !== "thread") {
        throw new CommandError(E.ERR_INVALID_REQUEST);
      }
      return ledger().dispatch(caller, request, () => runReviewedTodoStart(request.target, request.typedInput, { get, run }));
    },
  };
}

export async function dispatchReviewedTodoStart(owner: string, source: Client | (() => Client),
  request: RunThreadTodoActionRequest, signal = new AbortController().signal,
) {
  const current = typeof source === "function" ? source : () => source;
  signal.throwIfAborted();
  const client = current();
  if (!client) throw new Error("The card owner needs a PWF3 connection to start with Daybreak.");
  const { reviewedCard: card, cyberAccessProgram: program, modelSettings: settings } = request;
  if (!card || !Number.isSafeInteger(card.updatedAt) || card.updatedAt < 0 || !program || settings?.backend !== "codex"
    || !settings.model || request.seenPrompt === undefined || !request.seenExecutionMode || request.messageTarget) {
    throw new Error("Review the start card and choose an OpenAI model.");
  }
  const target = { kind: "thread" as const, thread: { backend: card.backend, threadId: card.threadId } };
  const requestId = createHash("sha256").update(JSON.stringify(["todo.action", owner, request.id, card.updatedAt])).digest("hex");
  const lookup = { owner, requestId, target, tag: "todo.action" } satisfies Lookup;
  const command: Start = {
    ...lookup, createdAtMs: BigInt(Date.now()), payloadHash: new Uint8Array(32),
    typedInput: {
      itemId: request.id, revision: todoRevision(card.updatedAt), actionId: "start_thread",
      start: {
        model: settings.model, program, promptHash: promptHash(request.seenPrompt), executionMode: request.seenExecutionMode,
        ...(request.seenNativeAccessMode !== undefined && { nativeAccessMode: request.seenNativeAccessMode }),
        ...(request.startOnInstanceId && { instanceId: request.startOnInstanceId }),
        ...(settings.reasoningEffort && { reasoningEffort: settings.reasoningEffort }),
        ...(request.workMode && { workMode: request.workMode }),
        ...(request.environment && { environment: request.environment }),
        ...(request.speed && { speed: request.speed }),
        ...(request.placement && { placement: request.placement }),
        ...(request.startNewThread && { startNewThread: true }),
        ...(request.allowOpenItems && { allowOpenItems: true }),
      },
    },
  };
  command.payloadHash = await commandHash(command, encodeCbor);
  let result = await client.dispatch(command, 60_000, signal);
  // Each refused attempt has one successor slot. Concurrent corrections still
  // contend for that slot, and an uncertain or successful launch seals it.
  while (!result.ok && result.error.code === E.ERR_CONFLICT) {
    signal.throwIfAborted();
    const prior = await client.receipt(lookup, 10_000, signal);
    if (!prior.ok || prior.value.state !== "completed" || prior.value.outcome !== "failed"
      || prior.value.tag !== "todo.action" || !prior.value.result?.prelaunchRefusal) {
      throw new Error("Another selection already used this reviewed card. Check its start outcome before retrying.");
    }
    lookup.requestId = createHash("sha256").update(lookup.requestId).update(prior.value.payloadHash).digest("hex");
    command.requestId = lookup.requestId;
    result = await client.dispatch(command, 60_000, signal);
  }
  let waitMs = 0;
  while (result.ok ? (result.value.state === "accepted" || result.value.state === "dispatching" || result.value.state === "dispatched")
    : result.error.retryable) {
    signal.throwIfAborted();
    if (result.ok && !Buffer.from(result.value.payloadHash).equals(command.payloadHash)) {
      throw new Error("The receipt belongs to another selection. Review the current card.");
    }
    if (waitMs) await delay(waitMs, undefined, { signal });
    waitMs = Math.min(5000, Math.max(500, waitMs * 2));
    const live = current();
    if (live) result = await live.receipt(lookup, 10_000, signal);
  }
  if (!result.ok && result.error.code === E.ERR_SCOPE_DENIED) {
    throw new Error("The card owner has not granted PWF3 thread management to this viewer or its route.");
  }
  if (!result.ok && result.error.code === E.ERR_RESOURCE_NOT_FOUND) {
    throw new Error("The start receipt is unavailable. Check the owner's card before retrying.");
  }
  if (!result.ok) throw new Error(`The card owner refused the native Daybreak start (PWF3 code ${result.error.code}).`);
  if (result.value.state !== "completed" || !Buffer.from(result.value.payloadHash).equals(command.payloadHash)) {
    throw new Error("The card owner's start outcome is unconfirmed. Check the card before retrying.");
  }
  const receipt = result.value;
  if (receipt.outcome !== "completed") {
    throw new Error((receipt.tag === "todo.action" && receipt.result?.result)
      || "The owner declined the Daybreak start. Review the current card and destination model.");
  }
  const started = receipt.tag === "todo.action" ? receipt.result?.startedThread : undefined;
  if (!started || !isAppServerBackendKind(started.backend) || receipt.tag !== "todo.action" || !receipt.result) {
    throw new Error("The owner completed the action without a started-thread receipt.");
  }
  const at = Number(Buffer.from(receipt.result.revision).readBigUInt64BE(8));
  if (!Number.isSafeInteger(at)) throw new Error("Invalid card revision.");
  const { federationTarget: _target, error: _error, ...reviewed } = card;
  return { ...reviewed, id: request.id, status: "done" as const, updatedAt: at, resolvedAt: at,
    startedThread: { ...started, backend: started.backend }, result: receipt.result.result };
}
