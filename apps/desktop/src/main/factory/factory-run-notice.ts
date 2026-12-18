import { parseThreadUrl } from "@pwragent/shared/contracts/thread-link";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import type { FactoryRun } from "@pwragent/shared/factory-autopilot";
import type { ThreadTodoService } from "../thread-todos/thread-todo-service";

export function raiseFactoryRunNotice(
  todos: Pick<ThreadTodoService, "raiseFactoryNotice">,
  run: Pick<FactoryRun, "id" | "projectKey" | "repository" | "threads" | "linkedThread">,
  notice: { key: string; title: string; detail: string },
  linkedRef?: string,
  available: (owner: { backend: AppServerBackendKind; threadId: string }) => boolean = () => true,
): boolean {
  const ref = linkedRef ?? run.linkedThread?.threadRef ?? run.threads.builder ?? run.threads.spec
    ?? run.threads.steward ?? run.threads.reviewer ?? run.threads.verifier;
  const parsed = ref && parseThreadUrl(ref);
  const owner = parsed && parsed.backend && !parsed.instanceId ? { backend: parsed.backend, threadId: parsed.threadId } : undefined;
  const path = run.projectKey.slice("directory:".length);
  todos.raiseFactoryNotice({
    owner: owner && available(owner) ? owner : undefined,
    sourceProject: { key: run.projectKey, label: run.repository, path },
    ...notice,
  });
  return true;
}
