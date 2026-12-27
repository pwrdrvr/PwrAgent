import type { CodexSpeed } from "../../packages/shared/src/codex-speed";
import { WireErrorCode, wireRetryable } from "../../packages/shared/src/contracts/pwf3";
import { ReadError, type LaunchChoice } from "../../packages/federation/relay/viewer";
import { icon } from "./images";
import type { ConnectLaunchModel, ConnectLaunchOptions, ConnectProjectTarget } from "./todos";

type Access = NonNullable<LaunchChoice["access"]>;
type Workspace = NonNullable<LaunchChoice["workspace"]>;

/** What a person chose for one provider on one computer. Absent means "as it opened". */
export type LaunchPicks = { model?: string; effort?: string; speed?: CodexSpeed; access?: Access };

/** Where a person chose to run in one project. An empty environment is a choice of none. */
export type LaunchPlace = { workspace?: Workspace; environment?: string };

type LaunchProject = Partial<ConnectProjectTarget>;

export type LaunchState = {
  options: ConnectLaunchOptions;
  model?: ConnectLaunchModel;
  effort?: string;
  speed: CodexSpeed;
  access?: Access;
  /** Absent where the project has no choice. */
  workspace?: Workspace;
  /** The one it sets up with, or an empty string for none. Absent where the project has none. */
  environment?: string;
  environments: readonly { id: string; name?: string }[];
  /**
   * Choices the computer no longer offers. They are shown as missing and stop
   * Start. Nothing else takes their place.
   */
  gone: readonly (keyof LaunchPicks | keyof LaunchPlace)[];
};

const ACCESS: Record<Access, string> = { default: "Default Access", auto: "Auto", "full-access": "Full Access" };
const WORKSPACE: Record<Workspace, string> = { local: "Local", worktree: "Worktree" };
export const effortLabel = (effort: string) => effort === "xhigh" ? "Extra high" : effort.charAt(0).toUpperCase() + effort.slice(1);
export const modelLabel = (model: ConnectLaunchModel) => model.label ?? model.id;

/** The settings a sheet shows: the person's picks over what the computer opens on. */
export function launchState(options: ConnectLaunchOptions, picks: LaunchPicks,
  project: LaunchProject = {}, place: LaunchPlace = {}): LaunchState {
  const opens = project.workspace;
  const gone: LaunchState["gone"][number][] = [];
  const wanted = picks.model ?? options.model;
  const model = options.models.find(({ id }) => id === wanted);
  // A computer that lists no models starts each thread on its own default.
  if (!model && (picks.model !== undefined || options.models.length)) gone.push("model");
  const efforts = model?.efforts ?? [], speeds = model?.speeds ?? [];
  if (model && picks.effort !== undefined && !efforts.includes(picks.effort)) gone.push("effort");
  if (model && picks.speed !== undefined && picks.speed !== "standard" && !speeds.includes(picks.speed)) gone.push("speed");
  if (picks.access !== undefined && !options.access.includes(picks.access)) gone.push("access");
  // Local is all that is left where a project has stopped offering a worktree.
  if (!opens && place.workspace === "worktree") gone.push("workspace");
  const workspace = opens ? place.workspace ?? opens : place.workspace === "worktree" ? place.workspace : undefined;
  // A list that is missing can be one the computer read too slowly. It checks
  // the chosen environment itself.
  const environments = project.environments ?? (place.environment ? [{ id: place.environment }] : []);
  if (place.environment && !environments.some(({ id }) => id === place.environment)) gone.push("environment");
  return {
    options, model, workspace, environments, gone,
    environment: environments.length ? place.environment ?? project.environment ?? "" : undefined,
    effort: picks.effort ?? model?.effort,
    speed: picks.speed ?? (model && model.id === options.model ? options.speed : undefined) ?? "standard",
    access: picks.access ?? options.opens ?? options.access[0],
  };
}

/** Everything a Start asks for. A stored request is this, whatever the list says later. */
export function launchValues(state: LaunchState, picks: LaunchPicks): { model?: string } & LaunchChoice {
  return {
    model: picks.model ?? state.model?.id,
    effort: state.effort,
    // Only a model with more than one speed has a speed to name.
    speed: state.model && !state.model.speeds.length && state.speed === "standard" ? undefined
      : picks.speed ?? (state.model && state.speed),
    access: state.access,
    workspace: state.workspace,
    environment: state.environment,
  };
}

/** Another model opens on its own effort, and keeps a speed only where it has it. */
export function pickModel(options: ConnectLaunchOptions, picks: LaunchPicks, id: string): LaunchPicks {
  const model = options.models.find(model => model.id === id);
  const { speed } = launchState(options, picks);
  return { access: picks.access, model: id, speed: model?.speeds.includes(speed) ? speed : "standard" };
}

/**
 * One more choice. A level or a speed is chosen for the model on show, so it
 * settles that model too. The computer can open on another one later.
 */
export function pickSetting(options: ConnectLaunchOptions, picks: LaunchPicks, choice: LaunchPicks): LaunchPicks {
  const model = "effort" in choice || "speed" in choice ? picks.model ?? options.model : picks.model;
  return { ...picks, model, ...choice };
}

