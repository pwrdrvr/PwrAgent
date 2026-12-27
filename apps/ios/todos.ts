import type { CodexSpeed } from "../../packages/shared/src/codex-speed";
import { WireErrorCode, type DetCbor } from "../../packages/shared/src/contracts/pwf3";
import {
  FALLBACK_PROJECT_UNAVAILABLE_LABEL,
  sanitizeProjectDisplayName,
  sanitizeUserVisibleErrorText,
} from "../../packages/shared/src/connect-display-labels";
import { fields, ReadError } from "../../packages/federation/relay/viewer";
import type { Computer } from "./dashboard";

type Fields = Map<number, DetCbor>;

export type ConnectTodoStep = {
  id: string;
  text: string;
  checked: boolean;
  prerequisite: boolean;
};

export type ConnectTodoCiApproval = {
  url: string;
  repository: string;
  runId: number;
  workflowName?: string;
  environments: string[];
};

export type ConnectTodoAction = {
  type: "start_review" | "merge_pull_request" | "start_thread" | "send_message"
    | "mark_dependency_done" | "add_forge_hands_off_rule" | "approve_ci";
  label?: string;
  pullRequest?: string;
  mergeMethod?: "merge" | "squash" | "rebase";
  prompt?: string;
  promptHash?: Uint8Array;
  targetBackend?: string;
  targetThreadTitle?: string;
  executionMode?: "inherit" | "default" | "auto" | "full-access";
  nativeAccessMode?: string;
  ciApprovals?: ConnectTodoCiApproval[];
};

export type ConnectTodo = {
  host: Computer;
  /** The owner behind host, when it is another computer. */
  remote?: string;
  id: string;
  backend: string;
  threadId: string;
  threadTitle?: string;
  project?: string;
  title: string;
  detail?: string;
  kind: string;
  updatedAt: number;
  error?: string;
  running: boolean;
  action?: ConnectTodoAction;
  items: ConnectTodoStep[];
};

export type ConnectProjectTarget = {
  key: string;
  label: string;
  kind: "project" | "scratch";
  defaultBackend?: string;
  /** Where a thread opens. Absent where the project has no choice. */
  workspace?: "local" | "worktree";
  /** The project's environments, and the one a thread opens on. Absent where it has none to offer. */
  environments?: { id: string; name?: string }[];
  environment?: string;
};

export type ConnectLaunchModel = {
  id: string;
  label?: string;
  group?: string;
  /** The level it opens on. */
  effort?: string;
  efforts: string[];
  /** Empty when it has only the one. */
  speeds: CodexSpeed[];
};

type LaunchAccess = "default" | "auto" | "full-access";

/** What the computer offers for a new thread. It checks each choice again. */
export type ConnectLaunchOptions = {
  models: ConnectLaunchModel[];
  more: number;
  model?: string;
  speed?: CodexSpeed;
  access: LaunchAccess[];
  /** The access it opens on. */
  opens?: LaunchAccess;
};

export type ConnectBackendOption = {
  id: string;
  label: string;
  defaultModel?: string;
  /** Only a computer that takes choices sends them (CONNECT v10). */
  launch?: ConnectLaunchOptions;
};

export type ConnectLaunchTargets = {
  projects: ConnectProjectTarget[];
  backends: ConnectBackendOption[];
  defaultBackend?: string;
};

/** Say why another computer did not answer, without claiming an outcome. */
export function refusalText(error: unknown, name: string) {
  if (!(error instanceof ReadError)) return;
  if (error.detail) return sanitizeUserVisibleErrorText(error.detail);
  if (error.code === WireErrorCode.ERR_PEER_OFFLINE) return name + " is offline. Try again when it reconnects.";
  if (error.code === WireErrorCode.ERR_PEER_DISCONNECTED || error.code === WireErrorCode.ERR_DEADLINE_EXCEEDED) {
    return name + " didn’t confirm this. Check it there before you try again.";
  }
}

function str(value: DetCbor | undefined): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function num(value: DetCbor | undefined): number {
  return typeof value === "bigint" ? Number(value) : typeof value === "number" ? value : 0;
}

// The contract has already checked every value. These only name the fields.
function decodeLaunch(value: DetCbor | undefined): ConnectLaunchOptions | undefined {
  if (!(value instanceof Map)) return;
  const list = <T extends string>(item: DetCbor | undefined) => (Array.isArray(item) ? item : []) as T[];
  return {
    models: (Array.isArray(value.get(1)) ? value.get(1) as DetCbor[] : []).map(raw => {
      const row = fields(raw);
      return { id: String(row.get(1)), label: str(row.get(2)), group: str(row.get(3)), effort: str(row.get(4)),
        efforts: list(row.get(5)), speeds: list<CodexSpeed>(row.get(6)) };
    }),
    more: num(value.get(2)), model: str(value.get(3)), speed: str(value.get(4)) as CodexSpeed | undefined,
    access: list<LaunchAccess>(value.get(5)), opens: str(value.get(6)) as LaunchAccess | undefined,
  };
}

