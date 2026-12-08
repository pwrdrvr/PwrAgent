// Resolving the Voice manager thread director voice talks through. Like the
// Star Map manager, the quiet failures are a second manager on every start
// and a reopened thread that is gone. Voice adds one: the thread must be
// Codex, because live voice is a Codex App Server capability.
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  isVoiceManagerThread,
  openVoiceManagerThread,
  VOICE_MANAGER_AGENT_INSTRUCTIONS,
  VOICE_MANAGER_AGENT_NAME,
  VOICE_MANAGER_THREAD_TITLE,
} from "../native-voice/voice-manager-thread";

let workspace: string;

beforeEach(async () => {
  workspace = await fs.mkdtemp(path.join(os.tmpdir(), "voice-manager-"));
});
afterEach(async () => {
  await fs.rm(workspace, { recursive: true, force: true });
});

function deps(options: {
  remembered?: { backend: string; threadId: string };
  threads?: Array<{ id: string; archivedAt?: number }>;
  launchpadBackend?: string;
  tokenMiserEnabled?: boolean;
  overlayAgent?: { name: string; instructions: string; instructionsDelivery?: "workspace-file" };
  prepareResult?: { status: "ready" | "needs_rotation" | "skipped_busy" | "failed" };
  prepareReject?: Error;
} = {}) {
  const startThread = vi.fn(async (_params: Record<string, unknown>) => ({ backend: "codex", threadId: "sample-made" }));
  const renameThread = vi.fn(async () => ({}));
  const setThreadTokenMiser = vi.fn(async () => ({}));
  const setThreadAgent = vi.fn(async () => ({}));
  const prepareVoiceManagerThread = vi.fn(async () => {
    if (options.prepareReject) throw options.prepareReject;
    return options.prepareResult ?? { status: "ready" as const };
  });
  const setVoiceManagerThread = vi.fn();
  const listThreads = vi.fn(async () => options.threads ?? []);
  return {
    startThread, renameThread, setThreadTokenMiser, setThreadAgent, prepareVoiceManagerThread, setVoiceManagerThread, listThreads,
    deps: {
      workspaceDir: () => workspace,
      registry: { startThread, renameThread, listThreads, setThreadTokenMiser, prepareVoiceManagerThread } as never,
      overlayStore: {
        getVoiceManagerThread: () => options.remembered,
        getThreadOverlayState: async () =>
          options.tokenMiserEnabled === undefined && options.overlayAgent === undefined
            ? undefined
            : {
                ...(options.tokenMiserEnabled !== undefined ? { tokenMiserEnabled: options.tokenMiserEnabled } : {}),
                ...(options.overlayAgent !== undefined ? { agent: options.overlayAgent } : {}),
              },
        setThreadAgent,
        setVoiceManagerThread,
        getLaunchpadDefaults: async () => ({
          backend: options.launchpadBackend ?? "codex",
          executionMode: "default" as const,
          model: "sample-model",
          reasoningEffort: "medium",
        }),
      } as never,
    },
  };
}

