import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type {
  DesktopCodexInstaller,
  DesktopCodexVersionAdvisory,
} from "@pwragent/shared/contracts/settings";
import {
  CODEX_USER_UPDATE_ACTIVE_PHASES,
  deriveCodexUserUpdateOffer,
  type CodexUserUpdatePhase,
  type CodexUserUpdateRun,
  type CodexUserUpdateState,
} from "../../../../../shared/codex-user-update";
import type { ManagedRuntimeProgress } from "../../../../../shared/managed-runtime-progress";
import { codexUpdateAction } from "../codex-update-action";
import {
  buildCodexUpdateItem,
  codexUpdateAdvisoryDismissKey,
  codexUpdateOfferDismissKey,
  codexUpdateRunDismissKey,
  type CodexRequest,
  type CodexUpdateInput,
} from "../codex-update-item";
import { buildCodexUpdateStrip } from "../codex-update-strip";

const INSTALLERS: DesktopCodexInstaller[] = [
  "homebrew", "npm", "pnpm", "bun", "standalone", "application", "unknown",
];
const PHASES: CodexUserUpdatePhase[] = [
  "updating", "verifying", "restarting", "succeeded", "unchanged", "failed",
];
const version = fc.tuple(fc.nat(1), fc.nat(200), fc.nat(5)).map((parts) => parts.join("."));

/** An offer the main process can produce: derived, never hand-built. */
const offer = fc.record({
  installed: version,
  latest: version,
  installer: fc.constantFrom(...INSTALLERS),
  command: fc.option(fc.constantFrom("brew upgrade codex", "npm install -g @openai/codex@latest"), { nil: undefined }),
  runnable: fc.boolean(),
}).map((input) => deriveCodexUserUpdateOffer({
  installedVersion: input.installed,
  latestVersion: input.latest,
  installer: input.installer,
  ...(input.command ? { upgradeCommand: input.command } : {}),
  runnable: input.runnable,
}));

const run: fc.Arbitrary<CodexUserUpdateRun> = fc.record({
  id: fc.integer({ min: 1, max: 5 }),
  phase: fc.constantFrom(...PHASES),
  installer: fc.constantFrom(...INSTALLERS),
  fromVersion: version,
  targetVersion: version,
  toVersion: fc.option(version, { nil: undefined }),
  error: fc.option(fc.constantFrom("The update exited with code 1.", "\n  boom\nmore"), { nil: undefined }),
  failedPhase: fc.option(fc.constantFrom<CodexUserUpdatePhase>("updating", "verifying", "restarting"), { nil: undefined }),
}).map((input) => ({
  id: input.id,
  phase: input.phase,
  installer: input.installer,
  fromVersion: input.fromVersion,
  targetVersion: input.targetVersion,
  ...(input.toVersion ? { toVersion: input.toVersion } : {}),
  ...(input.error ? { error: input.error } : {}),
  ...(input.phase === "failed" && input.failedPhase ? { failedPhase: input.failedPhase } : {}),
  startedAt: 1,
  updatedAt: 2,
}));

const state: fc.Arbitrary<CodexUserUpdateState> = fc.record({
  offer,
  run: fc.option(run, { nil: undefined }),
}).map((input) => ({
  ...(input.offer ? { offer: input.offer } : {}),
  ...(input.run ? { run: input.run } : {}),
}));

const advisory: fc.Arbitrary<DesktopCodexVersionAdvisory> = fc.record({
  version,
  installer: fc.constantFrom<DesktopCodexInstaller>(...INSTALLERS, "pwragent", "pwragent-openai"),
  upgradeCommand: fc.option(fc.constant("brew upgrade codex"), { nil: undefined }),
}).map((input) => ({
  version: input.version,
  minimumVersion: "0.159.0",
  command: "/opt/homebrew/bin/codex",
  installer: input.installer,
  ...(input.upgradeCommand ? { upgradeCommand: input.upgradeCommand } : {}),
}));

const progress = (runtime: "codex" | "openai-codex"): fc.Arbitrary<ManagedRuntimeProgress | undefined> =>
  fc.option(fc.record({
    runtime: fc.constant(runtime),
    phase: fc.constantFrom("checking" as const, "downloading" as const, "ready" as const, "failed" as const),
    updatedAt: fc.nat(5),
  }), { nil: undefined });

