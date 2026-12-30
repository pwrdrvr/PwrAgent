import { isDreamingBuilderKey } from "@pwragent/shared/automation-savings";
import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import { AutomationStore } from "@pwragent/sqlite-storage/automation-store";
import { AutomationSavingsStore } from "@pwragent/sqlite-storage/automation-savings-store";
import { ThreadTodoStore } from "./thread-todo-store";
import { getAppStateDb } from "../state/app-state";

export function readDreamingSchedule() {
  return new AutomationStore(getAppStateDb()).dreamingSchedule();
}

export function readDreamingSchedules() {
  return new AutomationStore(getAppStateDb()).dreamingSchedules();
}

export function automationSavingsStorage(db = getAppStateDb()) {
  return new AutomationSavingsStore(db);
}

// Synchronous persisted reads only. Do not call readDreaming here, even
// for status, since that can start a fresh evidence calculation.
export function readPhoneDreaming(cards: readonly ThreadTodo[], db = getAppStateDb()) {
  const store = automationSavingsStorage(db);
  const studies = store.studies().filter(item => item.builderKey);
  const todos = new ThreadTodoStore(db);
  // Failed environment setup is intentionally ineligible for adoption.
  // Check recent completions separately and verify each builder receipt.
  const recent = todos.list({ status: "done", limit: 100 }).filter(todo => todo.startedThread);
  const keys = new Set([...cards.map(c => c.key), ...recent.map(c => c.key), ...studies.map(s => s.builderKey)].filter(isDreamingBuilderKey));
  const outcomes = todos.verifiedBuilders([...keys]).map(({ todo, receipt }) => ({
    title: todo.title, updatedAt: todo.resolvedAt ?? todo.updatedAt, key: todo.key!, todoId: todo.id,
    status: todo.status, backend: todo.backend, threadId: todo.threadId,
    destination: (todo.targetProject ?? todo.sourceProject)?.key, projectKey: receipt.projectKey,
    claimed: receipt.claimed, tracked: receipt.tracked, child: todo.startedThread,
  }));
  return { ...store.dreamingStatus(), ...new AutomationStore(db).dreamingSchedules(), outcomes, studies };
}