describe("Voice manager thread", () => {
  it("creates a titled Codex thread with its instructions in its own workspace", async () => {
    const f = deps();
    expect(await openVoiceManagerThread(f.deps)).toEqual({ status: "ready", threadId: "sample-made", created: true });
    expect(f.startThread).toHaveBeenCalledWith(expect.objectContaining({
      backend: "codex", cwd: workspace, model: "sample-model", reasoningEffort: "medium", tokenMiserEnabled: false,
      agent: expect.objectContaining({ instructions: expect.stringContaining("read_operator_focus") }),
    }));
    expect(f.renameThread).toHaveBeenCalledWith({ backend: "codex", threadId: "sample-made", name: VOICE_MANAGER_THREAD_TITLE });
    expect(f.setVoiceManagerThread).toHaveBeenCalledWith({ backend: "codex", threadId: "sample-made" });
    for (const name of ["AGENTS.md", "CLAUDE.md"]) {
      const written = await fs.readFile(path.join(workspace, name), "utf8");
      // The mic's hover card promises these: an attention summary across
      // machines, and a new thread in a project on a named machine.
      for (const tool of [
        "search_threads",
        "list_attention_threads",
        "list_instance_projects",
        "create_instance_thread",
        "factory-project-setup",
        "read_factory_project_setup",
        "configure_factory_project_workflow",
        "read_factory_state",
        "read_factory_pr_evidence",
        "focus_factory_item",
        "assess_factory_pr",
        "prepare_factory_pr",
        "merge_factory_pr",
        "schedule_factory_merge_after_ready",
      ]) {
        expect(written).toContain(tool);
      }
      expect(written).toContain("search_threads and contentMode=metadata");
      // On a launchpad, the spoken request is the new thread's task.
      expect(written).toContain("read_operator_focus reports a launchpad");
      expect(written).toContain("including follow-ups");
      expect(written).toContain("idle selection stays current");
      expect(written).toContain("no PR or to-do was identified");
      // handoff_task asks its questions on this thread, which nobody reads,
      // and a named model comes from the instance's listed backends.
      expect(written).toContain("Never use handoff_task");
      expect(written).not.toMatch(/with handoff_task/);
      expect(written).toContain("backends list_instance_projects returns");
      // Guardrails against mid-turn intent narration, shell detours, raw SHA branchName, and lock-only handoffs.
      expect(written).toContain("Do not narrate multi-sentence plans");
      expect(written).toContain("rather than a raw commit SHA");
      expect(written).toContain("settle (settled=true) the superseded thread");
      expect(written).toContain("reading ~/.pwragent/AGENTS.md before calling create_instance_thread");
    }
  });

  it("turns Token Miser off on a remembered manager that still has it", async () => {
    const f = deps({ remembered: { backend: "codex", threadId: "sample-kept" }, threads: [{ id: "sample-kept" }] });
    await openVoiceManagerThread(f.deps);
    expect(f.setThreadTokenMiser).toHaveBeenCalledWith({ backend: "codex", threadId: "sample-kept", enabled: false });
  });

  it("leaves a remembered manager alone once Token Miser is off", async () => {
    const f = deps({
      remembered: { backend: "codex", threadId: "sample-kept" }, threads: [{ id: "sample-kept" }], tokenMiserEnabled: false,
    });
    await openVoiceManagerThread(f.deps);
    expect(f.setThreadTokenMiser).not.toHaveBeenCalled();
  });

  it("still opens the manager when Token Miser cannot be turned off", async () => {
    const f = deps({ remembered: { backend: "codex", threadId: "sample-kept" }, threads: [{ id: "sample-kept" }] });
    f.setThreadTokenMiser.mockRejectedValueOnce(new Error("sample store down"));
    expect(await openVoiceManagerThread(f.deps)).toEqual({ status: "ready", threadId: "sample-kept", created: false });
  });

  it("refreshes the instructions when it reopens the remembered manager", async () => {
    const f = deps({ remembered: { backend: "codex", threadId: "sample-kept" }, threads: [{ id: "sample-kept" }] });
    const instructionsPath = path.join(workspace, "AGENTS.md");
    await fs.writeFile(instructionsPath, "# Voice manager\nLegacy instructions.\n", "utf8");
    expect(await openVoiceManagerThread(f.deps)).toEqual({ status: "ready", threadId: "sample-kept", created: false });
    expect(f.startThread).not.toHaveBeenCalled();
    const instructions = await fs.readFile(instructionsPath, "utf8");
    expect(instructions).toContain("Do not send a preamble, acknowledgment, or progress message.");
    expect(instructions).not.toContain("Legacy instructions.");
  });

  it("replaces an archived manager", async () => {
    const f = deps({ remembered: { backend: "codex", threadId: "sample-kept" }, threads: [{ id: "sample-kept", archivedAt: 1 }] });
    expect(await openVoiceManagerThread(f.deps)).toMatchObject({ created: true, threadId: "sample-made" });
  });

  it("starts on Codex without another provider's model when the launchpad defaults elsewhere", async () => {
    const f = deps({ launchpadBackend: "claude" });
    await openVoiceManagerThread(f.deps);
    const params = f.startThread.mock.calls[0][0];
    expect(params.backend).toBe("codex");
    expect(params).not.toHaveProperty("model");
    expect(params).not.toHaveProperty("reasoningEffort");
  });

  it("answers whether a thread is the manager", () => {
    const store = { getVoiceManagerThread: () => ({ backend: "codex", threadId: "sample-kept" }) };
    expect(isVoiceManagerThread("sample-kept", store)).toBe(true);
    expect(isVoiceManagerThread("sample-other", store)).toBe(false);
  });

  it("refreshes stale persisted overlay instructions on a reused manager and avoids writes once current", async () => {
    const stale = deps({
      remembered: { backend: "codex", threadId: "sample-kept" },
      threads: [{ id: "sample-kept" }],
      tokenMiserEnabled: false,
      overlayAgent: { name: VOICE_MANAGER_AGENT_NAME, instructions: "Old instructions before Factory", instructionsDelivery: "workspace-file" },
    });
    expect(await openVoiceManagerThread(stale.deps)).toEqual({ status: "ready", threadId: "sample-kept", created: false });
    expect(stale.prepareVoiceManagerThread).toHaveBeenCalledWith(expect.objectContaining({
      threadId: "sample-kept",
      instructions: VOICE_MANAGER_AGENT_INSTRUCTIONS,
      requiredTools: expect.arrayContaining(["read_factory_state", "read_factory_pr_evidence", "focus_factory_item"]),
    }));
    expect(stale.setThreadAgent).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "sample-kept",
      agent: {
        name: VOICE_MANAGER_AGENT_NAME,
        instructions: VOICE_MANAGER_AGENT_INSTRUCTIONS,
        instructionsDelivery: "workspace-file",
      },
    });

    const current = deps({
      remembered: { backend: "codex", threadId: "sample-kept" },
      threads: [{ id: "sample-kept" }],
      tokenMiserEnabled: false,
      overlayAgent: { name: VOICE_MANAGER_AGENT_NAME, instructions: VOICE_MANAGER_AGENT_INSTRUCTIONS, instructionsDelivery: "workspace-file" },
    });
    expect(await openVoiceManagerThread(current.deps)).toEqual({ status: "ready", threadId: "sample-kept", created: false });
    expect(current.setThreadAgent).not.toHaveBeenCalled();
  });

  it("rotates to a fresh Voice manager thread when the remembered thread lacks callable Factory tools on a stock runtime", async () => {
    const f = deps({
      remembered: { backend: "codex", threadId: "sample-old-no-factory" },
      threads: [{ id: "sample-old-no-factory" }],
      prepareResult: { status: "needs_rotation" },
    });
    expect(await openVoiceManagerThread(f.deps)).toEqual({ status: "ready", threadId: "sample-made", created: true });
    expect(f.startThread).toHaveBeenCalledOnce();
    expect(f.setVoiceManagerThread).toHaveBeenCalledWith({ backend: "codex", threadId: "sample-made" });
  });

  it("does not stamp overlay instructions as current when live refresh is skipped (busy) or fails", async () => {
    const busy = deps({
      remembered: { backend: "codex", threadId: "sample-busy" },
      threads: [{ id: "sample-busy" }],
      tokenMiserEnabled: false,
      overlayAgent: { name: VOICE_MANAGER_AGENT_NAME, instructions: "Stale instructions", instructionsDelivery: "workspace-file" },
      prepareResult: { status: "skipped_busy" },
    });
    expect(await openVoiceManagerThread(busy.deps)).toEqual({ status: "ready", threadId: "sample-busy", created: false });
    expect(busy.setThreadAgent).not.toHaveBeenCalled();

    const failed = deps({
      remembered: { backend: "codex", threadId: "sample-failed" },
      threads: [{ id: "sample-failed" }],
      tokenMiserEnabled: false,
      overlayAgent: { name: VOICE_MANAGER_AGENT_NAME, instructions: "Stale instructions", instructionsDelivery: "workspace-file" },
      prepareReject: new Error("transient failure"),
    });
    expect(await openVoiceManagerThread(failed.deps)).toEqual({ status: "ready", threadId: "sample-failed", created: false });
    expect(failed.setThreadAgent).not.toHaveBeenCalled();
  });
});
