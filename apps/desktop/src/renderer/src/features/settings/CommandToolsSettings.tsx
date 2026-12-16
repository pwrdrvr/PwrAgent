import { FORGE_PRODUCTS, type ForgeKind, type ForgeCli } from "@pwragent/shared/forge-product";
import {
  resolveForgeHostRows,
  toggleForgeHostSelection,
  type ForgeHostDiscoverySnapshot,
  type ForgeHostSelectionMode,
} from "@pwragent/shared/forge-hosts";
import { FORGE_SETTINGS } from "./forge-settings";
import { useCallback, useEffect, useRef, useState } from "react";
import type {
  DesktopCodeSignature,
  DesktopGitDiscoveryCandidate,
  DesktopGitRuntimeChoice,
  DesktopGhDiscoveryCandidate,
  DesktopSettingsSnapshot,
} from "@pwragent/shared/contracts/settings";
import type { GhStatus } from "@pwragent/shared/contracts/navigation";
import {
  GIT_LFS_UNAVAILABLE_REASON,
  isValidatedDiscoveryCandidate,
} from "@pwragent/shared/contracts/settings";
import type { DesktopApi } from "../../lib/desktop-api";
import { copyText } from "../../lib/copy-text";
import { GitHubIcon, GitLabIcon, GitIcon } from "../../icons";
import { SettingsCopyValue } from "./SettingsCopyValue";
import { GitHubCliSetup, isGhVersionTooOldForAttachments } from "./github-cli-setup";
import {
  SegmentedField,
  SettingsField,
  SettingsSection,
  type SettingsChipTone,
  ToggleField,
} from "./SettingsLayout";
import {
  SettingsPathRow,
  type SettingsPathRowChip,
} from "./SettingsPathRow";
import { codeSignatureChip } from "./code-signature-chip";
import { useCodeSignatures } from "./useCodeSignatures";
import { ManagedGitUpdates } from "./ManagedGitUpdates";
import { MANAGED_GIT_BUILD_TRACK_SUB, managedGitTrackOptions } from "./managed-git-updates-copy";
import {
  commandDiscoveryFailureDetail as sharedCommandDiscoveryFailureDetail,
  describeCommandDiscoveryFailure as describeSharedCommandDiscoveryFailure,
} from "./command-discovery-failure";

/** Every configured CLI must have a deliberate brand mark. */
const FORGE_CLI_ICONS = { gh: GitHubIcon, glab: GitLabIcon } satisfies Record<ForgeCli, typeof GitHubIcon>;

/**
 * The `git` and `gh` sections of Settings.
 *
 * Rendered by BOTH panes that have a claim on them, from this one module:
 *
 * - **Applications**, because "which programs do you run, from where, and
 *   at what version" is the question that pane answers, and answering it
 *   for the editor and the terminal but not for the two command line
 *   tools left it half-done.
 * - **Git**, because that is where an operator lands from a git or GitHub
 *   failure, and making them leave to repair it would be worse than the
 *   duplication.
 *
 * They are the same live component over the same config keys, so the two
 * panes cannot drift: a selection made on one is already made on the
 * other. That is the whole reason this is a module and not a copy.
 */
const XCODE_LICENSE_REMEDIATION_COMMAND = "sudo xcodebuild -license";