export function decodeLaunchTargets(page: Fields): ConnectLaunchTargets {
  const rows = page.get(6);
  const projects: ConnectProjectTarget[] = [];
  if (Array.isArray(rows)) {
    for (const raw of rows) {
      const row = fields(raw);
      const key = str(row.get(1));
      const rawLabel = str(row.get(2));
      const kind = row.get(3) === "scratch" ? "scratch" : "project";
      if (!key || !rawLabel) continue;
      const label = sanitizeProjectDisplayName(rawLabel, { projectKey: key })
        ?? (kind === "scratch" ? "Scratch" : FALLBACK_PROJECT_UNAVAILABLE_LABEL);
      const environments = row.get(6);
      projects.push({ key, label, kind, defaultBackend: str(row.get(4)),
        workspace: str(row.get(5)) as ConnectProjectTarget["workspace"],
        ...(Array.isArray(environments) && { environment: str(row.get(7)), environments: environments.map(raw => {
          const item = fields(raw);
          return { id: String(item.get(1)), name: str(item.get(2)) };
        }) }) });
    }
  }
  const backends: ConnectBackendOption[] = [];
  const meta = page.get(10);
  let defaultBackend: string | undefined;
  if (meta instanceof Map) {
    const rawBackends = meta.get(1);
    if (Array.isArray(rawBackends)) {
      for (const raw of rawBackends) {
        const entry = fields(raw);
        const id = str(entry.get(1));
        const label = str(entry.get(2));
        if (!id || !label) continue;
        backends.push({ id, label, defaultModel: str(entry.get(3)), launch: decodeLaunch(entry.get(4)) });
      }
    }
    defaultBackend = str(meta.get(2));
  }
  return { projects, backends, defaultBackend };
}

export function decodeTodos(host: Computer, page: Fields, remote?: string): ConnectTodo[] {
  const rows = page.get(6);
  if (!Array.isArray(rows)) return [];
  const list: ConnectTodo[] = [];
  for (const raw of rows) {
    const row = fields(raw);
    const id = str(row.get(1));
    const backend = str(row.get(2));
    const threadId = str(row.get(3));
    const title = str(row.get(6));
    const kind = str(row.get(8)) ?? "note";
    if (!id || !backend || !threadId || !title) continue;
    let action: ConnectTodoAction | undefined;
    const rawAction = row.get(12);
    if (rawAction instanceof Map) {
      const type = str(rawAction.get(1)) as ConnectTodoAction["type"] | undefined;
      if (type) {
        const rawApprovals = rawAction.get(11);
        const ciApprovals: ConnectTodoCiApproval[] | undefined = Array.isArray(rawApprovals)
          ? rawApprovals.map(entry => {
              const rec = fields(entry);
              const envs = rec.get(5);
              return {
                url: str(rec.get(1)) ?? "",
                repository: str(rec.get(2)) ?? "",
                runId: num(rec.get(3)),
                workflowName: str(rec.get(4)),
                environments: Array.isArray(envs) ? envs.filter((e): e is string => typeof e === "string") : [],
              };
            }).filter(entry => !!entry.url)
          : undefined;
        const hash = rawAction.get(6);
        const method = str(rawAction.get(4));
        const mode = str(rawAction.get(9));
        action = {
          type,
          label: str(rawAction.get(2)),
          pullRequest: str(rawAction.get(3)),
          mergeMethod: method === "merge" || method === "squash" || method === "rebase" ? method : undefined,
          prompt: str(rawAction.get(5)),
          promptHash: hash instanceof Uint8Array && hash.length === 32 ? new Uint8Array(hash) : undefined,
          targetBackend: str(rawAction.get(7)),
          targetThreadTitle: str(rawAction.get(8)),
          executionMode: mode === "inherit" || mode === "default" || mode === "auto" || mode === "full-access" ? mode : undefined,
          nativeAccessMode: str(rawAction.get(10)),
          ciApprovals: ciApprovals?.length ? ciApprovals : undefined,
        };
      }
    }
    const rawItems = row.get(13);
    const items: ConnectTodoStep[] = Array.isArray(rawItems)
      ? rawItems.map(entry => {
          const rec = fields(entry);
          return {
            id: str(rec.get(1)) ?? "",
            text: str(rec.get(2)) ?? "",
            checked: rec.get(3) === true,
            prerequisite: rec.get(4) === true,
          };
        }).filter(step => !!step.id && !!step.text)
      : [];
    list.push({
      host,
      remote,
      id,
      backend,
      threadId,
      threadTitle: str(row.get(4)),
      project: sanitizeProjectDisplayName(row.get(5)),
      title,
      detail: str(row.get(7)),
      kind,
      updatedAt: num(row.get(9)),
      error: str(row.get(10)),
      running: row.get(11) === true,
      action,
      items,
    });
  }
  return list;
}
