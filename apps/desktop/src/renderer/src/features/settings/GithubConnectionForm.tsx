import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import {
  GITHUB_MCP_BUILT_IN_OVERLAP_TOOLSETS,
  GITHUB_MCP_HOSTED_HOST,
  GITHUB_MCP_LOCAL_PROGRAM,
  GITHUB_MCP_PRIMARY_TOOLSET_COUNT,
  GITHUB_MCP_PUBLIC_HOST,
  GITHUB_MCP_TOOLSETS,
  defaultGithubMcpSettingsInput,
  describeGithubMcpAccount,
  githubMcpDeployment,
  githubMcpDeploymentLabel,
  githubMcpHost,
  githubMcpHostHasPort,
  githubMcpHostedHost,
  githubMcpTokenUrl,
  missingGithubMcpScopes,
  normalizeGithubMcpToolsets,
  parseGithubHostInput,
  type GithubHostInput,
  type GithubMcpAccountCheck,
  type GithubMcpAccountSource,
  type GithubMcpDiscoveredEnterpriseHost,
  type GithubMcpEnterpriseDiscoveryState,
  type GithubMcpServerLocation,
  type GithubMcpSettings,
  type GithubMcpSettingsInput,
  type GithubMcpToolset,
  type InspectGithubMcpSetupResponse,
  type TestGithubMcpConnectionResponse,
} from "@pwragent/shared/github-mcp";
import { GitHubIcon } from "../../icons";
import type { DesktopApi } from "../../lib/desktop-api";
import { openExternalUrl } from "../../lib/open-external-url";
import { CompactMcpConnectionRow } from "./CompactMcpConnectionRow";
import { FormSecretInput } from "./FormSecretInput";
import { McpServerIconBadge } from "./McpServerIconBadge";
import { SettingsCopyValue } from "./SettingsCopyValue";
import { SettingsSwitch } from "./SettingsSwitch";
import { describeFormSecret, secretStoreState } from "./secret-field-state";

const GH_CLI_URL = "https://cli.github.com";
const GITHUB_MCP_SERVER_RELEASES_URL = "https://github.com/github/github-mcp-server/releases";
const ANOTHER_HOST_OPTION = "__another__";

/** Prefill options when opening the GitHub or GitHub Enterprise setup view. */
export type GithubSetupPrefill = {
  name?: string;
  host?: string;
  server?: GithubMcpServerLocation;
  command?: string;
  enterprise?: boolean;
  importedTokenDropped?: boolean;
};

/**
 * A GitHub connection as the add form and the edit dialog hold it.
 *
 * `token` is only ever what the operator typed. A stored token never comes
 * back to the window, so `tokenStored` says one exists, the field starts
 * blank, and a blank field keeps it.
 */
export type GithubConnectionDraft = {
  /**
   * Canonical host (`github.com`, `acme.ghe.com`, `github.acme.com`), or `""`
   * in the Enterprise view before a host is chosen.
   */
  host: string;
  /** Raw text typed in the Enterprise view's "Another host" input. */
  hostInput: string;
  /** Selected host option in the Enterprise view (`<host>` or `"__another__"`). */
  hostChoice: string;
  account: GithubMcpAccountSource;
  server: GithubMcpServerLocation;
  /** Optional custom executable path for `github-mcp-server`. */
  command: string;
  showCustomCommand: boolean;
  toolsets: GithubMcpToolset[];
  readOnly: boolean;
  skills: boolean;
  pullRequestArtifacts: boolean;
  issueArtifacts: boolean;
  token: string;
  tokenStored: boolean;
  showAllToolsets: boolean;
};

export function emptyGithubConnectionDraft(options: {
  host?: string;
  hostInput?: string;
  hostChoice?: string;
  server?: GithubMcpServerLocation;
  command?: string;
} = {}): GithubConnectionDraft {
  const defaults = defaultGithubMcpSettingsInput();
  const host = options.host ?? GITHUB_MCP_PUBLIC_HOST;
  const deployment = host ? githubMcpDeployment(host) : undefined;
  const server: GithubMcpServerLocation = deployment === "server"
    ? "local"
    : (options.server ?? defaults.server);
  const account: GithubMcpAccountSource = host && githubMcpHostHasPort(host)
    ? "token"
    : defaults.account;
  return {
    host,
    hostInput: options.hostInput ?? "",
    hostChoice: options.hostChoice ?? (host && host !== GITHUB_MCP_PUBLIC_HOST ? ANOTHER_HOST_OPTION : ""),
    account,
    server,
    command: options.command ?? "",
    showCustomCommand: Boolean(options.command?.trim()),
    toolsets: normalizeGithubMcpToolsets(defaults.toolsets),
    readOnly: defaults.readOnly,
    skills: defaults.skills,
    pullRequestArtifacts: false,
    issueArtifacts: false,
    token: "",
    tokenStored: false,
    showAllToolsets: false,
  };
}

export function githubConnectionDraftFromSettings(settings: GithubMcpSettings): GithubConnectionDraft {
  const host = githubMcpHost(settings);
  const deployment = githubMcpDeployment(host);
  const toolsets = normalizeGithubMcpToolsets(settings.toolsets);
  // Hand-edited config guard: Enterprise Server has no hosted MCP server, so
  // Edit opens with "On this computer" selected.
  const server: GithubMcpServerLocation = deployment === "server" ? "local" : settings.server;
  return {
    host,
    hostInput: "",
    hostChoice: host,
    account: settings.account,
    server,
    command: settings.command ?? "",
    showCustomCommand: false,
    toolsets,
    readOnly: settings.readOnly,
    skills: settings.skills,
    pullRequestArtifacts: settings.pullRequestArtifacts === true,
    issueArtifacts: settings.issueArtifacts === true,
    token: "",
    tokenStored: settings.account === "token",
    // A saved choice outside the first row stays visible.
    showAllToolsets: toolsets.some((toolset) =>
      GITHUB_MCP_TOOLSETS.indexOf(toolset) >= GITHUB_MCP_PRIMARY_TOOLSET_COUNT),
  };
}

