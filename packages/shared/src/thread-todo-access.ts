import type { BackendSummary } from "./contracts/backend";
import type { AppServerBackendKind, ThreadExecutionMode } from "./contracts/normalized-app-server";
import {
  acpNativeAccessMode,
  acpNativeAccessOptions,
  acpNativeAccessRuntime,
  findAcpPermissionModeConfigOption,
  type AcpNativeAccessMode,
} from "./acp-permission-mode";

/** An operator's pick among an agent's own access modes, for that agent alone. */
export type ThreadTodoNativeAccessMode = {
  backend: AppServerBackendKind;
  id: string;
};

/** What a start card stores about access. */
export type ThreadTodoAccessCard = {
  /** The card's mode. Absent inherits the raising thread's. */
  executionMode?: ThreadExecutionMode;
  nativeAccessMode?: ThreadTodoNativeAccessMode;
};

/** The destination provider, as its catalog lists it. */
export type ThreadTodoAccessDestination = Pick<BackendSummary, "kind" | "label" | "executionModes" | "acp">;

/** One mode the destination offers. */
export type ThreadTodoAccessOption =
  | { kind: "mode"; mode: ThreadExecutionMode }
  | {
      kind: "native";
      id: string;
      /** The agent's name for the mode, unformatted. */
      label: string;
      /** The PwrAgent level it carries; absent for modes such as Plan and Accept edits. */
      executionMode?: ThreadExecutionMode;
    };

/**
 * Where the start's access comes from: the card's mode or the operator's
 * pick; the raising thread's mode; a lower mode, because the destination
 * lacks the wanted one; or the agent's own default, because none of its
 * modes is at or below the wanted one.
 */
export type ThreadTodoAccessSource = "card" | "inherited" | "lowered" | "agent";

export type ThreadTodoStartAccess =
  | {
      status: "ready";
      /** Undefined when the agent starts in its own default mode. */
      selected?: ThreadTodoAccessOption;
      source: ThreadTodoAccessSource;
      /** The access the card or its thread asked for. */
      wanted: ThreadExecutionMode;
      /** Recorded on the new thread. */
      executionMode: ThreadExecutionMode;
      /** Starts the agent in its native mode. */
      acpRuntime?: AcpNativeAccessMode["runtime"];
      /** What the operator can pick instead. Empty when nothing can be chosen. */
      options: ThreadTodoAccessOption[];
    }
  | {
      status: "refused";
      reason: "card_mode_unavailable" | "no_fit";
      wanted: ThreadExecutionMode;
      options: ThreadTodoAccessOption[];
      message: string;
    };

/** Lowest first. */
const ACCESS_ORDER: readonly ThreadExecutionMode[] = ["default", "auto", "full-access"];

export function threadExecutionModeRank(mode: ThreadExecutionMode): number {
  return ACCESS_ORDER.indexOf(mode);
}

const MODE_WORDS: Record<ThreadExecutionMode, string> = {
  default: "Default Access",
  auto: "Auto",
  "full-access": "Full Access",
};

/**
 * The access a start card's new thread gets on its destination, shared by
 * the card that shows it and the owner that starts the thread.
 *
 * A provider that lists PwrAgent modes keeps the card's mode when it offers
 * it and refuses otherwise. An inherited mode stays on the same provider;
 * on another it falls back to Default Access when the destination lacks it,
 * and is refused when it offers neither. An agent whose own selector owns
 * approval policy lists no PwrAgent modes: the operator's pick of one of its
 * modes stands, and otherwise its highest mode at or below the wanted access
 * is used, so a provider switch never raises access.
 * Antigravity exposes one unified access list: Default Access, its non-default
 * native modes on the Default process, and Full Access on the Full Access
 * process (always starting in default native mode, never silently in Plan).
 */
