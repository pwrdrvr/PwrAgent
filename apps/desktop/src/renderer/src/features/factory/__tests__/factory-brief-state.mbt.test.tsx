import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import fc from "fast-check";
import { useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import {
  navigationLaunchpadProviderKey,
  type NavigationLaunchpadDefaults,
} from "@pwragent/shared/contracts/navigation";
import type { FactoryProjectOption } from "@pwragent/shared/factory-projection";
import { normalizeImageFile } from "../../../lib/image-normalization";
import { chooseEffort, chooseModelSettingsOption, queryModelSettingsPill } from "../../../test/model-settings";
import { FactoryProjectBrief } from "../FactoryProjectBrief";

vi.mock("../../../lib/image-normalization", () => ({ normalizeImageFile: vi.fn() }));

/*
 * Model of the New brief panel against deferred owner reads and starts.
 * Generated operator actions (project switches, typing, screenshots, work
 * mode, provider, model, effort, sends, promoted briefs, Another brief) are
 * interleaved with defaults reads, thread starts and replies that settle in
 * any order or fail. Promises checked:
 *
 * - A start carries what the panel showed at the click: project, work mode
 *   (the project's default when none was shown), provider, model, effort,
 *   and no speed or effort the model does not offer.
 * - One brief creates at most one thread; a retry replies to it.
 * - A delivered send says so; a failed one hands back what was typed.
 */

const PILL = "Model for the planning thread";

const catalog = [
  {
    kind: "codex",
    label: "Codex",
    available: true,
    capabilities: { createThread: true },
    launchpadOptions: {
      models: [
        { id: "gpt-5.5", label: "GPT-5.5", current: true, supportsFast: true, supportsReasoning: true, reasoningEfforts: ["low", "medium", "high"] },
        { id: "gpt-5.5-mini", label: "GPT-5.5 mini", supportsFast: false, supportsReasoning: true, reasoningEfforts: ["low", "medium"] },
        { id: "gpt-text", label: "GPT Text", supportsFast: false, supportsImage: false, supportsReasoning: false },
        { id: "@ollama/qwen3", label: "Qwen 3", providerId: "ollama", providerLabel: "Ollama", supportsReasoning: true, reasoningEfforts: ["low", "high"] },
      ],
      reasoningEfforts: ["low", "medium", "high"],
    },
  },
  {
    kind: "claude",
    label: "Claude",
    available: true,
    capabilities: { createThread: true },
    launchpadOptions: {
      models: [
        { id: "claude-opus-5-5", label: "Opus 5.5", current: true, supportsReasoning: true, reasoningEfforts: ["low", "high", "max"] },
        { id: "claude-sonnet-5-5", label: "Sonnet 5.5", supportsReasoning: true, reasoningEfforts: ["low", "high"] },
      ],
    },
  },
] as unknown as BackendSummary[];

const projects: FactoryProjectOption[] = [
  { key: "directory:/example/aster", label: "Aster", path: "/example/aster" },
  { key: "directory:/example/borealis", label: "Borealis", path: "/example/borealis" },
];
const defaultsFor: Record<string, NavigationLaunchpadDefaults> = {
  [projects[0]!.key]: { backend: "codex", executionMode: "default", workMode: "local", model: "gpt-5.5", reasoningEffort: "high", fastMode: true, serviceTier: "priority" },
  [projects[1]!.key]: { backend: "claude", executionMode: "default", workMode: "worktree" },
};

type Op =
  | { kind: "select"; project: 0 | 1 }
  | { kind: "type"; text: string }
  | { kind: "paste" }
  | { kind: "workMode"; mode: "Local" | "New worktree" }
  | { kind: "provider"; name: "Codex" | "Claude" | "Ollama" }
  | { kind: "model"; name: RegExp }
  | { kind: "effort"; effort: "low" | "medium" | "high" | "max" }
  | { kind: "send" }
  | { kind: "settleLoad"; ok: boolean; newest: boolean }
  | { kind: "settleStart"; outcome: "ok" | "turnFailure" | "envFailure" | "reject" }
  | { kind: "settleReply"; ok: boolean }
  | { kind: "another" }
  | { kind: "promote"; project: 0 | 1 };

const op: fc.Arbitrary<Op> = fc.oneof(
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("select" as const), project: fc.constantFrom(0 as const, 1 as const) }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("type" as const), text: fc.constantFrom("Plan it", "Fix the panel", "Plan it", "  ") }) },
  { weight: 1, arbitrary: fc.constant({ kind: "paste" as const }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("workMode" as const), mode: fc.constantFrom("Local" as const, "New worktree" as const) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("provider" as const), name: fc.constantFrom("Codex" as const, "Claude" as const, "Ollama" as const) }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("model" as const), name: fc.constantFrom(/^GPT-5\.5$/, /GPT-5\.5 mini/, /GPT Text/, /Sonnet/, /Opus/, /Qwen/) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("effort" as const), effort: fc.constantFrom("low" as const, "medium" as const, "high" as const, "max" as const) }) },
  { weight: 4, arbitrary: fc.constant({ kind: "send" as const }) },
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("settleLoad" as const), ok: fc.constantFrom(true, true, true, false), newest: fc.boolean() }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("settleStart" as const), outcome: fc.constantFrom("ok" as const, "turnFailure" as const, "envFailure" as const, "reject" as const) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("settleReply" as const), ok: fc.boolean() }) },
  { weight: 1, arbitrary: fc.constant({ kind: "another" as const }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("promote" as const), project: fc.constantFrom(0 as const, 1 as const) }) },
);