export function GitToolSection(props: {
  desktopApi?: DesktopApi;
  saving: boolean;
  snapshot: DesktopSettingsSnapshot;
  onRefresh: () => Promise<void>;
  onSaveGitPath: (path: string) => Promise<void>;
}) {
  const desktopApi = props.desktopApi;
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const [trackError, setTrackError] = useState<string | undefined>(undefined);
  const discovery = props.snapshot.applications.git.discovery;
  const gitPath = props.snapshot.applications.git.path;
  const envForced = gitPath.source === "env";
  const selected = discovery.candidates.find((candidate) => candidate.selected);
  const hasWorkingGit = discovery.candidates.some((candidate) => candidate.executable);
  const configuredCommand = gitPath.value.trim();
  const visibleCandidates = discovery.candidates.filter(
    (candidate) =>
      candidate.executable
      // The bundled row is the default and the only way back to it.
      || candidate.source === "bundled"
      // A download that failed a check says so on its own row.
      || candidate.source === "managed"
      || candidate.selected
      // Installed but blocked on something the operator can fix. The bundle
      // always works, so without these a Homebrew git lacking git-lfs would
      // vanish from the list with nothing saying why.
      || isXcodeLicenseCandidate(candidate)
      || isGitLfsUnavailableCandidate(candidate)
      // The operator's own choice always stays on screen. Filtering it out
      // with the rest of the broken candidates is how a selection that has
      // stopped working becomes invisible: the pane would show some other
      // git as "In use" with nothing saying a different one is configured,
      // and no row to clear.
      || candidate.command === configuredCommand
      || !hasWorkingGit,
  );
  // Only the git PwrAgent runs can make the license its problem. An
  // unselected Apple git says so on its own row.
  const xcodeLicenseCandidate =
    selected && isXcodeLicenseCandidate(selected) ? selected : undefined;
  const selectedFailure =
    selected && !selected.executable && !xcodeLicenseCandidate
      ? describeSelectedGitFailure(selected)
      : undefined;
  // Only the bundle carries its own Git LFS, so only it can set Git LFS up in
  // a repository whose owner has no git-lfs of their own.
  const lfsMissingOutsidePwrAgent =
    selected?.source === "bundled" && discovery.installedLfs === false;
  const pill = describeGitStatusPill(describeGitCommandState(discovery));
  // Mirrors the gh field: the tag says how the choice was *made*, not which
  // location won. Where it came from is already the row's title.
  const sourceLabel = gitPath.source === "default" ? "bundled" : gitPath.source;
  const signatures = useCodeSignatures(
    desktopApi,
    visibleCandidates.map((candidate) => candidate.command),
  );

  const refresh = async (): Promise<void> => {
    setLoading(true);
    setError(undefined);
    try {
      // The projection refresh alone would re-render the memoized startup
      // probe, so "Re-check" has to ask for a real re-probe.
      if (desktopApi?.refreshGitDiscovery) {
        await desktopApi.refreshGitDiscovery();
      }
      await props.onRefresh();
    } catch (caught) {
      // Every caller reaches this through `void`, so an uncaught rejection
      // here is invisible: the spinner clears, the rows do not change, and
      // the operator is told nothing. Mirrors the gh section's `load`.
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setLoading(false);
    }
  };

  const saveGitPath = async (path: string): Promise<void> => {
    setError(undefined);
    try {
      await props.onSaveGitPath(path);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
      return;
    }
    await refresh();
  };

  const selectGitRuntime = async (choice: DesktopGitRuntimeChoice): Promise<void> => {
    if (!desktopApi?.managedGitAction) {
      await saveGitPath(choice.kind === "path" ? choice.path : "");
      return;
    }
    setError(undefined);
    setLoading(true);
    try {
      // One write for the path, the downloaded release and what Roll back
      // returns to; a downloaded release is verified again first.
      const response = await desktopApi.managedGitAction({ action: "select", choice });
      if (response.error) setError(response.error);
      await props.onRefresh();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setLoading(false);
    }
  };

  const selectCandidate = (candidate: DesktopGitDiscoveryCandidate): void => {
    // Choosing the bundle clears the override rather than pinning the
    // bundle's path, which moves whenever the app does.
    void selectGitRuntime(
      candidate.source === "bundled"
        ? { kind: "bundled" }
        : candidate.source === "managed" && candidate.generation
          ? { kind: "managed", generation: candidate.generation }
          : { kind: "path", path: candidate.command },
    );
  };

  return (
    <SettingsSection
      eyebrow="Git"
      sectionId="git"
      title="Git"
      description={
        <>
          PwrAgent uses its bundled <code>git</code> and Git LFS to inspect
          repositories and create worktrees for new threads. Pick an installed
          git below to use it instead.
        </>
      }
    >
      <div className="settings-fields">
        <SettingsField
          layout="trailing"
          label="Command status"
          sub="Checks the git command PwrAgent will use for repository and worktree operations."
          source={sourceLabel}
          facts={
            selected?.command || selected?.version || selected?.lfsVersion ? (
              <>
                {selected?.command ? (
                  <span>Path: <code>{selected.command}</code></span>
                ) : null}
                {selected?.version ? (
                  <span>Version: <code>{selected.version}</code></span>
                ) : null}
                {selected?.lfsVersion ? (
                  <span>Git LFS: <code>{selected.lfsVersion}</code></span>
                ) : null}
              </>
            ) : undefined
          }
          actions={
            selectedFailure || lfsMissingOutsidePwrAgent || xcodeLicenseCandidate ? (
              <>
                {selectedFailure ? (
                  <span className="settings-pathrow__path settings-gh-status__reason settings-error">
                    {selectedFailure}
                  </span>
                ) : null}
                {lfsMissingOutsidePwrAgent ? (
                  <span className="settings-pathrow__path settings-gh-status__reason settings-warning">
                    PwrAgent found no git-lfs on your own PATH. In a repository
                    where PwrAgent sets Git LFS up, <code>git push</code> from
                    your own terminal may fail until Git LFS is installed.
                  </span>
                ) : null}
                {xcodeLicenseCandidate ? (
                  <div className="settings-gh-status">
                    <span className="settings-pathrow__path settings-error">
                      Apple&apos;s Git at <code>{xcodeLicenseCandidate.command}</code>{" "}
                      is blocked by the Xcode license check.
                    </span>
                    <span className="settings-pathrow__path">
                      Run this in Terminal, then follow the prompts:
                    </span>
                    <span className="settings-pathrow__path">
                      <code>{XCODE_LICENSE_REMEDIATION_COMMAND}</code>
                    </span>
                    <div className="settings-inline-actions">
                      <button
                        className="button button--secondary"
                        type="button"
                        onClick={() =>
                          void copyText(
                            XCODE_LICENSE_REMEDIATION_COMMAND,
                            props.desktopApi,
                          )
                        }
                      >
                        Copy command
                      </button>
                    </div>
                  </div>
                ) : null}
              </>
            ) : undefined
          }
          control={
            <div className="settings-status-control">
              <span className={`settings-pill settings-pill--${pill.tone}`}>
                {pill.label}
              </span>
              <button
                className="button button--secondary"
                disabled={loading || props.saving}
                type="button"
                onClick={() => void refresh()}
              >
                {loading ? "Checking…" : "Re-check"}
              </button>
            </div>
          }
        />
        <SettingsField
          layout="stacked"
          label="Available paths"
          sub={
            hasWorkingGit
              ? "Bundled with PwrAgent or found on this machine. An installed git needs Git LFS to be selectable."
              : "No working git executable was found. These are the paths PwrAgent checked."
          }
          source={envForced ? "env override active" : undefined}
          error={error}
          control={
            <div
              className="settings-paths"
              aria-label="Git discovery"
              role="group"
            >
              {visibleCandidates.length === 0 ? (
                <p className="settings-empty">No git candidates found.</p>
              ) : (
                visibleCandidates.map((candidate) => (
                  <GitCandidateRow
                    key={`${candidate.source}:${candidate.command}`}
                    candidate={candidate}
                    disabled={props.saving || loading || envForced}
                    signature={signatures.get(candidate.command)}
                    onSelect={() => selectCandidate(candidate)}
                  />
                ))
              )}
              {envForced ? (
                <p className="settings-empty">
                  PWRAGENT_GIT_PATH is set, so it wins over anything chosen
                  here. Unset it to choose a git in Settings.
                </p>
              ) : null}
            </div>
          }
        />
        {props.snapshot.applications.git.managed?.supported && desktopApi?.managedGitAction ? (
          <SegmentedField
            label="Build track"
            sub={MANAGED_GIT_BUILD_TRACK_SUB}
            disabled={props.saving || loading || props.snapshot.applications.git.managed.installing !== undefined}
            error={trackError}
            options={managedGitTrackOptions(props.snapshot.applications.git.managed)}
            value={props.snapshot.applications.git.managed.track}
            onChange={async (track) => {
              setTrackError(undefined);
              // Writes the track only: what Updates offers changes, the Git
              // in use does not, and nothing downloads.
              const response = await desktopApi.managedGitAction?.({ action: "track", track });
              if (response?.error) setTrackError(response.error);
              await props.onRefresh();
            }}
          />
        ) : null}
        {props.snapshot.applications.git.managed?.supported ? (
          <SettingsField
            layout="stacked"
            label="Updates"
            sub="Newer PwrDrvr builds of Git and Git LFS. Each download is checked against its published checksum and signature before you can use it."
            control={
              <ManagedGitUpdates
                desktopApi={desktopApi}
                managed={props.snapshot.applications.git.managed}
                envForced={envForced}
                manualPathSelected={configuredCommand.length > 0}
                disabled={props.saving || loading}
                onRefresh={async (rescan) => {
                  if (rescan && desktopApi?.refreshGitDiscovery) await desktopApi.refreshGitDiscovery();
                  await props.onRefresh();
                }}
              />
            }
          />
        ) : null}
        <SettingsField
          layout="trailing"
          label="Manual path"
          sub="Pick a git executable outside the discovered locations."
          control={
            <div className="settings-inline-actions">
              <button
                className="button button--secondary"
                disabled={
                  props.saving || envForced || !desktopApi?.pickGitCommand
                }
                type="button"
                onClick={() => {
                  void (async () => {
                    if (!desktopApi?.pickGitCommand) return;
                    setError(undefined);
                    const result = await desktopApi.pickGitCommand();
                    if (result.canceled) return;
                    if (result.error || !result.path) {
                      setError(result.error ?? "No git path was selected.");
                      return;
                    }
                    await selectGitRuntime({ kind: "path", path: result.path });
                  })();
                }}
              >
                Choose…
              </button>
            </div>
          }
        />
      </div>
    </SettingsSection>
  );
}