export function resolveThreadTodoStartAccess(input: {
  card: ThreadTodoAccessCard;
  sourceBackend: AppServerBackendKind;
  sourceExecutionMode: ThreadExecutionMode;
  /** Undefined when the catalog does not list the provider. */
  destination: ThreadTodoAccessDestination | undefined;
  destinationBackend: AppServerBackendKind;
  /**
   * True (default) when the start stays on the raising thread's machine.
   * On another machine, a same-kind provider may offer different modes, so an
   * inherited mode still has to be offered by the peer's catalog.
   */
  sameMachine?: boolean;
}): ThreadTodoStartAccess {
  const { card, destination } = input;
  const fromCard = card.executionMode !== undefined;
  const wanted = card.executionMode ?? input.sourceExecutionMode;
  const sameBackend = input.destinationBackend === input.sourceBackend;
  const sameProviderOnSameMachine = sameBackend && input.sameMachine !== false;
  const named: ThreadTodoAccessSource = fromCard ? "card" : "inherited";
  if (!destination) {
    return { status: "ready", selected: { kind: "mode", mode: wanted }, source: named, wanted, executionMode: wanted, options: [] };
  }

  // A peer's older catalog may leave the list out.
  const listed = destination.executionModes ?? [];
  const runtime = destination.acp?.runtime;
  if (listed.length > 0) {
    const options: ThreadTodoAccessOption[] = ACCESS_ORDER
      .filter((mode) => listed.some((entry) => entry.mode === mode && entry.available))
      .map((mode) => ({ kind: "mode", mode }));
    const offers = (mode: ThreadExecutionMode) =>
      options.some((option) => option.kind === "mode" && option.mode === mode);
    const antigravityModes = input.destinationBackend === "acp:antigravity" && offers("default")
      ? acpNativeAccessOptions(runtime).filter((option) => option.executionMode !== "full-access" && option.id !== "full-access")
        .map((option) => ({ kind: "native" as const, ...option }))
      : [];
    options.splice(1, 0, ...antigravityModes.filter((option) => option.executionMode !== "default"
      && !(option.executionMode === "auto" && offers("auto"))));
    const savedMode = card.nativeAccessMode?.backend === input.destinationBackend
      ? antigravityModes.find((option) => option.id === card.nativeAccessMode?.id
        && (option.executionMode === undefined || threadExecutionModeRank(option.executionMode) <= threadExecutionModeRank(wanted)))
      : undefined;
    if (input.destinationBackend === "acp:antigravity" && wanted === "full-access" && offers(wanted)) {
      return {
        status: "ready", selected: { kind: "mode", mode: wanted }, source: named, wanted,
        executionMode: wanted, options,
      };
    }
    const defaultProcessMode = wanted !== "full-access"
      ? savedMode ?? (wanted === "auto" ? antigravityModes.find((option) => option.executionMode === "auto") : undefined)
      : undefined;
    if (defaultProcessMode) {
      return {
        status: "ready", selected: defaultProcessMode.executionMode === "default" ? { kind: "mode", mode: "default" } : defaultProcessMode,
        source: named, wanted, executionMode: "default",
        acpRuntime: acpNativeAccessRuntime(runtime, defaultProcessMode.id), options,
      };
    }
    const ready = (mode: ThreadExecutionMode, source: ThreadTodoAccessSource): ThreadTodoStartAccess => ({
      status: "ready", selected: { kind: "mode", mode }, source, wanted, executionMode: mode, options,
    });
    // The raising thread already runs at its mode on this provider on this machine.
    if (offers(wanted) || (!fromCard && sameProviderOnSameMachine)) return ready(wanted, named);
    if (fromCard) {
      return {
        status: "refused", reason: "card_mode_unavailable", wanted, options,
        message: options.length > 0
          ? `${destination.label} does not offer ${MODE_WORDS[wanted]}. Choose one of its modes.`
          : `${destination.label} has no access mode it can start with now, not even Default Access. Choose another provider.`,
      };
    }
    // An inherited mode must never raise access to make a provider fit.
    if (offers("default")) return ready("default", "lowered");
    return {
      status: "refused", reason: "no_fit", wanted, options,
      message: options.length > 0
        ? `${destination.label} cannot use the inherited access mode or Default Access. Choose one of its modes.`
        : `${destination.label} has no access mode it can start with now, not even Default Access. Choose another provider.`,
    };
  }

  const options: ThreadTodoAccessOption[] = acpNativeAccessOptions(runtime)
    .map((option) => ({ kind: "native", ...option }));
  // The Full Access gate judges the card's mode, so a pick above it, which
  // the card's own access picker never stores, is not honored.
  const picked = card.nativeAccessMode?.backend === input.destinationBackend
    ? options.find((option) => option.kind === "native" && option.id === card.nativeAccessMode?.id
      && (option.executionMode === undefined || threadExecutionModeRank(option.executionMode) <= threadExecutionModeRank(wanted)))
    : undefined;
  if (picked?.kind === "native") {
    return {
      status: "ready", selected: picked, source: "card", wanted,
      executionMode: recordedNativeMode(picked.executionMode),
      acpRuntime: acpNativeAccessRuntime(runtime, picked.id),
      options,
    };
  }
  const native = acpNativeAccessMode(runtime, wanted);
  if (native) {
    const id = native.runtime.currentModeId ?? Object.values(native.runtime.configValues ?? {})[0];
    const selected = options.find((option) => option.kind === "native" && option.id === id);
    return {
      status: "ready", ...(selected ? { selected } : {}),
      source: native.executionMode === wanted ? named : "lowered", wanted,
      executionMode: recordedNativeMode(native.executionMode),
      acpRuntime: native.runtime,
      options,
    };
  }
  // The agent offers no mode at or below the wanted access, or none at all.
  // It starts in its own default, recorded as Default Access unless the card
  // named a mode or the thread stays on its provider.
  const keepWanted = fromCard || sameProviderOnSameMachine;
  return {
    status: "ready", source: options.length > 0 ? "agent" : named, wanted,
    executionMode: keepWanted ? wanted : "default",
    ...(options.length > 0 ? {} : { selected: { kind: "mode", mode: keepWanted ? wanted : "default" } }),
    options,
  };
}

