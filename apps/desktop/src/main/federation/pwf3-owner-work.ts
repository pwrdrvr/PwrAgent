import { randomBytes } from "node:crypto";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { CommandError } from "@pwragent/owner-core/pwf3-command-receipts";
import { SetupDecisionRefused } from "@pwragent/owner-core/setup-proposal-service";
import type { OwnerCommands, OwnerQueries, QueryResult } from "../app-server/pwf3-domain-dispatch";
import {
  decideLocalSetupProposalForFederation,
  listLocalSetupProposalsForFederation,
} from "./federation-setup-proposals";
import type { DesktopEngineServices } from "./pwf3-desktop-owner-bindings";
import { omitUndefinedFields as clean } from "./pwf3-desktop-domain-adapter";
import { addReviewNextStepCard, getThreadTodoService, readThreadTodoPlacement, runWithTodoBeforeWrite } from "../thread-todos/thread-todo-runtime";
import { InboxRefusal } from "./connect-inbox";
import type { ReviewAutoFixStatus } from "@pwragent/shared/contracts/thread-reviews";

const completed = { state: "completed", outcome: "completed" } as const;
const failed = { state: "completed", outcome: "failed" } as const;
class PreWriteRevokedError extends Error {}

export async function recoverHiddenReviewStep(
  registry: DesktopEngineServices["registry"], thread: Parameters<typeof readThreadTodoPlacement>[1],
  step: string, actionId: string, retry = false,
) {
  const todos = getThreadTodoService();
  const key = `review-step:${actionId}`;
  // A cancel can commit before the card write fails. A retry repairs that
  // gap, but must never reopen a card the operator has already settled.
  const placement = await readThreadTodoPlacement(registry, thread);
  const recorded = () => todos.list({ ...thread, status: "all" }).some(card => card.key === key);
  if (retry && recorded()) return;
  const save = () => addReviewNextStepCard(todos, thread, placement,
    "This review was edited or removed on a computer that couldn't show its next step. The step wasn't sent.", step, key);
  try {
    save();
  } catch {
    // The cancelled row can disappear before the viewer can retry.
    if (!recorded()) save();
  }
}

/** Released viewers reject an Auto-fix status with a field they do not know. */
function wireAutoFix<T extends { status: ReviewAutoFixStatus }>(result: T, nextSteps = false): T {
  if (nextSteps) return result;
  const { nextSteps: _nextSteps, ...status } = result.status;
  return { ...result, status };
}

type Cards = QueryResult<"todo.cards">;

// Materialize each owner read once. Continuations consume a single page,
// scoped to the authenticated viewer, operation and original filters.
function cardReader(desktop: Pick<DesktopEngineServices, "reviews">): OwnerQueries["todoCards"] {
  type Entry = { scope: string; pages: Cards[]; expires: number; bytes: number };
  const continuations = new Map<string, Entry>();
  const budget = 16 * 1024 * 1024;
  return async (input, caller) => {
    const scope = JSON.stringify([caller.authenticatedOrigin, input.kind, input.value]);
    const pages: Cards[] = [];
    let entry: Entry;
    if ("cursor" in input && input.cursor) {
      const key = Buffer.from(input.cursor).toString("hex");
      const saved = continuations.get(key);
      if (!saved || saved.expires <= Date.now() || saved.scope !== scope) throw new CommandError(E.ERR_CURSOR_EXPIRED);
      continuations.delete(key);
      entry = saved;
    } else {
      const service = desktop.reviews;
      let bytes = 0;
      function page<T>(items: T[], project: (rows: T[]) => Cards) {
        let rows: T[] = [];
        let size = 0;
        for (const item of items) {
          const length = Buffer.byteLength(JSON.stringify(item));
          if ((bytes += length) > budget) throw new CommandError(E.ERR_ITEM_TOO_LARGE);
          if (rows.length && (rows.length >= 200 || size + length > 512 * 1024)) {
            pages.push(project(rows));
            rows = [];
            size = 0;
          }
          size += length;
          rows.push(item);
        }
        pages.push(project(rows));
      }
      switch (input.kind) {
        case "listTodos": {
          const { todos, ...info } = await service.listTodos(input.value);
          page(todos, rows => ({ kind: "listTodos", value: { ...info, todos: rows } }));
          break;
        }
        case "snapshotFeed": {
          const { todos, ...info } = await service.snapshotFeed(input.value);
          page(todos, rows => ({ kind: "snapshotFeed", value: { ...info, todos: rows } }));
          break;
        }
        case "listReviews": {
          const { reviews } = await service.listReviews(input.value);
          page(reviews, rows => ({ kind: "listReviews", value: { reviews: rows } }));
          break;
        }
        case "listProjects": return { kind: input.kind, value: clean(await service.listProjects(input.value)) };
        case "listDispatchEnvironments": return { kind: input.kind, value: clean(await service.listDispatchEnvironments(input.value)) };
        case "readReviewAutoFix": return { kind: input.kind, value: clean(wireAutoFix(service.readReviewAutoFix(input.value), input.nextSteps)) };
      }
      entry = { scope, pages: pages.reverse(), expires: Date.now() + 60_000, bytes };
    }
    caller.signal.throwIfAborted();
    const result = clean(entry.pages.pop()!);
    if (!entry.pages.length) return result;
    let retained = entry.bytes;
    for (const [key, other] of continuations) {
      if (other.expires <= Date.now()) continuations.delete(key);
      else retained += other.bytes;
    }
    while (retained > budget || continuations.size >= 32) {
      const [key, oldest] = continuations.entries().next().value!;
      retained -= oldest.bytes;
      continuations.delete(key);
    }
    const cursor = randomBytes(20);
    continuations.set(cursor.toString("hex"), entry);
    return { ...result, cursor };
  };
}