export function GhToolSection(props: {
  desktopApi?: DesktopApi;
  provider?: ForgeKind;
  saving: boolean;
  snapshot: DesktopSettingsSnapshot;
  /** GitLab only: persist the host the connection check probes. */
  onSaveHost?: (host: string) => Promise<void>;
  onSaveHostSelection?: (selection: { hostSelection: ForgeHostSelectionMode; allowedHosts: string[] }) => Promise<void>;
  onSaveEnabled: (enabled: boolean) => Promise<void>;
  onSaveGhPath: (path: string) => Promise<void>;
  /** Publishes this section's status so the settings nav can show the same
   *  state without probing a second time. */
  onStatusChange?: (status: GhStatus | undefined) => void;
}) {
  const provider = props.provider ?? "github";
  const product = FORGE_PRODUCTS[provider];
  const settings = FORGE_SETTINGS[provider];
  const { cli, label, changeRequest: request, configurableHost } = product;
  const desktopApi = props.desktopApi;
  // The host has to come from config, not component state. It is only ever
  // touched by self-managed operators, and an unpersisted field sent them
  // back to gitlab.com — a host they may have no account on — on every
  // remount, which then reported a red "Not signed in" for the wrong server.
  // GitLab only. Reading this for the GitHub instance too put glab's host in
  // `load`'s dependency list for both, so editing the GitLab host re-probed
  // GitHub and flashed its pill back to "Checking…".
  const application = props.snapshot.applications[cli];
  const hostSetting = application && "host" in application ? application.host : undefined;
  const configuredHost = configurableHost
    ? hostSetting?.value.trim() || product.saasHost
    : product.saasHost;
  const [host, setHost] = useState(configuredHost);
  useEffect(() => {
    setHost(configuredHost);
  }, [configuredHost]);
  const onStatusChangeRef = useRef(props.onStatusChange);
  useEffect(() => {
    onStatusChangeRef.current = props.onStatusChange;
  });
  const getStatus = desktopApi?.[settings.statusMethod];
  const discoverHosts = desktopApi?.discoverForgeHosts;
  const pickCommand = desktopApi?.[settings.pickMethod];
  const [status, setStatus] = useState<GhStatus | undefined>(undefined);
  const [hostDiscovery, setHostDiscovery] = useState<ForgeHostDiscoverySnapshot | undefined>(undefined);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const gh = application
    ?? {
      enabled: { value: false, source: "default" as const },
      path: { value: "", source: "default" as const },
      discovery: { candidates: [] },
    };
  const hostSelectionMode: ForgeHostSelectionMode =
    application && "hostSelection" in application && application.hostSelection
      ? application.hostSelection.value
      : "all";
  const allowedHosts: string[] =
    application && "allowedHosts" in application && application.allowedHosts
      ? application.allowedHosts.value
      : [];
  const envForced = gh.path.source === "env";
  const enabled = gh.enabled.value;
  const discovery = status?.discovery ?? gh.discovery;
  const candidates = discovery.candidates;
  const installCommand = desktopApi?.platform === "darwin"
    ? product.install?.darwin
    : desktopApi?.platform === "win32"
      ? product.install?.win32
      : undefined;

  const load = useCallback(
    async (recheck: boolean) => {
      if (!enabled) {
        setStatus(undefined);
        setHostDiscovery(undefined);
        onStatusChangeRef.current?.(undefined);
        return;
      }
      if (!getStatus) return;
      setLoading(true);
      setError(undefined);
      // Drop the previous host's verdict before probing a new one. Holding
      // it would show "Connected" under a host that has not been checked.
      setStatus(undefined);
      onStatusChangeRef.current?.(undefined);
      try {
        const [next, hosts] = await Promise.all([
          getStatus({ recheck, ...(configurableHost ? { host } : {}) }),
          discoverHosts
            ? discoverHosts({ provider, recheck }).catch(() => undefined)
            : Promise.resolve(undefined),
        ]);
        setStatus(next);
        if (hosts) setHostDiscovery(hosts);
        onStatusChangeRef.current?.(next);
      } catch (caught) {
        setError(caught instanceof Error ? caught.message : String(caught));
      } finally {
        setLoading(false);
      }
    },
    [enabled, getStatus, discoverHosts, provider, host, configurableHost],
  );

  useEffect(() => {
    void load(false);
  }, [load]);

  const extraKnownHosts = provider === "gitlab"
    ? (hostSetting?.value.trim() ? [hostSetting.value.trim()] : [])
    : (props.snapshot.git?.githubEnterpriseHosts?.value ?? []);
  const hostRows = resolveForgeHostRows({
    kind: provider,
    config: { mode: hostSelectionMode, allowedHosts },
    discovered: hostDiscovery?.hosts ?? [],
    extraKnownHosts,
  });

  const pill = describeGhStatusPill(status, enabled);
  const signatures = useCodeSignatures(
    desktopApi,
    candidates.map((candidate) => candidate.command),
  );
  const selected = discovery.candidates.find((candidate) => candidate.selected);
  const resolvedCommand = selected?.command ?? discovery.selectedCommand;
  const signInExecutable = resolvedCommand ?? cli;
  const signInCommand = [
    // PowerShell needs the call operator only for a quoted path.
    desktopApi?.platform === "win32" && needsTerminalQuoting(signInExecutable)
      ? "&"
      : undefined,
    quoteTerminalArgument(signInExecutable, desktopApi?.platform),
    "auth",
    "login",
    // `gh auth login` defaults to github.com and prompts for anything else;
    // glab has no default, so its host is always explicit.
    ...(configurableHost
      ? ["--hostname", quoteTerminalArgument(host, desktopApi?.platform)]
      : []),
  ].filter((part) => part !== undefined).join(" ");
  const resolvedVersion = selected?.version;
  const ghNeedsUpgrade = provider === "github"
    && Boolean(selected && isValidatedDiscoveryCandidate(selected))
    && isGhVersionTooOldForAttachments(resolvedVersion);
  const ghNeedsInstall = provider === "github"
    && !candidates.some(isValidatedDiscoveryCandidate);
  const sourceLabel = gh.path.source === "default" ? "auto" : gh.path.source;
  const saveGhPath = async (path: string): Promise<void> => {
    try {
      await props.onSaveGhPath(path);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
      return;
    }
    await load(true);
  };

  return (
    <SettingsSection
      eyebrow="Git"
      sectionId={provider}
      chip={enabled ? "On" : "Off"}
      chipKind={enabled ? settingsChipToneForPill(pill.tone) : "default"}
      title={`${label} CLI (${cli})`}
      description={
        <>
          PwrAgent uses <code>{cli}</code> to read {request} status for thread
          chips. It never opens, comments on, or merges one.
        </>
      }
    >
      <div className="settings-fields">
        <ToggleField
          checked={enabled}
          disabled={props.saving}
          label={`Read ${request} status from ${label}`}
          sub={
            gh.enabled.source === "default"
              ? `On by default because ${cli} was found on this machine. Turn it off to stop every ${label} check, including the one below.`
              : `Turn this off to stop every ${label} check, including the one below.`
          }
          source={gh.enabled.source === "default" ? "auto" : gh.enabled.source}
          onChange={(next) => props.onSaveEnabled(next)}
        />
        {configurableHost ? (
          <SettingsField
            layout="trailing"
            label={`${label} host`}
            sub="The host this check probes. Merge request status follows each thread's own remote."
            source={
              hostSetting?.source === "env"
                ? "env override active"
                : undefined
            }
            control={
              <input
                className="settings-input"
                aria-label={`${label} host`}
                key={configuredHost}
                defaultValue={configuredHost}
                placeholder={product.saasHost}
                spellCheck={false}
                onKeyDown={(event) => {
                  if (event.key === "Enter") event.currentTarget.blur();
                }}
                onBlur={(event) => {
                  const next = event.currentTarget.value.trim().toLowerCase();
                  if (next === configuredHost) return;
                  setHost(next || product.saasHost);
                  void props.onSaveHost?.(next);
                }}
              />
            }
          />
        ) : null}
        {enabled && hostRows.length > 0 ? (
          <SettingsField
            layout="stacked"
            label="Discovered hosts"
            sub={
              hostSelectionMode === "all"
                ? `All hosts signed in to ${cli} are checked automatically. Turn a host off to choose hosts individually.`
                : `Only selected hosts are checked. New hosts signed in to ${cli} stay off until you turn them on.`
            }
            control={
              <div
                role="list"
                aria-label={`${label} hosts`}
                className="settings-fields settings-enterprise-host-list"
              >
                {hostRows.map((row) => (
                  <div role="listitem" key={row.host}>
                    <SettingsField
                      layout="trailing"
                      label={row.host}
                      sub={
                        <>
                          <span className={`settings-pill settings-pill--${row.discovered ? "ok" : "neutral"}`}>
                            {row.discovered ? "Signed in" : "Saved"}
                          </span>
                          {row.activeLogin ? <span> as <strong>{row.activeLogin}</strong></span> : null}
                          {row.scopes?.length ? <span> · Scopes: {row.scopes.join(", ")}</span> : null}
                          {row.environmentToken ? <span> · Token from {row.environmentToken}</span> : null}
                        </>
                      }
                      control={
                        <label className={`settings-switch settings-enterprise-host-switch${row.enabled ? " is-on" : ""}${props.saving || !props.onSaveHostSelection ? " is-locked" : ""}`}>
                          <input
                            type="checkbox"
                            role="switch"
                            checked={row.enabled}
                            aria-label={`Check ${request} status on ${row.host}`}
                            aria-disabled={props.saving || !props.onSaveHostSelection || undefined}
                            onChange={(event) => {
                              if (props.saving || !props.onSaveHostSelection) return;
                              const next = toggleForgeHostSelection({
                                kind: provider,
                                config: { mode: hostSelectionMode, allowedHosts },
                                discovered: hostDiscovery?.hosts ?? [],
                                host: row.host,
                                enabled: event.currentTarget.checked,
                                extraKnownHosts,
                              });
                              void props.onSaveHostSelection({
                                hostSelection: next.mode,
                                allowedHosts: next.allowedHosts,
                              });
                            }}
                          />
                          <span aria-hidden="true" className="settings-switch__track"><span className="settings-switch__thumb" /></span>
                        </label>
                      }
                    />
                  </div>
                ))}
              </div>
            }
          />
        ) : null}
        <SettingsField
          layout="trailing"
          label="Connection status"
          sub={`Checks the selected ${cli} path, login, and read permissions.`}
          source={sourceLabel}
          facts={
            resolvedCommand || resolvedVersion || status?.account
              || (status?.installed && status.scopes.length > 0) ? (
              <>
                {resolvedCommand ? <span>Path: <code>{resolvedCommand}</code></span> : null}
                {resolvedVersion ? <span>Version: <code>{resolvedVersion}</code></span> : null}
                {status?.account ? (
                  <span>Signed in as <strong>{status.account}</strong></span>
                ) : null}
                {status?.installed && status.scopes.length > 0 ? (
                  <span>Scopes: {status.scopes.join(", ")}</span>
                ) : null}
              </>
            ) : undefined
          }
          actions={
            status?.reason || error ? (
              <>
                {status?.reason ? (
                  <span className="settings-pathrow__path settings-gh-status__reason">
                    {status.reason}
                  </span>
                ) : null}
                {error ? (
                  <span className="settings-pathrow__path settings-error">{error}</span>
                ) : null}
              </>
            ) : undefined
          }
          control={
            <div className="settings-status-control">
              <span
                className={`settings-pill settings-pill--${pill.tone}`}
                aria-live="polite"
              >
                {pill.label}
              </span>
              {enabled ? (
                <button
                  className="button button--secondary"
                  disabled={loading || !getStatus}
                  type="button"
                  onClick={() => void load(true)}
                >
                  {loading ? "Checking…" : "Re-check"}
                </button>
              ) : null}
            </div>
          }
        />
        {ghNeedsUpgrade || ghNeedsInstall ? (
          <GitHubCliSetup
            desktopApi={desktopApi}
            upgrade={ghNeedsUpgrade}
            version={resolvedVersion}
          />
        ) : null}
        {status?.installed && !status.loggedIn ? (
          <SettingsField
            layout="trailing"
            label={`Sign in to ${label}`}
            sub={`Run in ${terminalName(desktopApi?.platform)}, follow the sign-in prompts, then click Re-check.`}
            control={
              <SettingsCopyValue
                value={signInCommand}
                desktopApi={desktopApi}
                label={`${label} sign-in command`}
              />
            }
            actions={
              <a
                className="button button--secondary"
                href={product.signInGuide}
                target="_blank"
                rel="noreferrer"
              >
                Open sign-in guide
              </a>
            }
          />
        ) : null}
        {product.install && status && !status.installed ? (
          <SettingsField
            layout="trailing"
            label={`Install ${label} CLI`}
            sub={installCommand
              ? `Run in ${desktopApi?.platform === "darwin" ? "Terminal with Homebrew installed" : "PowerShell with WinGet installed"}, then click Re-check.`
              : "Choose the installation method for your system, then click Re-check."}
            control={
              installCommand ? (
                <SettingsCopyValue
                  value={installCommand}
                  desktopApi={desktopApi}
                  label={`${label} CLI install command`}
                />
              ) : (
                <InstallGuideLink href={product.install.guide} />
              )
            }
            actions={
              installCommand ? (
                <InstallGuideLink href={product.install.guide} />
              ) : undefined
            }
          />
        ) : null}
        {gh.path.value.trim() || envForced ? (
          <SettingsField
            layout="stacked"
            label="Discovery mode"
            sub={`Clear the override and use the first discovered ${cli} candidate.`}
            source={envForced ? "env override active" : "config"}
            control={
              <SettingsPathRow
                title="Auto discovery"
                chips={[{ label: "default", tone: "muted" }]}
                selected={false}
                disabled={props.saving || envForced}
                useLabel="Auto"
                onUse={() => void saveGhPath("")}
              />
            }
          />
        ) : null}
        <SettingsField
          layout="stacked"
          label="Available paths"
          sub={
            candidates.some((candidate) => candidate.executable)
              ? "Detected on this machine. The selected path is used."
              : `No executable ${cli} was found. These are the paths PwrAgent checked.`
          }
          control={
            <div
              className="settings-paths"
              aria-label={`${label} CLI discovery`}
              role="group"
            >
              {candidates.length === 0 ? (
                <p className="settings-empty">No {cli} candidates found.</p>
              ) : (
                candidates.map((candidate) => (
                  <GhCandidateRow
                    cli={cli}
                    key={`${candidate.source}:${candidate.command}`}
                    candidate={candidate}
                    disabled={props.saving || envForced}
                    signature={signatures.get(candidate.command)}
                    onSelect={(command) => void saveGhPath(command)}
                  />
                ))
              )}
            </div>
          }
        />
        <SettingsField
          layout="trailing"
          label="Manual path"
          sub={`Pick a ${cli} executable outside the discovered locations.`}
          control={
            <div className="settings-inline-actions">
              <button
                className="button button--secondary"
                disabled={props.saving || envForced || !pickCommand}
                type="button"
                onClick={() => {
                  void (async () => {
                    if (!pickCommand) return;
                    setError(undefined);
                    const result = await pickCommand();
                    if (result.canceled) return;
                    if (result.error || !result.path) {
                      setError(result.error ?? `No ${cli} path was selected.`);
                      return;
                    }
                    await saveGhPath(result.path);
                  })();
                }}
              >
                Choose…
              </button>
            </div>
          }
        />
      </div>
    </SettingsSection>
  );
}