/** A native mode below Full Access records the thread at Default Access. */
function recordedNativeMode(level: ThreadExecutionMode | undefined): ThreadExecutionMode {
  return level === "full-access" ? "full-access" : "default";
}

/**
 * What a card stores for an operator's pick. A native mode keeps its level as
 * the card's mode, so the Full Access gate holds back Yolo and a later switch
 * to a provider with PwrAgent modes never raises access. A mode without a
 * level, such as Plan, is stored at Default Access.
 */
export function threadTodoAccessForPick(
  option: ThreadTodoAccessOption,
  backend: AppServerBackendKind,
): Required<Pick<ThreadTodoAccessCard, "executionMode">> & Pick<ThreadTodoAccessCard, "nativeAccessMode"> {
  return option.kind === "mode"
    ? { executionMode: option.mode }
    : { executionMode: option.executionMode ?? "default", nativeAccessMode: { backend, id: option.id } };
}

export function sameThreadTodoAccessOption(
  left: ThreadTodoAccessOption | undefined,
  right: ThreadTodoAccessOption | undefined,
): boolean {
  if (!left || !right) return left === right;
  return left.kind === "mode"
    ? right.kind === "mode" && left.mode === right.mode
    : right.kind === "native" && left.id === right.id;
}

export type HandoffAccessResolution =
  | {
      status: "ready";
      /** Execution mode recorded on the new thread and passed to startThread/startTurn. */
      executionMode: ThreadExecutionMode;
      /** Native ACP runtime mode selection when the destination uses native modes or hybrid Antigravity mode. */
      acpRuntime?: AcpNativeAccessMode["runtime"];
    }
  | {
      status: "refused";
      message: string;
    };

/**
 * Resolves the child thread's access mode and optional ACP native mode for a
 * cross-provider (or same-provider) handoff.
 *
 * When `requestedExecutionMode` is omitted, matches `sourceExecutionMode` on
 * the destination provider (or falls back to the destination's highest offered
 * access at or below `sourceExecutionMode`, never escalating). When
 * `requestedExecutionMode` is explicit, honors it if the destination offers
 * that level (including Antigravity/ACP native `auto` and native `yolo`), and
 * refuses cleanly if the destination does not offer it.
 */
