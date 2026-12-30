import { isDreamingBuilderKey } from "./dreaming-builder";
import { isDaybreak, modelCyberPrograms, type CyberAccessProgram } from "@pwragent/shared/codex-daybreak";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import type { CodexSpeed } from "@pwragent/shared/codex-speed";
import type {
  ListThreadTodoDispatchEnvironmentsResponse,
  ThreadTodo,
  ThreadTodoModelSettings,
  ThreadTodoPlacement,
  ThreadTodoWorkMode,
} from "@pwragent/shared/contracts/thread-todos";
import { selectedCodexSpeed } from "@pwragent/shared/codex-speed";
import { THREAD_ENVIRONMENT_NONE } from "@pwragent/shared/contracts/agent";
import {
  THREAD_TODO_PLACEMENT_LOCK_MESSAGES,
  isThreadTodoScratch,
  resolveThreadTodoModelSettings,
  threadTodoActionProject,
} from "@pwragent/shared/contracts/thread-todos";
import {
  resolveThreadTodoStartAccess,
  sameThreadTodoAccessOption,
  threadTodoAccessForPick,
  type ThreadTodoAccessCard,
  type ThreadTodoAccessOption,
  type ThreadTodoStartAccess,
} from "@pwragent/shared/thread-todo-access";
import { formatAcpRuntimeModeLabel } from "@pwragent/shared/acp-permission-mode";
import { formatExecutionModeLabel } from "../../lib/execution-mode";
import {
  AccessShieldIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  FileCodeIcon,
  FolderIcon,
  ServerIcon,
  SubthreadIcon,
  ThreadIcon,
  WorktreeIcon,
} from "../../icons";
import { TodoFactMenu, type TodoFactMenuEntry } from "./TodoFactMenu";
import { todoAccessControl, type TodoAccessControl } from "./todo-access-control";
import { AccessPicker } from "../composer/AccessPicker";
import { accessShieldLevel, accessStops, describeAccessOption } from "../composer/access-picker-model";
import { providerAccessOptionTier } from "@pwragent/shared/provider-access-levels";
import { TodoModelPicker, TodoModelProvenance } from "./TodoModelPicker";
import {
  todoDispatchPickKey,
  useTodoDispatchContext,
  useTodoMachineBackends,
  useTodoMachineBackendsError,
} from "./TodoDispatchProvider";
import {
  LOCAL_DISPATCH_MACHINE,
  fitTodoDispatchSettings,
  formatTodoDispatchSettings,
  todoDispatchMachines,
  todoDispatchPlacement,
  todoDispatchSpeed,
  type TodoDispatchFit,
  type TodoDispatchMachine,
  type TodoDispatchPlacement,
} from "./todo-dispatch-model";
import type { ThreadTodoInstance, ThreadTodoLocalMachine, ThreadTodoRunOptions } from "./thread-todos-view";

type ModelSelection = ReturnType<typeof resolveThreadTodoModelSettings>;

type EnvironmentState =
  | { status: "loading" }
  | { status: "ready"; response: ListThreadTodoDispatchEnvironmentsResponse; checking?: boolean; checkError?: string }
  | { status: "error"; message: string };

function missingProjectMessage(machine: string, project?: string): string {
  return `${machine} has no available checkout for ${project ?? "this project"}. Check the folder or choose another project.`;
}

/** What a start-thread card will start with, and the setters its chips call. */
export type TodoDispatchTarget = {
  /**
   * The card's owner predates dispatch choices: it applies the model only,
   * so the card shows Where as a fact and no Speed or Environment.
   */
  legacy: boolean;
  owner: TodoDispatchMachine;
  machine: TodoDispatchMachine;
  machines: TodoDispatchMachine[];
  onOwner: boolean;
  /** The chosen machine's catalog; undefined while it loads. */
  backends?: BackendSummary[];
  /** Why the chosen machine's catalog could not be loaded, if its read failed. */
  backendsError?: string;
  /** Why Start thread is held on this machine (missing project, no provider, or loading). */
  startBlockedReason?: string;
  /** Undefined on another machine until its catalog loads, or when nothing there can start a thread. */
  model?: ModelSelection;
  fit?: TodoDispatchFit;
  speed?: ReturnType<typeof todoDispatchSpeed> & { changed: boolean };
  workMode: ThreadTodoWorkMode;
  workModeChanged: boolean;
  placement: TodoDispatchPlacement;
  environment: EnvironmentState & { selected?: string; changed: boolean; refresh?: () => void };
  setMachine: (key: string) => void;
  clearUnavailableProgram?: () => void;
  program?: CyberAccessProgram;
  pickModel: (settings: ThreadTodoModelSettings, program?: CyberAccessProgram) => void;
  setSpeed: (speed: CodexSpeed) => void;
  setWorkMode: (workMode: ThreadTodoWorkMode) => void;
  setPlacement: (placement: ThreadTodoPlacement) => void;
  setEnvironment: (environment: string) => void;
  /** Undefined when the card's owner does not say what its thread's access is. */
  access?: TodoDispatchAccess;
  /** A dispatch provider holds the choices, so every mounted copy of the card shares them. */
  choicesShared: boolean;
  /** The labelled grid is open instead of the chip row. Window-local, per card. */
  settingsExpanded: boolean;
  setSettingsExpanded: (expanded: boolean) => void;
  /** The run request's dispatch fields, as the chips show them. */
  runOptions: () => ThreadTodoRunOptions;
};

