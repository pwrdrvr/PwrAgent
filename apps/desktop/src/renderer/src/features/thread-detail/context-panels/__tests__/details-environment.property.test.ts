import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { CodexEnvironmentOption } from "@pwragent/shared/contracts/navigation";
import type {
  CodexEnvironmentAction,
  CodexThreadEnvironmentRuntime,
} from "@pwragent/shared/contracts/normalized-app-server";
import {
  deriveEnvironmentChoice,
  deriveThreadEnvironmentModel,
  resolveEnvironmentActionId,
  type EnvironmentSelection,
} from "../details-model";

/**
 * The thread's environment picker and command choice, which the Details rail
 * and the composer's Run split both read. The oracle is the derivation the
 * composer carried before it dropped its own copy, kept as written.
 */
type OracleResult = {
  pickerIds: string[];
  missingIds: string[];
  selectedEnvironmentId?: string;
  actionIds: string[];
  selectedActionId?: string;
};

function composerOracle(
  options: CodexEnvironmentOption[] | undefined,
  controlRuntime: CodexThreadEnvironmentRuntime | undefined,
): OracleResult {
  const threadCodexEnvironmentOptions = options ?? [];
  const selectedThreadCodexEnvironmentOption = threadCodexEnvironmentOptions.find(
    (environment) => environment.id === controlRuntime?.environmentId,
  );
  const runtimeThreadCodexEnvironmentActions = controlRuntime?.actions ?? [];
  const threadCodexEnvironmentActions = runtimeThreadCodexEnvironmentActions.length > 0
    ? runtimeThreadCodexEnvironmentActions
    : selectedThreadCodexEnvironmentOption?.actions ?? [];
  const selectedThreadCodexEnvironmentForAction = selectedThreadCodexEnvironmentOption
    ?? (controlRuntime?.environmentId
      ? {
          id: controlRuntime.environmentId,
          name: controlRuntime.environmentName ?? controlRuntime.environmentId,
          sourcePath: controlRuntime.sourcePath ?? "",
          actions: threadCodexEnvironmentActions,
        }
      : undefined);
  const threadCodexEnvironmentPickerOptions =
    selectedThreadCodexEnvironmentForAction && !selectedThreadCodexEnvironmentOption
      ? [...threadCodexEnvironmentOptions, selectedThreadCodexEnvironmentForAction]
      : threadCodexEnvironmentOptions;
  const environment = selectedThreadCodexEnvironmentForAction;
  const actionId = controlRuntime?.environmentId
    ? controlRuntime.selectedActionIdByEnvironmentId?.[controlRuntime.environmentId]
    : undefined;
  const mapped = environment ? controlRuntime?.selectedActionIdByEnvironmentId?.[environment.id] : undefined;
  const selectedThreadCodexActionId = !environment
    ? undefined
    : environment.actions.some((action) => action.id === actionId)
      ? actionId
      : environment.actions.some((action) => action.id === mapped)
        ? mapped
        : environment.actions[0]?.id;
  const selectedThreadCodexAction = threadCodexEnvironmentActions.find(
    (action) => action.id === selectedThreadCodexActionId,
  ) ?? threadCodexEnvironmentActions[0];
  return {
    pickerIds: threadCodexEnvironmentPickerOptions.map((option) => option.id),
    // The composer marked a row unavailable by its index past the listed options.
    missingIds: threadCodexEnvironmentPickerOptions
      .filter((_, index) => index >= threadCodexEnvironmentOptions.length)
      .map((option) => option.id),
    selectedEnvironmentId: selectedThreadCodexEnvironmentForAction?.id,
    actionIds: threadCodexEnvironmentActions.map((action) => action.id),
    selectedActionId: selectedThreadCodexAction?.id,
  };
}

