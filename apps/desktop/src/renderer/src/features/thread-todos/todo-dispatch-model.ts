import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import type { CodexSpeed } from "@pwragent/shared/codex-speed";
import type { ThreadTodo, ThreadTodoModelSettings, ThreadTodoPlacement } from "@pwragent/shared/contracts/thread-todos";
import { effectiveThreadTodoPlacement, resolveThreadTodoPlacement } from "@pwragent/shared/contracts/thread-todos";
import { codexSpeedOptions } from "@pwragent/shared/codex-speed";
import { findModelOption, findOfferedModelOption } from "@pwragent/shared/model-context-variant";
import { formatOwnerProviderLabel } from "../../lib/thread-provider-label";
import { FEDERATION_TARGET_AVAILABILITY_LABEL } from "../chrome/federation-thread-targets";

export function formatTodoDispatchSettings(settings: ThreadTodoModelSettings, backends: BackendSummary[]): string {
  const summary = backends.find((entry) => entry.kind === settings.backend);
  const model = findModelOption(summary?.launchpadOptions?.models ?? [], settings.model);
  return [formatOwnerProviderLabel(settings.backend, settings.model, backends), model?.label ?? settings.model ?? "Default model",
    settings.reasoningEffort].filter(Boolean).join(" · ");
}

export function todoDispatchRecentResolves(settings: ThreadTodoModelSettings, backends: BackendSummary[]): boolean {
  const backend = backends.find((entry) => entry.kind === settings.backend && entry.available && entry.capabilities.createThread);
  if (!backend) return false;
  const models = backend.launchpadOptions?.models ?? [];
  const model = settings.model ? findOfferedModelOption(models, settings.model)
    : models.find((entry) => entry.current) ?? models[0];
  if (settings.model && !model) return false;
  if (!settings.reasoningEffort) return true;
  if (model?.supportsReasoning === false) return false;
  const efforts = model?.reasoningEfforts ?? backend.launchpadOptions?.reasoningEfforts ?? [];
  return efforts.length === 0
    || efforts.some((effort) => effort.toLowerCase() === settings.reasoningEffort!.toLowerCase());
}

/** Custom changes choose valid defaults for the new provider/model. */
export function customTodoDispatchSettings(backend: BackendSummary, modelId?: string, effort?: string): ThreadTodoModelSettings {
  const models = backend.launchpadOptions?.models ?? [];
  const named = findOfferedModelOption(models, modelId);
  const model = named ?? models.find((entry) => entry.current) ?? models[0];
  const efforts = model?.supportsReasoning === false ? [] : model?.reasoningEfforts ?? backend.launchpadOptions?.reasoningEfforts ?? [];
  const reasoningEffort = efforts.includes(effort ?? "") ? effort
    : model?.defaultReasoningEffort && efforts.includes(model.defaultReasoningEffort) ? model.defaultReasoningEffort
    : efforts.includes("high") ? "high" : efforts[0];
  // A bare Claude id keeps running the Default context window.
  return { backend: backend.kind, model: named ? modelId : model?.id, reasoningEffort };
}

/** How a handoff's settings were fitted to a machine's catalog. */
export type TodoDispatchFit = "kept" | "effort" | "model" | "provider";

/**
 * The settings a handoff starts with on a machine whose catalog may differ
 * from the card owner's. Same provider and model when that machine has
 * them; else that provider's default model; else the first provider there
 * that can start a thread. Undefined while the catalog is empty, which
 * cannot refute anything, or when nothing there can start a thread.
 */
export function fitTodoDispatchSettings(
  settings: ThreadTodoModelSettings,
  backends: readonly BackendSummary[] | undefined,
): { settings: ThreadTodoModelSettings; fit: TodoDispatchFit } | undefined {
  const providers = (backends ?? []).filter((entry) => entry.available && entry.capabilities.createThread);
  if (providers.length === 0) return undefined;
  const same = providers.find((entry) => entry.kind === settings.backend);
  if (same) {
    const models = same.launchpadOptions?.models ?? [];
    if (models.length === 0 || todoDispatchRecentResolves(settings, [same])) return { settings, fit: "kept" };
    if (settings.model && findOfferedModelOption(models, settings.model)) {
      return { settings: customTodoDispatchSettings(same, settings.model, settings.reasoningEffort), fit: "effort" };
    }
    return { settings: customTodoDispatchSettings(same, undefined, settings.reasoningEffort), fit: "model" };
  }
  return { settings: customTodoDispatchSettings(providers[0]!, undefined, settings.reasoningEffort), fit: "provider" };
}