/** The draft as the main process takes it. A blank token keeps the stored one. */
export function githubConnectionInput(draft: GithubConnectionDraft): GithubMcpSettingsInput {
  const host = draft.host.trim();
  const deployment = host ? githubMcpDeployment(host) : "github";
  const server: GithubMcpServerLocation = deployment === "server" ? "local" : draft.server;
  const command = server === "local" ? draft.command.trim() : "";
  return {
    ...(host && host !== GITHUB_MCP_PUBLIC_HOST ? { host } : {}),
    account: draft.account,
    server,
    ...(command ? { command } : {}),
    toolsets: [...draft.toolsets],
    readOnly: draft.readOnly,
    skills: draft.skills,
    ...(draft.pullRequestArtifacts ? { pullRequestArtifacts: true } : {}),
    ...(draft.issueArtifacts ? { issueArtifacts: true } : {}),
    ...(draft.account === "token" && draft.token.trim() ? { token: draft.token.trim() } : {}),
  };
}

export function githubConnectionDraftReady(
  draft: GithubConnectionDraft,
  options: { requireHost?: boolean } = {},
): boolean {
  if (options.requireHost && !draft.host.trim()) return false;
  if (draft.toolsets.length === 0) return false;
  return draft.account !== "token" || Boolean(draft.token.trim()) || draft.tokenStored;
}

/** The account a draft would act as, as far as the window knows. */
function draftAccount(
  draft: GithubConnectionDraft,
  inspect: InspectGithubMcpSetupResponse | undefined,
  test: TestGithubMcpConnectionResponse | undefined,
): GithubMcpAccountCheck | undefined {
  if (test?.account && test.account.source === draft.account) return test.account;
  return draft.account === "gh_cli" ? inspect?.cli : undefined;
}

/** One option of a choice group: a card with its own status line. */
function ChoiceCard(props: {
  selected: boolean;
  disabled: boolean;
  title: ReactNode;
  status?: ReactNode;
  statusTone?: "ok" | "warn" | "muted";
  children: ReactNode;
  onSelect: () => void;
  onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void;
  buttonRef?: (element: HTMLButtonElement | null) => void;
}) {
  return (
    <button
      ref={props.buttonRef}
      aria-checked={props.selected}
      className={`settings-github-choice${props.selected ? " is-on" : ""}`}
      disabled={props.disabled}
      role="radio"
      // One tab stop per group, as a radio group has; arrows move within it.
      tabIndex={props.selected ? 0 : -1}
      type="button"
      onClick={props.onSelect}
      onKeyDown={props.onKeyDown}
    >
      <span aria-hidden="true" className="settings-github-choice__mark" />
      <span className="settings-github-choice__title">{props.title}</span>
      {props.status ? (
        <span className={`settings-github-choice__status settings-github-choice__status--${props.statusTone ?? "ok"}`}>
          {props.status}
        </span>
      ) : <span />}
      <span className="settings-github-choice__detail">{props.children}</span>
    </button>
  );
}

/** Cards as one radio group: Left/Up and Right/Down move the choice. */
function useChoiceGroup<T extends string>(values: readonly T[], value: T, onChange: (next: T) => void) {
  const buttons = useRef(new Map<T, HTMLButtonElement>());
  return {
    ref: (option: T) => (element: HTMLButtonElement | null) => {
      if (element) buttons.current.set(option, element);
      else buttons.current.delete(option);
    },
    onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => {
      const step = event.key === "ArrowDown" || event.key === "ArrowRight" ? 1
        : event.key === "ArrowUp" || event.key === "ArrowLeft" ? -1 : 0;
      if (!step || values.length === 0) return;
      event.preventDefault();
      const index = values.indexOf(value);
      const next = values[((index === -1 ? 0 : index) + step + values.length) % values.length]!;
      onChange(next);
      buttons.current.get(next)?.focus();
    },
  };
}

const ACCOUNTS = ["gh_cli", "token"] as const;
const SERVERS = ["hosted", "local"] as const;

function cliStatus(
  inspecting: boolean,
  account: GithubMcpAccountCheck | undefined,
  hasPort: boolean,
): { text: string; tone: "ok" | "warn" | "muted" } | undefined {
  if (hasPort) return { text: "Not available", tone: "muted" };
  if (inspecting && !account) return { text: "Checking…", tone: "muted" };
  if (!account) return undefined;
  switch (account.state) {
    case "ready":
      return account.login
        ? { text: `Signed in as @${account.login}`, tone: "ok" }
        : { text: "Signed in", tone: "ok" };
    case "gh_missing":
      return { text: "gh not found", tone: "warn" };
    case "signed_out":
      return { text: "Not signed in", tone: "warn" };
    case "rejected":
      return { text: "Sign-in rejected", tone: "warn" };
    case "unreachable":
      return { text: "Couldn't check", tone: "muted" };
    default:
      return undefined;
  }
}