/**
 * One git candidate.
 *
 * The title is the **provenance**, not the path. Every row in this list is
 * `git`, so what the operator is actually choosing between is Homebrew and
 * Apple — which the old layout put in a 10-px chip while the 13-px title
 * carried the path that every row nearly duplicates.
 */
function GitCandidateRow(props: {
  candidate: DesktopGitDiscoveryCandidate;
  disabled?: boolean;
  signature?: DesktopCodeSignature;
  onSelect: () => void;
}) {
  const candidate = props.candidate;
  const failureLabel = describeCommandDiscoveryFailure(candidate.failureReason);
  const source = describeGitCandidateSource(candidate.source);
  const xcodeLicense = isXcodeLicenseCandidate(candidate);
  const chips: SettingsPathRowChip[] = [];
  const signatureChip = codeSignatureChip(props.signature);
  if (signatureChip) {
    chips.push(signatureChip);
  }
  if (!candidate.executable && candidate.source === "managed") {
    // A downloaded release that failed a check is never run.
    chips.push({
      key: "state",
      label: "Failed check",
      tone: "err",
      title: candidate.failureReason,
    });
  } else if (!candidate.executable) {
    chips.push({
      key: "state",
      label: failureLabel ?? "Unavailable",
      tone: xcodeLicense ? "warn" : "err",
      title: xcodeLicense
        ? `Run ${XCODE_LICENSE_REMEDIATION_COMMAND} in Terminal to accept the Xcode license.`
        : isGitLfsUnavailableCandidate(candidate)
          ? "Install Git LFS for this git to select it."
          : undefined,
    });
  }

  const detail = commandDiscoveryFailureDetail(
    candidate.failureReason ?? candidate.versionFailureReason,
  );

  return (
    <SettingsPathRow
      icon={<GitIcon size={18} />}
      title={source}
      meta={
        candidate.version && candidate.lfsVersion
          ? `${candidate.version} · LFS ${candidate.lfsVersion}`
          : candidate.version
      }
      path={detail ?? candidate.command}
      pathIsDetail={Boolean(detail)}
      chips={chips}
      selected={candidate.selected}
      selectedLabel="In use"
      selectLabel={`Use ${source} git at ${candidate.command}`}
      disabled={props.disabled || !candidate.executable}
      onSelect={candidate.executable ? props.onSelect : undefined}
    />
  );
}