/**
 * The speeds a Codex handoff can start at on a machine, and the one it
 * starts at. Undefined for providers without speeds. A peer start carries
 * only fast mode, so Ultrafast is offered for starts on the card's owner.
 */
export function todoDispatchSpeed(params: {
  backend: BackendSummary | undefined;
  model?: string;
  fastAllowed: boolean;
  onOwner: boolean;
  preferred?: CodexSpeed;
}): { options: CodexSpeed[]; speed: CodexSpeed; locked?: "settings" | "model" } | undefined {
  const { backend } = params;
  if (backend?.kind !== "codex") return undefined;
  const models = backend.launchpadOptions?.models ?? [];
  const model = params.model
    ? models.find((entry) => entry.id === params.model)
    : models.find((entry) => entry.current) ?? models[0];
  const tiers = codexSpeedOptions(model, true, backend.launchpadOptions?.supportsFastMode)
    .filter((speed) => params.onOwner || speed !== "ultrafast");
  const options: CodexSpeed[] = params.fastAllowed ? tiers : ["standard"];
  const speed = params.preferred && options.includes(params.preferred) ? params.preferred : "standard";
  return {
    options,
    speed,
    ...(options.length > 1 ? {} : { locked: tiers.length === 1 ? "model" as const : "settings" as const }),
  };
}

/** A machine a handoff can start on, as the card's Machine menu lists it. */
export type TodoDispatchMachine = {
  /** `local` for this window's own machine, else its instance id. */
  key: string;
  label: string;
  /** What Start thread sends when this is not the card's owner. */
  instanceId?: string;
  available: boolean;
  /** Why it cannot be picked. */
  unavailableReason?: string;
  /** It runs this build's to-do dispatch: Where, environment and speed. */
  dispatchTarget: boolean;
  /** As a card's owner, it honors a sub-thread or top-level pick. */
  placement: boolean;
  /** As a card's owner, it makes siblings, and does by default. */
  placementSibling: boolean;
  /** As a card's owner, it stores an Access pick and applies an agent's own modes. */
  access: boolean;
};

export const LOCAL_DISPATCH_MACHINE = "local";

/**
 * The card's owner first, then every other machine this window knows. A
 * card that lives on a peer can also start on this window's own machine,
 * when this window knows its own instance id.
 */
export function todoDispatchMachines(params: {
  ownerInstanceId?: string;
  ownerLabel?: string;
  peers: readonly {
    instanceId: string; label: string; availability?: string; dispatchTarget?: boolean; placement?: boolean; placementSibling?: boolean;
    access?: boolean;
  }[];
  local?: { instanceId?: string; label?: string };
}): { owner: TodoDispatchMachine; machines: TodoDispatchMachine[] } {
  const ownerKey = params.ownerInstanceId ?? LOCAL_DISPATCH_MACHINE;
  const ownerPeer = params.ownerInstanceId
    ? params.peers.find((peer) => peer.instanceId === params.ownerInstanceId)
    : undefined;
  const owner: TodoDispatchMachine = {
    key: ownerKey,
    label: (params.ownerInstanceId ? ownerPeer?.label ?? params.ownerLabel : params.local?.label) ?? "This machine",
    available: true,
    dispatchTarget: params.ownerInstanceId ? ownerPeer?.dispatchTarget === true : true,
    placement: params.ownerInstanceId ? ownerPeer?.placement === true : true,
    placementSibling: params.ownerInstanceId ? ownerPeer?.placementSibling === true : true,
    access: params.ownerInstanceId ? ownerPeer?.access === true : true,
  };
  const others: TodoDispatchMachine[] = [];
  if (params.ownerInstanceId && params.local?.instanceId) {
    others.push({
      key: LOCAL_DISPATCH_MACHINE,
      label: params.local.label ?? "This machine",
      instanceId: params.local.instanceId,
      available: true,
      dispatchTarget: true,
      placement: true,
      placementSibling: true,
      access: true,
    });
  }
  for (const peer of params.peers) {
    if (peer.instanceId === params.ownerInstanceId || peer.instanceId === params.local?.instanceId) continue;
    // Machine pickers list connected machines only, as Profiles → Remote
    // Instances does. The card's owner is named above whatever its state.
    if (peer.availability === "offline") continue;
    const available = peer.availability === undefined || peer.availability === "available";
    others.push({
      key: peer.instanceId,
      label: peer.label,
      instanceId: peer.instanceId,
      available,
      ...(available ? {} : { unavailableReason: FEDERATION_TARGET_AVAILABILITY_LABEL.unsupported }),
      dispatchTarget: peer.dispatchTarget === true,
      placement: peer.placement === true,
      placementSibling: peer.placementSibling === true,
      access: peer.access === true,
    });
  }
  // An older owner ignores everything but the model, so its card offers
  // no other machine.
  return { owner, machines: owner.dispatchTarget ? [owner, ...others] : [owner] };
}