/**
 * Ask this often what became of a Start, and give up after this many asks in a
 * row without an answer. Fewer will do before the computer has said it has it.
 */
export const followEveryMs = 3000, followMisses = 40, lostMisses = 5;

/**
 * What became of a Start that the computer is still working on. A worktree and
 * its environment can take minutes, across a locked iPhone or a new network.
 * This only asks, through whatever session there is. It never starts anything.
 */
export async function followStart<Page extends { get(field: number): unknown }>(ask: () => Promise<Page> | undefined,
  started: () => void = () => {}, misses = followMisses): Promise<Page> {
  for (let missed = 0; missed < misses;) {
    await new Promise<void>(resolve => setTimeout(resolve, followEveryMs));
    // Nothing answers a locked iPhone, so that time says nothing about the computer.
    if (document.hidden) continue;
    missed++;
    try {
      const page = await ask();
      if (!page) continue;
      if (page.get(4) !== "dispatching") return page;
      started();
      missed = 0;
      misses = followMisses;
    } catch (error) {
      // An explicit unconfirmed result is an answer. Keep the original
      // request and show the owner’s warning instead of reporting silence.
      if (error instanceof ReadError && error.code === WireErrorCode.ERR_INTERNAL && error.detail) throw error;
      if (!(error instanceof ReadError) || wireRetryable[error.code as WireErrorCode]) continue;
      // It restarted, and cannot say how far it got.
      if (error.code === WireErrorCode.ERR_RESOURCE_NOT_FOUND) break;
      throw error;
    }
  }
  throw new ReadError(WireErrorCode.ERR_PEER_DISCONNECTED);
}

/** Whether a Start can be with the computer although its answer never came. */
export const lostAnswer = (error: unknown) => !(error instanceof ReadError)
  || error.code === WireErrorCode.ERR_PEER_DISCONNECTED || error.code === WireErrorCode.ERR_DEADLINE_EXCEEDED;

type Item = { value: string; label: string };

/**
 * A choice as a few words that open the iPhone's own menu. The words can also
 * say that the choice is gone.
 */
export class Pick {
  readonly node = document.createElement("label");
  readonly select = document.createElement("select");
  private readonly text = document.createElement("span");
  private drawn = "";

  constructor(name: string, private readonly style = "") {
    this.select.setAttribute("aria-label", name);
    this.text.setAttribute("aria-hidden", "true");
    this.node.append(this.text, icon("0 0 10 10", "m2 3.6 3 3 3-3"), this.select);
  }

  /** Show `items`, or nothing at all without them. `lost` names a choice that has to be made again. */
  show(items: readonly Item[], value: string | undefined, { lost }: { lost?: string } = {}) {
    this.node.hidden = !items.length;
    const found = lost === undefined && items.some(item => item.value === value);
    const drawn = JSON.stringify([items, found]);
    // Leave the options alone while they are the same. A menu may be open.
    if (drawn !== this.drawn) {
      this.drawn = drawn;
      this.select.replaceChildren();
      if (!found) {
        const empty = new window.Option(lost ?? "", "");
        empty.disabled = true;
        this.select.append(empty);
      }
      this.select.append(...items.map(item => new window.Option(item.label, item.value)));
    }
    this.select.value = found ? value! : "";
    this.text.textContent = lost ?? items.find(item => item.value === value)?.label ?? value ?? "";
    this.text.hidden = !this.text.textContent;
    this.node.className = ["pick", this.style, lost !== undefined && "lost"].filter(Boolean).join(" ");
  }
}

/** What a thread may do and where it runs, each as its own short menu. */
export class LaunchControls {
  readonly access = new Pick("Access");
  readonly workspace = new Pick("Workspace");
  readonly environment = new Pick("Environment", "environment");

  constructor(changed: { pick(picks: LaunchPicks): void; place(place: LaunchPlace): void }) {
    this.access.select.onchange = () => changed.pick({ access: this.access.select.value as Access });
    this.workspace.select.onchange = () => changed.place({ workspace: this.workspace.select.value as Workspace });
    this.environment.select.onchange = () => changed.place({ environment: this.environment.select.value.slice(1) });
  }

  get all() { return [this.access, this.workspace, this.environment]; }

  show(state: LaunchState | undefined) {
    const { options, gone = [], access, workspace, environment, environments = [] } = state ?? {};
    const lost = (field: LaunchState["gone"][number], text: string) => gone.includes(field) ? text : undefined;
    this.access.show(options?.access.map(value => ({ value, label: ACCESS[value] })) ?? [], access,
      { lost: lost("access", "Choose access") });
    this.workspace.show(!workspace ? [] : (gone.includes("workspace") ? ["local" as const] : ["local" as const, "worktree" as const])
      .map(value => ({ value, label: WORKSPACE[value] })), workspace, { lost: lost("workspace", "Choose where") });
    // "=" keeps a choice of none apart from no choice, which a menu shows as empty.
    this.environment.show(environment === undefined ? [] : [{ value: "=", label: "No environment" },
      ...environments.map(({ id, name }) => ({ value: "=" + id, label: name ?? id }))], "=" + environment,
    { lost: lost("environment", "Choose an environment") });
  }
}
