import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  clearScopedErrorSlot,
  createComposerErrorDismissalRegistry,
  createEmptyScopedErrorSlot,
  pruneScopedErrorSlot,
  readScopedErrorSlot,
  setScopedErrorSlot,
  type ComposerErrorDismissalTarget,
} from "../composer-error-state";

type Scope = "thread-a" | "thread-b" | "launchpad-a" | "launchpad-b";
type EntryId = "action" | "agent-change" | "open-application" | "skills";

const scopeArb = fc.constantFrom<Scope>("thread-a", "thread-b", "launchpad-a", "launchpad-b");
const entryIdArb = fc.constantFrom<EntryId>("action", "agent-change", "open-application", "skills");
const messageArb = fc.constantFrom(
  "The Antigravity turn finished before steering was accepted",
  "Desktop bridge is missing openApplication().",
  "Offline",
);

type SlotCommand =
  | { kind: "switch"; scope: Scope }
  | { kind: "report"; originScope: Scope; message: string; meta?: string }
  | { kind: "clear"; originScope: Scope }
  | { kind: "dismiss" };

const slotCommandArb: fc.Arbitrary<SlotCommand> = fc.oneof(
  fc.record({ kind: fc.constant("switch" as const), scope: scopeArb }),
  fc.record({
    kind: fc.constant("report" as const),
    originScope: scopeArb,
    message: messageArb,
    meta: fc.option(fc.constantFrom("env-1", "env-2"), { nil: undefined }),
  }),
  fc.record({ kind: fc.constant("clear" as const), originScope: scopeArb }),
  fc.constant({ kind: "dismiss" as const }),
);

type DismissalCommand =
  | { kind: "switch"; scope: Scope }
  | { kind: "setEntry"; scope: Scope; id: EntryId; message?: string; occurrence: "keep" | "bump" | "omit" }
  | { kind: "dismiss"; id: EntryId };

const dismissalCommandArb: fc.Arbitrary<DismissalCommand> = fc.oneof(
  fc.record({ kind: fc.constant("switch" as const), scope: scopeArb }),
  fc.record({
    kind: fc.constant("setEntry" as const),
    scope: scopeArb,
    id: entryIdArb,
    message: fc.option(messageArb, { nil: undefined }),
    occurrence: fc.constantFrom("keep" as const, "bump" as const, "omit" as const),
  }),
  fc.record({ kind: fc.constant("dismiss" as const), id: entryIdArb }),
);

describe("scoped composer error slot properties", () => {
  it("never leaks errors across scopes, drops stale scope reports, and bumps occurrence on repeat", () => {
    fc.assert(
      fc.property(
        fc.array(slotCommandArb, { minLength: 1, maxLength: 40, size: "max" }),
        (commands) => {
          let activeScope: Scope = "thread-a";
          let slot = createEmptyScopedErrorSlot<string | undefined>();
          let modelMessage: string | undefined;
          let modelMeta: string | undefined;
          let lastSeenOccurrence = 0;

          for (const cmd of commands) {
            if (cmd.kind === "switch") {
              if (cmd.scope !== activeScope) {
                activeScope = cmd.scope;
                // Even before prune runs (first render of the new scope), read must be undefined.
                expect(readScopedErrorSlot(slot, activeScope)).toBeUndefined();
                slot = pruneScopedErrorSlot(slot, activeScope);
                modelMessage = undefined;
                modelMeta = undefined;
              }
            } else if (cmd.kind === "report") {
              if (cmd.originScope === activeScope) {
                slot = setScopedErrorSlot(slot, cmd.originScope, cmd.message, cmd.meta);
                modelMessage = cmd.message;
                modelMeta = cmd.meta;
                const active = readScopedErrorSlot(slot, activeScope);
                expect(active?.occurrence).toBeGreaterThan(lastSeenOccurrence);
                lastSeenOccurrence = active!.occurrence;
              } else {
                // Simulate a late async rejection that bypassed the live ref guard:
                // writing another scope's error still cannot show on the active scope.
                const candidate = setScopedErrorSlot(slot, cmd.originScope, cmd.message, cmd.meta);
                expect(readScopedErrorSlot(candidate, activeScope)).toBeUndefined();
              }
            } else if (cmd.kind === "clear") {
              slot = clearScopedErrorSlot(slot, cmd.originScope);
              if (cmd.originScope === activeScope) {
                modelMessage = undefined;
                modelMeta = undefined;
              }
            } else {
              slot = clearScopedErrorSlot(slot, activeScope);
              modelMessage = undefined;
              modelMeta = undefined;
            }

            const active = readScopedErrorSlot(slot, activeScope);
            if (modelMessage === undefined) {
              expect(active).toBeUndefined();
            } else {
              expect(active?.message).toBe(modelMessage);
              expect(active?.meta).toBe(modelMeta);
            }
          }
        },
      ),
      { numRuns: 100 },
    );
  });
});

