import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { CLAUDE_NATIVE_SUBAGENT_MONITOR_ID_PREFIX } from "@pwragent/shared/subagent-kind";
import { type AppServerBackgroundTask } from "@pwragent/shared/contracts/normalized-app-server";
import { type ThreadSubAgentStatus } from "@pwragent/shared/contracts/navigation";

export type ClaudeTaskStatus = "running" | "completed" | "failed" | "stopped";

export type ClaudeTask = {
  taskId: string;
  runId?: string;
  toolUseId?: string;
  taskType?: string;
  subagentType?: string;
  description: string;
  /** Housekeeping the CLI asks hosts to keep out of activity indicators. */
  ambient: boolean;
  backgrounded: boolean;
  status: ClaudeTaskStatus;
  progress?: string;
  /** The report Claude settled the task with. */
  summary?: string;
  /**
   * What a sub-agent is doing now: the latest progress frame's description
   * ("Running List files", "Reading app.css"). Held in memory only; it is
   * command text, and it changes with every tool call.
   */
  activity?: string;
  /** When this process first saw the task; held in memory only. */
  startedAt?: number;
  /** The live background set has named this task. */
  namedLive?: boolean;
};

/** The Sub-agents card for one Claude sub-agent (an Agent tool task). */
export type ClaudeSubAgentCard = {
  monitorId: string;
  taskId: string;
  task: string;
  status: ThreadSubAgentStatus;
  agentName?: string;
  lastMessage?: string;
  startedAt?: number;
};

export type ClaudeSubAgentActivity = { monitorId: string; activity: string };

/** Longest activity line kept; the row shows one ellipsized line of it. */
export const CLAUDE_SUB_AGENT_ACTIVITY_MAX_LENGTH = 240;

function claudeSubAgentMonitorId(taskId: string): string {
  return `${CLAUDE_NATIVE_SUBAGENT_MONITOR_ID_PREFIX}${taskId}`;
}

/** One line of a progress description, bounded; undefined when it says nothing. */
export function claudeSubAgentActivityText(description: string | undefined): string | undefined {
  const line = description?.replace(/\s+/g, " ").trim();
  if (!line) return undefined;
  // Cut between code points: a UTF-16 cut can strand half a surrogate pair.
  const points = Array.from(line);
  return points.length > CLAUDE_SUB_AGENT_ACTIVITY_MAX_LENGTH
    ? `${points.slice(0, CLAUDE_SUB_AGENT_ACTIVITY_MAX_LENGTH - 1).join("")}…` : line;
}

/** A sub-agent Claude runs for the Agent tool, not a command. */
export function isClaudeSubAgentTask(task: ClaudeTask): boolean {
  return task.taskType === "local_agent";
}

/** A settled task, for the tool call that started it. */
export type ClaudeTaskSettlement = {
  task: ClaudeTask;
  summary: string;
};

/**
 * Tracks the tasks one Claude process runs: shell commands, sub-agents,
 * monitors, and workflows. Claude reports them twice: as task_* edges, and as
 * `background_tasks_changed`, the full set of live background tasks. The CLI
 * documents the set as authoritative, so once it has been seen a background
 * task counts as running only while the set names it. A foreground task is
 * never in the set; its edges alone describe it.
 */
export class ClaudeTaskTracker {
  private readonly tasks = new Map<string, ClaudeTask>();
  /** Tasks holding an activity line, so reading the lines skips settled history. */
  private readonly linedTaskIds = new Set<string>();
  private liveBackground?: Set<string>;

  constructor(private readonly now: () => number = Date.now) {}

  /** Run IDs sort in opening order. A resumed task owns fresh state even
   * when its snapshot or progress arrives before its start. Older CLIs
   * identify the whole lifecycle by task ID alone.
   */
  private acceptRun(taskId: string, runId?: string): boolean {
    const current = this.tasks.get(taskId);
    if (current?.runId !== undefined && (runId === undefined || runId < current.runId)) return false;
    if (runId !== undefined && current?.runId !== runId) {
      if (current && current.runId === undefined) {
        current.runId = runId;
      } else {
        this.linedTaskIds.delete(taskId);
        this.tasks.set(taskId, {
          taskId, runId, description: "", ambient: false, backgrounded: false,
          status: "running", startedAt: this.now(),
        });
      }
    }
    return true;
  }

