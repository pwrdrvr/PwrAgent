import { useCallback, useRef, type ReactNode } from "react";
import {
  threadTodoSeenExecutionMode,
  threadTodoSeenNativeAccessMode,
  threadTodoStartActionForRun,
  type ThreadTodo,
} from "@pwragent/shared/contracts/thread-todos";
import type { DesktopApi } from "../../lib/desktop-api";
import { useExecutionModeSelection } from "../../lib/useExecutionModeSelection";
import type { ThreadTodoRunOptions } from "./thread-todos-view";

/**
 * Whether running this card starts a thread at Full Access the operator has
 * not chosen yet. An agent proposed the mode, including one that could not
 * have started the thread itself (a Voice or Star Map manager at Default
 * Access), so the card is the operator's escalation and passes the gate.
 * Sending the prompt to an existing thread applies no mode, and a card that
 * names none inherits its own thread's, which raises nothing. The operator's
 * pick from the card's access picker is stored as the card's mode, so a pick of
 * Full Access, or of an agent's own Yolo mode, which stores Full Access as
 * its level, passes the gate here.
 */
export function threadTodoRunRaisesToFullAccess(
  todo: ThreadTodo,
  options?: ThreadTodoRunOptions,
): boolean {
  return threadTodoStartActionForRun(todo.action, options)?.executionMode === "full-access";
}

/**
 * The run options plus the access the operator saw on a start card. The
 * card's owner refuses the start when its stored card says otherwise, since
 * the gate below judged only this copy.
 */
export function withSeenExecutionMode(
  todo: ThreadTodo,
  options?: ThreadTodoRunOptions,
): ThreadTodoRunOptions | undefined {
  const action = threadTodoStartActionForRun(todo.action, options);
  if (!action) return options;
  return {
    ...options,
    ...(todo.federationTarget && options?.cyberAccessProgram ? {
      reviewedCard: todo,
    } : {}),
    ...(todo.federationTarget ? { seenPrompt: action.prompt } : {}),
    ...(todo.federationTarget && todo.dispatchDefaults?.startThroughViewer && options?.startOnInstanceId
      ? { startThroughViewer: true, seenSourceExecutionMode: todo.dispatchDefaults.threadExecutionMode ?? "default" } : {}),
    seenExecutionMode: threadTodoSeenExecutionMode(action),
    seenNativeAccessMode: threadTodoSeenNativeAccessMode(action),
  };
}

export type ThreadTodoFullAccessGate = {
  /** Mount where the surface renders; it portals to `document.body`. */
  fullAccessRiskDialog: ReactNode;
  /**
   * Runs the card now, or once the operator accepts "Enable Full Access?".
   * A declined dialog leaves the promise pending, which the card reads as
   * "nothing happened". A second gated run replaces the first.
   */
  gateRun: <T>(
    todo: ThreadTodo,
    options: ThreadTodoRunOptions | undefined,
    run: () => Promise<T>,
  ) => Promise<T>;
};

export function useThreadTodoFullAccessGate(params: {
  desktopApi?: DesktopApi;
  dismissed?: boolean;
  onDismiss?: () => Promise<void>;
}): ThreadTodoFullAccessGate {
  const pendingRunRef = useRef<(() => void) | undefined>(undefined);
  const {
    fullAccessRiskDialog,
    requestExecutionModeSelection,
  } = useExecutionModeSelection({
    applyExecutionMode: () => {
      const run = pendingRunRef.current;
      pendingRunRef.current = undefined;
      run?.();
    },
    // The card's new thread does not exist yet, so nothing is at Full Access.
    currentExecutionMode: "default",
    ...params,
  });
  const gateRun = useCallback(<T,>(
    todo: ThreadTodo,
    options: ThreadTodoRunOptions | undefined,
    run: () => Promise<T>,
  ): Promise<T> => {
    if (!threadTodoRunRaisesToFullAccess(todo, options)) return run();
    return new Promise<T>((resolve, reject) => {
      pendingRunRef.current = () => {
        run().then(resolve, reject);
      };
      requestExecutionModeSelection("full-access");
    });
  }, [requestExecutionModeSelection]);
  return { fullAccessRiskDialog, gateRun };
}
