import type { DesktopCodexVersionAdvisory } from "@pwragent/shared/contracts/settings";
import {
  CODEX_USER_UPDATE_ACTIVE_PHASES,
  type CodexUserUpdateState,
} from "../../../../shared/codex-user-update";
import type { ManagedRuntimeProgress } from "../../../../shared/managed-runtime-progress";
import type { CodexUpdateAction } from "./codex-update-action";
import { buildCodexStartingStrip, buildCodexUpdateStrip } from "./codex-update-strip";
import { failedStrip, managedRunningStrip, managedUpdatedStrip } from "./update-strips";
import type { UpdateItem, UpdateItemAction } from "./updates-store";

const PRODUCT = "Codex";
const TURNS_USE_IT = "New turns use it. Running turns finish first.";

export function codexUpdateOfferDismissKey(latestVersion: string): string {
  return `offer:${latestVersion}`;
}

export function codexUpdateRunDismissKey(runId: number): string {
  return `run:${runId}`;
}

export function codexUpdateAdvisoryDismissKey(version: string): string {
  return `advisory:${version}`;
}

/** An install of OpenAI's Codex, or a check for a newer PwrAgent build. */
export type CodexRequest = {
  kind: "openai" | "custom";
  startedAt: number;
  done: boolean;
  error?: string;
};

export type CodexUpdateInput = {
  /** The Codex PwrAgent launches is too old for the newest models. */
  advisory?: DesktopCodexVersionAdvisory;
  /** `codexUpdateAction`'s answer for the advisory. */
  action: CodexUpdateAction;
  /** The operator's own Codex, updated with its own installer. */
  user: { state?: CodexUserUpdateState; loaded: boolean; starting: boolean; error?: string };
  request?: CodexRequest;
  /** How the request's download ended, when it ran one. */
  settled?: ManagedRuntimeProgress;
  openAiProgress?: ManagedRuntimeProgress;
  customProgress?: ManagedRuntimeProgress;
  /** PwrAgent's new build is installed and takes over when turns go idle. */
  waitingForIdle: boolean;
  dismissed: ReadonlySet<string>;
  onUpdate: () => void;
  onInstall: () => void;
  onCheck?: () => void;
  onCopyCommand: (command: string) => void;
  onOpenReleases: () => void;
  onOpenSettings: () => void;
  onDismiss: () => void;
};

/**
 * The one thing to say about Codex: a run, then a result, then a Codex that is
 * too old, then a newer release. A run always shows, even for a dismissed
 * offer.
 */
export function buildCodexUpdateItem(input: CodexUpdateInput): UpdateItem | undefined {
  return runningItem(input) ?? resultItem(input) ?? offerItem(input);
}

const BASE = { key: "codex", product: PRODUCT, title: PRODUCT } as const;

function isDownloading(progress: ManagedRuntimeProgress | undefined): boolean {
  return progress !== undefined && progress.phase !== "ready" && progress.phase !== "failed";
}

function runningItem(input: CodexUpdateInput): UpdateItem | undefined {
  const { request, user } = input;
  const run = user.state?.run;
  if (run && CODEX_USER_UPDATE_ACTIVE_PHASES.has(run.phase)) {
    return { ...BASE, state: "running", strip: buildCodexUpdateStrip(run) };
  }
  if (user.starting && user.state?.offer?.canRunUpdate) {
    return { ...BASE, state: "running", strip: buildCodexStartingStrip(user.state.offer) };
  }
  const requested = request && !request.done
    ? request.kind === "openai" ? input.openAiProgress : input.customProgress
    // Another window or Settings is already replacing the old Codex.
    : input.advisory && !request
      ? [input.openAiProgress, input.customProgress].find(isDownloading)
      : undefined;
  if (!requested) return undefined;
  return {
    ...BASE,
    state: "running",
    strip: managedRunningStrip({
      product: PRODUCT,
      progress: requested,
      settledLine: TURNS_USE_IT,
    }),
  };
}

function failedItem(
  input: CodexUpdateInput,
  params: { strip: UpdateItem["strip"]; retry: () => void },
): UpdateItem {
  return {
    ...BASE,
    state: "failed",
    strip: params.strip,
    action: {
      kind: "retry",
      label: "Try again",
      name: "Try again to update Codex",
      run: params.retry,
    },
    dismiss: input.onDismiss,
    announcement: "Codex update failed",
  };
}

function requestResultItem(input: CodexUpdateInput, request: CodexRequest): UpdateItem {
  const { settled } = input;
  const error = request.error
    ?? (settled?.phase === "failed" ? settled.error ?? "Nothing was installed." : undefined);
  if (error !== undefined) {
    return failedItem(input, {
      strip: failedStrip({ product: PRODUCT, version: settled?.tag, line: error }),
      retry: request.kind === "openai" ? input.onInstall : input.onCheck ?? input.onOpenSettings,
    });
  }
  if (request.kind === "custom" && settled?.phase !== "ready") {
    return {
      ...BASE,
      state: "unchanged",
      strip: {
        tone: "notice",
        eyebrow: "Codex not updated",
        line: "There is no newer PwrAgent Codex build yet. Try again later.",
        reservedLines: [],
      },
      dismiss: input.onDismiss,
      announcement: "Codex not updated. There is no newer build yet.",
    };
  }
  const version = settled?.tag;
  return {
    ...BASE,
    state: "succeeded",
    strip: managedUpdatedStrip({
      product: PRODUCT,
      runtime: request.kind === "openai" ? "openai-codex" : "codex",
      version,
      settledLine: request.kind === "custom" && input.waitingForIdle
        ? "Installed and verified. It takes over after active turns finish."
        : TURNS_USE_IT,
    }),
    dismiss: input.onDismiss,
    announcement: version ? `Codex updated to ${version}` : "Codex updated",
  };
}