  /** Returns the task a notification settled. */
  apply(message: SDKMessage): { settled?: ClaudeTaskSettlement } {
    if (message.type !== "system") return {};
    if ((message.subtype === "task_started" || message.subtype === "task_updated"
      || message.subtype === "task_progress" || message.subtype === "task_notification")
      && !this.acceptRun(message.task_id, message.run_id)) return {};
    let settled: ClaudeTaskSettlement | undefined;
    if (message.subtype === "task_started") {
      const previous = this.tasks.get(message.task_id);
      this.tasks.set(message.task_id, {
        ...previous,
        taskId: message.task_id,
        toolUseId: message.tool_use_id ?? previous?.toolUseId,
        taskType: message.task_type ?? previous?.taskType,
        subagentType: message.subagent_type ?? previous?.subagentType,
        description: message.description || previous?.description || "",
        ambient: message.ambient === true || message.skip_transcript === true || previous?.ambient === true,
        // The CLI sets is_backgrounded only for agents and shells. A monitor
        // or workflow the live set already names is a background task.
        backgrounded: message.is_backgrounded
          ?? (previous?.backgrounded === true || this.liveBackground?.has(message.task_id) === true),
        status: message.run_id === undefined ? "running" : previous?.status ?? "running",
        startedAt: previous?.startedAt ?? this.now(),
      });
    } else if (message.subtype === "task_updated") {
      const task = this.tasks.get(message.task_id);
      if (task) {
        if (message.patch.description) task.description = message.patch.description;
        if (message.patch.is_backgrounded !== undefined) task.backgrounded = message.patch.is_backgrounded;
        const status = message.patch.status;
        if (status === "completed" || status === "failed") task.status = status;
        else if (status === "killed") task.status = "stopped";
      }
    } else if (message.subtype === "task_progress") {
      const task = this.tasks.get(message.task_id);
      if (task) {
        task.toolUseId ??= message.tool_use_id;
        const progress = message.summary
          ?? (message.last_tool_name ? `${message.usage.tool_uses} tool uses · last ${message.last_tool_name}` : undefined);
        if (progress) task.progress = progress;
        // A progress frame's description is the worker's latest activity
        // ("Running cd /Users/…", "Reading app.css"), not its task. Copying it
        // renamed every sub-agent row to whatever command it ran last; it is
        // the row's second line instead.
        const activity = claudeSubAgentActivityText(message.description);
        if (activity) {
          task.activity = activity;
          this.linedTaskIds.add(task.taskId);
        }
      }
    } else if (message.subtype === "task_notification") {
      const task = this.tasks.get(message.task_id) ?? {
        taskId: message.task_id, toolUseId: message.tool_use_id, description: "",
        ambient: false, backgrounded: true, status: "running" as const, startedAt: this.now(),
      };
      task.toolUseId ??= message.tool_use_id;
      task.ambient ||= message.ambient === true || message.skip_transcript === true;
      task.status = message.status;
      if (message.summary) task.summary = message.summary;
      this.tasks.set(task.taskId, task);
      settled = { task, summary: message.summary };
    } else if (message.subtype === "background_tasks_changed") {
      const nextLive = new Set<string>();
      for (const entry of message.tasks) {
        if (!this.acceptRun(entry.task_id, entry.run_id)) {
          // This row describes an earlier run. It says nothing about whether
          // the current one joined or left the background set.
          if (!this.liveBackground || this.liveBackground.has(entry.task_id)) nextLive.add(entry.task_id);
          continue;
        }
        nextLive.add(entry.task_id);
        const task = this.tasks.get(entry.task_id);
        if (task) {
          // A finishing task leaves the set after its notification; the set
          // never revives a task that already settled.
          task.backgrounded = true;
          task.namedLive = true;
          task.description ||= entry.description;
          task.taskType ??= entry.task_type;
          task.subagentType ??= entry.subagent_type;
          task.ambient ||= entry.ambient === true;
        } else {
          // Started before this process was observed, or a CLI that sends
          // no edge for this task type.
          this.tasks.set(entry.task_id, {
            taskId: entry.task_id, taskType: entry.task_type, subagentType: entry.subagent_type,
            description: entry.description, ambient: entry.ambient === true,
            backgrounded: true, status: "running", startedAt: this.now(), namedLive: true,
          });
        }
      }
      this.liveBackground = nextLive;
    }
    return { settled };
  }

  /** Running tasks an operator would call activity, oldest first. */
  active(): ClaudeTask[] {
    return [...this.tasks.values()].filter((task) => task.status === "running" && !task.ambient
      && (!task.backgrounded || !this.liveBackground || this.liveBackground.has(task.taskId)));
  }

  /** Running tasks the Actions panel lists: commands, never sub-agents. */
  actionTasks(): ClaudeTask[] {
    return this.active().filter((task) => !isClaudeSubAgentTask(task));
  }

