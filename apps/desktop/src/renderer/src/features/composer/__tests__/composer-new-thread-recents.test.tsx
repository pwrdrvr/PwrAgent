import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useMemo, useState, type ComponentProps } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ModelSettingsRecent } from "@pwragent/shared/contracts/agent";
import { type BackendSummary } from "@pwragent/shared/contracts/backend";
import {
  applyNavigationLaunchpadProviderSettingsPatch,
  type NavigationLaunchpadDraft,
} from "@pwragent/shared/contracts/navigation";
import type { DesktopApi } from "../../../lib/desktop-api";
import { navigationQueryFixture } from "../../../test/navigation-query-fixture";
import { chooseEffort, chooseModelSettingsOption, modelSettingsPill, openModelSettings } from "../../../test/model-settings";
import { Composer as ProductionComposer } from "../Composer";

function Composer(props: ComponentProps<typeof ProductionComposer>) {
  const desktopApi = useMemo<DesktopApi>(() => ({
    ...props.desktopApi,
    getNavigationQueryPage: props.desktopApi?.getNavigationQueryPage
      ?? (async (request) => navigationQueryFixture(request, props)),
  }), [props]);
  return <ProductionComposer {...props} desktopApi={desktopApi} />;
}

beforeAll(() => {
  const emptyRect = { bottom: 0, height: 0, left: 0, right: 0, toJSON: () => ({}), top: 0, width: 0, x: 0, y: 0 } as DOMRect;
  const textPrototype = Text.prototype as Text & {
    getClientRects?: () => DOMRect[];
    getBoundingClientRect?: () => DOMRect;
  };
  textPrototype.getClientRects ??= () => [];
  textPrototype.getBoundingClientRect ??= () => emptyRect;
  Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect ??= () => emptyRect;
});

afterEach(() => {
  cleanup();
});

const capabilities = {
  listThreads: true, createThread: true, resumeThread: true, renameThread: false, readThread: true,
  startTurn: true, interruptTurn: true, steerTurn: false, transcriptPagination: true, toolUse: false,
  approvalRequests: true, multiDirectoryThreads: true,
};

const codex = {
  kind: "codex",
  label: "OpenAI",
  available: true,
  methods: ["thread/start", "turn/start"],
  capabilities,
  executionModes: [{ mode: "default", label: "Default Access", available: true, isDefault: true }],
  launchpadOptions: {
    models: [
      { id: "gpt-6-sol", label: "GPT-6-Sol", supportsReasoning: true, supportsFast: true,
        reasoningEfforts: ["low", "medium", "high"] },
    ],
    supportsFastMode: true,
  },
} as BackendSummary;

const claude = {
  kind: "claude",
  label: "Claude",
  available: true,
  methods: ["thread/start", "turn/start"],
  capabilities,
  executionModes: [{ mode: "default", label: "Default Access", available: true, isDefault: true }],
  launchpadOptions: {
    models: [
      { id: "opus", label: "Opus 5.5", supportsReasoning: true, reasoningEfforts: ["low", "medium", "high", "max"] },
      { id: "sonnet", label: "Sonnet 5.5", supportsReasoning: true, reasoningEfforts: ["low", "high"] },
    ],
  },
} as BackendSummary;

const launchpad: NavigationLaunchpadDraft = {
  backend: "codex",
  directoryKey: "directory:/repo",
  directoryKind: "directory",
  directoryLabel: "Repo",
  directoryPath: "/repo",
  executionMode: "default",
  model: "gpt-6-sol",
  reasoningEffort: "medium",
  prompt: "",
  workMode: "local",
  createdAt: 1,
  updatedAt: 1,
} as NavigationLaunchpadDraft;