/** The access a start-thread card starts with, and the operator's pick of it. */
export type TodoDispatchAccess = {
  resolved: ThreadTodoStartAccess;
  /** `resolved` as the access picker draws it. */
  picker: TodoAccessControl;
  /** The destination provider. */
  backend: BackendSummary["kind"];
  /** The destination provider's name. */
  providerLabel: string;
  /** The operator can pick: the card is stored on an owner that applies the pick, and starts there. */
  editable: boolean;
  /** Why the operator cannot pick, when the card shows a mode it cannot change. */
  lockedReason?: string;
  pending: boolean;
  error?: string;
  pick: (option: ThreadTodoAccessOption) => void;
};

/**
 * The machine, model, speed, Where and environment a start-thread card
 * starts with. The card's owner is the default machine. Every other choice
 * is kept per machine, so moving the card to a peer and back restores what
 * the operator had: a model fitted to a peer's catalog never replaces the
 * owner's settings.
 */
export function useTodoDispatchTarget(params: {
  todo: ThreadTodo;
  startNewThread?: boolean;
  instances?: readonly ThreadTodoInstance[];
  localMachine?: ThreadTodoLocalMachine;
  /** The owner's settings: pick, memory, suggestion or the thread's. */
  ownerSelection: ModelSelection;
  pickOwnerModel: (settings: ThreadTodoModelSettings) => void;
}): TodoDispatchTarget {
  const { todo, ownerSelection } = params;
  const context = useTodoDispatchContext();
  const action = todo.action?.type === "start_thread" ? todo.action : undefined;
  const canConfigureStart = action !== undefined || params.startNewThread === true;
  const choices = context.choices.get(todoDispatchPickKey(todo)) ?? {};
  const { owner, machines } = todoDispatchMachines({
    ...(todo.federationTarget ? { ownerInstanceId: todo.federationTarget.instanceId } : {}),
    peers: params.instances ?? [],
    ...(params.localMachine ? { local: params.localMachine } : {}),
  });
  const project = threadTodoActionProject(todo);
  const builder = isDreamingBuilderKey(todo.key);
  const director = action?.directorDestination;
  const fixedPeer = !builder && director && !director.isLocal ? director : undefined;
  const chosen = builder ? undefined : machines.find((entry) => entry.available && (fixedPeer
    ? entry.key === fixedPeer.instanceId || entry.instanceId === fixedPeer.instanceId
    : entry.key === choices.machine));
  const machine = fixedPeer ? chosen ?? {
    key: fixedPeer.instanceId,
    instanceId: fixedPeer.instanceId,
    label: fixedPeer.instanceLabel,
    available: false,
    dispatchTarget: false,
    placement: false,
    placementSibling: false,
    access: false,
  } : !director && chosen && (chosen.key === owner.key || project) ? chosen : owner;
  const offeredMachines = director || builder ? [machine] : machines;
  const onOwner = machine.key === owner.key;
  const machineKeyForCatalog = canConfigureStart ? machine.key : owner.key;
  const machineBackends = useTodoMachineBackends(machineKeyForCatalog);
  const machineBackendsError = useTodoMachineBackendsError(machineKeyForCatalog);

  let model: ModelSelection | undefined;
  let fit: TodoDispatchFit | undefined;
  if (onOwner) {
    model = ownerSelection;
  } else {
    const picked = choices.models?.[machine.key];
    const pickedStillAvailable = picked !== undefined
      && (machineBackends === undefined
        || machineBackends.some((entry) => entry.kind === picked.backend && entry.available && entry.capabilities.createThread));
    if (picked && pickedStillAvailable) {
      model = { settings: picked, source: "pick" };
    } else {
      const fitted = fitTodoDispatchSettings(ownerSelection.settings, machineBackends);
      if (fitted) {
        model = { settings: fitted.settings, source: "thread" };
        fit = fitted.fit;
      }
    }
  }

  const backend = model ? machineBackends?.find((entry) => entry.kind === model.settings.backend) : undefined;
  const pick = choices.cyber?.[machine.key];
  const program = pick && pick.model === model?.settings.model && model.settings.backend === "codex" ? pick.program : undefined;
  const unavailableProgram = pick && (!program || !backend?.available
    || !modelCyberPrograms(backend.launchpadOptions?.models?.find(option => option.id === pick.model)).includes(pick.program));
  const programNotice = unavailableProgram
    ? machineBackends === undefined && !machineBackendsError ? `Checking Daybreak availability on ${machine.label}…`
      : `The selected Daybreak program is unavailable on ${machine.label} for ${pick.model}.`
    : undefined;
  const fastAllowed = backend?.codexFastAllowed !== false
    && (machine.key !== LOCAL_DISPATCH_MACHINE || context.localCodexFastAllowed);
  const inheritsSpeed = onOwner && model?.settings.backend === todo.backend;
  const defaultSpeed: CodexSpeed = inheritsSpeed ? selectedCodexSpeed(todo.dispatchDefaults?.threadSpeed ?? {}) : "standard";
  const speedBase = { backend, ...(model?.settings.model ? { model: model.settings.model } : {}), fastAllowed, onOwner };
  const speedChoice = todoDispatchSpeed({ ...speedBase, preferred: choices.speeds?.[machine.key] ?? defaultSpeed });
  const speedDefault = todoDispatchSpeed({ ...speedBase, preferred: defaultSpeed });
  const speed = speedChoice ? { ...speedChoice, changed: speedChoice.speed !== speedDefault?.speed } : undefined;

  const defaultWorkMode: ThreadTodoWorkMode = action?.workMode ?? "local";
  const scratch = isThreadTodoScratch(onOwner ? todo.targetProject : project);
  const workMode = builder ? "worktree" : scratch ? "local" : choices.workMode ?? defaultWorkMode;

  const placement = todoDispatchPlacement({
    todo, ...(choices.placement ? { picked: choices.placement } : {}), onOwner,
    ownerHonorsPlacement: owner.placement, ownerMakesSiblings: owner.placementSibling,
  });

  const legacy = !owner.dispatchTarget;
  const [refresh, setRefresh] = useState(0);
  const environmentState = useDispatchEnvironments({ todo, machine, onOwner, refresh, enabled: canConfigureStart && !legacy });
  const environmentDefault = environmentState.status === "ready"
    ? environmentState.response.defaultEnvironmentId ?? THREAD_ENVIRONMENT_NONE
    : undefined;
  const environmentChoice = choices.environments?.[machine.key];
  const environmentSelected = scratch ? THREAD_ENVIRONMENT_NONE
    : environmentState.status === "ready" && environmentState.response.projectFound
    ? environmentChoice !== undefined
      && (environmentChoice === THREAD_ENVIRONMENT_NONE
        || environmentState.response.environments.some((entry) => entry.id === environmentChoice))
      ? environmentChoice
      : environmentDefault
    : undefined;

  const missingProject = (!onOwner || director) && environmentState.status === "ready" && !environmentState.response.projectFound;
  const canLoadBackends = context.api?.listBackends !== undefined;
  const startBlockedReason = programNotice ?? (builder && director ? "Review the destination on the owning Agent."
    : fixedPeer && !chosen ? `${fixedPeer.instanceLabel} is unavailable.`
    : missingProject
      ? missingProjectMessage(machine.label, project?.label)
    : legacy || onOwner ? undefined
    : !model && machineBackendsError
      ? `Providers on ${machine.label} could not be loaded: ${machineBackendsError}`
    : machineBackends !== undefined && !model
      ? `No provider on ${machine.label} can start a thread.`
    : canLoadBackends && !model
      ? `Loading providers on ${machine.label}…`
    : undefined);

  const access = useDispatchAccess({
    todo,
    owner,
    machine,
    onOwner,
    legacy,
    canConfigureStart,
    destinationBackend: model?.settings.backend,
    destination: backend,
    catalogLoaded: machineBackends !== undefined,
  });

  const choose = (update: Parameters<typeof context.choose>[1]) => context.choose(todo, update);
  if (legacy) {
    return {
      legacy, owner, machine: owner, machines: [owner], onOwner: true,
      ...(machineBackends ? { backends: machineBackends } : {}),
      model: ownerSelection,
      workMode: defaultWorkMode,
      workModeChanged: false,
      placement,
      environment: { status: "loading", changed: false },
      ...(access ? { access } : {}),
      setMachine: () => {},
      pickModel: params.pickOwnerModel,
      setSpeed: () => {},
      setWorkMode: () => {},
      setPlacement: () => {},
      setEnvironment: () => {},
      choicesShared: context.provided,
      // Model and Where alone already fit the grid.
      settingsExpanded: true,
      setSettingsExpanded: () => {},
      runOptions: () => ({
        modelSettings: ownerSelection.settings,
        ...(placement.send ? { placement: placement.send } : {}),
      }),
    };
  }
  return {
    legacy,
    owner,
    machine,
    machines: offeredMachines,
    onOwner,
    ...(machineBackends ? { backends: machineBackends } : {}),
    ...(machineBackendsError ? { backendsError: machineBackendsError } : {}),
    ...(startBlockedReason ? { startBlockedReason } : {}),
    ...(model ? { model } : {}),
    ...(fit ? { fit } : {}),
    ...(speed ? { speed } : {}),
    workMode,
    workModeChanged: workMode !== defaultWorkMode,
    placement,
    environment: {
      ...environmentState,
      ...(missingProject ? { refresh: () => setRefresh(value => value + 1) } : {}),
      ...(environmentSelected ? { selected: environmentSelected } : {}),
      changed: environmentSelected !== undefined && environmentSelected !== environmentDefault,
    },
    ...(access ? { access } : {}),
    setMachine: (key) => choose((current) => ({ ...current, machine: key === owner.key ? undefined : key })),
    program,
    ...(programNotice ? { clearUnavailableProgram: () => choose(current => ({
      ...current, cyber: { ...current.cyber, [machine.key]: undefined },
    })) } : {}),
    pickModel: (settings, selectedProgram) => {
      choose((current) => ({
        ...current,
        ...(!onOwner ? { models: { ...current.models, [machine.key]: settings } } : {}),
        cyber: { ...current.cyber, [machine.key]: settings.model && isDaybreak(selectedProgram)
          ? { model: settings.model, program: selectedProgram } : undefined },
      }));
      if (onOwner) params.pickOwnerModel(settings);
    },
    setSpeed: (next) => choose((current) => ({ ...current, speeds: { ...current.speeds, [machine.key]: next } })),
    setWorkMode: (next) => choose((current) => ({ ...current, workMode: next })),
    setPlacement: (next) => choose((current) => ({ ...current, placement: next })),
    setEnvironment: (next) => choose((current) => ({
      ...current, environments: { ...current.environments, [machine.key]: next },
    })),
    choicesShared: context.provided,
    settingsExpanded: choices.settingsExpanded === true,
    setSettingsExpanded: (next) => choose((current) => ({ ...current, settingsExpanded: next })),
    runOptions: () => ({
      ...(!onOwner && machine.instanceId ? { startOnInstanceId: machine.instanceId } : {}),
      ...(model ? { modelSettings: model.settings } : {}),
      ...(program ? { cyberAccessProgram: program } : {}),
      // The owner inherits the raising thread's exact speed unless the
      // operator changed it; another machine always hears it.
      ...(speed && (!onOwner || speed.changed) ? { speed: speed.speed } : {}),
      // The owner's proposal can change between rendering the chip and starting.
      workMode,
      ...(placement.send ? { placement: placement.send } : {}),
      ...(environmentSelected ? { environment: environmentSelected } : {}),
    }),
  };
}

