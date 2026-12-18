import { createHash } from "node:crypto";
import { encodeCbor } from "@pwragent/federation/pwf3/cbor";
import { CommandError, CommandReceipts, commandHash, type CommandReceiptStore } from "@pwragent/owner-core/pwf3-command-receipts";
import type { RunThreadTodoActionRequest, ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { isAppServerBackendKind } from "@pwragent/shared/contracts/navigation";
import type { Dispatch, Lookup } from "@pwragent/shared/contracts/pwf3-registry";
import type { DomainCommandRpc, DomainServer } from "./pwf3-domain-command-rpc";

type Start = Extract<Dispatch, { tag: "todo.action" }>;
type Client = Pick<DomainCommandRpc, "dispatch" | "receipt"> | undefined;

function revision(updatedAt: number) {
  const bytes = Buffer.alloc(16);
  bytes.writeBigUInt64BE(BigInt(updatedAt), 8);
  return bytes;
}

export function reviewedTodoOwner(owner: string, store: () => CommandReceiptStore,
  get: (id: string) => ThreadTodo, run: (request: RunThreadTodoActionRequest) => Promise<{ todo: ThreadTodo }>,
): NonNullable<DomainServer["owner"]> {
  let receipts: CommandReceipts | undefined;
  const ledger = () => receipts ??= new CommandReceipts(owner, store(), encodeCbor);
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
      const { target, typedInput } = request;
      const start = request.typedInput.start;
      return ledger().dispatch(caller, request, async () => {
        const card = get(typedInput.itemId);
        if (card.backend !== target.thread.backend || card.threadId !== target.thread.threadId
          || !revision(card.updatedAt).equals(typedInput.revision)
          || !(card.action?.type === "start_thread" || (card.action?.type === "send_message" && start.startNewThread))) {
          return { state: "completed", outcome: "failed" };
        }
        const { todo } = await run({
          id: card.id, seenPrompt: start.prompt, seenExecutionMode: start.executionMode,
          seenNativeAccessMode: start.nativeAccessMode, startOnInstanceId: start.instanceId,
          cyberAccessProgram: start.program, modelSettings: { backend: "codex", model: start.model, reasoningEffort: start.reasoningEffort },
          workMode: start.workMode, speed: start.speed, environment: start.environment, placement: start.placement,
          startNewThread: start.startNewThread, allowOpenItems: start.allowOpenItems,
        });
        return {
          state: "completed", outcome: todo.status === "done" ? "completed" : "failed",
          result: {
            revision: revision(todo.updatedAt),
            ...(todo.startedThread ? { startedThread: todo.startedThread } : {}),
            ...(todo.result ? { result: todo.result } : {}),
          },
        };
      });
    },
  };
}

export async function dispatchReviewedTodoStart(owner: string, client: Client, request: RunThreadTodoActionRequest) {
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
      itemId: request.id, revision: revision(card.updatedAt), actionId: "start_thread",
      start: {
        model: settings.model, program, prompt: request.seenPrompt, executionMode: request.seenExecutionMode,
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
  const signal = new AbortController().signal;
  let result = await client.dispatch(command, 60_000, signal);
  if (!result.ok && result.error.code === E.ERR_SCOPE_DENIED) {
    throw new Error("The card owner has not granted PWF3 thread management to this viewer or its route.");
  }
  if (!result.ok && result.error.retryable) {
    result = await client.receipt(lookup, 10_000, signal);
    if (!result.ok) throw new Error("The start receipt is unavailable. Check the owner's card before retrying.");
  }
  if (!result.ok) throw new Error(`The card owner refused the native Daybreak start (PWF3 code ${result.error.code}).`);
  if (result.value.state !== "completed" || !Buffer.from(result.value.payloadHash).equals(command.payloadHash)) {
    throw new Error("The card owner's start outcome is unconfirmed. Check the card before retrying.");
  }
  if (result.value.outcome !== "completed") throw new Error("The owner declined the Daybreak start. Review the current card and destination model.");
  const receipt = result.value;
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