type Sent = { text: string; current: boolean };
type Deferred<T> = { resolve: (value: T) => void; reject: (cause: Error) => void; request: unknown; sent?: Sent };

function currentModelOf(backend: string): string | undefined {
  return catalog.find((entry) => entry.kind === backend)?.launchpadOptions?.models?.find((model) => model.current)?.id;
}

function modelOption(backend: string, id: string | undefined) {
  return catalog.find((entry) => entry.kind === backend)?.launchpadOptions?.models?.find((model) => model.id === id);
}

/** What the panel shows the start will use, read off the DOM at the moment of send. */
function shown() {
  const heading = screen.getByRole("heading", { level: 3 }).textContent ?? "";
  const pressed = ["Local", "New worktree"].filter((name) =>
    screen.queryByRole("button", { name })?.getAttribute("aria-pressed") === "true");
  const pill = queryModelSettingsPill(PILL);
  return {
    project: projects.find((project) => heading.includes(` ${project.label} `))?.key,
    workMode: pressed[0] === "New worktree" ? "worktree" as const : pressed[0] === "Local" ? "local" as const : undefined,
    provider: pill?.getAttribute("data-provider") ?? undefined,
    model: pill?.getAttribute("data-model") ?? undefined,
    effort: pill?.getAttribute("data-effort") ?? undefined,
  };
}

async function flush() {
  await act(async () => {
    for (let i = 0; i < 4; i++) await Promise.resolve();
  });
}