/** One gh candidate. Same grammar as the git row — see `GitCandidateRow`. */
function GhCandidateRow(props: {
  cli?: ForgeCli;
  candidate: DesktopGhDiscoveryCandidate;
  disabled?: boolean;
  signature?: DesktopCodeSignature;
  onSelect: (command: string) => void;
}) {
  const candidate = props.candidate;
  const ForgeIcon = FORGE_CLI_ICONS[props.cli ?? "gh"];
  const unavailableLabel = describeCommandDiscoveryFailure(candidate.failureReason);
  // `executable` comes from fs.access(X_OK), which succeeds for any existing
  // file on Windows, so an sh shim scores true. Gate on the same predicate
  // the main process selects with.
  const usable = isValidatedDiscoveryCandidate(candidate);
  const source = describeGhCandidateSource(candidate.source);
  const chips: SettingsPathRowChip[] = [];
  const signatureChip = codeSignatureChip(props.signature);
  if (signatureChip) {
    chips.push(signatureChip);
  }
  if (!usable) {
    // Only a real version belongs in the version slot. Routing a failure
    // label through here produced rows reading "Launch failed" next to
    // "Available"; the reason rides the detail line instead.
    chips.push({
      key: "state",
      label: unavailableLabel ?? "Unavailable",
      tone: "err",
    });
  } else if ((props.cli ?? "gh") === "gh" && isGhVersionTooOldForAttachments(candidate.version)) {
    chips.push({
      key: "attachments",
      label: "No PR attachments",
      tone: "warn",
      title: "Image and video attachments require GitHub CLI 2.99.0 or newer.",
    });
  }

  const detail = commandDiscoveryFailureDetail(
    candidate.failureReason ?? candidate.versionFailureReason,
  );

  return (
    <SettingsPathRow
      icon={<ForgeIcon size={18} />}
      title={source}
      meta={usable ? candidate.version : undefined}
      path={detail ?? candidate.command}
      pathIsDetail={Boolean(detail)}
      chips={chips}
      selected={candidate.selected}
      selectedLabel="In use"
      selectLabel={`Use ${source} ${props.cli ?? "gh"} at ${candidate.command}`}
      disabled={props.disabled || !usable}
      onSelect={usable ? () => props.onSelect(candidate.command) : undefined}
    />
  );
}

