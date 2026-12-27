import { record } from "@pwragent/federation/pwf3-navigation/wire";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { expect, it, vi } from "vitest";
import { todoActionDispatch } from "../../../../../packages/federation/relay/viewer";
import { ConnectActions } from "../federation/connect-actions";
import { connectOwnerPort } from "../federation/connect-owner";
import { getThreadTodoService } from "../thread-todos/thread-todo-runtime";
import { ThreadTodoError } from "../thread-todos/thread-todo-service";
import { memoryActionReceipts } from "./helpers/connect-receipts";

vi.mock("../thread-todos/thread-todo-runtime", () => ({ getThreadTodoService: vi.fn() }));

it.each(["start_review", "send_message"])("keeps failure after %s explicitly unconfirmed across restart", async actionId => {
  const thread = { id: "thread", backend: "codex" };
  const caller = { owner: "owner", receipts: "phone:a", allows: () => true };
  const request = record(await todoActionDispatch(caller.owner, thread,
    "00000000-0000-4000-8000-000000000001", Date.now(), "card", 10, actionId));
  const effect = vi.fn(async () => ({ status: "scheduled", error: "runner lost its answer" }));
  vi.mocked(getThreadTodoService).mockReturnValue({
    findForThread: () => ({ id: "card", status: "open", updatedAt: 10, action: { type: actionId } }),
    validateMessagingReviewTodo: () => {},
    resolveStartedReview: () => { throw new ThreadTodoError("not_found", "Card disappeared after submission"); },
    runAction: effect,
  } as unknown as ReturnType<typeof getThreadTodoService>);
  const { actionReceipts, counts } = memoryActionReceipts();
  const send = () => new ConnectActions({
    ...connectOwnerPort({ submitReview: effect } as never, {} as never),
    index: async () => ({ threads: [{ id: thread.id, source: thread.backend }] }) as never,
    actionReceipts,
  }, () => {}).command("todo.action", true, request, caller);
  await expect(send()).rejects.toMatchObject({ wireCode: E.ERR_INTERNAL });
  await expect(send()).rejects.toMatchObject({ wireCode: E.ERR_INTERNAL });
  expect(effect).toHaveBeenCalledOnce();
  expect(counts.writes).toBe(1);
});