/**
 * The access the card's new thread starts with, derived as its owner derives
 * it, from the card, the raising thread's mode and the destination's catalog.
 * A pick is stored on the card's owner, so every window shows it, the owner
 * applies it, and starting the card passes the Full Access gate on it.
 */
function useDispatchAccess(params: {
  todo: ThreadTodo;
  owner: TodoDispatchMachine;
  machine: TodoDispatchMachine;
  onOwner: boolean;
  legacy: boolean;
  canConfigureStart: boolean;
  destinationBackend: BackendSummary["kind"] | undefined;
  destination: BackendSummary | undefined;
  catalogLoaded: boolean;
}): TodoDispatchAccess | undefined {
  const { todo, onOwner, destinationBackend } = params;
  const api = useTodoDispatchContext().api;
  // A pick being stored, until the card's next version arrives: Start stays
  // held, so the run never carries the access the card showed before it.
  const [pending, setPending] = useState<{ todoId: string; updatedAt: number }>();
  const [error, setError] = useState<{ todoId: string; machineKey: string; message: string }>();
  useEffect(() => {
    setError(undefined);
  }, [todo.id, params.machine.key]);
  const stored = todo.action?.type === "start_thread" ? todo.action : undefined;
  const card: ThreadTodoAccessCard = stored ?? {};
  const sourceMode = todo.dispatchDefaults?.threadExecutionMode;
  const wanted = card.executionMode ?? sourceMode;
  if (!params.canConfigureStart || !wanted || !destinationBackend) return undefined;
  const providerLabel = params.destination?.label ?? destinationBackend;
  // An owner with `thread_todo_access` stores operator access picks for starts
  // on any machine. Starts on the card's owner also carry native agent modes;
  // starts on another machine carry PwrAgent execution modes only, checked
  // against that machine's catalog. An older owner without `thread_todo_access`
  // shows the card's or inherited mode and never holds Start for it.
  const ownerCanStoreAccess = !params.legacy && params.owner.access;
  const peerListsModes = (params.destination?.executionModes?.length ?? 0) > 0;
  const destinationForStart = !ownerCanStoreAccess || !params.catalogLoaded || !params.destination
    ? undefined
    : onOwner
      ? params.destination
      : peerListsModes
        ? { ...params.destination, acp: undefined }
        : undefined;
  const resolved = resolveThreadTodoStartAccess({
    card: ownerCanStoreAccess && onOwner
      ? card
      : { ...(card.executionMode ? { executionMode: card.executionMode } : {}) },
    sourceBackend: todo.backend,
    sourceExecutionMode: sourceMode ?? wanted,
    destination: destinationForStart,
    destinationBackend,
    sameMachine: onOwner,
  });
  const setAccess = api?.setThreadTodoAccess;
  const hasNativeModes = params.destination?.acp?.runtime !== undefined;
  const peerUnsupportedAccess = ownerCanStoreAccess && !onOwner && params.catalogLoaded
    && params.destination !== undefined && !peerListsModes;
  const lockedReason = !stored ? undefined
    : !ownerCanStoreAccess ? `Update PwrAgent on ${params.owner.label} to choose access here.`
    : peerUnsupportedAccess
      ? hasNativeModes
        ? `${providerLabel}'s own access modes can only be chosen on ${params.owner.label}, the card's machine.`
        : `Update PwrAgent on ${params.machine.label} to choose access here.`
    : undefined;
  const editable = !isDreamingBuilderKey(todo.key) && stored !== undefined && lockedReason === undefined && setAccess !== undefined
    && resolved.options.length > 0;
  const pendingHere = pending?.todoId === todo.id && pending.updatedAt === todo.updatedAt;
  return {
    resolved,
    picker: todoAccessControl(resolved, ownerCanStoreAccess && onOwner ? params.destination?.acp?.runtime : undefined),
    backend: destinationBackend,
    providerLabel,
    editable,
    ...(lockedReason && stored ? { lockedReason } : {}),
    pending: pendingHere,
    ...(error?.todoId === todo.id && error.machineKey === params.machine.key ? { error: error.message } : {}),
    pick: (option) => {
      if (!setAccess || !editable || pendingHere) return;
      if (resolved.status === "ready" && sameThreadTodoAccessOption(resolved.selected, option) && resolved.source === "card") return;
      const pick = { todoId: todo.id, updatedAt: todo.updatedAt };
      setPending(pick);
      setError(undefined);
      const settle = () => setPending((current) => current === pick ? undefined : current);
      void setAccess({ id: todo.id, ...threadTodoAccessForPick(option, destinationBackend) })
        .then((response) => {
          // An unchanged card brings no new version to wait for.
          if (response.todo.updatedAt === pick.updatedAt) settle();
        })
        .catch((cause: unknown) => {
          settle();
          setError({ todoId: todo.id, machineKey: params.machine.key, message: cause instanceof Error ? cause.message : String(cause) });
        });
    },
  };
}