const request: fc.Arbitrary<CodexRequest | undefined> = fc.option(fc.record({
  kind: fc.constantFrom("openai" as const, "custom" as const),
  startedAt: fc.constant(0),
  done: fc.boolean(),
  error: fc.option(fc.constant("Release check failed"), { nil: undefined }),
}).map(({ error, ...rest }) => ({ ...rest, ...(rest.done && error ? { error } : {}) })), { nil: undefined });

const noop = () => undefined;

const input: fc.Arbitrary<CodexUpdateInput> = fc.record({
  advisory: fc.option(advisory, { nil: undefined }),
  state,
  loaded: fc.boolean(),
  starting: fc.boolean(),
  error: fc.option(fc.constant("Homebrew is busy."), { nil: undefined }),
  installOffer: fc.constantFrom("missing" as const, "outdated" as const, undefined),
  request,
  openAiProgress: progress("openai-codex"),
  customProgress: progress("codex"),
  canCheck: fc.boolean(),
  retired: fc.uniqueArray(fc.constantFrom("run", "offer", "advisory"), { maxLength: 3 }),
}).map((parts) => {
  const { run: currentRun, offer: currentOffer } = parts.state;
  const requestProgress = parts.request?.kind === "openai"
    ? parts.openAiProgress
    : parts.request ? parts.customProgress : undefined;
  const dismissed = new Set<string>();
  if (parts.retired.includes("run") && currentRun) dismissed.add(codexUpdateRunDismissKey(currentRun.id));
  if (parts.retired.includes("offer") && currentOffer) {
    dismissed.add(codexUpdateOfferDismissKey(currentOffer.latestVersion));
  }
  if (parts.retired.includes("advisory") && parts.advisory) {
    dismissed.add(codexUpdateAdvisoryDismissKey(parts.advisory.version));
  }
  return {
    advisory: parts.advisory,
    action: codexUpdateAction({
      installer: parts.advisory?.installer,
      installOffer: parts.installOffer,
      canInstallOpenAi: true,
      canStartUserUpdate: true,
      userUpdate: {
        loaded: parts.loaded,
        canRunUpdate: currentOffer?.canRunUpdate === true,
        running: parts.starting,
      },
    }),
    user: { state: parts.state, loaded: parts.loaded, starting: parts.starting, error: parts.error },
    request: parts.request,
    settled: requestProgress?.phase === "ready" || requestProgress?.phase === "failed" ? requestProgress : undefined,
    openAiProgress: parts.openAiProgress,
    customProgress: parts.customProgress,
    waitingForIdle: false,
    dismissed,
    onUpdate: noop,
    onInstall: noop,
    ...(parts.canCheck ? { onCheck: noop } : {}),
    onCopyCommand: noop,
    onOpenReleases: noop,
    onOpenSettings: noop,
    onDismiss: noop,
  };
});

/** What `CodexUpdateSource` retires for a Dismiss, whatever the row said. */
function afterDismiss(current: CodexUpdateInput): CodexUpdateInput {
  const { run: currentRun, offer: currentOffer } = current.user.state ?? {};
  return {
    ...current,
    request: undefined,
    settled: undefined,
    user: { ...current.user, error: undefined },
    dismissed: new Set([
      ...current.dismissed,
      ...(currentRun ? [codexUpdateRunDismissKey(currentRun.id)] : []),
      ...[currentOffer?.latestVersion, currentRun?.targetVersion].flatMap((found) =>
        found ? [codexUpdateOfferDismissKey(found)] : []),
      ...(current.advisory ? [codexUpdateAdvisoryDismissKey(current.advisory.version)] : []),
    ]),
  };
}

const isActive = (current: CodexUpdateInput) =>
  current.user.state?.run !== undefined && CODEX_USER_UPDATE_ACTIVE_PHASES.has(current.user.state.run.phase);