const grok = {
  kind: "acp:grok",
  label: "Grok",
  available: true,
  methods: ["thread/start", "turn/start"],
  capabilities,
  executionModes: [{ mode: "default", label: "Default Access", available: true, isDefault: true }],
  launchpadOptions: {
    models: [
      { id: "grok-5", label: "Grok 5", isDefault: true, supportsReasoning: true, reasoningEfforts: ["low", "high"] },
      { id: "grok-5-mini", label: "Grok 5 Mini", supportsReasoning: true, reasoningEfforts: ["low", "high"] },
    ],
  },
} as BackendSummary;

function renderLaunchpad(
  recents: { composer: ModelSettingsRecent[]; todoDispatch: ModelSettingsRecent[] },
  options: {
    initial?: NavigationLaunchpadDraft;
    backends?: BackendSummary[];
    codexFastAllowed?: boolean;
    onProviderSelected?: ComponentProps<typeof ProductionComposer>["onProviderSelected"];
  } = {},
) {
  const patches: Array<Partial<NavigationLaunchpadDraft>> = [];
  const backends = options.backends ?? [codex, claude];
  let latest = options.initial ?? launchpad;
  const listModelSettingsRecents = vi.fn(async ({ scope }: { scope: string }) => ({
    recents: scope === "composer" ? recents.composer : scope === "todo-dispatch" ? recents.todoDispatch : [],
  }));
  function Harness() {
    const [current, setCurrent] = useState(latest);
    return (
      <Composer
        backends={backends}
        {...(options.codexFastAllowed !== undefined ? { codexFastAllowed: options.codexFastAllowed } : {})}
        desktopApi={{
          listBackends: vi.fn(async () => ({ fetchedAt: 1, backends })),
          listModelSettingsRecents: listModelSettingsRecents as unknown as DesktopApi["listModelSettingsRecents"],
        }}
        directory={{ key: "directory:/repo", kind: "directory", label: "Repo", path: "/repo" }}
        launchpad={current}
        {...(options.onProviderSelected ? { onProviderSelected: options.onProviderSelected } : {})}
        onUpdateLaunchpad={async (_key, patch) => {
          patches.push(patch);
          latest = applyNavigationLaunchpadProviderSettingsPatch<NavigationLaunchpadDraft>(latest, patch);
          setCurrent(latest);
        }}
        skills={[]}
      />
    );
  }
  render(<Harness />);
  return { patches, listModelSettingsRecents, state: () => latest };
}

async function settleRecents(list: ReturnType<typeof vi.fn>) {
  await waitFor(() => expect(list).toHaveBeenCalledWith({ scope: "todo-dispatch" }));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}