async function replay(ops: Op[]) {
  const loads: Array<Deferred<{ defaults: NavigationLaunchpadDefaults }> & { key: string }> = [];
  const starts: Array<Deferred<unknown>> = [];
  const replies: Array<Deferred<unknown>> = [];
  const violations: string[] = [];
  let briefStarts = 0;
  let setHost!: (next: { project: number; initialBrief?: string; nonce?: number }) => void;
  let hostState = { project: 0 as number, initialBrief: undefined as string | undefined, nonce: undefined as number | undefined };
  let nonce = 0;
  let pendingShown: ReturnType<typeof shown> | undefined;
  // The send in flight, and whether the panel still shows its brief.
  let inflight: Sent | undefined;
  const supersede = () => { if (inflight) inflight.current = false; };

  const api = {
    getNavigationLaunchpadConfig: vi.fn((request: { directoryKey: string }) => new Promise((resolve, reject) => {
      loads.push({ resolve, reject, request, key: request.directoryKey } as never);
    })),
    materializeDirectoryLaunchpad: vi.fn((request: { launchpad: NavigationLaunchpadDefaults & { directoryKey: string } }) => {
      briefStarts += 1;
      if (briefStarts > 1) violations.push(`second thread created for one brief: ${briefStarts}`);
      // The oracle: the request carries what the panel showed at send.
      const want = pendingShown;
      if (want) {
        const launchpad = request.launchpad;
        const defaults = defaultsFor[launchpad.directoryKey]!;
        if (want.project !== launchpad.directoryKey) violations.push(`project shown ${want.project} sent ${launchpad.directoryKey}`);
        const sentMode = launchpad.workMode;
        const wantMode = want.workMode ?? defaults.workMode ?? "local";
        if (sentMode !== wantMode) violations.push(`work mode shown ${want.workMode ?? "(none)"} sent ${sentMode}`);
        if (want.provider !== undefined && navigationLaunchpadProviderKey(launchpad) !== want.provider) {
          violations.push(`provider shown ${want.provider} sent ${navigationLaunchpadProviderKey(launchpad)}`);
        }
        if (want.model !== undefined && (launchpad.model ?? currentModelOf(launchpad.backend)) !== want.model) {
          violations.push(`model shown ${want.model} sent ${launchpad.model}`);
        }
        if (want.model !== undefined && launchpad.reasoningEffort !== want.effort) {
          violations.push(`effort shown ${want.effort} sent ${launchpad.reasoningEffort}`);
        }
        const option = modelOption(launchpad.backend, launchpad.model ?? currentModelOf(launchpad.backend));
        if (launchpad.fastMode && option?.supportsFast !== true) violations.push(`fastMode on ${launchpad.model}`);
        if (launchpad.reasoningEffort && option?.reasoningEfforts && !option.reasoningEfforts.includes(launchpad.reasoningEffort)) {
          violations.push(`effort ${launchpad.reasoningEffort} not offered by ${launchpad.model}`);
        }
      }
      return new Promise((resolve, reject) => starts.push({ resolve, reject, request, sent: inflight }));
    }),
    submitThreadReply: vi.fn((request: unknown) => new Promise((resolve, reject) => replies.push({ resolve, reject, request, sent: inflight }))),
    openFactoryThread: vi.fn(async () => {}),
    listBackends: vi.fn(),
  };

  function Host() {
    const [state, setState] = useState(hostState);
    setHost = (next) => {
      hostState = { project: next.project, initialBrief: next.initialBrief, nonce: next.nonce };
      setState(hostState);
    };
    return (
      <FactoryProjectBrief
        project={projects[state.project]!}
        projects={projects}
        onSelectProject={(key) => setHost({ ...hostState, project: projects.findIndex((project) => project.key === key) })}
        api={api as never}
        backends={catalog}
        initialBrief={state.initialBrief}
        initialBriefNonce={state.nonce}
      />
    );
  }

  render(<Host />);
  await flush();
  const input = () => screen.queryByRole("textbox", { name: /What should .+ deliver\?/ });
  const enabledButton = (name: string) => {
    const button = screen.queryByRole("button", { name });
    return button && !button.hasAttribute("disabled") ? button : null;
  };
  const pickerEnabled = () => {
    // The project picker's trigger: the workspace group's first button.
    const group = screen.queryByRole("group", { name: "Planning thread workspace" });
    const trigger = group?.querySelector("button");
    return Boolean(trigger && !trigger.hasAttribute("disabled"));
  };

  // A delivered send says so; a failed one hands back what was typed.
  function checkSettled(step: number, delivered: boolean, sent: Sent | undefined) {
    if (!sent?.current) return;
    sent.current = false;
    if (delivered) {
      if (!screen.queryByText("Brief delivered to the planning thread.")) violations.push(`${step}: delivered send not reported`);
      return;
    }
    const text = (input()?.textContent ?? "").trim();
    if (sent.text && !text.includes(sent.text)) violations.push(`${step}: failed send lost the draft "${sent.text}" (editor: "${text}")`);
  }

  for (const [step, cmd] of ops.entries()) {
    switch (cmd.kind) {
      case "select":
        if (!pickerEnabled()) continue;
        if (hostState.project !== cmd.project) supersede();
        await act(async () => setHost({ ...hostState, project: cmd.project }));
        break;
      case "promote":
        nonce += 1;
        supersede();
        await act(async () => setHost({ project: cmd.project, initialBrief: `Promoted ${nonce}`, nonce }));
        // Every promoted brief is a new brief.
        briefStarts = 0;
        break;
      case "type": {
        const field = input();
        // A disabled editor takes no typing.
        if (!field || field.getAttribute("contenteditable") === "false") continue;
        fireEvent.change(field, { target: { value: cmd.text } });
        break;
      }
      case "paste": {
        const field = input();
        if (!field) continue;
        await act(async () => {
          const file = new File(["a"], "shot.png", { type: "image/png" });
          fireEvent.paste(field, { clipboardData: { files: [file], getData: () => "", items: [{ getAsFile: () => file, kind: "file", type: file.type }], types: ["Files"] } });
        });
        break;
      }
      case "workMode": {
        const button = enabledButton(cmd.mode);
        if (button) fireEvent.click(button);
        break;
      }
      case "provider":
      case "model": {
        const pill = queryModelSettingsPill(PILL);
        if (!pill || pill.hasAttribute("disabled")) continue;
        try {
          chooseModelSettingsOption(cmd.kind === "provider" ? "Provider" : "Model", cmd.name, PILL);
        } catch {
          // Not offered for this provider.
        }
        break;
      }
      case "effort": {
        const pill = queryModelSettingsPill(PILL);
        if (!pill || pill.hasAttribute("disabled")) continue;
        try {
          chooseEffort(cmd.effort, PILL);
        } catch {
          // Not a level this model offers.
        }
        break;
      }
      case "send": {
        const button = enabledButton("Draft specification");
        if (!button) continue;
        pendingShown = shown();
        inflight = { text: (input()?.textContent ?? "").trim(), current: true };
        await act(async () => { fireEvent.click(button); });
        break;
      }
      case "settleLoad": {
        const entry = cmd.newest ? loads.pop() : loads.shift();
        if (!entry) continue;
        await act(async () => {
          if (cmd.ok) entry.resolve({ defaults: defaultsFor[entry.key]! });
          else entry.reject(new Error("Owner busy"));
        });
        break;
      }
      case "settleStart": {
        const entry = starts.shift();
        if (!entry) continue;
        await act(async () => {
          if (cmd.outcome === "reject") entry.reject(new Error("Provider busy"));
          else entry.resolve({
            backend: "codex",
            threadId: `t${step}`,
            ...(cmd.outcome === "turnFailure" ? { turnStartFailure: { message: "Turn failed" } } : {}),
            ...(cmd.outcome === "envFailure" ? { codexEnvironmentStartupFailure: { message: "Env failed" } } : {}),
          });
        });
        // A rejected start created no thread; the next send may create one.
        if (cmd.outcome === "reject") briefStarts = Math.max(0, briefStarts - 1);
        await flush();
        checkSettled(step, cmd.outcome === "ok", entry.sent);
        break;
      }
      case "settleReply": {
        const entry = replies.shift();
        if (!entry) continue;
        await act(async () => {
          if (cmd.ok) entry.resolve({ queueStatus: "started" });
          else entry.reject(new Error("Reply failed"));
        });
        await flush();
        checkSettled(step, cmd.ok, entry.sent);
        break;
      }
      case "another": {
        const button = enabledButton("Another brief");
        if (!button) continue;
        fireEvent.click(button);
        briefStarts = 0;
        supersede();
        break;
      }
    }
    await flush();
    // A delivered brief is the shown project's: the status never outlives a switch.
    if (screen.queryByText("Brief delivered to the planning thread.") && !screen.queryByRole("button", { name: "Open planning thread" })) {
      violations.push(`${step}: delivered with no planning thread to open`);
    }
    expect({ step, op: cmd, violations }).toEqual({ step, op: cmd, violations: [] });
  }
}