// Few ids, so options, runtime and the sticky map often name the same ones.
const environmentIdArb = fc.constantFrom("env-a", "env-b", "env-c");
const actionArb: fc.Arbitrary<CodexEnvironmentAction> = fc.constantFrom("dev", "test", "lint").map((id) => ({
  id,
  name: id,
  command: `pnpm ${id}`,
}));
const actionsArb = fc.uniqueArray(actionArb, { selector: (action) => action.id, maxLength: 3 });
const optionsArb = fc.option(
  fc.uniqueArray(
    fc.record({ id: environmentIdArb, actions: actionsArb }).map(({ id, actions }): CodexEnvironmentOption => ({
      id,
      name: id.toUpperCase(),
      sourcePath: `/repo/.codex/environments/${id}.toml`,
      actions,
    })),
    { selector: (option) => option.id, maxLength: 3 },
  ),
  { nil: undefined },
);
const runtimeArb = fc.option(
  fc.record({
    environmentId: fc.option(environmentIdArb, { nil: undefined }),
    environmentName: fc.option(fc.constant("Runtime name"), { nil: undefined }),
    actions: fc.option(actionsArb, { nil: undefined }),
    selectedActionIdByEnvironmentId: fc.option(
      fc.dictionary(environmentIdArb, fc.constantFrom("dev", "test", "lint", "gone")),
      { nil: undefined },
    ),
  }).map((runtime): CodexThreadEnvironmentRuntime => {
    const result: CodexThreadEnvironmentRuntime = { executionTarget: "local" };
    if (runtime.environmentId !== undefined) result.environmentId = runtime.environmentId;
    if (runtime.environmentName !== undefined) result.environmentName = runtime.environmentName;
    if (runtime.actions !== undefined) result.actions = runtime.actions;
    if (runtime.selectedActionIdByEnvironmentId !== undefined) {
      result.selectedActionIdByEnvironmentId = runtime.selectedActionIdByEnvironmentId;
    }
    return result;
  }),
  { nil: undefined },
);

describe("the thread environment model", () => {
  it("lists, selects and picks a command exactly as the composer did", () => {
    fc.assert(fc.property(optionsArb, runtimeArb, (options, runtime) => {
      const model = deriveThreadEnvironmentModel({
        codexEnvironmentOptions: options,
        codexEnvironmentRuntime: runtime,
      });
      const oracle = composerOracle(options, runtime);
      expect(model.options.map((option) => option.id)).toEqual(oracle.pickerIds);
      expect([...model.missingIds]).toEqual(oracle.missingIds);
      expect(model.selectedEnvironmentId).toBe(oracle.selectedEnvironmentId);
      expect(model.actions.map((action) => action.id)).toEqual(oracle.actionIds);
      expect(model.selectedAction?.id).toBe(oracle.selectedActionId);
    }));
  });

  // A deleted worktree, or a checkout without `.codex/environments/`, lists
  // nothing while the runtime keeps its environment and commands.
  it("keeps the runtime's environment, unselectable, when the workspace no longer lists it", () => {
    const model = deriveThreadEnvironmentModel({
      codexEnvironmentOptions: [{ id: "env-a", name: "A", sourcePath: "/a", actions: [] }],
      codexEnvironmentRuntime: {
        executionTarget: "local",
        environmentId: "env-gone",
        environmentName: "Gone",
        actions: [{ id: "dev", name: "Dev", command: "pnpm dev" }],
      },
    });
    expect(model.options.map((option) => option.id)).toEqual(["env-a", "env-gone"]);
    expect(model.missingIds.has("env-gone")).toBe(true);
    expect(model.missingIds.has("env-a")).toBe(false);
    expect(model.selectedEnvironmentName).toBe("Gone");
    expect(model.selectedAction?.id).toBe("dev");
  });

  it("restores each environment's command from the sticky map and falls back to its first", () => {
    const dev = { id: "dev", name: "Dev", command: "pnpm dev" };
    const test = { id: "test", name: "Test", command: "pnpm test" };
    const environment = { id: "env-a", name: "A", sourcePath: "/a", actions: [dev, test] };
    expect(resolveEnvironmentActionId(environment, "test", { "env-a": "dev" })).toBe("test");
    expect(resolveEnvironmentActionId(environment, "gone", { "env-a": "test" })).toBe("test");
    expect(resolveEnvironmentActionId(environment, undefined, { "env-a": "gone" })).toBe("dev");
    expect(resolveEnvironmentActionId(undefined, "dev", { "env-a": "dev" })).toBeUndefined();
    expect(deriveThreadEnvironmentModel({
      codexEnvironmentOptions: [environment],
      codexEnvironmentRuntime: { executionTarget: "local", environmentId: "env-a", selectedActionIdByEnvironmentId: { "env-a": "test" } },
    }).selectedAction).toBe(test);
  });

  it("selects nothing without a runtime environment, even while the runtime keeps runs", () => {
    const model = deriveThreadEnvironmentModel({
      codexEnvironmentOptions: [{ id: "env-a", name: "A", sourcePath: "/a", actions: [{ id: "dev", name: "Dev", command: "pnpm dev" }] }],
      codexEnvironmentRuntime: { executionTarget: "local", actionRuns: [] },
    });
    expect(model.selectedEnvironmentId).toBeUndefined();
    expect(model.actions).toEqual([]);
    expect(model.selectedAction).toBeUndefined();
  });
});