export function ownerWork(desktop: Pick<DesktopEngineServices, "registry" | "reviews" | "questions" | "research" | "notices" | "decisions">) {
  const reads: Pick<OwnerQueries, "todoCards" | "operatorQueue" | "researchRecords" | "notificationsInbox" | "setupProposals"> = {
    todoCards: cardReader(desktop),
    async operatorQueue(input) {
      switch (input.kind) {
        case "list":
          return { kind: input.kind, value: clean(await desktop.questions.list(input.value)) };
        case "listPending":
          return { kind: input.kind, value: clean(desktop.questions.listPending(input.value).map(({ notification, ...item }) => ({
            ...item, notification: { method: notification.method, params: notification.params },
          }))) };
        case "listDismissed":
          return { kind: input.kind, value: clean(await desktop.questions.listDismissed(input.value)) };
      }
    },
    async researchRecords(input) {
      switch (input.kind) {
        case "snapshot":
          return { kind: input.kind, value: clean(await desktop.research.snapshot(input.value)) };
        case "changes":
          return { kind: input.kind, value: clean(await desktop.research.changes(input.value)) };
        case "events":
          return { kind: input.kind, value: clean(await desktop.research.events(input.value)) };
        case "search":
          return { kind: input.kind, value: clean(await desktop.research.search(input.value)) };
        case "readItem":
          return { kind: input.kind, value: clean(await desktop.research.readItem(input.value)) };
        case "harnessStatus":
          return { kind: input.kind, value: clean(await desktop.research.harnessStatus(input.value)) };
        case "harnessCheck":
          return { kind: input.kind, value: clean(await desktop.research.harnessCheck(input.value)) };
        case "listMathosSwarms":
          return { kind: input.kind, value: clean(await desktop.research.listMathosSwarms(input.value)) };
      }
    },
    async notificationsInbox(input) {
      return { kind: input.kind, value: clean(await desktop.notices(input.value)) };
    },
    async setupProposals(input) {
      const value = await listLocalSetupProposalsForFederation(() => desktop.registry.setupProposalOperator);
      return { kind: input.kind, value: clean(value) };
    },
  };
  const writes: Pick<OwnerCommands, "todoChange" | "operatorRespond" | "researchApply" | "notificationsChange" | "setupDecide"> = {
    async todoChange(target, input, caller) {
      caller.recheck?.();
      const beforeWrite = () => {
        try {
          caller.recheck?.();
        } catch (error) {
          throw new PreWriteRevokedError(error instanceof Error ? error.message : String(error));
        }
      };
      try {
        switch (input.kind) {
          case "updateReview":
            return { ...completed, result: { kind: input.kind, value: clean(await desktop.reviews.updateReview(input.value)) } };
          case "resolveTodo":
            return { ...completed, result: { kind: input.kind, value: clean(await desktop.reviews.resolveTodo(input.value)) } };
          case "resolveTodosBatch":
            return { ...completed, result: { kind: input.kind, value: clean(await desktop.reviews.resolveTodosBatch(input.value)) } };
          case "setItemChecked":
            return { ...completed, result: { kind: input.kind, value: clean(await desktop.reviews.setItemChecked(input.value)) } };
          case "setProject":
            return { ...completed, result: { kind: input.kind, value: clean(await runWithTodoBeforeWrite(beforeWrite, () => desktop.reviews.setProject(input.value))) } };
          case "setAccess":
            return { ...completed, result: { kind: input.kind, value: clean(await desktop.reviews.setAccess(input.value)) } };
          case "runAction":
            return { ...completed, result: { kind: input.kind, value: clean(await desktop.reviews.runAction(input.value)) } };
          case "raisePlan":
            return { ...completed, result: { kind: input.kind, value: clean(await runWithTodoBeforeWrite(beforeWrite, () => desktop.reviews.raisePlan(input.value))) } };
          case "disarmReviewAutoFix": {
            const { backend, threadId, turnId } = input.value;
            const thread = { backend, threadId };
            const hiddenStep = () => desktop.reviews.readReviewAutoFix(thread).status.nextSteps?.[turnId];
            const placement = !target.nextSteps && hiddenStep() && await readThreadTodoPlacement(desktop.registry, thread);
            // Recheck after placement. Nothing may yield between observing
            // the step, dropping it from memory and saving its card.
            beforeWrite();
            const step = placement && hiddenStep();
            const result = desktop.reviews.disarmReviewAutoFix(input.value);
            if (placement && step && result.disarmed) {
              addReviewNextStepCard(getThreadTodoService(), thread, placement,
                "Auto-fix was stopped on a computer that couldn't show the review's next step. The step wasn't sent.", step);
            }
            return { ...completed, result: { kind: input.kind, value: clean(wireAutoFix(result, target.nextSteps)) } };
          }
          case "reviewCiDeployment":
            return { ...completed, result: { kind: input.kind, value: clean(await desktop.reviews.reviewCiDeployment(input.value)) } };
          case "viewerStart":
            return { ...completed, result: { kind: input.kind, value: clean(await desktop.reviews.viewerStart(input.value)) } };
        }
      } catch (error) {
        if (error instanceof PreWriteRevokedError) return failed;
        throw error;
      }
    },
    async operatorRespond(target, input, caller) {
      caller.recheck?.();
      switch (input.kind) {
        case "decide": {
          if (target.operatorAction !== "decide" || !desktop.decisions) return failed;
          try {
            const value = await desktop.decisions.answer(input.value, {
              thread: target.thread, itemKind: target.itemKind,
              recheck() {
                try { caller.recheck?.(); }
                catch { throw new InboxRefusal(E.ERR_SCOPE_DENIED, "Access changed."); }
              },
            });
            return { ...completed, result: { kind: input.kind, value } };
          } catch (error) {
            if (!(error instanceof InboxRefusal)) throw error;
            const refused = error.code === E.ERR_SCOPE_DENIED ? "denied" : error.code === E.ERR_RESOURCE_NOT_FOUND ? "gone"
              : error.code === E.ERR_CONFLICT ? "changed" : "invalid";
            return { ...failed, result: { kind: input.kind, value: { refused } } };
          }
        }
        case "reply":
          return { ...completed, result: { kind: input.kind, value: clean(await desktop.questions.reply(input.value)) } };
        case "markSeen":
          await desktop.questions.markSeen(input.value);
          return { ...completed, result: { kind: input.kind, value: {} } };
        case "dismiss":
          await desktop.questions.dismiss(input.value);
          return { ...completed, result: { kind: input.kind, value: {} } };
      }
    },
    async researchApply(_, input, caller) {
      caller.recheck?.();
      switch (input.kind) {
        case "prepare":
          return { ...completed, result: { kind: input.kind, value: clean(await desktop.research.prepare(input.value)) } };
        case "work":
          return { ...completed, result: { kind: input.kind, value: clean(await desktop.research.work(input.value)) } };
        case "withdraw":
          await desktop.research.withdraw(input.value);
          return { ...completed, result: { kind: input.kind, value: {} } };
        case "update":
          return { ...completed, result: { kind: input.kind, value: clean(await desktop.research.update(input.value)) } };
        case "harnessStart":
          return { ...completed, result: { kind: input.kind, value: clean(await desktop.research.harnessStart(input.value)) } };
        case "harnessReconcile":
          return { ...completed, result: { kind: input.kind, value: clean(await desktop.research.harnessReconcile(input.value)) } };
      }
    },
    async notificationsChange(_, input, caller) {
      caller.recheck?.();
      if (input.kind !== input.value.action) throw new CommandError(E.ERR_INVALID_REQUEST);
      return { ...completed, result: { kind: input.kind, value: clean(await desktop.notices(input.value)) } };
    },
    async setupDecide(_, input, caller) {
      caller.recheck?.();
      if (input.kind !== input.value.action) throw new CommandError(E.ERR_INVALID_REQUEST);
      try {
        const value = await decideLocalSetupProposalForFederation(() => desktop.registry.setupProposalOperator, input.value);
        return { ...completed, result: { kind: input.kind, value: clean(value) } };
      } catch (error) {
        if (error instanceof SetupDecisionRefused) return { state: "completed", outcome: "failed" };
        throw error;
      }
    },
  };
  return { reads, writes };
}