/** The menu's name for an access option, as the composer names it. */
export function todoAccessOptionLabel(option: ThreadTodoAccessOption): string {
  return option.kind === "mode" ? formatExecutionModeLabel(option.mode) : formatAcpRuntimeModeLabel(option.label);
}

/**
 * The chosen machine's environments for the card. Its owner reads the
 * checkout the start uses; another machine reads its own copy of the
 * project. Read again when the card moves to another machine.
 */
function useDispatchEnvironments(params: {
  todo: ThreadTodo;
  machine: TodoDispatchMachine;
  onOwner: boolean;
  enabled: boolean;
  refresh: number;
}): EnvironmentState {
  const { todo, machine, onOwner, enabled } = params;
  const api = useTodoDispatchContext().api;
  const [state, setState] = useState<{ key: string; value: EnvironmentState }>();
  const project = threadTodoActionProject(todo);
  const projectKey = project ? JSON.stringify(project) : "";
  const key = JSON.stringify([todo.id, machine.key, projectKey]);
  const { refresh } = params;
  const fixedProjectKey = todo.action?.type === "start_thread" && todo.action.directorDestination ? project?.key : undefined;
  useEffect(() => {
    if (!enabled) return;
    const list = api?.listThreadTodoDispatchEnvironments;
    if (!list) {
      setState({ key, value: { status: "error", message: "This PwrAgent cannot list environments for a to-do." } });
      return;
    }
    const cardProject = projectKey ? JSON.parse(projectKey) as ReturnType<typeof threadTodoActionProject> : undefined;
    if (!onOwner && !cardProject) {
      setState({ key, value: { status: "error", message: "This to-do has no project to find there." } });
      return;
    }
    if (!machine.dispatchTarget) {
      setState({ key, value: { status: "error", message: `Update PwrAgent on ${machine.label} to choose its environments.` } });
      return;
    }
    let cancelled = false;
    // A failed checkout check is authoritative until the same destination
    // confirms recovery. Refreshing its environments cannot unblock Start.
    const missing = (current: typeof state) => current?.key === key && current.value.status === "ready"
      && !current.value.response.projectFound ? current.value.response : undefined;
    setState(current => {
      const response = missing(current);
      return { key, value: response ? { status: "ready", response, checking: true } : { status: "loading" } };
    });
    const read = async (): Promise<ListThreadTodoDispatchEnvironmentsResponse> => {
      if (onOwner) return await list({ id: todo.id });
      const federationTarget = machine.key === LOCAL_DISPATCH_MACHINE
        ? { scope: "local" as const }
        : { scope: "remote" as const, instanceId: machine.key };
      if (fixedProjectKey) return await list({ projectKey: fixedProjectKey, federationTarget });
      if (isThreadTodoScratch(cardProject)) return await list({ project: cardProject, federationTarget });
      // Ask the owner for repository identity. The destination's copy may have another name.
      const owner = await list({ id: todo.id, repositoryOnly: true }).catch(() => undefined);
      return await list({
        project: {
          ...cardProject!,
          ...(owner?.repositoryKey ? { repositoryKey: owner.repositoryKey } : {}),
          ...(owner?.repositoryKeys?.length ? { repositoryKeys: owner.repositoryKeys } : {}),
        },
        federationTarget,
      });
    };
    void read()
      .then((response) => {
        if (!cancelled) setState({ key, value: { status: "ready", response } });
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          const message = error instanceof Error ? error.message : String(error);
          setState(current => {
            const response = missing(current);
            return { key, value: response ? { status: "ready", response, checkError: message } : { status: "error", message } };
          });
        }
      });
    return () => { cancelled = true; };
  }, [api, enabled, fixedProjectKey, key, machine.key, machine.label, machine.dispatchTarget, onOwner, projectKey, refresh, todo.id]);
  return state?.key === key ? state.value : { status: "loading" };
}

