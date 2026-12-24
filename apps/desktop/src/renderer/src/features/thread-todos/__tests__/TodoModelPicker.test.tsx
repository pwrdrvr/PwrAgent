import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import type { ThreadTodo, ThreadTodoModelSettings } from "@pwragent/shared/contracts/thread-todos";
import { ThreadTodoCard } from "../ThreadTodoCard";
import { TodoDispatchProvider } from "../TodoDispatchProvider";
import {
  CURRENT_CODEX_MODEL_LABELS,
  PROVIDER_MODEL,
  codexCatalogModels,
  composerDropdownOptionLabels,
} from "../../../test/model-catalog";
import { chooseEffort, chooseModelSettingsOption } from "../../../test/model-settings";

const thread: ThreadTodoModelSettings = { backend: "claude", model: "opus", reasoningEffort: "high" };
const codex: ThreadTodoModelSettings = { backend: "codex", model: "sol", reasoningEffort: "high" };
const backends = [
  { kind: "claude", label: "Claude", available: true, capabilities: { createThread: true },
    launchpadOptions: { models: [{ id: "opus", label: "Opus 5.5", current: true, reasoningEfforts: ["medium", "high", "xhigh"] }] } },
  { kind: "codex", label: "Codex", available: true, capabilities: { createThread: true },
    launchpadOptions: { models: [{ id: "sol", label: "GPT-6.1-Sol", current: true, reasoningEfforts: ["medium", "high"] }] } },
] as BackendSummary[];
const base: ThreadTodo = { id: "card", backend: "claude", threadId: "thread-a", kind: "handoff", status: "open",
  title: "Cache the signing-key lookup", createdAt: 0, updatedAt: 0,
  action: { type: "start_thread", prompt: "Cache the key", workMode: "worktree" }, dispatchDefaults: { thread } };

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

function setup(todo = base, recents = [codex], catalog = backends) {
  const onRun = vi.fn();
  const api = { listModelSettingsRecents: vi.fn(async () => ({ recents })) };
  const card = (value: ThreadTodo) => <ThreadTodoCard todo={value} running={false} now={0}
    onRun={onRun} onResolve={vi.fn()} onStartReview={vi.fn()} onSetItemChecked={vi.fn()} />;
  const tree = (value: ThreadTodo, visible = true) => (
    <TodoDispatchProvider api={api} backends={catalog} todos={[value]}>{visible ? card(value) : null}</TodoDispatchProvider>
  );
  const result = render(tree(todo));
  return { ...result, onRun, api, tree };
}

const LABEL = "Model for the new thread";

async function openPicker() {
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: /^Model for the new thread:/ })); });
  return screen.getByRole("dialog", { name: LABEL });
}

/**
 * The card opens on its Recent tab: Current with its effort, then the ready
 * rows. The chosen provider's rail row opens its editor.
 */
async function openEditor() {
  const panel = await openPicker();
  const providers = within(panel).getByRole("listbox", { name: "Provider" });
  fireEvent.click(within(providers).getByRole("option", { selected: true }));
  return panel;
}

/** The one-click rows under Current: This thread, Suggested, Recent. */
function readyRows(panel: HTMLElement): HTMLElement[] {
  return within(within(panel).getByRole("listbox", { name: "Ready settings" })).getAllByRole("option");
}

function rowName(row: HTMLElement): string {
  const detail = row.getAttribute("aria-description");
  return `${row.getAttribute("aria-label")}${detail ? ` (${detail})` : ""}`;
}

