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
} = {}) {
  const startThread = vi.fn(async (_params: Record<string, unknown>) => ({ backend: "codex", threadId: "sample-made" }));
  const renameThread = vi.fn(async () => ({}));
  const setThreadTokenMiser = vi.fn(async () => ({}));
  const setVoiceManagerThread = vi.fn();
  const listThreads = vi.fn(async () => options.threads ?? []);
  return {
    startThread, renameThread, setThreadTokenMiser, setVoiceManagerThread, listThreads,
    deps: {
      workspaceDir: () => workspace,
      registry: { startThread, renameThread, listThreads, setThreadTokenMiser } as never,
      overlayStore: {
        getVoiceManagerThread: () => options.remembered,
        getThreadOverlayState: async () =>
          options.tokenMiserEnabled === undefined ? undefined : { tokenMiserEnabled: options.tokenMiserEnabled },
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
});