export function resolveHandoffAccess(input: {
  requestedExecutionMode?: ThreadExecutionMode;
  sourceBackend: AppServerBackendKind;
  sourceExecutionMode: ThreadExecutionMode;
  destination: ThreadTodoAccessDestination | undefined;
  destinationBackend: AppServerBackendKind;
}): HandoffAccessResolution {
  const { destination, destinationBackend, requestedExecutionMode } = input;
  const explicit = requestedExecutionMode !== undefined;
  const wanted = requestedExecutionMode ?? input.sourceExecutionMode;

  if (!destination) {
    if (
      destinationBackend.startsWith("acp:")
      && wanted === "auto"
      && destinationBackend !== "acp:grok"
    ) {
      return explicit
        ? {
            status: "refused",
            message: "Auto access is not offered by this provider.",
          }
        : { status: "ready", executionMode: "default" };
    }
    return { status: "ready", executionMode: wanted };
  }

  const runtime = destination.acp?.runtime;
  const permissionRuntime =
    destinationBackend === "acp:grok" && !findAcpPermissionModeConfigOption(runtime)
      ? undefined
      : runtime;
  const listed = destination.executionModes ?? [];

  if (listed.length > 0) {
    // When discovery has not marked any mode available (for example pre-discovery
    // or mock fixtures), keep the listed mode shapes selectable and let
    // startThread report a genuinely missing runtime.
    const effectiveDestination: ThreadTodoAccessDestination = listed.some((entry) => entry.available)
      ? destination
      : {
          ...destination,
          executionModes: listed.map((entry) => ({ ...entry, available: true })),
        };
    let resolved = resolveThreadTodoStartAccess({
      card: explicit ? { executionMode: wanted } : {},
      sourceBackend: input.sourceBackend,
      sourceExecutionMode: input.sourceExecutionMode,
      destination: effectiveDestination,
      destinationBackend,
      sameMachine: false,
    });
    // Inherited Full Access on listed-mode providers falls back to Auto (when
    // offered/available, including Antigravity native Auto) before Default,
    // matching native-mode providers.
    if (
      !explicit
      && wanted === "full-access"
      && (resolved.status === "refused" || resolved.source === "lowered")
    ) {
      const autoFallback = resolveThreadTodoStartAccess({
        card: {},
        sourceBackend: input.sourceBackend,
        sourceExecutionMode: "auto",
        destination: effectiveDestination,
        destinationBackend,
        sameMachine: false,
      });
      if (autoFallback.status === "ready") {
        resolved = autoFallback;
      }
    }
    if (resolved.status === "refused") {
      return { status: "refused", message: resolved.message };
    }
    if (
      destinationBackend.startsWith("acp:")
      && !resolved.acpRuntime
      && (resolved.executionMode === "default" || resolved.executionMode === "auto")
    ) {
      const matchedOption = acpNativeAccessOptions(permissionRuntime).find(
        (option) => option.executionMode === resolved.executionMode,
      );
      if (matchedOption) {
        // Pin the matching native mode so a cached or saved capability value
        // (such as Auto, Plan, or Yolo) cannot leak into the handoff.
        return {
          status: "ready",
          executionMode: resolved.executionMode,
          acpRuntime: acpNativeAccessRuntime(permissionRuntime, matchedOption.id),
        };
      }
    }
    return {
      status: "ready",
      executionMode: resolved.executionMode,
      ...(resolved.acpRuntime ? { acpRuntime: resolved.acpRuntime } : {}),
    };
  }

  const native = acpNativeAccessMode(permissionRuntime, wanted);
  if (native) {
    if (explicit && native.executionMode !== wanted) {
      return {
        status: "refused",
        message: `${destination.label} does not offer ${MODE_WORDS[wanted]}. Choose one of its modes.`,
      };
    }
    return {
      status: "ready",
      executionMode: recordedNativeMode(native.executionMode),
      acpRuntime: native.runtime,
    };
  }

  const offeredNativeOptions = acpNativeAccessOptions(permissionRuntime);
  if (offeredNativeOptions.length > 0) {
    if (explicit) {
      return {
        status: "refused",
        message: `${destination.label} does not offer ${MODE_WORDS[wanted]}. Choose one of its modes.`,
      };
    }
    return { status: "ready", executionMode: "default" };
  }

  if (
    destinationBackend.startsWith("acp:")
    && wanted === "auto"
    && destinationBackend !== "acp:grok"
  ) {
    return explicit
      ? {
          status: "refused",
          message: `${destination.label} does not offer ${MODE_WORDS[wanted]}. Choose one of its modes.`,
        }
      : { status: "ready", executionMode: "default" };
  }
  return { status: "ready", executionMode: wanted };
}