/**
 * Shell-safe rendering of one argument.
 *
 * Paths and hosts are operator input, so anything outside this allowlist is
 * quoted. Everything inside it is left bare on purpose: a displayed command
 * is only useful if the operator trusts it enough to paste, and
 * `'glab' auth login --hostname 'gitlab.com'` reads like something already
 * went wrong. PowerShell escapes an apostrophe by doubling it; POSIX shells
 * close the string, emit an escaped quote, and reopen.
 */
function quoteTerminalArgument(value: string, platform?: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(value)) return value;
  return "'" + (platform === "win32"
    ? value.replaceAll("'", "''")
    : value.replaceAll("'", "'\"'\"'")) + "'";
}

/** What to call the place the operator pastes the command, per platform. */
function terminalName(platform?: string): string {
  if (platform === "win32") return "PowerShell";
  if (platform === "darwin") return "Terminal";
  return "a terminal";
}

/** True when `quoteTerminalArgument` would wrap this value. */
function needsTerminalQuoting(value: string): boolean {
  return !/^[A-Za-z0-9_@%+=:,./-]+$/.test(value);
}

/**
 * The state of the git PwrAgent will run. The Git card's pill and the
 * settings nav row both read this, so they cannot disagree: when each
 * derived its own, a license-blocked Apple git nobody had selected turned
 * the pill amber over a green nav dot.
 */