describe("to-do dispatch model picker", () => {
  it("shows an explicit cross-provider proposal over dispatch history and sends those settings", async () => {
    const todo: ThreadTodo = { ...base, backend: "codex", action: {
      type: "start_thread", prompt: "Review it", backend: "claude", model: "opus", reasoningEffort: "high",
      executionMode: "auto", workMode: "local",
    }, dispatchDefaults: { thread: codex, lastDispatch: codex } };
    const { onRun } = setup(todo, []);
    expect(screen.getByRole("button", { name: "Model for the new thread: Claude, Opus 5.5, high effort" })).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Show start settings" })); });
    expect(screen.getByRole("button", { name: "Model for the new thread: Claude, Opus 5.5, high effort" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Start thread" }));
    expect(onRun).toHaveBeenCalledWith(todo, expect.objectContaining({
      modelSettings: { backend: "claude", model: "opus", reasoningEffort: "high" },
    }));
  });

  it("offers a Codex model provider by its own name, as the composer's launchpad does", async () => {
    const settings: ThreadTodoModelSettings = { backend: "codex", model: "gpt-6.1-sol" };
    const todo = { ...base, dispatchDefaults: { thread: settings } };
    const { onRun } = setup(todo, [], [{ ...backends[1]!, launchpadOptions: { models: codexCatalogModels() } }]);
    const panel = await openEditor();
    expect(composerDropdownOptionLabels(within(panel).getByRole("listbox", { name: "Model" })))
      .toEqual(CURRENT_CODEX_MODEL_LABELS);
    const providers = within(panel).getByRole("listbox", { name: "Provider" });
    expect(composerDropdownOptionLabels(providers)).toEqual(["Codex", PROVIDER_MODEL.providerLabel]);
    await act(async () => {
      fireEvent.click(within(providers).getByRole("option", {
        name: (name) => name.startsWith(PROVIDER_MODEL.providerLabel!),
      }));
    });
    expect(screen.getByRole("button", { name: /^Model for the new thread:/ }).getAttribute("aria-label"))
      .toBe(`Model for the new thread: ${PROVIDER_MODEL.providerLabel}, ${PROVIDER_MODEL.label}`);
    expect(onRun).not.toHaveBeenCalled();
  });

  it("dims a Recent setting whose model provider cannot run, as its rail row is dimmed", async () => {
    const flint: ThreadTodoModelSettings = { backend: "codex", model: "@flint/qwen3-coder", reasoningEffort: "high" };
    const catalog = [backends[0]!, {
      ...backends[1]!,
      launchpadOptions: { models: [
        ...backends[1]!.launchpadOptions!.models!,
        { id: "@flint/qwen3-coder", label: "qwen3-coder", providerId: "flint", providerLabel: "Flint",
          reasoningEfforts: ["medium", "high"] },
      ] },
      codexModelProviders: [{ id: "flint", name: "Flint", status: "unavailable", listedCount: 1, error: "fetch failed" }],
    } as BackendSummary];
    setup(base, [flint, codex], catalog);
    const panel = await openPicker();
    const rail = within(within(panel).getByRole("listbox", { name: "Provider" })).getByRole("option", { name: /Flint/ });
    expect(rail.classList.contains("is-unavailable")).toBe(true);
    const rows = readyRows(panel);
    const dimmed = rows.find((row) => row.getAttribute("aria-label")?.startsWith("Flint, "));
    const live = rows.find((row) => row.getAttribute("aria-label")?.startsWith("Codex, "));
    expect(dimmed?.classList.contains("is-unavailable")).toBe(true);
    expect(dimmed?.getAttribute("data-tooltip")).toBe(rail.getAttribute("data-tooltip"));
    expect(rail.getAttribute("data-tooltip")).toMatch(/^Runs on Codex · 1 model · offline\. Flint did not answer/);
    expect(live?.classList.contains("is-unavailable")).toBe(false);
  });

  it("shares the composer's current models and keeps a selected legacy model under Other", async () => {
    const labels = ["GPT-6-Astra", "GPT-6.1-Sol", "GPT-6-Sol", "GPT-6.1-Terra", "GPT-6-Luna",
      "GPT-5.6-Sol", "GPT-5.6-Terra", "GPT-5.6-Luna"];
    const settings: ThreadTodoModelSettings = { backend: "codex", model: "gpt-5.6-terra" };
    const todo = { ...base, dispatchDefaults: { thread: settings } };
    const catalog = [{ ...backends[1]!, launchpadOptions: {
      models: labels.map((label) => ({ id: label.toLowerCase(), label })),
    } }];
    const { onRun } = setup(todo, [], catalog);
    const panel = await openEditor();
    expect(composerDropdownOptionLabels(within(panel).getByRole("listbox", { name: "Model" }))).toEqual([
      "GPT-6-Astra", "GPT-6.1-Sol", "GPT-6.1-Terra", "GPT-6-Luna",
    ]);
    // The chosen legacy model opens Other in place.
    const other = within(panel).getByRole("listbox", { name: "Model: Other" });
    const legacy = within(other).getByRole("option", { name: "GPT-5.6-Terra" });
    expect(legacy.getAttribute("aria-selected")).toBe("true");
    expect(composerDropdownOptionLabels(other)).toEqual([
      "GPT-6-Sol", "GPT-5.6-Sol", "GPT-5.6-Terra", "GPT-5.6-Luna",
    ]);
    chooseModelSettingsOption("Model", "GPT-6-Sol", LABEL);
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "Start thread" }));
    expect(onRun).toHaveBeenCalledWith(todo, {
      modelSettings: { backend: "codex", model: "gpt-6-sol" }, workMode: "worktree",
    });
  });

  it("always shows the Model fact first and opens on Current, tagged This thread, then Recent", async () => {
    const { container, api } = setup();
    // No peer can host it, so the row has no Machine chip; Model leads.
    expect(within(screen.getByRole("group", { name: "Start settings" })).getAllByRole("button")[0]!.getAttribute("aria-label"))
      .toMatch(/^Model for the new thread:/);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Show start settings" })); });
    expect([...container.querySelectorAll("dt")].map((dt) => dt.textContent)).toEqual(["Model", "Thread", "Where", "Env"]);
    expect(screen.getByRole("button", { name: "Model for the new thread: Claude, Opus 5.5, high effort" }).getAttribute("aria-expanded")).toBe("false");
    const panel = await openPicker();
    expect(screen.getByRole("button", { name: /^Model for the new thread:/ }).hasAttribute("data-tooltip")).toBe(false);
    // Current is this thread's own setting, so no separate This thread row.
    const current = within(panel).getByRole("region", { name: "Current" });
    expect(current.textContent).toContain("Claude · Opus 5.5");
    expect(current.textContent).toContain("This thread");
    expect(within(current).getByRole("slider", { name: "Effort" }).getAttribute("aria-valuetext")).toBe("high");
    expect(readyRows(panel).map(rowName)).toEqual(["Codex, GPT-6.1-Sol, high effort"]);
    expect(within(panel).getByRole("group", { name: "Recent" })).toBeTruthy();
    expect(api.listModelSettingsRecents).toHaveBeenCalledWith({ scope: "todo-dispatch", federationTarget: undefined });
    expect(screen.queryByText("Picked for this card")).toBeNull();
    expect(document.activeElement).toBe(readyRows(panel)[0]);
  });

  it("places a bottom-edge panel above its chip and follows scroll geometry", async () => {
    let top = window.innerHeight - 30;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => new DOMRect(200, top, 160, 22));
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(300);
    setup();
    const panel = await openPicker();
    expect(Number.parseFloat(panel.style.top)).toBe(top - 308);
    expect(Number.parseFloat(panel.style.maxHeight)).toBeGreaterThan(300);
    top = -50;
    await act(async () => { fireEvent.scroll(window); });
    expect(panel.style.top).toBe("8px");
    top = 10;
    await act(async () => { fireEvent.resize(window); });
    expect(panel.style.top).toBe("40px");
  });

  it("picks a recent for just this card, survives paging, and dispatches it", async () => {
    const { rerender, tree, onRun } = setup();
    const panel = await openPicker();
    fireEvent.click(within(panel).getByRole("option", { name: "Codex, GPT-6.1-Sol, high effort" }));
    // The pick becomes Current and the panel stays open for its effort; This
    // thread is now a row to go back to.
    const current = within(panel).getByRole("region", { name: "Current" });
    expect(current.textContent).toContain("Codex · GPT-6.1-Sol");
    expect(current.textContent).not.toContain("This thread");
    expect(within(panel).getByRole("option", { name: "Claude, Opus 5.5, high effort" })).toBeTruthy();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByText("Picked for this card")).toBeTruthy();
    expect(screen.getByRole("button", { name: /^Model for the new thread:/ }).closest(".model-settings")?.className)
      .toContain("model-settings--changed");
    rerender(tree(base, false));
    rerender(tree(base));
    fireEvent.click(screen.getByRole("button", { name: "Start thread" }));
    expect(onRun).toHaveBeenCalledWith(base, { modelSettings: codex, workMode: "worktree" });
    fireEvent.click(screen.getByRole("button", { name: "↺ This thread's settings" }));
    expect(screen.queryByText("Picked for this card")).toBeNull();
  });

  it.each([
    { press: "high", drag: false, label: true },
    { press: "high", drag: false, label: false },
    { press: "medium", drag: true, label: false },
  ])("dispatches the last effort previewed on Recent after a captured release: %j", async ({ press, drag, label }) => {
    const astra = { ...codex, model: "gpt-6.3-astra", reasoningEffort: "low" };
    const catalog = backends.map((backend) => backend.kind !== "codex" ? backend : {
      ...backend,
      launchpadOptions: { models: [{
        id: astra.model, label: "GPT-6.3-Astra", current: true, supportsReasoning: true,
        reasoningEfforts: ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"], defaultReasoningEffort: "low",
      }] },
    });
    const { onRun } = setup(base, [astra], catalog);
    const panel = await openPicker();
    fireEvent.click(within(panel).getByRole("option", { name: /GPT-6.3-Astra, low effort/ }));
    const current = within(panel).getByRole("region", { name: "Current" });
    const slider = within(current).getByRole("slider", { name: "Effort" });
    expect(slider.getAttribute("aria-valuetext")).toBe("low");
    // After capture, move and up target the track. Model a remote release
    // with a stale coordinate to its left, without a drag back to Low.
    vi.spyOn(slider, "getBoundingClientRect").mockReturnValue(new DOMRect(100, 0, 300, 35));
    const start = label
      ? within(current).getByText(press, { selector: ".stepped-bar__tick" })
      : slider.querySelector(`[data-effort="${press}"]`)!;
    fireEvent.pointerDown(start, { button: 0, pointerId: 1, clientX: drag ? 175 : 225 });
    if (drag) fireEvent.pointerMove(slider, { pointerId: 1, buttons: 1, clientX: 225 });
    expect(current.querySelector(".model-settings__label-value")?.textContent).toBe("high");
    fireEvent.pointerUp(slider, { button: 0, pointerId: 1, clientX: label ? 225 : 0 });
    expect(slider.getAttribute("aria-valuetext")).toBe("high");
    expect(screen.getByTestId("todo-dispatch-model").getAttribute("data-effort")).toBe("high");
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "Start thread" }));
    expect(onRun).toHaveBeenCalledWith(base, expect.objectContaining({
      modelSettings: { ...astra, reasoningEffort: "high" },
    }));
  });

  it("uses per-thread memory ahead of a suggestion and offers Use suggestion", async () => {
    setup({ ...base, action: { type: "start_thread", prompt: "Go", reasoningEffort: "xhigh" },
      dispatchDefaults: { thread, lastDispatch: codex } });
    expect(screen.getByText(/Last used here. Agent suggested Claude · Opus 5.5 · xhigh/)).toBeTruthy();
    const panel = await openPicker();
    expect(rowName(readyRows(panel)[1]!)).toBe("Claude, Opus 5.5, xhigh effort (Suggested)");
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "↺ Use suggestion" }));
    expect(screen.getByRole("button", { name: /Model for the new thread: Claude, Opus 5.5, xhigh/ })).toBeTruthy();
  });

  it("shows memory provenance without a suggestion and no note when settings match", () => {
    const todo = { ...base, dispatchDefaults: { thread, lastDispatch: codex } };
    const { rerender, tree } = setup(todo);
    expect(screen.getByText("Last used in this thread")).toBeTruthy();
    expect(screen.getByRole("button", { name: "↺ Claude · Opus 5.5 · high" })).toBeTruthy();
    rerender(tree({ ...base, dispatchDefaults: { thread, lastDispatch: thread } }));
    expect(screen.queryByText("Last used in this thread")).toBeNull();
  });

  it("walks the ready rows with arrows, Home and End; Escape and Tab out return to the chip", async () => {
    setup(base, [codex, { ...codex, reasoningEffort: "medium" }]);
    const trigger = screen.getByRole("button", { name: /^Model for the new thread:/ });
    const panel = await openPicker();
    const rows = readyRows(panel);
    fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    expect(document.activeElement).toBe(rows[1]);
    fireEvent.keyDown(document.activeElement!, { key: "Home" });
    expect(document.activeElement).toBe(rows[0]);
    fireEvent.keyDown(document.activeElement!, { key: "End" });
    expect(document.activeElement).toBe(rows[rows.length - 1]);
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(trigger);
    // The panel is portalled: Shift+Tab off its first stop, the search
    // field, and Tab off its last both land on the chip and close it.
    const opened = await openPicker();
    const search = within(opened).getByRole("textbox", { name: "Search models" });
    search.focus();
    fireEvent.keyDown(search, { key: "Tab", shiftKey: true });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(trigger);
    // On the Recent tab the last stop is the ready rows' own stop.
    const reopened = await openPicker();
    const last = readyRows(reopened).find((row) => row.tabIndex === 0)!;
    last.focus();
    fireEvent.keyDown(last, { key: "Tab" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("keeps editor changes open: provider, model and effort each take one click", async () => {
    const { onRun } = setup();
    const panel = await openPicker();
    fireEvent.click(within(within(panel).getByRole("listbox", { name: "Provider" })).getByRole("option", { name: "Codex" }));
    expect(screen.getByRole("dialog", { name: LABEL })).toBeTruthy();
    expect(screen.getByRole("button", { name: /^Model for the new thread:/ }).getAttribute("aria-label"))
      .toBe("Model for the new thread: Codex, GPT-6.1-Sol, high effort");
    chooseEffort("medium", LABEL);
    expect(screen.getByRole("dialog", { name: LABEL })).toBeTruthy();
    expect(within(screen.getByRole("dialog", { name: LABEL })).getByRole("slider", { name: "Effort" })
      .getAttribute("aria-valuetext")).toBe("medium");
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "Start thread" }));
    expect(onRun).toHaveBeenCalledWith(base, {
      modelSettings: { backend: "codex", model: "sol", reasoningEffort: "medium" },
      workMode: "worktree",
    });
  });

  it("filters missing models/providers, caps Recent at five, and closes on an outside pointer", async () => {
    setup(base, [{ backend: "claude", model: "removed" }, { backend: "acp:missing" },
      { ...codex, reasoningEffort: "removed-effort" },
      codex, { ...codex, reasoningEffort: "medium" }, { ...codex, reasoningEffort: undefined },
      thread, { ...thread, reasoningEffort: "medium" }, { ...thread, reasoningEffort: "xhigh" },
      { ...thread, reasoningEffort: undefined }]);
    const panel = await openPicker();
    // Suggested is absent and This thread is Current: five Recent rows.
    expect(readyRows(panel)).toHaveLength(5);
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("names the provider default when a start-capable backend offers no model list", async () => {
    const backend = { ...backends[0]!, launchpadOptions: {} };
    const todo = { ...base, dispatchDefaults: { thread: { backend: "claude" as const } } };
    render(<TodoDispatchProvider backends={[backend]} todos={[todo]}>
      <ThreadTodoCard todo={todo} running={false} onRun={vi.fn()} onResolve={vi.fn()}
        onStartReview={vi.fn()} onSetItemChecked={vi.fn()} />
    </TodoDispatchProvider>);
    const panel = await openEditor();
    const fallback = within(within(panel).getByRole("listbox", { name: "Model" })).getByRole("option", { name: "Default model" });
    expect(fallback.getAttribute("aria-selected")).toBe("true");
    expect(fallback.getAttribute("aria-disabled")).toBe("true");
  });

  it("shows Daybreak eligibility from the selected start machine for the same model", async () => {
    const todo: ThreadTodo = {
      ...base, backend: codex.backend, sourceProject: { key: "project", label: "Project", path: "/src/project" },
      dispatchDefaults: { thread: codex },
    };
    const peer = { instanceId: "m5", label: "M5 Max", dispatchTarget: true };
    const model = backends[1]!.launchpadOptions!.models![0]!;
    const catalog: BackendSummary[] = [{ ...backends[1]!, launchpadOptions: { models: [{
      ...model, availableAccessPrograms: { cyber: ["standard", "daybreakBlue"], daybreakAvailability: "available" },
    }] } }];
    const api = { listBackends: vi.fn(async () => ({ fetchedAt: 1, backends: catalog })) };
    const onRun = vi.fn();
    render(<TodoDispatchProvider api={api} backends={backends} todos={[todo]}>
      <ThreadTodoCard todo={todo} running={false} instances={[peer]} localMachine={{ instanceId: "m4", label: "M4 Mini" }}
        onRun={onRun} onResolve={vi.fn()} onStartReview={vi.fn()} onSetItemChecked={vi.fn()} />
    </TodoDispatchProvider>);
    async function chooseMachine(name: RegExp) {
      await act(async () => { fireEvent.click(screen.getByTestId("todo-dispatch-machine")); });
      await act(async () => { fireEvent.click(screen.getByRole("menuitemradio", { name })); });
    }
    await chooseMachine(/^M5 Max/);
    expect(screen.getByTestId("todo-dispatch-machine").textContent).toContain("M5 Max");
    const badge = { name: "Daybreak Blue" };
    const panel = await openEditor();
    expect(within(panel).getByRole("img", badge)).toBeTruthy();
    fireEvent.click(within(panel).getByRole("button", badge));
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await chooseMachine(/^M4 Mini/);
    expect(within(await openEditor()).queryByRole("img", badge)).toBeNull();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await chooseMachine(/^M5 Max/);
    fireEvent.click(screen.getByRole("button", { name: "Start thread" }));
    expect(onRun).toHaveBeenCalledWith(todo, expect.objectContaining({
      startOnInstanceId: "m5", cyberAccessProgram: "daybreakBlue", modelSettings: codex,
    }));
  });

  it("falls back to standard with an Undo when a search match lacks the card's Daybreak program", async () => {
    // Regression: the match dropped the program outright, with no Undo, where
    // the model list falls back to standard and offers one.
    const todo = { ...base, dispatchDefaults: { thread: codex } };
    const onRun = vi.fn();
    const model = backends[1]!.launchpadOptions!.models![0]!;
    const catalog: BackendSummary[] = [backends[0]!, { ...backends[1]!, launchpadOptions: { models: [
      { ...model, availableAccessPrograms: { cyber: ["standard", "daybreakBlue"], daybreakAvailability: "available" } },
      { id: "terra", label: "GPT-6.1-Terra", reasoningEfforts: ["medium", "high"],
        availableAccessPrograms: { cyber: ["standard"], daybreakAvailability: "available" } },
    ] } }];
    render(<TodoDispatchProvider backends={catalog} todos={[todo]}>
      <ThreadTodoCard todo={todo} running={false} onRun={onRun} onResolve={vi.fn()}
        onStartReview={vi.fn()} onSetItemChecked={vi.fn()} />
    </TodoDispatchProvider>);
    const panel = await openPicker();
    fireEvent.click(within(panel).getByRole("button", { name: "Daybreak Blue" }));
    fireEvent.change(within(panel).getByRole("textbox", { name: "Search models" }), { target: { value: "terra" } });
    fireEvent.click(within(panel).getByRole("option", { name: "Codex, GPT-6.1-Terra" }));
    expect(screen.getByRole("button", { name: /^Model for the new thread:/ }).getAttribute("aria-label"))
      .toBe("Model for the new thread: Codex, GPT-6.1-Terra, high effort");
    expect(within(panel).getByRole("button", { name: "Undo" })).toBeTruthy();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "Start thread" }));
    expect(onRun).toHaveBeenCalledWith(todo, expect.objectContaining({
      modelSettings: { backend: "codex", model: "terra", reasoningEffort: "high" },
    }));
    expect(onRun.mock.calls[0]?.[1]?.cyberAccessProgram ?? "standard").toBe("standard");
  });

  it("blocks a stale Daybreak choice until the operator clears it", async () => {
    const todo = { ...base, dispatchDefaults: { thread: codex } };
    const onRun = vi.fn();
    const tree = (catalog: BackendSummary[]) => <TodoDispatchProvider backends={catalog} todos={[todo]}>
      <ThreadTodoCard todo={todo} running={false} onRun={onRun} onResolve={vi.fn()}
        onStartReview={vi.fn()} onSetItemChecked={vi.fn()} />
    </TodoDispatchProvider>;
    const model = backends[1]!.launchpadOptions!.models![0]!;
    const { rerender } = render(tree([{ ...backends[1]!, launchpadOptions: { models: [{ ...model,
      availableAccessPrograms: { cyber: ["daybreakBlue"], daybreakAvailability: "available" } }] } }]));
    fireEvent.click(within(await openPicker()).getByRole("button", { name: "Daybreak Blue" }));
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    rerender(tree(backends));
    const start = screen.getByRole("button", { name: "Start thread" }) as HTMLButtonElement;
    expect(start.disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Clear Daybreak selection" }));
    expect(start.disabled).toBe(false);
    fireEvent.click(start);
    expect(onRun.mock.calls[0]?.[1]).not.toHaveProperty("cyberAccessProgram");
  });

  it("does not borrow Daybreak eligibility from the mounted thread when opening a local card", async () => {
    const todo = { ...base, dispatchDefaults: { thread: codex } };
    const model = backends[1]!.launchpadOptions!.models![0]!;
    const mounted: BackendSummary[] = [{ ...backends[1]!, launchpadOptions: { models: [{
      ...model, availableAccessPrograms: { cyber: ["daybreakRed"], daybreakAvailability: "available" },
    }] } }];
    const api = { listBackends: vi.fn(async () => ({ fetchedAt: 1, backends })) };
    render(<TodoDispatchProvider api={api} backends={mounted} backendsTarget={{ scope: "remote", instanceId: "m5" }} todos={[todo]}>
      <ThreadTodoCard todo={todo} running={false} onRun={vi.fn()} onResolve={vi.fn()}
        onStartReview={vi.fn()} onSetItemChecked={vi.fn()} />
    </TodoDispatchProvider>);
    const panel = await openPicker();
    expect(within(panel).queryByRole("img", { name: "Daybreak Red" })).toBeNull();
    expect(api.listBackends).toHaveBeenCalledWith({ federationTarget: { scope: "local" } });
  });

  it("uses one owner catalog for a remote card's chip and provenance", async () => {
    const federationTarget = { scope: "remote" as const, instanceId: "owner" };
    const todo = { ...base, federationTarget, dispatchDefaults: {
      thread: { ...thread, model: "owner-opus" }, lastDispatch: codex,
    } };
    const ownerBackends = backends.map((backend) => backend.kind === "claude" ? {
      ...backend, launchpadOptions: { models: [{ id: "owner-opus", label: "Opus owner", reasoningEfforts: ["high"] }] },
    } : backend);
    const api = {
      listBackends: vi.fn(async () => ({ backends: ownerBackends, fetchedAt: 0 })),
      listModelSettingsRecents: vi.fn(async () => ({ recents: [codex] })),
    };
    render(<TodoDispatchProvider api={api} backends={backends} todos={[todo]}>
      <ThreadTodoCard todo={todo} running={false} onRun={vi.fn()} onResolve={vi.fn()}
        onStartReview={vi.fn()} onSetItemChecked={vi.fn()} />
    </TodoDispatchProvider>);
    expect(await screen.findByRole("button", { name: "↺ Claude · Opus owner · high" })).toBeTruthy();
    expect(api.listBackends).toHaveBeenCalledExactlyOnceWith({ federationTarget });
    const panel = await openPicker();
    expect(within(panel).getByRole("option", { name: "Claude, Opus owner, high effort" })).toBeTruthy();
    expect(api.listModelSettingsRecents).toHaveBeenCalledWith({ scope: "todo-dispatch", federationTarget });
  });

  it("deduplicates Recent rows across bare/Default-window Claude ids and effort casing while keeping selection matched", async () => {
    const pairedCatalog: BackendSummary[] = [
      {
        kind: "claude",
        label: "Claude",
        available: true,
        capabilities: { createThread: true },
        launchpadOptions: {
          models: [
            { id: "opus[200k]", label: "Opus 5.5", reasoningEfforts: ["medium", "high"], defaultContextVariant: false },
            { id: "opus[1m]", label: "Opus 5.5 1M", current: true, reasoningEfforts: ["medium", "high", "max"], defaultContextVariant: true },
          ],
        },
      } as BackendSummary,
      backends[1]!,
    ];
    const todo: ThreadTodo = {
      ...base,
      dispatchDefaults: { thread: { backend: "claude", model: "opus", reasoningEffort: "high" } },
    };
    setup(todo, [
      { backend: "claude", model: "opus[1m]", reasoningEffort: "High" },
      { backend: "claude", model: "opus", reasoningEffort: "high" },
      codex,
    ], pairedCatalog);
    const panel = await openPicker();
    const recentGroup = within(panel).getByRole("group", { name: "Recent" });
    const rows = within(recentGroup).getAllByRole("option");
    expect(rows.map((row) => row.getAttribute("aria-label"))).toEqual([
      "Claude, Opus 5.5 1M, High effort",
      "Codex, GPT-6.1-Sol, high effort",
    ]);
    // Active selection uses bare "opus" + lowercase "high", which must still select the surviving opus[1m] / High row.
    expect(rows[0]!.getAttribute("aria-selected")).toBe("true");
    expect(rows[1]!.getAttribute("aria-selected")).toBe("false");
  });

  it("freezes a failed attempt for Retry even if another dispatch changes memory", () => {
    const { rerender, tree, onRun } = setup();
    fireEvent.click(screen.getByRole("button", { name: "Start thread" }));
    const failed = { ...base, error: "Unavailable", dispatchDefaults: { thread, lastDispatch: codex } };
    rerender(tree(failed));
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(onRun).toHaveBeenLastCalledWith(failed, { modelSettings: thread, workMode: "worktree" });
    expect(screen.getByRole("button", { name: /^Model for the new thread:/ }).getAttribute("data-tooltip")).toBe("Settings for the start on this thread's machine.");
  });
});