describe("new-thread Recent settings", () => {
  it("opens on Recent and starts the next thread on a recent provider, model, effort and speed in one click", async () => {
    const { patches, listModelSettingsRecents } = renderLaunchpad({
      composer: [
        { backend: "claude", model: "opus", reasoningEffort: "high" },
        // A model this catalog no longer lists is not offered.
        { backend: "claude", model: "opus-4", reasoningEffort: "high" },
      ],
      todoDispatch: [
        { backend: "codex", model: "gpt-6-sol", reasoningEffort: "high", fastMode: true },
        { backend: "claude", model: "opus", reasoningEffort: "high" },
      ],
    });
    await waitFor(() => expect(listModelSettingsRecents).toHaveBeenCalledWith({ scope: "todo-dispatch" }));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    const panel = openModelSettings();
    expect(within(panel).getByRole("button", { name: "Recent" })).toHaveAttribute("aria-pressed", "true");
    const rows = within(within(panel).getByRole("listbox", { name: "Recent settings" })).getAllByRole("option");
    expect(rows.map((row) => row.getAttribute("aria-label"))).toEqual([
      "Claude, Opus 5.5, high effort",
      "OpenAI, GPT-6-Sol, high effort, Fast",
    ]);

    fireEvent.click(rows[0]!);
    await waitFor(() => expect(modelSettingsPill()).toHaveAttribute("data-model", "opus"));
    expect(patches.at(-1)).toMatchObject({ backend: "claude", model: "opus", reasoningEffort: "high" });
    expect(modelSettingsPill()).toHaveAttribute("data-effort", "high");
    // The panel stays open with the pick as Current, its effort right there.
    const current = within(panel).getByRole("region", { name: "Current" });
    expect(current).toHaveTextContent("Claude · Opus 5.5");
    expect(within(current).getByRole("slider", { name: "Effort" })).toHaveAttribute("aria-valuetext", "high");
    fireEvent.click(modelSettingsPill());
    expect(screen.queryByRole("dialog")).toBeNull();

    // The row now matches the launchpad, so it carries the check.
    const reopened = openModelSettings();
    await waitFor(() => {
      expect(within(reopened).getByRole("option", { name: "Claude, Opus 5.5, high effort" }))
        .toHaveAttribute("aria-selected", "true");
    });
    fireEvent.click(within(reopened).getByRole("option", { name: "OpenAI, GPT-6-Sol, high effort, Fast" }));
    await waitFor(() => expect(modelSettingsPill()).toHaveAttribute("data-model", "gpt-6-sol"));
    expect(patches.at(-1)).toMatchObject({
      backend: "codex", model: "gpt-6-sol", reasoningEffort: "high", fastMode: true, serviceTier: undefined,
    });
  });

  it("replays a row's unset model and effort as unset, and checks that row after", async () => {
    const { listModelSettingsRecents, state } = renderLaunchpad({
      // A thread that started on Claude's default model and effort.
      composer: [{ backend: "claude" }],
      todoDispatch: [],
    }, { initial: { ...launchpad, backend: "claude", model: "opus", reasoningEffort: "high" } });
    await settleRecents(listModelSettingsRecents);
    const panel = openModelSettings();
    fireEvent.click(within(panel).getByRole("option", { name: "Claude, Default model" }));
    await waitFor(() => expect(state().model).toBeUndefined());
    expect(state().reasoningEffort).toBeUndefined();

    const reopened = openModelSettings();
    await waitFor(() => {
      expect(within(reopened).getByRole("option", { name: "Claude, Default model" }))
        .toHaveAttribute("aria-selected", "true");
    });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  });

  it("keeps a Recent row's agent model through that agent's catalog refresh", async () => {
    const onProviderSelected = vi.fn(async () => grok);
    const { listModelSettingsRecents, state } = renderLaunchpad({
      composer: [{ backend: "acp:grok", model: "grok-5-mini", reasoningEffort: "low" }],
      todoDispatch: [],
    }, { backends: [codex, claude, grok], onProviderSelected });
    await settleRecents(listModelSettingsRecents);
    const panel = openModelSettings();
    fireEvent.click(within(panel).getByRole("option", { name: "Grok, Grok 5 Mini, low effort" }));
    await waitFor(() => expect(onProviderSelected).toHaveBeenCalledWith("acp:grok"));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(state()).toMatchObject({ backend: "acp:grok", model: "grok-5-mini", reasoningEffort: "low" });
  });

  it("shows each Fast combination once with a single checkmark even when legacy priority-tier duplicates exist", async () => {
    const { listModelSettingsRecents } = renderLaunchpad({
      composer: [
        { backend: "codex", model: "gpt-6-sol", reasoningEffort: "medium", fastMode: true },
        { backend: "codex", model: "gpt-6-sol", reasoningEffort: "medium", serviceTier: "priority", fastMode: true },
        { backend: "codex", model: "gpt-6-sol", reasoningEffort: "high" },
      ],
      todoDispatch: [],
    }, {
      initial: {
        ...launchpad,
        backend: "codex",
        model: "gpt-6-sol",
        reasoningEffort: "medium",
        serviceTier: "priority",
        fastMode: true,
      },
    });
    await settleRecents(listModelSettingsRecents);
    const panel = openModelSettings();
    const rows = within(within(panel).getByRole("listbox", { name: "Recent settings" })).getAllByRole("option");
    expect(rows.map((row) => row.getAttribute("aria-label"))).toEqual([
      "OpenAI, GPT-6-Sol, medium effort, Fast",
      "OpenAI, GPT-6-Sol, high effort",
    ]);
    expect(rows.filter((row) => row.getAttribute("aria-selected") === "true")).toHaveLength(1);
    expect(rows[0]).toHaveAttribute("aria-selected", "true");
    // Opening reads the lists again; let that read land.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  });

  it("honors explicit codexFastAllowed=true over a stale cached backend.codexFastAllowed=false", async () => {
    const staleCodex = { ...codex, codexFastAllowed: false } as BackendSummary;
    const { listModelSettingsRecents } = renderLaunchpad({
      composer: [
        { backend: "codex", model: "gpt-6-sol", reasoningEffort: "medium", fastMode: true },
        { backend: "codex", model: "gpt-6-sol", reasoningEffort: "medium" },
      ],
      todoDispatch: [],
    }, {
      backends: [staleCodex, claude],
      codexFastAllowed: true,
      initial: { ...launchpad, backend: "codex", model: "gpt-6-sol", reasoningEffort: "medium", fastMode: true },
    });
    await settleRecents(listModelSettingsRecents);
    const panel = openModelSettings();
    const rows = within(within(panel).getByRole("listbox", { name: "Recent settings" })).getAllByRole("option");
    expect(rows.map((row) => row.getAttribute("aria-label"))).toEqual([
      "OpenAI, GPT-6-Sol, medium effort, Fast",
      "OpenAI, GPT-6-Sol, medium effort",
    ]);
    expect(rows[0]).toHaveAttribute("aria-selected", "true");
    expect(rows[1]).toHaveAttribute("aria-selected", "false");
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  });

  it("reads Fast from priority serviceTier in fastOnly mode and clears priority when switching to Standard", async () => {
    const { patches, listModelSettingsRecents } = renderLaunchpad({
      composer: [],
      todoDispatch: [],
    }, {
      initial: {
        ...launchpad,
        backend: "codex",
        model: "gpt-6-sol",
        reasoningEffort: "medium",
        serviceTier: "priority",
      },
    });
    await waitFor(() => expect(listModelSettingsRecents).toHaveBeenCalled());
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    const panel = openModelSettings();
    const speedGroup = within(panel).getByRole("group", { name: "Speed" });
    expect(within(speedGroup).getByRole("button", { name: "Fast" })).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(within(speedGroup).getByRole("button", { name: "Fast" }));
    await waitFor(() => expect(patches.at(-1)).toMatchObject({ fastMode: false, serviceTier: undefined }));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  });

  it("dims a Recent reviewer whose model provider cannot run, as the reviewer rail dims it", async () => {
    const claudeReview = {
      ...claude,
      capabilities: { ...capabilities, startReview: true, reviewRunner: true },
    } as BackendSummary;
    const codexReview = {
      ...codex,
      capabilities: { ...capabilities, startReview: true, reviewRunner: true },
      launchpadOptions: {
        ...codex.launchpadOptions,
        models: [
          ...codex.launchpadOptions!.models!,
          { id: "@flint/qwen3-coder", label: "qwen3-coder", providerId: "flint", providerLabel: "Flint" },
        ],
      },
      codexModelProviders: [{ id: "flint", name: "Flint", status: "unavailable", listedCount: 1, error: "fetch failed" }],
    } as BackendSummary;
    const listModelSettingsRecents = vi.fn(async ({ scope }: { scope: string }) => ({
      recents: scope === "review"
        ? [
            { backend: "codex" as const, model: "@flint/qwen3-coder" },
            { backend: "claude" as const, model: "opus", reasoningEffort: "high" },
          ]
        : [],
    }));
    render(
      <Composer
        backends={[codexReview, claudeReview]}
        desktopApi={{
          onAgentEvent: () => () => undefined,
          listModelSettingsRecents: listModelSettingsRecents as unknown as DesktopApi["listModelSettingsRecents"],
          recordModelSettingsRecent: vi.fn(async () => undefined),
          startReview: vi.fn(),
        }}
        disabled={false}
        skills={[]}
        thread={{
          id: "thread-review-dimmed",
          title: "Review thread",
          titleSource: "explicit",
          source: "codex",
          model: "gpt-6-sol",
          reasoningEffort: "high",
          executionMode: "default",
          linkedDirectories: [],
          inbox: { inInbox: false },
        }}
      />,
    );
    fireEvent.change(screen.getByLabelText("Reply"), { target: { value: "/review" } });
    fireEvent.keyDown(screen.getByLabelText("Reply"), { key: "Enter" });
    await waitFor(() => expect(listModelSettingsRecents).toHaveBeenCalledWith({ scope: "review" }));
    const panel = openModelSettings("Reviewer model", within(screen.getByRole("group", { name: "Review target" })));
    const railFlint = within(within(panel).getByRole("listbox", { name: "Provider" }))
      .getByRole("option", { name: /Flint/ });
    expect(railFlint).toHaveClass("is-unavailable");
    fireEvent.click(within(panel).getByRole("button", { name: "Recent" }));
    const recent = within(panel).getByRole("listbox", { name: "Recent reviewers" });
    const flint = within(recent).getByRole("option", { name: /^Flint, qwen3-coder/ });
    expect(flint).toHaveClass("is-unavailable");
    expect(flint).toHaveAttribute("data-tooltip", railFlint.getAttribute("data-tooltip"));
    expect(within(recent).getByRole("option", { name: /^Claude, Opus 5\.5/ })).not.toHaveClass("is-unavailable");
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  });

  it("deduplicates reviewer recents across bare and Default-window Claude ids and keeps the active reviewer selected", async () => {
    const claudePaired = {
      ...claude,
      capabilities: { ...capabilities, startReview: true, reviewRunner: true },
      launchpadOptions: {
        models: [
          { id: "opus[200k]", label: "Opus 5.5", supportsReasoning: true, reasoningEfforts: ["low", "high"], defaultContextVariant: false },
          { id: "opus[1m]", label: "Opus 5.5 1M", supportsReasoning: true, reasoningEfforts: ["low", "high", "max"], defaultContextVariant: true },
        ],
      },
    } as BackendSummary;
    const codexReview = {
      ...codex,
      capabilities: { ...capabilities, startReview: true, reviewRunner: true },
    } as BackendSummary;
    const listModelSettingsRecents = vi.fn(async ({ scope }: { scope: string }) => ({
      recents: scope === "review"
        ? [
            { backend: "claude" as const, model: "opus", reasoningEffort: "high" },
            { backend: "claude" as const, model: "opus[1m]", reasoningEffort: "high" },
          ]
        : [],
    }));
    render(
      <Composer
        backends={[codexReview, claudePaired]}
        desktopApi={{
          onAgentEvent: () => () => undefined,
          listModelSettingsRecents: listModelSettingsRecents as unknown as DesktopApi["listModelSettingsRecents"],
          recordModelSettingsRecent: vi.fn(async () => undefined),
          startReview: vi.fn(),
        }}
        disabled={false}
        skills={[]}
        thread={{
          id: "thread-review-recents",
          title: "Review thread",
          titleSource: "explicit",
          source: "codex",
          model: "gpt-6-sol",
          reasoningEffort: "high",
          executionMode: "default",
          linkedDirectories: [],
          inbox: { inInbox: false },
        }}
      />,
    );
    fireEvent.change(screen.getByLabelText("Reply"), { target: { value: "/review" } });
    fireEvent.keyDown(screen.getByLabelText("Reply"), { key: "Enter" });
    await waitFor(() => expect(listModelSettingsRecents).toHaveBeenCalledWith({ scope: "review" }));
    const reviewCard = screen.getByRole("group", { name: "Review target" });
    const panel = openModelSettings("Reviewer model", within(reviewCard));
    fireEvent.click(within(panel).getByRole("button", { name: "Recent" }));
    const rows = within(within(panel).getByRole("listbox", { name: "Recent reviewers" })).getAllByRole("option");
    expect(rows.map((row) => row.getAttribute("aria-label"))).toEqual([
      "Claude, Opus 5.5 1M, high effort",
    ]);
    // Pick the explicit opus[1m] variant + high effort from the Claude editor while the surviving recent stores bare "opus".
    fireEvent.click(within(panel).getByRole("option", { name: "Claude" }));
    fireEvent.click(within(panel).getByRole("option", { name: "Opus 5.5 1M (1M context)" }));
    chooseEffort("high", "Reviewer model");
    fireEvent.click(within(panel).getByRole("button", { name: "Recent" }));
    const updatedRows = within(within(panel).getByRole("listbox", { name: "Recent reviewers" })).getAllByRole("option");
    expect(updatedRows).toHaveLength(1);
    expect(updatedRows[0]).toHaveAttribute("aria-selected", "true");
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  });

  it("lands a search match on another provider with that model's own effort and tier, as the rail would", async () => {
    // Regression: the match took the tier fitted to the remembered model, and
    // skipped the remembered effort a provider pick restores.
    const tiered = {
      ...codex,
      launchpadOptions: {
        ...codex.launchpadOptions,
        models: [
          { id: "gpt-6-sol", label: "GPT-6-Sol", supportsReasoning: true, supportsFast: true,
            serviceTiers: ["flex"], reasoningEfforts: ["low", "medium", "high"] },
          { id: "gpt-6-mini", label: "GPT-6-Mini", supportsReasoning: true, reasoningEfforts: ["low", "medium", "high"] },
        ],
      },
    } as BackendSummary;
    const { listModelSettingsRecents, state } = renderLaunchpad({ composer: [], todoDispatch: [] }, {
      backends: [tiered, claude],
      initial: {
        ...launchpad,
        backend: "claude",
        model: "opus",
        reasoningEffort: "high",
        providerSettings: { codex: { model: "gpt-6-sol", reasoningEffort: "low", serviceTier: "flex" } },
      },
    });
    await settleRecents(listModelSettingsRecents);
    const search = () => within(openModelSettings()).getByRole("textbox", { name: "Search models" });
    // The remembered model: its remembered effort and tier come back.
    fireEvent.change(search(), { target: { value: "sol" } });
    fireEvent.click(screen.getByRole("option", { name: "OpenAI, GPT-6-Sol" }));
    await waitFor(() => expect(state()).toMatchObject({ backend: "codex", model: "gpt-6-sol" }));
    expect(state().reasoningEffort).toBe("low");
    expect(state().serviceTier).toBe("flex");
    fireEvent.click(modelSettingsPill());

    chooseModelSettingsOption("Provider", "Claude");
    await waitFor(() => expect(state().backend).toBe("claude"));
    fireEvent.click(modelSettingsPill());
    // Another model on that provider: the remembered one's tier stays behind.
    fireEvent.change(search(), { target: { value: "mini" } });
    fireEvent.click(screen.getByRole("option", { name: "OpenAI, GPT-6-Mini" }));
    await waitFor(() => expect(state()).toMatchObject({ backend: "codex", model: "gpt-6-mini" }));
    expect(state().serviceTier).toBeUndefined();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  });

  it("dims a Recent setting whose provider cannot run, as the rail dims that provider, and still applies it", async () => {
    // Flint's catalog read failed, but a model listed in Settings is still
    // offered; MathOS answers.
    const withProviders = {
      ...codex,
      launchpadOptions: {
        ...codex.launchpadOptions,
        models: [
          ...codex.launchpadOptions!.models!,
          { id: "@flint/qwen3-coder", label: "qwen3-coder", providerId: "flint", providerLabel: "Flint" },
          { id: "@mathos/gpt-oss-120b", label: "gpt-oss-120b", providerId: "mathos", providerLabel: "MathOS" },
        ],
      },
      codexModelProviders: [
        { id: "flint", name: "Flint", status: "unavailable", listedCount: 1, error: "fetch failed" },
        { id: "mathos", name: "MathOS", status: "ready", listedCount: 1 },
      ],
    } as BackendSummary;
    const { listModelSettingsRecents, state } = renderLaunchpad({
      composer: [
        { backend: "codex", model: "@flint/qwen3-coder" },
        { backend: "codex", model: "@mathos/gpt-oss-120b" },
      ],
      todoDispatch: [],
    }, { backends: [withProviders, claude] });
    await settleRecents(listModelSettingsRecents);
    const panel = openModelSettings();
    const railFlint = within(within(panel).getByRole("listbox", { name: "Provider" }))
      .getByRole("option", { name: /Flint/ });
    expect(railFlint).toHaveClass("is-unavailable");
    const reason = railFlint.getAttribute("data-tooltip");
    expect(reason).toBe(
      "Runs on Codex · 1 model · offline. Flint did not answer (fetch failed). Its models listed in Settings are still offered.");

    // Current is on a provider that runs, so it is not dimmed.
    const currentBefore = within(panel).getByRole("region", { name: "Current" });
    expect(currentBefore.querySelector(".model-settings__current-row")).not.toHaveClass("is-unavailable");
    expect(currentBefore).not.toHaveAttribute("aria-description");

    const recent = within(panel).getByRole("listbox", { name: "Recent settings" });
    const flint = within(recent).getByRole("option", { name: /^Flint, qwen3-coder/ });
    const mathos = within(recent).getByRole("option", { name: /^MathOS, gpt-oss-120b/ });
    expect(flint).toHaveClass("is-unavailable", "tooltip-target");
    expect(flint).toHaveAttribute("data-tooltip", reason);
    expect(flint).toHaveAttribute("aria-description", reason);
    expect(mathos).not.toHaveClass("is-unavailable");
    expect(mathos).not.toHaveAttribute("data-tooltip");

    // A search's Recent match is dimmed the same way.
    fireEvent.change(within(panel).getByRole("textbox", { name: "Search models" }), { target: { value: "qwen" } });
    const match = screen.getAllByRole("option", { name: /^Flint, qwen3-coder/ });
    expect(match.length).toBeGreaterThan(0);
    for (const row of match) expect(row).toHaveClass("is-unavailable");
    fireEvent.change(within(panel).getByRole("textbox", { name: "Search models" }), { target: { value: "" } });

    // Dimmed, not disabled: the rail's row can be picked, so this one can.
    fireEvent.click(within(within(panel).getByRole("listbox", { name: "Recent settings" }))
      .getByRole("option", { name: /^Flint, qwen3-coder/ }));
    await waitFor(() => expect(state()).toMatchObject({ backend: "codex", model: "@flint/qwen3-coder" }));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    // Picked, it becomes Current and stays dimmed with the same reason,
    // rather than showing at full contrast beside the dimmed rail row.
    const reopened = openModelSettings();
    const current = within(reopened).getByRole("region", { name: "Current" });
    const currentRow = current.querySelector(".model-settings__current-row");
    expect(currentRow).toHaveTextContent("Flint");
    expect(currentRow).toHaveClass("is-unavailable", "tooltip-target");
    expect(currentRow).toHaveAttribute("data-tooltip", reason);
    expect(current).toHaveAttribute("aria-description", reason);
  });

  it("opens on the editor, with no Recent tab, before any thread has started", async () => {
    const { listModelSettingsRecents } = renderLaunchpad({ composer: [], todoDispatch: [] });
    await waitFor(() => expect(listModelSettingsRecents).toHaveBeenCalled());
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    const panel = openModelSettings();
    expect(within(panel).queryByRole("button", { name: "Recent" })).toBeNull();
    expect(within(panel).getByRole("listbox", { name: "Model" })).toBeTruthy();
    // Opening reads the lists again; let that read land.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  });
});