describe("Codex update row", () => {
  it("always shows a running update, dismissed or not, and offers nothing to press", () => {
    fc.assert(fc.property(input, (current) => {
      const item = buildCodexUpdateItem(current);
      if (isActive(current)) expect(item?.state).toBe("running");
      if (item?.state === "running") {
        expect(item.strip?.tone).toBe("busy");
        expect(item.action).toBeUndefined();
        expect(item.dismiss).toBeUndefined();
        expect(item.announcement).toBeUndefined();
      }
    }));
  });

  it("offers Update only when main can run it, so Update all never starts anything else", () => {
    fc.assert(fc.property(input, (current) => {
      const item = buildCodexUpdateItem(current);
      if (item?.action?.kind !== "update") return;
      expect(item.state).toBe("offer");
      expect(current.user.state?.offer?.canRunUpdate).toBe(true);
    }));
  });

  // The last column rule: whatever is on screen can be put away, except a run.
  it("can always be dismissed unless it is running, and says what it announces", () => {
    fc.assert(fc.property(input, (current) => {
      const item = buildCodexUpdateItem(current);
      if (!item || item.state === "running") return;
      expect(item.dismiss).toBeDefined();
      expect(item.announcement).toBeTruthy();
      expect(item.strip === undefined).toBe(item.state === "offer");
    }));
  });

  it("goes away when dismissed, and stays away until something new happens", () => {
    fc.assert(fc.property(input, (current) => {
      const item = buildCodexUpdateItem(current);
      fc.pre(item?.dismiss !== undefined);
      const next = buildCodexUpdateItem(afterDismiss(current));
      // Another window's install of the too-old Codex may still be running.
      if (next) expect(next.state).toBe("running");
    }));
  });

  it("shows the run's strip from the Update click, before main answers", () => {
    fc.assert(fc.property(state, (current) => {
      fc.pre(current.offer?.canRunUpdate === true);
      const item = buildCodexUpdateItem({
        user: { state: current, loaded: true, starting: true },
        action: "none", waitingForIdle: false, dismissed: new Set(),
        onUpdate: noop, onInstall: noop, onCopyCommand: noop, onOpenReleases: noop, onOpenSettings: noop, onDismiss: noop,
      });
      expect(item?.state).toBe("running");
      if (!current.run || !CODEX_USER_UPDATE_ACTIVE_PHASES.has(current.run.phase)) {
        expect(item?.strip?.tag).toBe(current.offer!.latestVersion);
      }
    }));
  });
});

