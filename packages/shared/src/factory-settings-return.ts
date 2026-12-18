/**
 * Factory → Settings → Factory round trip for connecting a tracker.
 *
 * Factory's Connect button opens the Settings section that sets the tracker
 * up, in the main window. Factory hands main the place to come back to; the
 * Settings overlay shows a "Back to Factory" bar while that place is held,
 * and returning restores Factory's project, view and setup step.
 *
 * Pure: route table, validation and labels only. The held state lives in the
 * main process (`main/shell/factory-settings-return.ts`).
 */

import type { FactorySetupStepId } from "./factory-guided-setup";

export type FactoryConnectTracker = "linear" | "atlassian" | "github";

export const FACTORY_RETURN_VIEWS = ["queue", "board", "backlog"] as const;
export type FactoryReturnView = (typeof FACTORY_RETURN_VIEWS)[number];

const SETUP_STEP_IDS: readonly FactorySetupStepId[] = [
  "track",
  "workflow",
  "dry-run",
  "authority",
  "first-work",
];

/** Where Factory comes back to after a Settings detour. */
export interface FactoryReturnState {
  projectKey: string;
  view: FactoryReturnView;
  /** The guided-setup step open when the detour started, if any. */
  step?: FactorySetupStepId;
  /** The tracker the detour connects, for the back bar's wording. */
  tracker?: FactoryConnectTracker;
  projectLabel?: string;
}

/** A Settings deep link: the section, and the sub-screen within it. */
export interface FactorySettingsRoute {
  section: string;
  subsection?: string;
}

/**
 * The Settings section that connects each tracker. Linear and Jira/Confluence
 * are MCP connections (Plugins & MCPs); GitHub is a Git forge sign-in.
 */
export const FACTORY_TRACKER_SETTINGS_ROUTES: Readonly<
  Record<FactoryConnectTracker, FactorySettingsRoute>
> = {
  linear: { section: "plugins" },
  atlassian: { section: "plugins" },
  github: { section: "git" },
};

export function factoryTrackerSettingsRoute(
  tracker: FactoryConnectTracker,
): FactorySettingsRoute {
  return FACTORY_TRACKER_SETTINGS_ROUTES[tracker];
}

export const FACTORY_CONNECT_TRACKER_LABELS: Readonly<Record<FactoryConnectTracker, string>> = {
  linear: "Linear",
  atlassian: "Jira",
  github: "GitHub Issues",
};

const MAX_LABEL_LENGTH = 200;
const MAX_KEY_LENGTH = 4_096;

function isConnectTracker(value: unknown): value is FactoryConnectTracker {
  return value === "linear" || value === "atlassian" || value === "github";
}

function isReturnView(value: unknown): value is FactoryReturnView {
  return typeof value === "string"
    && (FACTORY_RETURN_VIEWS as readonly string[]).includes(value);
}

/**
 * The return state an IPC payload carries, or undefined when it is not one.
 * Unknown fields are dropped; an out-of-range step or label is dropped rather
 * than failing the whole return.
 */
export function parseFactoryReturnState(value: unknown): FactoryReturnState | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  const { projectKey, view, step, tracker, projectLabel } = record;
  if (typeof projectKey !== "string" || projectKey.length === 0 || projectKey.length > MAX_KEY_LENGTH) {
    return undefined;
  }
  if (!isReturnView(view)) return undefined;
  const state: FactoryReturnState = { projectKey, view };
  const setupStep = SETUP_STEP_IDS.find((id) => id === step);
  if (setupStep) state.step = setupStep;
  if (isConnectTracker(tracker)) state.tracker = tracker;
  if (typeof projectLabel === "string" && projectLabel.length > 0) {
    state.projectLabel = projectLabel.slice(0, MAX_LABEL_LENGTH);
  }
  return state;
}

export function parseFactoryConnectTracker(value: unknown): FactoryConnectTracker | undefined {
  return isConnectTracker(value) ? value : undefined;
}

/** The back bar's destination, e.g. "PwrAgent · Setup step 1". */
export function describeFactoryReturn(state: FactoryReturnState): string {
  const project = state.projectLabel ?? state.projectKey;
  const place = state.step
    ? `Setup step ${SETUP_STEP_IDS.indexOf(state.step) + 1}`
    : `${state.view.charAt(0).toUpperCase()}${state.view.slice(1)}`;
  return `${project} · ${place}`;
}

/** Factory window → main: connect `tracker`, coming back to `returnState`. */
export interface FactoryOpenTrackerSettingsRequest {
  tracker: FactoryConnectTracker;
  returnState: FactoryReturnState;
}

/**
 * A Settings destination Factory opens without a round trip: no return state
 * and no back bar, because the control that asks for it floats over every
 * Factory view rather than belonging to one project's place.
 */
export type FactorySettingsDestination = "director-voice" | "forge-tools" | "pr-automation";

/**
 * Where Director voice is configured. Voice runs on the local Codex App
 * Server's realtime session, so what it needs (a Codex sign-in and a Codex
 * runtime new enough for realtime) is the Codex provider in AI Providers.
 */
export const DIRECTOR_VOICE_SETTINGS_ROUTE = {
  section: "models",
  subsection: "codex",
} as const satisfies FactorySettingsRoute;

export const FACTORY_DESTINATION_SETTINGS_ROUTES: Readonly<
  Record<FactorySettingsDestination, FactorySettingsRoute>
> = {
  "director-voice": DIRECTOR_VOICE_SETTINGS_ROUTE,
  "forge-tools": { section: "git", subsection: "agent-forge-tools" },
  "pr-automation": { section: "git", subsection: "pull-request-automation" },
};

export function factoryDestinationSettingsRoute(
  destination: FactorySettingsDestination,
): FactorySettingsRoute {
  return FACTORY_DESTINATION_SETTINGS_ROUTES[destination];
}

export function parseFactorySettingsDestination(
  value: unknown,
): FactorySettingsDestination | undefined {
  return typeof value === "string" && Object.hasOwn(FACTORY_DESTINATION_SETTINGS_ROUTES, value)
    ? value as FactorySettingsDestination
    : undefined;
}

/** Factory window → main: open `destination`'s Settings with no way back bar. */
export interface FactoryOpenDestinationSettingsRequest {
  destination: FactorySettingsDestination;
}

/** Everything Factory's open-settings channel carries. */
export type FactoryOpenSettingsRequest =
  | FactoryOpenTrackerSettingsRequest
  | FactoryOpenDestinationSettingsRequest;