const FIT_NOTES: Record<Exclude<TodoDispatchFit, "kept">, (from: string, machine: string) => string> = {
  effort: (from, machine) => `${from} has other reasoning levels on ${machine}.`,
  model: (from, machine) => `${from} is not offered on ${machine}. Using its default model.`,
  provider: (from, machine) => `${from} is not set up on ${machine}. Using another provider.`,
};

/**
 * A start-thread card's editable facts: Machine (when another machine can
 * take it), Model, Speed (Codex), Access, Where and Environment.
 */
export function TodoDispatchFacts(props: {
  todo: ThreadTodo;
  target: TodoDispatchTarget;
  access?: string;
  disabled?: boolean;
}) {
  const { todo, target } = props;
  const ownerBackends = useTodoMachineBackends(target.owner.key);
  const project = threadTodoActionProject(todo);
  const environment = target.environment;
  const ready = environment.status === "ready" ? environment.response : undefined;
  const projectLabel = ready?.projectLabel ?? project?.label ?? "Project";
  const machineName = target.machine.label;
  const ownerSettings = target.onOwner ? undefined : todo.dispatchDefaults?.thread;

  const machineEntries: TodoFactMenuEntry[] = target.machines.map((entry) => {
    const noProject = entry.key !== target.owner.key && !project;
    return {
      kind: "item",
      key: entry.key,
      label: entry.label,
      checked: entry.key === target.machine.key,
      ...(entry.key === target.owner.key ? { detail: "This thread" }
        : entry.unavailableReason ? { detail: entry.unavailableReason }
        : noProject ? { detail: "No project" } : {}),
      ...(!entry.available || noProject ? { disabled: true } : {}),
      onSelect: () => target.setMachine(entry.key),
    };
  });

  const scratch = isThreadTodoScratch(target.onOwner ? todo.targetProject : project);
  const localLabel = scratch ? "New Scratch folder" : target.onOwner
    ? todo.targetProject ? `${todo.targetProject.label}'s directory` : "This thread's directory"
    : `${projectLabel} checkout`;
  const whereEntries: TodoFactMenuEntry[] = [
    { kind: "item", key: "local", label: localLabel, checked: target.workMode === "local", onSelect: () => target.setWorkMode("local") },
    {
      kind: "item",
      key: "worktree",
      label: "New worktree",
      ...(target.onOwner ? { detail: "From the default branch" } : {}),
      checked: target.workMode === "worktree",
      onSelect: () => target.setWorkMode("worktree"),
    },
  ];

  const environmentName = (id: string | undefined) => !id || id === THREAD_ENVIRONMENT_NONE
    ? "No environment"
    : ready?.environments.find((entry) => entry.id === id)?.name ?? id;
  const defaultDetail = ready?.defaultSource === "thread" ? "This thread" : "Project default";
  const environmentEntries: TodoFactMenuEntry[] = ready
    ? [
        ...(ready.environments.length === 0
          ? [{ kind: "note" as const, key: "empty", text: `${projectLabel} has no environments on ${machineName}.` }]
          : ready.environments.map((entry): TodoFactMenuEntry => ({
              kind: "item",
              key: entry.id,
              label: entry.name,
              ...(entry.id === ready.defaultEnvironmentId ? { detail: defaultDetail } : {}),
              checked: environment.selected === entry.id,
              onSelect: () => target.setEnvironment(entry.id),
            }))),
        { kind: "separator", key: "separator" },
        {
          kind: "item",
          key: THREAD_ENVIRONMENT_NONE,
          label: "No environment",
          ...(ready.defaultSource === "none" ? { detail: "Default" } : {}),
          checked: environment.selected === THREAD_ENVIRONMENT_NONE,
          onSelect: () => target.setEnvironment(THREAD_ENVIRONMENT_NONE),
        },
      ]
    : [];
  const environmentValue = environment.status === "loading" ? "Loading…"
    : environment.status === "error" ? `${target.machine.label} default`
    : !environment.response.projectFound ? `No ${project?.label ?? "project"} here`
    : environmentName(environment.selected);
  const environmentTooltip = environment.status === "error"
    ? `Environments could not be read on ${machineName}: ${environment.message} The start uses that machine's default.`
    : environment.status === "ready" && !environment.response.projectFound
      ? missingProjectMessage(machineName, project?.label)
      : undefined;

  const speed = target.speed;
  const speedTooltip = speed?.locked === "settings"
    ? `Fast mode is off in Settings → Models${target.machine.key === LOCAL_DISPATCH_MACHINE ? "" : ` on ${machineName}`}.`
    : undefined;

  const fitNote = !target.onOwner && target.fit && target.fit !== "kept" && ownerSettings
    ? FIT_NOTES[target.fit](
        target.fit === "provider"
          ? formatTodoDispatchSettings({ backend: ownerSettings.backend }, ownerBackends ?? []).split(" · ")[0]!
          : formatTodoDispatchSettings({ backend: target.model?.settings.backend ?? ownerSettings.backend, model: ownerSettings.model }, ownerBackends ?? [])
            .split(" · ").slice(0, 2).join(" · "),
        machineName,
      )
    : undefined;

  // The provider's choice survives a remount and is shared by the stack's
  // and the To-dos panel's copy of the card. Without a provider, which
  // keeps no choices, the card holds its own.
  const [localExpanded, setLocalExpanded] = useState(false);
  // An older owner's card has only Model and Where, which fit the grid.
  const expanded = target.legacy || (target.choicesShared ? target.settingsExpanded : localExpanded);
  // A toggle moves focus to its counterpart, which mounts in the other layout.
  const toggleRef = useRef<HTMLButtonElement>(null);
  const focusToggleRef = useRef(false);
  useLayoutEffect(() => {
    if (!focusToggleRef.current) return;
    focusToggleRef.current = false;
    toggleRef.current?.focus();
  }, [expanded]);
  const toggle = target.legacy ? null : (
    <button
      ref={toggleRef}
      type="button"
      className="todo-dispatch__toggle tooltip-target"
      aria-expanded={expanded}
      aria-label={expanded ? "Hide start settings labels" : "Show start settings"}
      data-tooltip={expanded ? "Collapse" : "Show labels"}
      onClick={() => {
        focusToggleRef.current = true;
        if (target.choicesShared) target.setSettingsExpanded(!expanded);
        else setLocalExpanded(!expanded);
      }}
    >
      {expanded ? <ChevronUpIcon size={12} /> : <ChevronDownIcon size={12} />}
    </button>
  );

  // The same controls in both layouts. Collapsed, an icon and a tooltip
  // name each one instead of the grid's label.
  const compact = !expanded;
  const fixedDestination = todo.action?.type === "start_thread" && todo.action.directorDestination !== undefined;
  const machine = target.machines.length > 1 || fixedDestination ? (
    <TodoFactMenu
      label="Machine for the new thread"
      value={target.machine.label}
      entries={machineEntries}
      changed={!target.onOwner}
      disabled={props.disabled || fixedDestination}
      testId="todo-dispatch-machine"
      {...(compact ? { icon: ServerIcon, tooltip: `Machine: ${target.machine.label}` } : {})}
    />
  ) : null;
  // Speed is chosen in the model pill's panel, beside the model that
  // decides which speeds are offered.
  const modelSpeed = speed && !target.legacy ? {
    options: speed.options,
    speed: speed.speed,
    changed: speed.changed,
    ...(speedTooltip ? { lockedReason: speedTooltip } : {}),
    onChange: target.setSpeed,
  } : undefined;
  const model = target.onOwner ? (
    <TodoModelPicker
      todo={todo}
      selection={target.model!}
      canPickProgram={!target.legacy && target.choicesShared}
      program={target.program}
      onPick={target.pickModel}
      disabled={props.disabled}
      {...(modelSpeed ? { speed: modelSpeed } : {})}
    />
  ) : target.model ? (
    <TodoModelPicker
      todo={todo}
      selection={target.model}
      canPickProgram={!target.legacy && target.choicesShared}
      program={target.program}
      onPick={target.pickModel}
      disabled={props.disabled}
      backends={target.backends ?? []}
      machineLabel={machineName}
      changed={target.fit !== "kept"}
      {...(modelSpeed ? { speed: modelSpeed } : {})}
    />
  ) : (
    <span className="todo-dispatch__pending">
      {target.backendsError
        ? `Could not load providers on ${machineName}`
        : target.backends
          ? `No provider on ${machineName} can start a thread`
          : "Loading…"}
    </span>
  );
  const whereValue = target.workMode === "worktree" ? "New worktree" : localLabel;
  const where = target.legacy || isDreamingBuilderKey(todo.key) ? whereValue : (
    <TodoFactMenu
      label="Where the new thread works"
      value={whereValue}
      entries={whereEntries}
      changed={target.workModeChanged}
      disabled={props.disabled || scratch}
      testId="todo-dispatch-where"
      {...(compact
        ? { icon: target.workMode === "worktree" ? WorktreeIcon : FolderIcon, tooltip: `Where: ${whereValue}` }
        : {})}
    />
  );
  const placement = target.placement;
  const placementProject = (target.onOwner ? project?.label : ready?.projectLabel ?? project?.label) ?? "the project";
  const placementDefaultDetail = placement.proposed ? "Proposed" : "Default";
  const placementWords: Record<ThreadTodoPlacement, { menu: string; chip: string }> = {
    sibling: { menu: "Sibling of this thread", chip: "Sibling" },
    sub_thread: { menu: "Sub-thread of this thread", chip: "Sub-thread" },
    top_level: { menu: `New thread in ${placementProject}`, chip: "Top-level" },
  };
  const placementEntries: TodoFactMenuEntry[] = placement.options.map((option) => ({
    kind: "item",
    key: option,
    label: placementWords[option].menu,
    ...(placement.defaultValue === option ? { detail: placementDefaultDetail } : {}),
    checked: placement.value === option,
    onSelect: () => target.setPlacement(option),
  }));
  const placementValue = placementWords[placement.value].chip;
  const placementDescription = placement.value === "sibling"
    ? "Sibling of this thread, under its parent"
    : placementWords[placement.value].menu;
  const placementTooltip = placement.lock === "owner"
    ? `Update PwrAgent on ${target.owner.label} to choose where the new thread is filed.`
    : placement.lock ? THREAD_TODO_PLACEMENT_LOCK_MESSAGES[placement.lock] : undefined;
  const threadChip = (
    <TodoFactMenu
      label="Where the new thread is filed"
      value={placementValue}
      entries={placementEntries}
      changed={placement.changed}
      disabled={props.disabled || placement.lock !== undefined}
      testId="todo-dispatch-placement"
      {...(compact
        ? {
            // Each placement is named: none of them is a quiet default.
            icon: placement.value === "sub_thread" ? SubthreadIcon : ThreadIcon,
            tooltip: placementTooltip ?? `Thread: ${placementDescription}`,
          }
        : placementTooltip ? { tooltip: placementTooltip } : {})}
    />
  );
  const env = target.legacy || scratch ? null : (
    <TodoFactMenu
      label="Environment for the new thread"
      value={environmentValue}
      entries={environmentEntries}
      changed={environment.changed}
      disabled={props.disabled || !ready || !ready.projectFound}
      testId="todo-dispatch-environment"
      {...(compact
        ? { icon: FileCodeIcon, tooltip: environmentTooltip ?? `Environment: ${environmentValue}` }
        : environmentTooltip ? { tooltip: environmentTooltip } : {})}
    />
  );

  const access = target.access;
  const resolvedAccess = access?.resolved;
  const selectedAccess = resolvedAccess?.status === "ready" ? resolvedAccess.selected : undefined;
  const wantedAccess = resolvedAccess ? formatExecutionModeLabel(resolvedAccess.wanted) : undefined;
  const fallbackMode = (todo.action?.type === "start_thread" ? todo.action.executionMode : undefined)
    ?? todo.dispatchDefaults?.threadExecutionMode;
  const accessValue = !resolvedAccess ? (props.access ?? (fallbackMode ? formatExecutionModeLabel(fallbackMode) : undefined))
    : resolvedAccess.status === "refused" ? "Choose access"
    : selectedAccess ? todoAccessOptionLabel(selectedAccess) : "Agent default";
  const threadMode = todo.dispatchDefaults?.threadExecutionMode;
  const sameProvider = target.model?.settings.backend === todo.backend;
  const selectedLabel = selectedAccess ? todoAccessOptionLabel(selectedAccess) : undefined;
  const accessNote = !access || !resolvedAccess ? undefined
    : resolvedAccess.status === "refused" ? resolvedAccess.message
    : resolvedAccess.source === "lowered" && selectedLabel
      ? `${access.providerLabel} has no ${wantedAccess}, so the thread starts at ${selectedLabel}.`
    : resolvedAccess.source === "agent"
      ? `${access.providerLabel} has no mode at or below ${wantedAccess}, so it starts in its own default. Choose one of its modes to set it.`
    : undefined;
  const fallbackLevel = fallbackMode
    ? { kind: "execution" as const, value: fallbackMode, executionMode: fallbackMode }
    : undefined;
  const accessPicker = access?.picker;
  const accessLevel = accessPicker ? accessPicker.level : fallbackLevel;
  const accessShield = accessPicker
    ? accessShieldLevel(accessStops(accessPicker.control), accessPicker.level)
    : accessLevel
      ? accessShieldLevel([], accessLevel)
      : "low";
  const accessTier = accessLevel ? providerAccessOptionTier(accessLevel) : undefined;
  const accessPlan = accessTier === "plan";
  const staticAccessClassName = [
    "todo-dispatch-chips__static",
    accessTier === "auto" ? "todo-dispatch-chips__static--auto" : "",
    accessShield === "full" ? "todo-dispatch-chips__static--danger" : "",
    "tooltip-target",
  ].filter(Boolean).join(" ");
  const accessChip = !accessValue ? null : access?.editable && accessPicker ? (
    <AccessPicker
      ariaLabel="Access for the new thread"
      backend={access.backend}
      control={accessPicker.control}
      // Choosing a level only stores it on the card. Starting the card is
      // the escalation: it passes the Full Access gate
      // (`useThreadTodoFullAccessGate`) on the stored level, so nothing
      // here asks first.
      needsConfirmation={() => false}
      describe={(option) => {
        const level = option.executionMode;
        const sentence = describeAccessOption(option, access.backend);
        const note = level === "full-access" && option.requiresFullAccessConfirmation
          ? "Starting the thread asks you to confirm it."
          : option.kind === "execution" && level === threadMode && sameProvider
            ? "This thread runs at it now."
            : undefined;
        return [sentence, note].filter(Boolean).join(" ") || undefined;
      }}
      disabled={props.disabled || access.pending}
      // A pick being saved, or a value that is not a stop: the agent's own
      // default, or a refused mode waiting for a choice.
      {...(access.pending || !accessPicker.control.selectedOption
        ? { label: access.pending ? "Saving…" : accessValue }
        : {})}
      scope="new thread"
      size="card"
      testId="todo-dispatch-access"
      onCommit={(option) => {
        const picked = accessPicker.optionFor(option.value);
        if (picked) access.pick(picked);
      }}
    />
  ) : compact ? (
    <span
      className={staticAccessClassName}
      data-tooltip={access?.lockedReason ?? `Access: ${accessValue}`}
      aria-label={`Access for the new thread: ${accessValue}`}
      role="img"
      data-testid="todo-dispatch-access"
    >
      <AccessShieldIcon level={accessShield} mark={accessPlan} size={12} />
      <span className="todo-dispatch-chips__static-label">{accessValue}</span>
    </span>
  ) : accessValue;
  const blockedNote = environment.status === "ready" && environment.refresh
    ? (
        <p className="todo-model-picker__provenance" role="status" data-testid="todo-dispatch-blocked-note">
          {missingProjectMessage(machineName, project?.label)}{" "}
          {environment.checkError && <span>{environment.checkError} </span>}
          <button type="button" className="button button--ghost thread-todo-card__button"
            disabled={props.disabled || environment.checking} onClick={environment.refresh}>
            {environment.checking ? "Checking…" : "Check again"}
          </button>
        </p>
      )
    : !target.onOwner && !target.model && target.backendsError
      ? (
          <p className="todo-model-picker__error" role="alert" data-testid="todo-dispatch-blocked-note">
            {target.backendsError}
          </p>
        )
      : null;
  const accessNotes = (
    <>
      {target.clearUnavailableProgram ? (
        <p className="todo-model-picker__provenance" role="status">
          {target.startBlockedReason}{" "}
          <button type="button" disabled={props.disabled} onClick={target.clearUnavailableProgram}>Clear Daybreak selection</button>
        </p>
      ) : blockedNote}
      {accessNote ? (
        <p className="todo-model-picker__provenance" role="status" data-testid="todo-dispatch-access-note">{accessNote}</p>
      ) : null}
      {access?.error ? <p className="todo-model-picker__error" role="alert">{access.error}</p> : null}
    </>
  );

  const provenance = target.onOwner ? (
    <TodoModelProvenance todo={todo} selection={target.model!} onPick={target.pickModel} disabled={props.disabled} />
  ) : fitNote ? (
    <p className="todo-model-picker__provenance">{fitNote}</p>
  ) : null;

  if (compact) {
    return (
      <>
        <div className="todo-dispatch-chips" role="group" aria-label="Start settings">
          {machine}
          {model}
          {accessChip}
          {threadChip}
          {where}
          {env}
          {toggle}
        </div>
        {accessNotes}
        {provenance}
      </>
    );
  }

  return (
    <>
      <div className="todo-dispatch-grid">
        <dl className="thread-todo-card__facts">
          {machine ? (
            <div className="thread-todo-card__fact thread-todo-card__fact--model">
              <dt>Machine</dt>
              <dd>{machine}</dd>
            </div>
          ) : null}
          <div className="thread-todo-card__fact thread-todo-card__fact--model">
            <dt>Model</dt>
            <dd>{model}</dd>
          </div>
          {accessChip ? (
            <div className={`thread-todo-card__fact${typeof accessChip === "string" ? "" : " thread-todo-card__fact--model"}`}>
              <dt>Access</dt>
              <dd>{accessChip}</dd>
            </div>
          ) : null}
          <div className="thread-todo-card__fact thread-todo-card__fact--model">
            <dt>Thread</dt>
            <dd>{threadChip}</dd>
          </div>
          <div className={`thread-todo-card__fact${target.legacy ? "" : " thread-todo-card__fact--model"}`}>
            <dt>Where</dt>
            <dd>{where}</dd>
          </div>
          {env ? (
            <div className="thread-todo-card__fact thread-todo-card__fact--model">
              <dt>Env</dt>
              <dd>{env}</dd>
            </div>
          ) : null}
        </dl>
        {toggle}
      </div>
      {accessNotes}
      {provenance}
    </>
  );
}