function resultItem(input: CodexUpdateInput): UpdateItem | undefined {
  const { request, user } = input;
  if (request?.done) return requestResultItem(input, request);
  if (user.error !== undefined) {
    return failedItem(input, {
      strip: failedStrip({
        product: PRODUCT,
        version: user.state?.offer?.latestVersion,
        line: user.error,
      }),
      retry: input.onUpdate,
    });
  }
  const run = user.state?.run;
  if (!run || input.dismissed.has(codexUpdateRunDismissKey(run.id))) return undefined;
  const strip = buildCodexUpdateStrip(run);
  if (run.phase === "failed") return failedItem(input, { strip, retry: input.onUpdate });
  if (run.phase === "unchanged") {
    return {
      ...BASE,
      state: "unchanged",
      strip,
      dismiss: input.onDismiss,
      announcement: `Codex not updated. ${strip.line}`,
    };
  }
  return {
    ...BASE,
    state: "succeeded",
    strip,
    dismiss: input.onDismiss,
    announcement: `Codex updated to ${strip.tag}`,
  };
}

const TERMINAL_HINT = "Update in a terminal.";
const APPLICATION_HINT = "Update the ChatGPT or Codex app.";

function copyAction(input: CodexUpdateInput, command: string): UpdateItemAction {
  return {
    kind: "copy",
    label: "Copy",
    name: "Copy command to update Codex",
    detail: command,
    run: () => input.onCopyCommand(command),
  };
}

function releasesAction(input: CodexUpdateInput): UpdateItemAction {
  return {
    kind: "releases",
    label: "Releases",
    name: "Releases of Codex",
    detail: "Update it the way you installed it.",
    run: input.onOpenReleases,
  };
}

function updateAction(input: CodexUpdateInput): UpdateItemAction {
  const offer = input.user.state?.offer;
  return {
    kind: "update",
    label: "Update",
    name: offer ? `Update Codex to ${offer.latestVersion}` : "Update Codex",
    detail: offer?.upgradeCommand
      ? `Runs ${offer.upgradeCommand}. Running turns finish first.`
      : "Running turns finish first.",
    run: input.onUpdate,
  };
}

/** What to do about a Codex that is too old, and any hint its fact needs. */
function advisoryWayOut(
  input: CodexUpdateInput,
  advisory: DesktopCodexVersionAdvisory,
): { action?: UpdateItemAction; hint?: string } {
  if (input.action === "user-update") return { action: updateAction(input) };
  if (input.action === "openai-install") {
    return {
      action: {
        kind: "install",
        label: "Install",
        name: "Install OpenAI's latest Codex",
        detail: "Installs OpenAI's latest Codex and keeps it up to date.",
        run: input.onInstall,
      },
    };
  }
  if (advisory.installer === "pwragent") {
    return input.onCheck
      ? {
          action: {
            kind: "check",
            label: "Check",
            name: "Check for a newer PwrAgent Codex build",
            detail: "Installs PwrAgent's newest Codex build if there is one.",
            run: input.onCheck,
          },
        }
      : {};
  }
  if (advisory.installer === "pwragent-openai") return { hint: "PwrAgent updates it on its own." };
  // Until main says whether the installer can run, offer nothing: Copy would
  // turn into Update under the pointer.
  if (!input.user.loaded) return {};
  if (advisory.upgradeCommand) {
    return { action: copyAction(input, advisory.upgradeCommand), hint: TERMINAL_HINT };
  }
  if (advisory.installer === "application") return { hint: APPLICATION_HINT };
  return { action: releasesAction(input) };
}

function offerItem(input: CodexUpdateInput): UpdateItem | undefined {
  const { advisory, dismissed } = input;
  const link = { kind: "settings" as const, run: input.onOpenSettings };
  if (advisory && !dismissed.has(codexUpdateAdvisoryDismissKey(advisory.version))) {
    const { action, hint } = advisoryWayOut(input, advisory);
    const fact = `${advisory.version} is too old for GPT-6.1-Sol`;
    return {
      ...BASE,
      state: "offer",
      warning: true,
      title: "Codex is out of date",
      fact: hint ? `${fact}. ${hint}` : fact,
      link,
      action,
      dismiss: input.onDismiss,
      announcement: `Codex ${advisory.version} is too old for GPT-6.1-Sol`,
    };
  }
  const offer = input.user.state?.offer;
  if (!offer || dismissed.has(codexUpdateOfferDismissKey(offer.latestVersion))) return undefined;
  const have = `You have ${offer.installedVersion}`;
  const wayOut = offer.canRunUpdate
    ? { action: updateAction(input), fact: have }
    : offer.upgradeCommand
      ? { action: copyAction(input, offer.upgradeCommand), fact: `${have}. ${TERMINAL_HINT}` }
      : offer.installer === "application"
        ? { fact: `${have}. ${APPLICATION_HINT}` }
        : { action: releasesAction(input), fact: have };
  return {
    ...BASE,
    ...wayOut,
    state: "offer",
    title: `Codex ${offer.latestVersion}`,
    link,
    dismiss: input.onDismiss,
    announcement: `Codex ${offer.latestVersion} is available`,
  };
}