  /**
   * One card per sub-agent, in start order. A card runs until Claude settles
   * the task, or until the live set that named it drops it, which ends it the
   * way a foreground task ends with its call.
   */
  subAgentCards(): ClaudeSubAgentCard[] {
    return [...this.tasks.values()].flatMap((task) => {
      if (!isClaudeSubAgentTask(task) || task.ambient) return [];
      const status = this.cardStatus(task);
      const lastMessage = task.summary;
      return [{
        monitorId: claudeSubAgentMonitorId(task.taskId),
        taskId: task.taskId,
        task: task.description || task.subagentType || "Claude sub-agent",
        status,
        ...(task.subagentType ? { agentName: task.subagentType } : {}),
        ...(lastMessage && status !== "running" ? { lastMessage } : {}),
        ...(task.startedAt !== undefined ? { startedAt: task.startedAt } : {}),
      }];
    });
  }

  /**
   * What each running sub-agent is doing now, by card. A card that no longer
   * runs has no activity: its last one would read as current. Reads only the
   * tasks holding a line, and forgets those that stopped, so a long session's
   * settled tasks cost nothing here.
   */
  subAgentActivities(): ClaudeSubAgentActivity[] {
    const lines: ClaudeSubAgentActivity[] = [];
    for (const taskId of this.linedTaskIds) {
      const task = this.tasks.get(taskId);
      if (task && isClaudeSubAgentTask(task) && !task.ambient && task.activity && this.cardStatus(task) === "running") {
        lines.push({ monitorId: claudeSubAgentMonitorId(task.taskId), activity: task.activity });
      } else {
        // Its next progress frame, if it ever runs again, adds it back.
        this.linedTaskIds.delete(taskId);
      }
    }
    return lines;
  }

  private cardStatus(task: ClaudeTask): ThreadSubAgentStatus {
    const dropped = task.status === "running" && task.backgrounded && task.namedLive === true
      && this.liveBackground?.has(task.taskId) === false;
    return dropped ? "success" : CLAUDE_SUB_AGENT_STATUS[task.status];
  }

  /** Ends every running sub-agent when Claude's process goes away. */
  endRunningSubAgents(status: "stopped" | "failed"): void {
    for (const task of this.tasks.values()) {
      if (isClaudeSubAgentTask(task) && task.status === "running") task.status = status;
    }
  }

  /**
   * A foreground task ends with the call that ran it, or at the latest with
   * its native turn; a foreground CLI task need not send a notification.
   */
  settleForeground(toolUseId?: string): void {
    for (const task of this.tasks.values()) {
      if (task.status !== "running" || task.backgrounded || this.liveBackground?.has(task.taskId)) continue;
      if (toolUseId === undefined || task.toolUseId === toolUseId) task.status = "completed";
    }
  }

  /** The running background task launched by this tool call, when registered. */
  backgroundTaskForToolUse(toolUseId: string): ClaudeTask | undefined {
    for (const task of this.tasks.values()) {
      if (task.toolUseId === toolUseId && task.backgrounded && task.status === "running") return task;
    }
    return undefined;
  }

  /** Tool calls whose task has not settled, whether or not it is activity. */
  runningToolUseIds(): Set<string> {
    return new Set([...this.tasks.values()].flatMap((task) =>
      task.status === "running" && task.toolUseId ? [task.toolUseId] : []));
  }
}

const CLAUDE_SUB_AGENT_STATUS: Record<ClaudeTaskStatus, ThreadSubAgentStatus> = {
  running: "running",
  completed: "success",
  failed: "failure",
  stopped: "cancelled",
};

/** The row the Executions panel and quit prompt show for a running task. */
export function claudeTaskRow(task: ClaudeTask, params: { cwd: string; command?: string }): AppServerBackgroundTask {
  const kind = task.taskType === "local_bash" || params.command !== undefined ? "command"
    : task.taskType === "local_agent" ? "agent" : "task";
  return {
    itemId: task.toolUseId ?? task.taskId,
    processId: task.taskId,
    command: params.command ?? (task.description || task.taskType || "Claude task"),
    cwd: params.cwd,
    ...(kind === "command" ? {} : { kind }),
    ...(task.subagentType ? { agentType: task.subagentType } : {}),
    ...(task.progress ? { progress: task.progress } : {}),
    ...(task.backgrounded ? { background: true } : {}),
    ...(task.startedAt !== undefined ? { startedAt: task.startedAt } : {}),
  };
}