export type GitCommandState = "available" | "xcode-license" | "unavailable";

export function describeGitCommandState(
  discovery: DesktopSettingsSnapshot["applications"]["git"]["discovery"],
): GitCommandState {
  const selected = discovery.candidates.find((candidate) => candidate.selected);
  if (selected?.executable) return "available";
  if (selected && isXcodeLicenseCandidate(selected)) return "xcode-license";
  return "unavailable";
}

function describeGitStatusPill(state: GitCommandState): {
  tone: "ok" | "warn" | "bad" | "neutral";
  label: string;
} {
  if (state === "available") return { tone: "ok", label: "Available" };
  if (state === "xcode-license") {
    return { tone: "bad", label: "Xcode license required" };
  }
  return { tone: "bad", label: "Not available" };
}

/**
 * Status-line prose for a selected git that cannot run: the raw reason when
 * it is a sentence, the chip's label when it is only a classified token.
 * Printing the token raw put `not_found` under the pill.
 */
function describeSelectedGitFailure(
  candidate: DesktopGitDiscoveryCandidate,
): string | undefined {
  const reason = candidate.failureReason ?? candidate.versionFailureReason;
  return sharedCommandDiscoveryFailureDetail(reason)
    ?? describeCommandDiscoveryFailure(reason);
}