/**
 * Where the started thread is filed. `lock` says why the operator cannot
 * choose: another project or machine is always top-level, and an owner that
 * predates placement always makes a sub-thread here. `value` and
 * `defaultValue` are what the start amounts to: a sibling of a thread with no
 * parent shows as top-level, which is what it is.
 */
export type TodoDispatchPlacement = {
  value: ThreadTodoPlacement;
  /** Before the operator's pick: the agent's proposal, else the owner's default. */
  defaultValue: ThreadTodoPlacement;
  proposed: boolean;
  /** The rows the menu offers, in order. */
  options: ThreadTodoPlacement[];
  lock?: "project" | "machine" | "owner";
  changed: boolean;
};

/**
 * Where a card's thread will be filed, and what the run request carries.
 * Only an owner that honors placement hears a pick, only one that differs
 * from the card's own default, and a sibling only when the owner makes them.
 */
export function todoDispatchPlacement(params: {
  todo: ThreadTodo;
  picked?: ThreadTodoPlacement;
  onOwner: boolean;
  ownerHonorsPlacement: boolean;
  ownerMakesSiblings: boolean;
}): TodoDispatchPlacement & { send?: ThreadTodoPlacement } {
  const action = params.todo.action?.type === "start_thread" ? params.todo.action : undefined;
  const situation = {
    crossProject: params.todo.targetProject !== undefined,
    otherMachine: !params.onOwner,
    legacyDefault: !params.ownerMakesSiblings,
  };
  const hasParent = params.todo.dispatchDefaults?.threadParent !== undefined;
  const proposed = action?.placement;
  const settledDefault = resolveThreadTodoPlacement({ ...(proposed ? { proposed } : {}), ...situation });
  if (settledDefault.lock) {
    return {
      value: settledDefault.placement, defaultValue: settledDefault.placement, proposed: false,
      options: [settledDefault.placement], lock: settledDefault.lock, changed: false,
    };
  }
  // An older owner ignores placement: it files the thread as a sub-thread.
  if (!params.ownerHonorsPlacement) {
    return { value: "sub_thread", defaultValue: "sub_thread", proposed: false, options: ["sub_thread"], lock: "owner", changed: false };
  }
  const picked = params.picked === "sibling" && !params.ownerMakesSiblings ? undefined : params.picked;
  const chosen = resolveThreadTodoPlacement({
    ...(picked ? { requested: picked } : {}),
    ...(proposed ? { proposed } : {}),
    ...situation,
  }).placement;
  const value = effectiveThreadTodoPlacement(chosen, hasParent);
  const defaultValue = effectiveThreadTodoPlacement(settledDefault.placement, hasParent);
  const changed = value !== defaultValue;
  return {
    value,
    defaultValue,
    proposed: proposed !== undefined,
    // A sibling of a thread with no parent is a top-level thread: one row.
    options: params.ownerMakesSiblings && hasParent ? ["sibling", "sub_thread", "top_level"] : ["sub_thread", "top_level"],
    changed,
    ...(changed ? { send: value } : {}),
  };
}