function HostLineMark(props: { kind: "ok" | "warn" | "err" }) {
  if (props.kind === "ok") {
    return (
      <svg aria-hidden="true" className="settings-secret__mark" viewBox="0 0 16 16" fill="none">
        <path d="M3.5 8.5L6.5 11.5L12.5 5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  }
  return (
    <svg aria-hidden="true" className="settings-secret__mark" viewBox="0 0 16 16" fill="none">
      <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="1.4" />
      <path d="M8 5v3.5M8 10.8v.4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

/**
 * Host picker for the GitHub Enterprise setup view: a radio group of `gh`-
 * discovered enterprise hosts plus "Another host", or just the free-text
 * input when discovery found no hosts.
 */
export function GithubEnterpriseHostField(props: {
  disabled: boolean;
  discoveredHosts: readonly GithubMcpDiscoveredEnterpriseHost[];
  discovery?: GithubMcpEnterpriseDiscoveryState;
  /** Existing connection display names by canonical host. */
  existingByHost: ReadonlyMap<string, readonly string[]>;
  draft: GithubConnectionDraft;
  hostInputRef?: RefObject<HTMLInputElement | null>;
  onChange: (draft: GithubConnectionDraft) => void;
  onSwitchToPublicGithub: () => void;
}) {
  const id = useId();
  const { draft, disabled, discoveredHosts } = props;
  const hasGroup = discoveredHosts.length > 0;
  const optionValues = hasGroup
    ? [...discoveredHosts.map((item) => item.host), ANOTHER_HOST_OPTION]
    : [];
  const selectedOption = hasGroup
    ? (draft.hostChoice || ANOTHER_HOST_OPTION)
    : ANOTHER_HOST_OPTION;
  const showInput = !hasGroup || selectedOption === ANOTHER_HOST_OPTION;

  // Debounce typed host parsing and commits by 300ms so partial keystrokes
  // (e.g. `github.a`, `github.ac`) do not trigger inspect/fetch storms. Paste,
  // blur, Enter, and discovered-host card selection commit immediately.
  const [debouncedInput, setDebouncedInput] = useState(draft.hostInput);
  const pasteImmediateRef = useRef(false);
  const debounceTimerRef = useRef<number | undefined>(undefined);
  const latestDraftRef = useRef(draft);
  latestDraftRef.current = draft;
  const onChangeRef = useRef(props.onChange);
  onChangeRef.current = props.onChange;

  const clearPendingCommit = () => {
    if (debounceTimerRef.current !== undefined) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = undefined;
    }
  };

  useEffect(() => () => clearPendingCommit(), []);

  // Keep local debounced feedback aligned when the parent resets or prefills `hostInput`.
  useEffect(() => {
    if (draft.hostInput === "" || draft.hostChoice !== ANOTHER_HOST_OPTION) {
      clearPendingCommit();
      setDebouncedInput(draft.hostInput);
    } else if (draft.host && draft.hostInput === draft.host) {
      clearPendingCommit();
      setDebouncedInput(draft.hostInput);
    }
  }, [draft.host, draft.hostChoice, draft.hostInput]);

  const applyHostSelection = (
    baseDraft: GithubConnectionDraft,
    nextHost: string,
    choice: string,
    options: {
      hostInput?: string;
      serverHint?: "hosted";
    } = {},
  ) => {
    const deployment = nextHost ? githubMcpDeployment(nextHost) : undefined;
    const nextServer: GithubMcpServerLocation = deployment === "server"
      ? "local"
      : options.serverHint
        ? options.serverHint
        : deployment === "tenant" && baseDraft.server === "local" && !baseDraft.command.trim()
          ? "hosted"
          : baseDraft.server;
    const nextAccount: GithubMcpAccountSource = nextHost && githubMcpHostHasPort(nextHost)
      ? "token"
      : baseDraft.account;
    onChangeRef.current({
      ...baseDraft,
      host: nextHost,
      hostChoice: choice,
      ...(options.hostInput !== undefined ? { hostInput: options.hostInput } : {}),
      server: nextServer,
      account: nextAccount,
    });
  };

  const commitHostInput = (raw: string, baseDraft: GithubConnectionDraft = latestDraftRef.current) => {
    clearPendingCommit();
    setDebouncedInput(raw);
    const parsed = parseGithubHostInput(raw);
    if ("host" in parsed) {
      applyHostSelection(baseDraft, parsed.host, ANOTHER_HOST_OPTION, {
        hostInput: raw,
        ...(parsed.serverHint ? { serverHint: parsed.serverHint } : {}),
      });
    } else {
      onChangeRef.current({
        ...baseDraft,
        host: "",
        hostChoice: ANOTHER_HOST_OPTION,
        hostInput: raw,
      });
    }
  };

  const selectOption = (option: string) => {
    clearPendingCommit();
    if (option === ANOTHER_HOST_OPTION) {
      setDebouncedInput(draft.hostInput);
      const parsed = parseGithubHostInput(draft.hostInput);
      applyHostSelection(
        draft,
        "host" in parsed ? parsed.host : "",
        ANOTHER_HOST_OPTION,
        "host" in parsed && parsed.serverHint ? { serverHint: parsed.serverHint } : {},
      );
      window.setTimeout(() => props.hostInputRef?.current?.focus(), 0);
      return;
    }
    applyHostSelection(draft, option, option);
  };

  const hostGroup = useChoiceGroup(optionValues, selectedOption, selectOption);

  const handleInputChange = (raw: string) => {
    const immediate = pasteImmediateRef.current || !raw.trim();
    pasteImmediateRef.current = false;
    if (immediate) {
      commitHostInput(raw, draft);
      return;
    }
    clearPendingCommit();
    const updatedDraft: GithubConnectionDraft = {
      ...draft,
      hostChoice: ANOTHER_HOST_OPTION,
      hostInput: raw,
    };
    latestDraftRef.current = updatedDraft;
    props.onChange(updatedDraft);
    debounceTimerRef.current = window.setTimeout(() => {
      debounceTimerRef.current = undefined;
      commitHostInput(raw);
    }, 300);
  };

  const parsedFeedback: GithubHostInput | undefined = showInput && debouncedInput.trim()
    ? parseGithubHostInput(debouncedInput)
    : undefined;
  const isError = Boolean(parsedFeedback && "error" in parsedFeedback && parsedFeedback.error !== "empty");
  const lineId = `${id}-host-line`;

  const renderFeedback = () => {
    if (!parsedFeedback) return null;
    if ("error" in parsedFeedback) {
      if (parsedFeedback.error === "empty") return null;
      if (parsedFeedback.error === "public") {
        return (
          <p className="settings-github-host__line is-err" id={lineId} role="alert">
            <HostLineMark kind="err" />
            <span>
              <b>github.com is public GitHub.</b>
              <button
                className="button button--ghost"
                disabled={disabled}
                type="button"
                onClick={props.onSwitchToPublicGithub}
              >
                Set up GitHub instead
              </button>
            </span>
          </p>
        );
      }
      return (
        <p className="settings-github-host__line is-err" id={lineId} role="alert">
          <HostLineMark kind="err" />
          <span>
            Enter a hostname such as <code>github.acme.com</code>, or paste an address from it.
          </span>
        </p>
      );
    }
    if (parsedFeedback.insecure) {
      return (
        <p className="settings-github-host__line is-warn" id={lineId} role="status">
          <HostLineMark kind="warn" />
          <span>
            Connects over HTTPS: <code>https://{parsedFeedback.host}</code>.{" "}
            <code>{GITHUB_MCP_LOCAL_PROGRAM}</code> refuses plain HTTP.
          </span>
        </p>
      );
    }
    if (parsedFeedback.from === "copilot") {
      return (
        <p className="settings-github-host__line is-ok" id={lineId} role="status">
          <HostLineMark kind="ok" />
          <span>
            <b>GHE.com tenant</b> <code>{parsedFeedback.host}</code>, read from the address you pasted. Server is set to GitHub-hosted.
          </span>
        </p>
      );
    }
    if (parsedFeedback.from === "api") {
      return (
        <p className="settings-github-host__line is-ok" id={lineId} role="status">
          <HostLineMark kind="ok" />
          <span>
            <b>GHE.com tenant</b> <code>{parsedFeedback.host}</code>, the tenant this API address belongs to.
          </span>
        </p>
      );
    }
    if (parsedFeedback.from === "url") {
      const label = parsedFeedback.deployment === "tenant" ? "GHE.com tenant" : "Enterprise Server";
      return (
        <p className="settings-github-host__line is-ok" id={lineId} role="status">
          <HostLineMark kind="ok" />
          <span>
            <b>{label}</b> <code>{parsedFeedback.host}</code>, read from the address you pasted.
          </span>
        </p>
      );
    }
    if (parsedFeedback.deployment === "tenant") {
      return (
        <p className="settings-github-host__line is-ok" id={lineId} role="status">
          <HostLineMark kind="ok" />
          <span>
            <b>GHE.com tenant.</b> GitHub hosts its MCP server at{" "}
            <code>{githubMcpHostedHost(parsedFeedback.host)}</code>.
          </span>
        </p>
      );
    }
    return (
      <p className="settings-github-host__line is-ok" id={lineId} role="status">
        <HostLineMark kind="ok" />
        <span>
          <b>Enterprise Server.</b> GitHub hosts no MCP server for it, so{" "}
          <code>{GITHUB_MCP_LOCAL_PROGRAM}</code> runs on this computer.
        </span>
      </p>
    );
  };

  return (
    <div className="settings-mcp-local__field">
      <span className="settings-mcp-local__label" id={`${id}-host`}>
        Host
        <small>Where your company&rsquo;s GitHub lives</small>
      </span>
      <div className="settings-mcp-local__control">
        {hasGroup ? (
          <div aria-labelledby={`${id}-host`} className="settings-mcp-local__control" role="radiogroup">
            {discoveredHosts.map((item) => {
              const existing = props.existingByHost.get(item.host);
              const deployLabel = githubMcpDeploymentLabel(item.deployment) ?? "Enterprise Server";
              const status = existing?.length
                ? { text: `Added as ${existing[0]}`, tone: "muted" as const }
                : item.login
                  ? { text: `@${item.login}`, tone: "ok" as const }
                  : undefined;
              return (
                <ChoiceCard
                  key={item.host}
                  buttonRef={hostGroup.ref(item.host)}
                  disabled={disabled}
                  selected={selectedOption === item.host}
                  status={status?.text}
                  statusTone={status?.tone}
                  title={<code>{item.host}</code>}
                  onKeyDown={hostGroup.onKeyDown}
                  onSelect={() => selectOption(item.host)}
                >
                  <span className="settings-github__deploy">{deployLabel}</span> &middot;{" "}
                  <code>gh</code> is signed in to it on this computer.
                </ChoiceCard>
              );
            })}
            <ChoiceCard
              buttonRef={hostGroup.ref(ANOTHER_HOST_OPTION)}
              disabled={disabled}
              selected={selectedOption === ANOTHER_HOST_OPTION}
              title="Another host"
              onKeyDown={hostGroup.onKeyDown}
              onSelect={() => selectOption(ANOTHER_HOST_OPTION)}
            >
              Type a hostname, or paste any address from it: a repository, a pull request or an API URL.
            </ChoiceCard>
          </div>
        ) : null}
        {showInput ? (
          <div className="settings-github-host">
            <input
              ref={props.hostInputRef}
              aria-describedby={parsedFeedback && !("error" in parsedFeedback && parsedFeedback.error === "empty") ? lineId : undefined}
              aria-invalid={isError || undefined}
              aria-label={hasGroup ? "Another host" : "Host"}
              className="settings-input"
              disabled={disabled}
              placeholder="github.acme.com or acme.ghe.com"
              spellCheck={false}
              value={draft.hostInput}
              onBlur={() => {
                if (debounceTimerRef.current !== undefined) {
                  commitHostInput(draft.hostInput);
                }
              }}
              onChange={(event) => handleInputChange(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  const hadPendingDebounce = debounceTimerRef.current !== undefined;
                  const liveParsed = parseGithubHostInput(draft.hostInput);
                  const committedMatches = "host" in liveParsed && liveParsed.host === draft.host;
                  if (hadPendingDebounce || !committedMatches) {
                    event.preventDefault();
                    commitHostInput(draft.hostInput);
                  }
                }
              }}
              onPaste={() => {
                // Let the browser perform the paste so native undo (Cmd+Z) keeps working;
                // the immediately following `onChange` commits without the 300ms pause.
                pasteImmediateRef.current = true;
              }}
            />
            {renderFeedback()}
          </div>
        ) : null}
        {!hasGroup && props.discovery === "upgrade" ? (
          <span className="settings-mcp-local__hint">
            Update <code>gh</code> to 2.81 or later and PwrAgent lists the hosts it is signed in to. You can still type one.
          </span>
        ) : null}
        {!hasGroup && props.discovery === "missing" ? (
          <span className="settings-mcp-local__hint">
            Install <code>gh</code> and PwrAgent lists the hosts it is signed in to. You can still type one.
          </span>
        ) : null}
      </div>
    </div>
  );
}

/**
 * Account, server, toolsets, access and skills for a GitHub connection.
 *
 * Every choice has a working default, so an operator already signed in to
 * gh can Test and Add straight away. Each account problem shows under the
 * selected account, and switching to a token stays one click away.
 */
export function GithubConnectionFields(props: {
  /**
   * The GitHub connections on the same host that already use the CLI sign-in,
   * when adding another.
   */
  cliUsedBy?: readonly string[];
  /** Completes "when you …" on the token's status line: the form's button. */
  commit?: string;
  desktopApi?: DesktopApi;
  draft: GithubConnectionDraft;
  disabled: boolean;
  /** True when opened from a CLI import whose token was intentionally dropped. */
  importedTokenDropped?: boolean;
  /** The CLI sign-in and the local server, as last inspected. */
  inspect?: InspectGithubMcpSetupResponse;
  inspecting: boolean;
  /** The last Test of this draft, for the account it found. */
  test?: TestGithubMcpConnectionResponse;
  onChange: (draft: GithubConnectionDraft) => void;
  /** Read the CLI sign-in and the local server again. */
  onRecheck?: () => void;
}) {
  const id = useId();
  const { draft, disabled } = props;
  const change = (patch: Partial<GithubConnectionDraft>): void => props.onChange({ ...draft, ...patch });
  const host = draft.host.trim() ? githubMcpHost({ host: draft.host }) : GITHUB_MCP_PUBLIC_HOST;
  const isEnterprise = Boolean(draft.host.trim() && host !== GITHUB_MCP_PUBLIC_HOST);
  const deployment = githubMcpDeployment(host);
  const hostedHost = githubMcpHostedHost(host) ?? GITHUB_MCP_HOSTED_HOST;
  const hasPort = githubMcpHostHasPort(host);
  const account = draftAccount(draft, props.inspect, props.test);
  const availableAccounts: readonly GithubMcpAccountSource[] = hasPort ? ["token"] : ACCOUNTS;
  const accountGroup = useChoiceGroup(availableAccounts, draft.account, (next) => change({ account: next }));
  const serverGroup = useChoiceGroup(SERVERS, draft.server, (next) => change({ server: next }));
  const cli = props.test?.account?.source === "gh_cli" ? props.test.account : props.inspect?.cli;
  const cliLine = cliStatus(props.inspecting, cli, hasPort);
  const cliProblem = !hasPort && cli && cli.state !== "ready" && cli.state !== "unreachable";
  const discoveredHost = isEnterprise
    ? props.inspect?.enterpriseHosts?.find((entry) => entry.host === host)
    : undefined;
  // A blank box keeps the stored token, so there is no Remove: choosing the
  // GitHub CLI sign-in is how a connection stops using it.
  const tokenView = describeFormSecret(
    secretStoreState(draft.tokenStored),
    { dirty: draft.token.trim().length > 0 },
    props.commit,
  );
  const tokenAccount = props.test?.account?.source === "token" ? props.test.account : undefined;
  const missing = missingGithubMcpScopes({
    toolsets: draft.toolsets,
    readOnly: draft.readOnly,
    scopes: account?.state === "ready" ? account.scopes : undefined,
  });
  const toolsets = draft.showAllToolsets
    ? GITHUB_MCP_TOOLSETS
    : GITHUB_MCP_TOOLSETS.slice(0, GITHUB_MCP_PRIMARY_TOOLSET_COUNT);
  const hidden = GITHUB_MCP_TOOLSETS.length - GITHUB_MCP_PRIMARY_TOOLSET_COUNT;
  const localCommand = props.inspect?.localCommand;
  const who = account?.state === "ready" && account.login ? `@${account.login}` : undefined;
  const ghLoginCommand = isEnterprise ? `gh auth login --hostname ${host}` : "gh auth login";
  const ghRefreshCommand = isEnterprise
    ? `gh auth refresh --hostname ${host} -s ${missing.scopes.join(",")}`
    : `gh auth refresh -s ${missing.scopes.join(",")}`;
  const localCommandPreview = isEnterprise
    ? `${GITHUB_MCP_LOCAL_PROGRAM} stdio --gh-host=https://${host}`
    : `${GITHUB_MCP_LOCAL_PROGRAM} stdio`;
  const missingLocalServer = Boolean(props.inspect && !localCommand);

  return (
    <div className="settings-mcp-local settings-github">
      <div className="settings-mcp-local__field">
        <span className="settings-mcp-local__label" id={`${id}-account`}>
          Account
          <small>Whose access threads use</small>
        </span>
        <div className="settings-mcp-local__control">
          {/* Only the two cards are the radio group; the field and buttons
              beside them are not options. */}
          <div aria-labelledby={`${id}-account`} className="settings-mcp-local__control" role="radiogroup">
            <ChoiceCard
              buttonRef={accountGroup.ref("gh_cli")}
              disabled={disabled || hasPort}
              selected={draft.account === "gh_cli"}
              status={cliLine?.text}
              statusTone={cliLine?.tone}
              title="GitHub CLI sign-in"
              onKeyDown={accountGroup.onKeyDown}
              onSelect={() => {
                if (!hasPort) change({ account: "gh_cli" });
              }}
            >
              {hasPort ? (
                <>
                  <code>gh</code> can&rsquo;t sign in to a host with a port. Use a personal access
                  token for <code>{host}</code>.
                </>
              ) : draft.account === "gh_cli" && cli && cliProblem ? (
                describeGithubMcpAccount(cli, host)
              ) : (
                <>
                  Uses the account <code>gh</code> is signed in to
                  {isEnterprise ? <> for <code>{host}</code></> : null} on this computer. It is read
                  each time the server connects, so{" "}
                  <code>{isEnterprise ? `gh auth refresh --hostname ${host}` : "gh auth refresh"}</code>{" "}
                  or a switch of account applies on the next connect.
                  {cli?.state === "ready" && cli.scopes?.length ? (
                    <> Scopes: <b>{cli.scopes.join(", ")}</b>.</>
                  ) : null}
                  {discoveredHost && discoveredHost.accounts.length > 1 ? (
                    <> Switch with <code>gh auth switch --hostname {host}</code>.</>
                  ) : null}
                  {props.cliUsedBy?.length ? (
                    <>
                      {" "}Already used by <b>{props.cliUsedBy.join(", ")}</b>. Choose it again only
                      for different toolsets or access.
                    </>
                  ) : null}
                </>
              )}
            </ChoiceCard>
            <ChoiceCard
              buttonRef={accountGroup.ref("token")}
              disabled={disabled}
              selected={draft.account === "token"}
              status={tokenAccount?.state === "ready" && tokenAccount.login ? `@${tokenAccount.login}` : undefined}
              title="Personal access token"
              onKeyDown={accountGroup.onKeyDown}
              onSelect={() => change({ account: "token" })}
            >
              {isEnterprise ? (
                <>
                  A fine-grained (github_pat_…) or classic (ghp_…) token created on{" "}
                  <code>{host}</code>, saved in the keychain and never shown again. Use it to give
                  threads less access than your own account.
                </>
              ) : (
                <>
                  A fine-grained (github_pat_…) or classic (ghp_…) token, saved in the keychain and
                  never shown again. Use it to give threads less access than your own account.
                </>
              )}
            </ChoiceCard>
          </div>
          {props.importedTokenDropped ? (
            <span className="settings-mcp-local__hint">
              Paste a token, or use <code>gh</code> for <code>{host}</code>.
            </span>
          ) : null}
          {draft.account === "gh_cli" && cli && cliProblem ? (
            <div className="settings-github__fix">
              {cli.state === "gh_missing" ? (
                <button
                  className="button button--secondary"
                  disabled={disabled}
                  type="button"
                  onClick={() => openExternalUrl(GH_CLI_URL)}
                >
                  Get the GitHub CLI
                  <span aria-hidden="true" className="settings-github__ext">↗</span>
                  <span className="settings-github__sr"> (opens in browser)</span>
                </button>
              ) : isEnterprise ? (
                <SettingsCopyValue
                  compact
                  desktopApi={props.desktopApi}
                  label={`sign-in command for ${host}`}
                  value={ghLoginCommand}
                />
              ) : null}
              {props.onRecheck ? (
                <button
                  className="button button--secondary settings-mcp-local__add"
                  disabled={disabled || props.inspecting}
                  type="button"
                  onClick={props.onRecheck}
                >
                  {props.inspecting ? "Checking…" : "Check again"}
                </button>
              ) : null}
            </div>
          ) : null}
          {draft.account === "token" ? (
            <>
              <FormSecretInput
                disabled={disabled}
                label="Personal access token"
                value={draft.token}
                view={tokenView}
                onChange={(token) => change({ token })}
              />
              {isEnterprise ? (
                <div className="settings-github__fix">
                  <button
                    className="button button--ghost"
                    disabled={disabled}
                    type="button"
                    onClick={() => openExternalUrl(githubMcpTokenUrl(host))}
                  >
                    Create a token on <code>{host}</code>
                    <span aria-hidden="true" className="settings-github__ext">↗</span>
                    <span className="settings-github__sr"> (opens in browser)</span>
                  </button>
                </div>
              ) : null}
            </>
          ) : null}
        </div>
      </div>
      <div className="settings-mcp-local__field">
        <span className="settings-mcp-local__label" id={`${id}-server`}>
          Server
          <small>Where it runs</small>
        </span>
        {deployment === "server" ? (
          <div className="settings-mcp-local__control">
            <div className="settings-github-choice settings-github-choice--fixed">
              <span className="settings-github-choice__title">On this computer</span>
              {props.inspect ? (
                <span className={`settings-github-choice__status settings-github-choice__status--${localCommand ? "ok" : "warn"}`}>
                  {localCommand ? "Installed" : `${GITHUB_MCP_LOCAL_PROGRAM} not found`}
                </span>
              ) : <span />}
              <span className="settings-github-choice__detail">
                Runs <code>{localCommandPreview}</code>
                {localCommand ? <> from <code>{localCommand}</code></> : null}. It talks to{" "}
                <code>{host}</code> directly from this computer.
              </span>
            </div>
            <p className="settings-github__why">
              <span>
                GitHub hosts MCP servers for github.com and GHE.com tenants only.{" "}
                <b>Enterprise Server</b> runs on your company&rsquo;s network, so its MCP server
                runs here.
              </span>
            </p>
            {missingLocalServer ? (
              <>
                <span className="settings-mcp-local__hint settings-github__warn" role="status">
                  Enterprise Server needs <code>{GITHUB_MCP_LOCAL_PROGRAM}</code> on this computer.
                  Install it from GitHub&rsquo;s releases, then check again.
                </span>
                <div className="settings-github__fix">
                  <button
                    className="button button--secondary"
                    disabled={disabled}
                    type="button"
                    onClick={() => openExternalUrl(GITHUB_MCP_SERVER_RELEASES_URL)}
                  >
                    Get github-mcp-server
                    <span aria-hidden="true" className="settings-github__ext">↗</span>
                    <span className="settings-github__sr"> (opens in browser)</span>
                  </button>
                  {props.onRecheck ? (
                    <button
                      className="button button--secondary"
                      disabled={disabled || props.inspecting}
                      type="button"
                      onClick={props.onRecheck}
                    >
                      {props.inspecting ? "Checking…" : "Check again"}
                    </button>
                  ) : null}
                  <button
                    aria-expanded={draft.showCustomCommand}
                    className="settings-mcp-disclosure"
                    disabled={disabled}
                    type="button"
                    onClick={() => change({ showCustomCommand: !draft.showCustomCommand })}
                  >
                    <span aria-hidden="true" className="settings-mcp-disclosure__chevron" />
                    Use a copy at another path
                  </button>
                </div>
              </>
            ) : null}
            {!missingLocalServer && (draft.showCustomCommand || draft.command.trim()) ? (
              <div className="settings-github__fix">
                <button
                  aria-expanded={draft.showCustomCommand}
                  className="settings-mcp-disclosure"
                  disabled={disabled}
                  type="button"
                  onClick={() => change({ showCustomCommand: !draft.showCustomCommand })}
                >
                  <span aria-hidden="true" className="settings-mcp-disclosure__chevron" />
                  Use a copy at another path
                </button>
              </div>
            ) : null}
            {draft.showCustomCommand ? (
              <label className="settings-mcp-local__field">
                <span className="settings-mcp-local__label">Program</span>
                <span className="settings-mcp-local__control">
                  <input
                    className="settings-input"
                    disabled={disabled}
                    placeholder="/usr/local/bin/github-mcp-server"
                    spellCheck={false}
                    value={draft.command}
                    onChange={(event) => change({ command: event.target.value })}
                  />
                </span>
              </label>
            ) : null}
          </div>
        ) : (
          <div className="settings-mcp-local__control">
            <div aria-labelledby={`${id}-server`} className="settings-mcp-local__control" role="radiogroup">
              <ChoiceCard
                buttonRef={serverGroup.ref("hosted")}
                disabled={disabled}
                selected={draft.server === "hosted"}
                title="GitHub-hosted"
                onKeyDown={serverGroup.onKeyDown}
                onSelect={() => change({ server: "hosted" })}
              >
                <code>{hostedHost}</code>. Nothing to install, and GitHub keeps it up to date.
              </ChoiceCard>
              <ChoiceCard
                buttonRef={serverGroup.ref("local")}
                disabled={disabled}
                selected={draft.server === "local"}
                status={props.inspect
                  ? localCommand ? "Installed" : `${GITHUB_MCP_LOCAL_PROGRAM} not found`
                  : undefined}
                statusTone={localCommand ? "ok" : "muted"}
                title="On this computer"
                onKeyDown={serverGroup.onKeyDown}
                onSelect={() => change({ server: "local" })}
              >
                Runs <code>{localCommandPreview}</code> as a local command
                {localCommand ? <> from <code>{localCommand}</code></> : null}. Use it to pin a
                version or run your own build.
              </ChoiceCard>
            </div>
            {draft.server === "local" && missingLocalServer ? (
              <div className="settings-github__fix">
                <button
                  className="button button--secondary"
                  disabled={disabled}
                  type="button"
                  onClick={() => openExternalUrl(GITHUB_MCP_SERVER_RELEASES_URL)}
                >
                  Get github-mcp-server
                  <span aria-hidden="true" className="settings-github__ext">↗</span>
                  <span className="settings-github__sr"> (opens in browser)</span>
                </button>
                {props.onRecheck ? (
                  <button
                    className="button button--secondary"
                    disabled={disabled || props.inspecting}
                    type="button"
                    onClick={props.onRecheck}
                  >
                    {props.inspecting ? "Checking…" : "Check again"}
                  </button>
                ) : null}
                <button
                  aria-expanded={draft.showCustomCommand}
                  className="settings-mcp-disclosure"
                  disabled={disabled}
                  type="button"
                  onClick={() => change({ showCustomCommand: !draft.showCustomCommand })}
                >
                  <span aria-hidden="true" className="settings-mcp-disclosure__chevron" />
                  Use a copy at another path
                </button>
              </div>
            ) : null}
            {draft.server === "local" && draft.showCustomCommand ? (
              <label className="settings-mcp-local__field">
                <span className="settings-mcp-local__label">Program</span>
                <span className="settings-mcp-local__control">
                  <input
                    className="settings-input"
                    disabled={disabled}
                    placeholder="/usr/local/bin/github-mcp-server"
                    spellCheck={false}
                    value={draft.command}
                    onChange={(event) => change({ command: event.target.value })}
                  />
                </span>
              </label>
            ) : null}
          </div>
        )}
      </div>
      <div className="settings-mcp-local__field">
        <span className="settings-mcp-local__label" id={`${id}-toolsets`}>
          Toolsets
          <small>Fewer tools, less context per turn</small>
        </span>
        <div className="settings-mcp-local__control">
          <div aria-labelledby={`${id}-toolsets`} className="settings-github-toolsets" role="group">
            {toolsets.map((toolset) => {
              const on = draft.toolsets.includes(toolset);
              const builtIn = GITHUB_MCP_BUILT_IN_OVERLAP_TOOLSETS.includes(toolset);
              return (
                <button
                  key={toolset}
                  aria-pressed={on}
                  className={`settings-github-toolset${on ? " is-on" : ""}`}
                  disabled={disabled}
                  type="button"
                  onClick={() => change({
                    toolsets: normalizeGithubMcpToolsets(on
                      ? draft.toolsets.filter((item) => item !== toolset)
                      : [...draft.toolsets, toolset]),
                  })}
                >
                  <span aria-hidden="true" className="settings-github-toolset__box" />
                  {toolset}
                  {builtIn ? <span className="settings-github-toolset__note">built in</span> : null}
                </button>
              );
            })}
            <button
              aria-expanded={draft.showAllToolsets}
              className="button button--ghost settings-github-toolsets__more"
              disabled={disabled}
              type="button"
              onClick={() => change({ showAllToolsets: !draft.showAllToolsets })}
            >
              {draft.showAllToolsets ? "Fewer toolsets" : `${hidden} more`}
            </button>
          </div>
          {draft.toolsets.length === 0 ? (
            <span className="settings-mcp-local__hint settings-mcp-local__hint--err">
              Choose at least one toolset.
            </span>
          ) : (
            <span className="settings-mcp-local__hint">
              Pull requests and CI already have PwrAgent&rsquo;s own GitHub tools, which keep the
              PR chips and watches in sync. Turn these on to give agents GitHub&rsquo;s versions
              as well.
            </span>
          )}
          {missing.scopes.length > 0 ? (
            <>
              <span className="settings-mcp-local__hint settings-github__warn" role="status">
                The <b>{missing.toolsets.join(", ")}</b>{" "}
                {missing.toolsets.length === 1 ? "toolset needs" : "toolsets need"} scopes this{" "}
                {draft.account === "gh_cli" ? "login" : "token"} doesn&rsquo;t have.{" "}
                {draft.account === "gh_cli" ? (
                  isEnterprise ? (
                    <>Run the command below, or turn {missing.toolsets.length === 1 ? "it" : "those toolsets"} off.</>
                  ) : (
                    <>Run <code>{ghRefreshCommand}</code>, or turn {missing.toolsets.length === 1 ? "it" : "those toolsets"} off.</>
                  )
                ) : (
                  <>Add {missing.scopes.join(", ")} to the token, or turn {missing.toolsets.length === 1 ? "it" : "those toolsets"} off.</>
                )}
              </span>
              {draft.account === "gh_cli" && isEnterprise ? (
                <div className="settings-github__fix">
                  <SettingsCopyValue
                    compact
                    desktopApi={props.desktopApi}
                    label={`scope command for ${host}`}
                    value={ghRefreshCommand}
                  />
                </div>
              ) : null}
            </>
          ) : null}
        </div>
      </div>
      <div className="settings-mcp-local__field">
        <span className="settings-mcp-local__label">Access</span>
        <div className="settings-mcp-local__control">
          <div className="settings-github-switch">
            <SettingsSwitch
              checked={draft.readOnly}
              describedBy={`${id}-readonly`}
              disabled={disabled}
              label="Read-only"
              onChange={(readOnly) => change({ readOnly })}
            />
            <span className="settings-github-switch__text" id={`${id}-readonly`}>
              <span className="settings-github-switch__label">Read-only</span>
              <span className="settings-mcp-local__hint">
                Loads only tools that read. Threads can&rsquo;t open issues, comment or push files.
              </span>
            </span>
          </div>
        </div>
      </div>
      <div className="settings-mcp-local__field">
        <span className="settings-mcp-local__label">
          Skills
          <small>From GitHub&rsquo;s server</small>
        </span>
        <div className="settings-mcp-local__control">
          <div className="settings-github-switch">
            <SettingsSwitch
              checked={draft.skills}
              describedBy={`${id}-skills`}
              disabled={disabled}
              label="Workflow skills"
              onChange={(skills) => change({ skills })}
            />
            <span className="settings-github-switch__text" id={`${id}-skills`}>
              <span className="settings-github-switch__label">Workflow skills</span>
              <span className="settings-mcp-local__hint">
                Step-by-step guides GitHub publishes for issue triage, code review, release notes
                and more. Agents read one when a task matches. A skill grants no extra tool access.
              </span>
            </span>
          </div>
        </div>
      </div>
      <div className="settings-mcp-local__field">
        <span className="settings-mcp-local__label">
          Preview features
          <small>GitHub MCP flags</small>
        </span>
        <div className="settings-mcp-local__control">
          <div className="settings-github-switch">
            <SettingsSwitch
              checked={draft.pullRequestArtifacts}
              describedBy={`${id}-pr-artifacts`}
              disabled={disabled}
              label="Pull request artifacts"
              onChange={(pullRequestArtifacts) => change({ pullRequestArtifacts })}
            />
            <span className="settings-github-switch__text" id={`${id}-pr-artifacts`}>
              <span className="settings-github-switch__label">Pull request artifacts</span>
              <span className="settings-mcp-local__hint">
                Sends <code>pull_request_artifacts</code> to GitHub&rsquo;s MCP server.
                {!draft.toolsets.includes("pull_requests")
                  ? " Requires the pull_requests toolset above (PwrAgent\u2019s built-in forge tools already support PR artifacts without enabling it)."
                  : " Requires the Pull Request Artifacts preview on your GitHub account."}
              </span>
            </span>
          </div>
          <div className="settings-github-switch">
            <SettingsSwitch
              checked={draft.issueArtifacts}
              describedBy={`${id}-issue-artifacts`}
              disabled={disabled}
              label="Issue artifacts"
              onChange={(issueArtifacts) => change({ issueArtifacts })}
            />
            <span className="settings-github-switch__text" id={`${id}-issue-artifacts`}>
              <span className="settings-github-switch__label">Issue artifacts</span>
              <span className="settings-mcp-local__hint">
                Sends <code>issue_artifacts</code> to GitHub&rsquo;s MCP server.
                {!draft.toolsets.includes("issues")
                  ? " Requires the issues toolset above."
                  : " Adds issue artifact tools when enabled on your GitHub account."}
              </span>
            </span>
          </div>
        </div>
      </div>
      <p className="settings-mcp-local__where">
        <span className="settings-mcp-local__where-key">Access</span>
        <span>
          Threads that turn this on act {who ? <strong>as {who}</strong> : "as this account"} on{" "}
          {isEnterprise ? <code>{host}</code> : "GitHub"}, with every repository and organization
          that account can reach. The connection&rsquo;s Tool approval decides which calls ask
          first.
        </span>
      </p>
    </div>
  );
}

/** The outcome of a Test: what it read, or what to fix. */
export function GithubConnectionTestResult(props: {
  host?: string;
  result: TestGithubMcpConnectionResponse;
  skillsRequested: boolean;
}) {
  const result = props.result;
  const host = props.host ? githubMcpHost({ host: props.host }) : GITHUB_MCP_PUBLIC_HOST;
  if (result.ok) {
    const who = result.account.login
      ? `Signed in to ${host} as @${result.account.login}. `
      : `Signed in to ${host}. `;
    const tools = `${result.toolCount} ${result.toolCount === 1 ? "tool" : "tools"}`;
    const skills = result.skillCount === undefined
      ? ""
      : ` and ${result.skillCount} ${result.skillCount === 1 ? "skill" : "skills"}`;
    // Asked for skills and got none: say so, rather than let the switch
    // read as if it worked.
    const noSkills = props.skillsRequested && result.skillCount === undefined
      ? " This server does not offer skills yet, so threads get GitHub's instructions instead."
      : "";
    return (
      <p className="settings-mcp-probe settings-mcp-probe--ok" role="status">
        {who}Read {tools}{skills}, then disconnected. Nothing is saved yet.{noSkills}
      </p>
    );
  }
  return (
    <div className="settings-mcp-probe settings-mcp-probe--err" role="alert">
      <span>{result.message}</span>
      {result.output ? (
        <pre className="settings-mcp-local__output" aria-label="Server output">{result.output}</pre>
      ) : null}
    </div>
  );
}

/**
 * GitHub (github.com) before anyone sets it up: one line in the connection
 * list, aligned with installed rows via its GitHub mark.
 */
export function GithubCompactRow(props: {
  disabled?: boolean;
  onSetUp: () => void;
}) {
  return (
    <CompactMcpConnectionRow
      icon={
        <McpServerIconBadge
          builtinIcon={<GitHubIcon aria-hidden="true" size={16} />}
          displayName="GitHub"
        />
      }
      meta={
        <>
          <code>{GITHUB_MCP_PUBLIC_HOST}</code> &middot; Issues, repositories and more &middot;
          signs in with your GitHub CLI
        </>
      }
      name="GitHub"
    >
      <button
        aria-label="Set up GitHub"
        className="button button--secondary"
        disabled={props.disabled}
        type="button"
        onClick={props.onSetUp}
      >
        Set up
      </button>
    </CompactMcpConnectionRow>
  );
}

/**
 * Static dashed row under Suggested for adding GitHub Enterprise hosts (both
 * self-hosted Enterprise Server and isolated GHE.com cloud tenants). Always
 * shown while GitHub MCP is available.
 */
export function GithubEnterpriseAddRow(props: {
  addedEnterpriseHosts: readonly string[];
  disabled?: boolean;
  unaddedDiscoveredHosts: readonly string[];
  onAdd: () => void;
}) {
  const { addedEnterpriseHosts, unaddedDiscoveredHosts } = props;
  const meta = unaddedDiscoveredHosts.length === 1 ? (
    <>
      <code>gh</code> is signed in to <code>{unaddedDiscoveredHosts[0]}</code> &middot; not added yet
    </>
  ) : unaddedDiscoveredHosts.length === 2 ? (
    <>
      <code>gh</code> is signed in to <code>{unaddedDiscoveredHosts[0]}</code> and{" "}
      <code>{unaddedDiscoveredHosts[1]}</code> &middot; not added yet
    </>
  ) : unaddedDiscoveredHosts.length >= 3 ? (
    <>
      <code>gh</code> is signed in to {unaddedDiscoveredHosts.length} enterprise hosts &middot; not added yet
    </>
  ) : addedEnterpriseHosts.length === 1 ? (
    <>
      <code>{addedEnterpriseHosts[0]}</code> added &middot; add another server or tenant
    </>
  ) : addedEnterpriseHosts.length > 1 ? (
    <>
      {addedEnterpriseHosts.length} hosts added &middot; add another server or tenant
    </>
  ) : (
    <>
      Your company&rsquo;s server or a GHE.com tenant &middot; signs in with <code>gh</code> for that host
    </>
  );

  return (
    <CompactMcpConnectionRow
      className="settings-mcp-row--add"
      icon={<span aria-hidden="true" className="settings-mcp-icon settings-mcp-icon--add">+</span>}
      meta={meta}
      name="GitHub Enterprise"
    >
      <button
        aria-label="Add GitHub Enterprise"
        className="button button--secondary"
        disabled={props.disabled}
        type="button"
        onClick={props.onAdd}
      >
        Add&hellip;
      </button>
    </CompactMcpConnectionRow>
  );
}