function describeGhCandidateSource(
  source: DesktopGhDiscoveryCandidate["source"],
): string {
  if (source === "homebrew") return "Homebrew";
  if (source === "macports") return "MacPorts";
  if (source === "windows") return "Windows install";
  if (source === "user") return "User bin";
  if (source === "config") return "Custom path";
  if (source === "env") return "env";
  if (source === "path") return "PATH";
  return source;
}

function describeGitCandidateSource(
  source: DesktopGitDiscoveryCandidate["source"],
): string {
  if (source === "bundled") return "Bundled";
  if (source === "managed") return "Downloaded";
  if (source === "xcode") return "Apple";
  if (source === "homebrew") return "Homebrew";
  if (source === "user") return "User bin";
  if (source === "config") return "Custom path";
  if (source === "env") return "env";
  if (source === "path") return "PATH";
  return source;
}

function describeGitFailure(reason: string): string | undefined {
  if (isXcodeLicenseFailure(reason)) return "Xcode license";
  if (reason === GIT_LFS_UNAVAILABLE_REASON) return "LFS missing";
  return undefined;
}

function describeCommandDiscoveryFailure(reason?: string): string | undefined {
  return describeSharedCommandDiscoveryFailure(reason, describeGitFailure);
}

function commandDiscoveryFailureDetail(reason?: string): string | undefined {
  return sharedCommandDiscoveryFailureDetail(reason, describeGitFailure);
}

function isGitLfsUnavailableCandidate(
  candidate: DesktopGitDiscoveryCandidate,
): boolean {
  return candidate.failureReason === GIT_LFS_UNAVAILABLE_REASON;
}

function isXcodeLicenseCandidate(
  candidate: DesktopGitDiscoveryCandidate,
): boolean {
  return candidate.command === "/usr/bin/git"
    && isXcodeLicenseFailure(candidate.failureReason ?? candidate.versionFailureReason);
}

function isXcodeLicenseFailure(reason?: string): boolean {
  return Boolean(
    reason?.includes("Xcode license")
      || reason?.includes("license agreements")
      || reason?.includes("xcodebuild -license"),
  );
}

/** The pill vocabulary is wider than the section chip's; map, don't cast. */
function settingsChipToneForPill(
  tone: "ok" | "warn" | "bad" | "neutral",
): SettingsChipTone {
  if (tone === "bad") return "err";
  if (tone === "neutral") return "muted";
  return tone;
}

export function describeGhStatusPill(
  status: GhStatus | undefined,
  enabled: boolean,
): {
  tone: "ok" | "warn" | "bad" | "neutral";
  label: string;
} {
  // Off is a resting state the operator chose, not a fault: it must never
  // borrow the tone that means "this is broken".
  if (!enabled) return { tone: "neutral", label: "Disabled" };
  if (!status) return { tone: "neutral", label: "Checking…" };
  if (!status.installed) return { tone: "bad", label: "Not installed" };
  if (!status.loggedIn) return { tone: "bad", label: "Not signed in" };
  if (status.permissionState === "unknown") return { tone: "warn", label: "Permissions unverified" };
  if (status.permissionState === "limited") return { tone: "warn", label: "Public repositories only" };
  if (!status.hasRepoScope)
    return { tone: "warn", label: "Insufficient permissions" };
  return { tone: "ok", label: "Connected" };
}

function InstallGuideLink(props: { href: string }) {
  return (
    <a
      className="button button--secondary"
      href={props.href}
      target="_blank"
      rel="noreferrer"
    >
      Open install guide
    </a>
  );
}