function replayDismissalCommands(commands: readonly DismissalCommand[]): void {
  const registry = createComposerErrorDismissalRegistry();
  let activeScope: Scope = "thread-a";
  let occurrenceCounter = 0;

  type ModelEntry = {
    message?: string;
    occurrence?: number;
    sourceOccurrence?: number;
    dismissed: boolean;
    dismissedOccurrence?: number;
  };
  const scopes = new Map<Scope, Map<EntryId, ModelEntry>>();
  for (const scope of ["thread-a", "thread-b", "launchpad-a", "launchpad-b"] as const) {
    const entries = new Map<EntryId, ModelEntry>();
    for (const id of ["action", "agent-change", "open-application", "skills"] as const) {
      entries.set(id, { dismissed: false });
    }
    scopes.set(scope, entries);
  }

  const buildEntries = (scope: Scope): ComposerErrorDismissalTarget[] =>
    [...scopes.get(scope)!.entries()].map(([id, state]) => ({
      id,
      message: state.message,
      occurrence: state.occurrence,
    }));

  const syncActiveScope = () => {
    const entries = buildEntries(activeScope);
    registry.reconcile(activeScope, entries);
    for (const [id, model] of scopes.get(activeScope)!.entries()) {
      const entry = entries.find((candidate) => candidate.id === id)!;
      const visible = Boolean(entry.message) && !registry.isDismissed(activeScope, entry);
      const expectedVisible = Boolean(model.message) && !model.dismissed;
      expect({ activeScope, id, visible }).toEqual({ activeScope, id, visible: expectedVisible });
    }
  };

  for (const cmd of commands) {
    if (cmd.kind === "switch") {
      activeScope = cmd.scope;
      syncActiveScope();
    } else if (cmd.kind === "setEntry") {
      const model = scopes.get(cmd.scope)!.get(cmd.id)!;
      if (cmd.occurrence === "bump") model.sourceOccurrence = ++occurrenceCounter;
      const nextOccurrence = cmd.occurrence === "omit" ? undefined : model.sourceOccurrence;
      const sameMessage = cmd.message !== undefined && cmd.message === model.message;
      const newAttempt = model.dismissedOccurrence !== undefined
        && nextOccurrence !== undefined
        && nextOccurrence !== model.dismissedOccurrence;
      model.dismissed = model.dismissed && sameMessage && !newAttempt;
      model.dismissedOccurrence = model.dismissed ? nextOccurrence ?? model.dismissedOccurrence : undefined;
      model.message = cmd.message;
      model.occurrence = nextOccurrence;
      // The source observes every update, including clears while a scope is inactive.
      registry.reconcile(cmd.scope, buildEntries(cmd.scope));
      syncActiveScope();
    } else {
      const entries = buildEntries(activeScope);
      const entry = entries.find((candidate) => candidate.id === cmd.id)!;
      const model = scopes.get(activeScope)!.get(cmd.id)!;
      if (entry.message && !model.dismissed) {
        registry.dismiss(activeScope, entry);
        model.dismissed = true;
        model.dismissedOccurrence = model.occurrence;
      }
      syncActiveScope();
    }
  }
}

describe("composer error dismissal registry properties", () => {
  it("reopens an identical error cleared and raised again while its scope is inactive", () => {
    replayDismissalCommands([
      { kind: "setEntry", scope: "launchpad-b", id: "agent-change", message: "Offline", occurrence: "keep" },
      { kind: "switch", scope: "launchpad-b" },
      { kind: "dismiss", id: "agent-change" },
      { kind: "switch", scope: "thread-a" },
      { kind: "setEntry", scope: "launchpad-b", id: "agent-change", message: undefined, occurrence: "keep" },
      { kind: "setEntry", scope: "launchpad-b", id: "agent-change", message: "Offline", occurrence: "keep" },
      { kind: "switch", scope: "launchpad-b" },
    ]);
  });

  it("keeps a dismissed Agent error hidden when its owner first reports the request time", () => {
    replayDismissalCommands([
      { kind: "setEntry", scope: "thread-a", id: "agent-change", message: "Offline", occurrence: "omit" },
      { kind: "dismiss", id: "agent-change" },
      { kind: "setEntry", scope: "thread-a", id: "agent-change", message: "Offline", occurrence: "bump" },
      { kind: "setEntry", scope: "thread-a", id: "agent-change", message: "Offline", occurrence: "omit" },
      { kind: "setEntry", scope: "thread-a", id: "agent-change", message: "Offline", occurrence: "keep" },
      { kind: "setEntry", scope: "thread-a", id: "agent-change", message: "Offline", occurrence: "bump" },
    ]);
  });

  it("preserves per-scope dismissals across switches while reopening cleared or new errors", () => {
    fc.assert(
      fc.property(
        fc.array(dismissalCommandArb, { minLength: 1, maxLength: 40, size: "max" }),
        replayDismissalCommands,
      ),
      { numRuns: 100 },
    );
  });
});