beforeEach(() => {
  vi.mocked(normalizeImageFile).mockImplementation(async (file) => ({
    conversionPath: "renderer", dataUrl: `data:image/png;base64,${file.name}`, height: 24, mimeType: "image/png",
    original: { height: 24, mimeType: file.type, name: file.name, size: file.size, width: 32 }, size: file.size, width: 32,
  }));
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

// Shrunk counterexamples, each caught by the property against a broken variant.
const pinned: Array<[string, Op[]]> = [
  [
    // CompactComposer took a screenshot while disabled mid-send; the failed
    // send then treated it as a newer draft and dropped the typed brief.
    "keeps the typed brief when a screenshot arrives during a failed send",
    [
      { kind: "settleLoad", ok: true, newest: false },
      { kind: "type", text: "Plan it" },
      { kind: "send" },
      { kind: "paste" },
      { kind: "settleStart", outcome: "turnFailure" },
    ],
  ],
  [
    // A model pick kept the project's Fast mode for a model without it.
    "drops Fast mode for a picked model that cannot go fast",
    [
      { kind: "settleLoad", ok: true, newest: false },
      { kind: "type", text: "Plan it" },
      { kind: "model", name: /GPT Text/ },
      { kind: "send" },
    ],
  ],
  [
    // The toggle showed Local before the project's worktree default was
    // read, and the send then started a worktree.
    "shows no work mode before the project's default is read",
    [
      { kind: "select", project: 1 },
      { kind: "type", text: "Plan it" },
      { kind: "send" },
      { kind: "settleLoad", ok: true, newest: false },
      { kind: "settleLoad", ok: true, newest: false },
      { kind: "settleLoad", ok: true, newest: false },
    ],
  ],
];

it.each(pinned)("%s", async (_name, ops) => {
  await replay(ops);
});

it("starts exactly what the brief shows, once per brief", async () => {
  await fc.assert(
    fc.asyncProperty(fc.array(op, { minLength: 8, maxLength: 32, size: "max" }), async (ops) => {
      try {
        await replay(ops);
      } finally {
        cleanup();
      }
    }),
    // Mounted tree: five runs in CI. Raise locally to search (1,000 runs
    // over three seeds passed on this code).
    { numRuns: 5 },
  );
});