/**
 * The composer's in-flight rule, as it carried it: which environment the
 * picker names and whether it holds, while a choice waits for the runtime.
 */
function composerChoiceOracle(input: {
  thread: { source: "codex" | "claude"; id: string };
  selection?: EnvironmentSelection;
  runtimeEnvironmentId?: string;
  setupEnvironmentId?: string;
  setupRunning: boolean;
}): { value: string; busy: boolean } {
  const threadEnvSelecting = input.selection;
  const threadRuntimeEnvironmentId = input.runtimeEnvironmentId;
  const threadEnvSelectingSettled =
    threadEnvSelecting?.applied === true
    && (
      threadRuntimeEnvironmentId === threadEnvSelecting.environmentId
      || threadRuntimeEnvironmentId !== threadEnvSelecting.previousEnvironmentId
    );
  const currentThreadEnvSelecting =
    threadEnvSelecting?.backend === input.thread.source
    && threadEnvSelecting.threadId === input.thread.id
    && !threadEnvSelectingSettled
      ? threadEnvSelecting
      : undefined;
  const runningThreadEnvSetup = input.setupRunning ? { environmentId: input.setupEnvironmentId } : undefined;
  return {
    busy: Boolean((currentThreadEnvSelecting && !currentThreadEnvSelecting.applied) || runningThreadEnvSetup),
    value: currentThreadEnvSelecting
      ? currentThreadEnvSelecting.environmentId ?? ""
      : runningThreadEnvSetup?.environmentId ?? threadRuntimeEnvironmentId ?? "",
  };
}

const maybeEnvironmentArb = fc.option(environmentIdArb, { nil: undefined });
const selectionArb = fc.option(fc.record({
  backend: fc.constantFrom("codex" as const, "claude" as const),
  threadId: fc.constantFrom("thread-1", "thread-2"),
  environmentId: maybeEnvironmentArb,
  previousEnvironmentId: maybeEnvironmentArb,
  applied: fc.option(fc.boolean(), { nil: undefined }),
}).map((selection): EnvironmentSelection => {
  const result: EnvironmentSelection = { backend: selection.backend, threadId: selection.threadId };
  if (selection.environmentId !== undefined) result.environmentId = selection.environmentId;
  if (selection.previousEnvironmentId !== undefined) result.previousEnvironmentId = selection.previousEnvironmentId;
  if (selection.applied !== undefined) result.applied = selection.applied;
  return result;
}), { nil: undefined });

describe("an environment choice in flight", () => {
  it("names and holds the picker exactly as the composer did", () => {
    fc.assert(fc.property(
      selectionArb,
      maybeEnvironmentArb,
      fc.boolean(),
      maybeEnvironmentArb,
      (selection, runtimeEnvironmentId, setupRunning, setupEnvironmentId) => {
        const thread = { source: "codex" as const, id: "thread-1" };
        const choice = deriveEnvironmentChoice({
          thread,
          selection,
          runtimeEnvironmentId,
          runningSetup: setupRunning ? { environmentId: setupEnvironmentId } : undefined,
        });
        const oracle = composerChoiceOracle({ thread, selection, runtimeEnvironmentId, setupEnvironmentId, setupRunning });
        expect(choice.environmentId ?? "").toBe(oracle.value);
        expect(choice.busy).toBe(oracle.busy);
      },
    ));
  });

  // A federated thread's runtime event can trail the call's response.
  it("keeps an applied choice until the runtime reports it, then lets go", () => {
    const thread = { source: "codex" as const, id: "thread-1" };
    const selection: EnvironmentSelection = {
      backend: "codex", threadId: "thread-1", environmentId: "env-a", previousEnvironmentId: undefined, applied: true,
    };
    expect(deriveEnvironmentChoice({ thread, selection, runtimeEnvironmentId: undefined }))
      .toMatchObject({ environmentId: "env-a", busy: false, pending: selection });
    expect(deriveEnvironmentChoice({ thread, selection, runtimeEnvironmentId: "env-a" }).pending).toBeUndefined();
    // Another window moved the thread somewhere else: that wins.
    expect(deriveEnvironmentChoice({ thread, selection, runtimeEnvironmentId: "env-b" }))
      .toMatchObject({ environmentId: "env-b", pending: undefined });
  });

  it("ignores a choice made for another thread", () => {
    const selection: EnvironmentSelection = { backend: "codex", threadId: "thread-2", environmentId: "env-a" };
    expect(deriveEnvironmentChoice({
      thread: { source: "codex", id: "thread-1" },
      selection,
      runtimeEnvironmentId: "env-b",
    })).toEqual({ pending: undefined, environmentId: "env-b", busy: false });
  });
});