describe("Codex update row copy", () => {
  function build(patch: Partial<CodexUpdateInput>) {
    return buildCodexUpdateItem({
      user: { loaded: true, starting: false },
      action: "none", waitingForIdle: false, dismissed: new Set(),
      onUpdate: noop, onInstall: noop, onCheck: noop, onCopyCommand: noop, onOpenReleases: noop, onOpenSettings: noop, onDismiss: noop,
      ...patch,
    });
  }
  const old = (patch: Partial<DesktopCodexVersionAdvisory> = {}): DesktopCodexVersionAdvisory => ({
    version: "0.152.0",
    minimumVersion: "0.159.0",
    command: "/opt/homebrew/bin/codex",
    installer: "homebrew",
    upgradeCommand: "brew upgrade codex",
    ...patch,
  });
  const newer = (patch: Partial<NonNullable<CodexUserUpdateState["offer"]>> = {}) => ({
    loaded: true,
    starting: false,
    state: {
      offer: {
        installedVersion: "0.172.0",
        latestVersion: "0.173.0",
        installer: "bun" as const,
        upgradeCommand: "bun add -g @openai/codex@latest",
        canRunUpdate: false,
        ...patch,
      },
    },
  });

  it("shows nothing without an offer, a run or an old Codex", () => {
    expect(build({})).toBeUndefined();
  });

  it.each([
    ["runnable", newer({ canRunUpdate: true }), "update", "You have 0.172.0"],
    ["command only", newer(), "copy", "You have 0.172.0. Update in a terminal."],
    ["from an app", newer({ installer: "application", upgradeCommand: undefined }), undefined, "You have 0.172.0. Update the ChatGPT or Codex app."],
    ["unknown source", newer({ installer: "unknown", upgradeCommand: undefined }), "releases", "You have 0.172.0"],
  ] as const)("words a newer release: %s", (_case, user, kind, fact) => {
    const item = build({ user });
    expect(item).toMatchObject({ state: "offer", title: "Codex 0.173.0", fact, link: { kind: "settings" } });
    expect(item?.warning).toBeUndefined();
    expect(item?.action?.kind).toBe(kind);
  });

  it.each([
    ["Homebrew, without OpenAI's install", old(), "none", "copy", ". Update in a terminal."],
    ["replaced by OpenAI's Codex", old(), "openai-install", "install", ""],
    ["its own installer", old(), "user-update", "update", ""],
    ["an app's copy", old({ installer: "application", upgradeCommand: undefined }), "none", undefined, ". Update the ChatGPT or Codex app."],
    ["an unknown source", old({ installer: "unknown", upgradeCommand: undefined }), "none", "releases", ""],
    ["PwrAgent's own build", old({ installer: "pwragent", upgradeCommand: undefined }), "none", "check", ""],
    ["OpenAI's Codex, kept by PwrAgent", old({ installer: "pwragent-openai", upgradeCommand: undefined }), "none", undefined, ". PwrAgent updates it on its own."],
  ] as const)("words a Codex that is too old: %s", (_case, advised, action, kind, hint) => {
    const item = build({ advisory: advised, action });
    expect(item).toMatchObject({
      state: "offer",
      warning: true,
      title: "Codex is out of date",
      fact: `0.152.0 is too old for GPT-6.1-Sol${hint}`,
    });
    expect(item?.action?.kind).toBe(kind);
  });

  it("offers nothing to press until main says whether the installer can run", () => {
    // Copy would turn into Update under the pointer.
    expect(build({ advisory: old(), user: { loaded: false, starting: false } })?.action).toBeUndefined();
  });

  it("returns as an ordinary offer for a newer release, once the warning was dismissed", () => {
    const dismissed = new Set([codexUpdateAdvisoryDismissKey("0.152.0"), codexUpdateOfferDismissKey("0.173.0")]);
    expect(build({ advisory: old(), user: newer(), dismissed })).toBeUndefined();
    const later = build({ advisory: old(), user: newer({ latestVersion: "0.174.0" }), dismissed });
    expect(later).toMatchObject({ title: "Codex 0.174.0" });
    expect(later?.warning).toBeUndefined();
  });

  it("says which installer has nothing newer", () => {
    const item = build({
      user: {
        loaded: true,
        starting: false,
        state: {
          run: {
            id: 1, phase: "unchanged", installer: "homebrew", fromVersion: "0.172.0",
            targetVersion: "0.173.0", toVersion: "0.172.0", startedAt: 1, updatedAt: 2,
          },
        },
      },
    });
    expect(item).toMatchObject({
      state: "unchanged",
      strip: {
        tone: "notice",
        eyebrow: "Codex not updated",
        tag: "0.173.0",
        line: "Homebrew has no Codex 0.173.0 yet. Try again later.",
      },
    });
    expect(item?.strip?.steps?.map((step) => step.state)).toEqual(["done", "failed", "todo"]);
  });
});

describe("Codex update strip", () => {
  // The strip is one height from the click to the outcome: every line but a
  // failure's own error is reserved from the start, and the reserve does not
  // depend on the phase (the version found only arrives at the end).
  it("reserves every line a run can show from its first phase", () => {
    fc.assert(fc.property(run, (current) => {
      const first = buildCodexUpdateStrip({ ...current, phase: "updating", toVersion: undefined, error: undefined });
      const strip = buildCodexUpdateStrip(current);
      expect(strip.reservedLines).toEqual(first.reservedLines);
      if (current.phase !== "failed") expect(first.reservedLines).toContain(strip.line);
      expect(strip.steps.map((step) => step.key)).toEqual(["updating", "verifying", "restarting"]);
    }));
  });

  it("marks one step running while active and the failing step when a run fails", () => {
    fc.assert(fc.property(run, (current) => {
      const states = buildCodexUpdateStrip(current).steps.map((step) => step.state);
      const count = (state: string) => states.filter((entry) => entry === state).length;
      if (CODEX_USER_UPDATE_ACTIVE_PHASES.has(current.phase)) {
        expect(count("now")).toBe(1);
        expect(states[["updating", "verifying", "restarting"].indexOf(current.phase)]).toBe("now");
      } else {
        expect(count("now")).toBe(0);
      }
      if (current.phase === "succeeded") expect(states).toEqual(["done", "done", "done"]);
      if (current.phase === "failed") {
        expect(count("failed")).toBe(1);
        expect(states[["updating", "verifying", "restarting"].indexOf(current.failedPhase ?? "updating")]).toBe("failed");
      }
    }));
  });
});
