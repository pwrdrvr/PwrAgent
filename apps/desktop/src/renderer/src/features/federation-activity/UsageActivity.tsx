import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import {
  parseUsageLimitProvider,
  usageActivityCoverage,
  type ReadUsageActivityResponse,
  type UsageAnalysisModelBackend,
} from "@pwragent/shared/contracts/usage-activity";
import { usageIncurredIn } from "@pwragent/shared/usage-timeline";
import { isAppServerBackendKind } from "@pwragent/shared/contracts/navigation";
import { type AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import { type DesktopHelperModelSettings } from "@pwragent/shared/helper-models";
import { formatFederationPeerDisplayLabelParts, type FederationTarget } from "@pwragent/shared/contracts/federation";
import { UsageSavingsView } from "./UsageSavingsView";
import { UsageTimeline, type UsageChartForecast, type UsageChartMember } from "./UsageTimeline";
import { UsageLimitsBand } from "./UsageLimitsBand";
import { UsageAccountTokenTrend } from "./UsageAccountTokenTrend";
import { UsageOverviewBand } from "./UsageOverviewBand";
import {
  cycleTriStateFilter,
  hasTriStateFilter,
  matchesTriStateFilter,
  overviewRowModelKey,
  overviewRowProviderLabel,
  removeTriStateFilterKey,
  type TriStateFilter,
} from "./usage-activity-overview";
import { UsageInspector, analysisModelKey, defaultAnalysisModel, parseAnalysisModelKey,
  type AnalysisModelChoice, type AnalysisScope, type UsageAnalysis } from "./UsageInspector";
import { UsageSignals, groupSignals } from "./UsageSignals";
import { USAGE_CUSTOM_RANGE_DEBOUNCE_MS, USAGE_SERIES, usageBucketBounds, usageBucketLabel, usageBuckets, type UsagePlacement, usageDimensionValue, type UsageDimension, usageNotCountedReason, usageSpendStrip, usageMoney as money, usageMoneyEstimate, usageCount as compact, usageClock } from "./usage-activity-presentation";
import { buildLimitAccounts, fiveHourSeries, limitLabel, projectLimit, seriesResetTimes, seriesStart, sinceResetSeries, unseenWindowStart, type LimitAccount, type LimitSeries } from "./usage-limits";
import { accountTokenUsageAccountKey, buildAccountTokenAccounts, type AccountTokenAccount } from "./usage-account-tokens";
import { PendingSpinner } from "../../components/PendingSpinner";
import { Select } from "../../components/Select";
import type { DesktopApi } from "../../lib/desktop-api";
import { summarizeUsageActivity, usageThreadKey, type OwnedUsageRow, type UsageGroup } from "./usage-activity-summary";
import { attributeUsage } from "./usage-attribution";
import { UsageAttributionBand } from "./UsageAttributionBand";
import { readUsageActivityInPieces } from "./usage-activity-pieces";
import { buildUsageAccounts, limitUsageAccountKey, usageAccountKey, usageAccountProvider, type UsageAccount } from "./usage-activity-accounts";
import { USAGE_RESULTS_MAX_HEIGHT, USAGE_RESULTS_MIN_HEIGHT, clampUsageResultsHeight, readStoredUsageResultsHeight,
  writeStoredUsageResultsHeight } from "./usage-activity-layout";

const DAY = 86_400_000;
// Owners reject windows over 31 days; longer periods are read in pieces.
const MAX_WINDOW = 90 * DAY;
/** A focused window rereads when its data is older than this. */
const STALE_AFTER = 60_000;
const LOCAL_TIME_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;
const time = (value: number) => new Date(value).toLocaleString();
const localDate = (date: Date) => new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
const sourceId = (target: FederationTarget) => target.scope === "local" ? "local" : target.instanceId;

/** `label` is the full name; the toggle draws `shortLabel` when the machine has one. */
type Source = { label: string; shortLabel?: string; target: FederationTarget; status?: string };

function usageInstanceLabels(peer: Parameters<typeof formatFederationPeerDisplayLabelParts>[0]): Pick<Source, "label" | "shortLabel"> {
  const { label, shortLabel, profileName } = formatFederationPeerDisplayLabelParts(peer);
  const suffix = profileName ? ` (${profileName})` : "";
  return { label: `${label}${suffix}`, ...(shortLabel ? { shortLabel: `${shortLabel}${suffix}` } : {}) };
}

type Preset = "reset" | "five" | "today" | "day" | "week" | "month" | "quarter" | "custom";
type SourceResult = Source & { data?: ReadUsageActivityResponse; error?: string };
type Snapshot = {
  queryKey: string; from: number; to: number; preset: Preset; readAt: number;
  rows: OwnedUsageRow[]; sources: SourceResult[]; accounts: LimitAccount[]; tokenAccounts: AccountTokenAccount[];
};

const PRESETS: Array<{ value: Preset; label: string; title: string }> = [
  { value: "reset", label: "Since reset", title: "Since the account's longest limit last reset" },
  { value: "five", label: "5-hour window", title: "The current 5-hour limit window" },
  { value: "today", label: "Today", title: "Since midnight" },
  { value: "day", label: "24 h", title: "The last 24 hours" },
  { value: "week", label: "7 days", title: "The last 7 days" },
  { value: "month", label: "30 days", title: "The last 30 days" },
  { value: "quarter", label: "90 days", title: "The last 90 days" },
  { value: "custom", label: "Custom", title: "Choose a start and end" },
];

const isOnline = (source: Source) => source.target.scope === "local" || source.status === undefined || source.status === "connected";

/**
 * The account whose limits drive the reset presets and the chart's line: the
 * one the operator picked, else this instance's account with the provider the
 * window was opened for (Codex's by default).
 */
function focusAccount(accounts: LimitAccount[], preferred: string | undefined, provider: string) {
  const local = (account: LimitAccount) => account.ownerKeys.includes("local");
  return accounts.find((account) => account.key === preferred)
    ?? accounts.find((account) => account.provider === provider && local(account))
    ?? accounts.find((account) => account.provider === provider)
    ?? accounts.find(local) ?? accounts[0];
}

/** Where a limit-based preset starts, once the account's limits are known. */
function limitStart(preset: Preset, account: LimitAccount | undefined) {
  return preset === "reset" ? seriesStart(sinceResetSeries(account))
    : preset === "five" ? seriesStart(fiveHourSeries(account)) : undefined;
}

/**
 * A peer that answers "no handler" runs a PwrAgent from before usage activity;
 * one that answers "not connected" dropped between discovery and the read.
 */
function unavailableKind(error: string): "outdated" | "offline" | "failed" {
  if (/method_not_found|No federation handler|PWF3 request failed \((?:258|771)\)/i.test(error)) return "outdated";
  if (/target_unavailable|not connected|PWF3 request failed \((?:769|770)\)/i.test(error)) return "offline";
  return "failed";
}

const DIMENSION_LABELS: Record<UsageDimension, string> = { thread: "Thread", model: "Model", provider: "Provider", account: "Account", instance: "Instance" };

/** One analysis per thread and turn; its answer stays with it while the operator looks elsewhere. */
const analysisKey = (row: OwnedUsageRow, turnId: string | undefined) =>
  `${sourceId(row.target)}|${row.line.backend}|${row.line.threadId}|${turnId ?? "recent"}`;

/** The current pace carried to the limit's reset, for a window that ends now. */
function limitForecast(series: LimitSeries | undefined): UsageChartForecast | undefined {
  const projection = series ? projectLimit(series) : undefined;
  const resetAt = series?.latest.resetAt;
  if (!series || !projection || resetAt === undefined) return undefined;
  const { latest } = series;
  return { start: { at: latest.at, percent: latest.usedPercent }, resetAt,
    ...projection.kind === "full"
      ? { end: { at: projection.at, percent: 100 }, fullAt: projection.at }
      : { end: { at: projection.resetAt, percent: projection.percent } } };
}

/** An IPC failure without the "Error invoking remote method …: Error:" wrapping Electron adds. */
const plainError = (cause: unknown) =>
  String(cause).replace(/^(?:Error: |Error invoking remote method '[^']*': )+/, "");

function nameList(names: string[]) {
  return names.length <= 3 ? names.join(", ") : `${names.slice(0, 2).join(", ")} and ${names.length - 2} more`;
}

export function UsageActivity({ desktopApi, initialProvider, onLensChange }: {
  desktopApi?: DesktopApi;
  /** Focus this provider's account limits, as the surface that opened the window asked. */
  initialProvider?: string;
  onLensChange?: (savings: boolean) => void;
}) {
  const [savings, setSavings] = useState(false);
  const showLens = useCallback((next: boolean) => {
    setSavings(next);
    onLensChange?.(next);
  }, [onLensChange]);
  const [sources, setSources] = useState<Source[]>([{ label: "This instance", target: { scope: "local" } }]);
  // Until discovery settles, a read would miss every peer and immediately be
  // replaced; the first read waits for it.
  const [peersReady, setPeersReady] = useState(() => !desktopApi?.readFederationActivity);
  const [disabled, setDisabled] = useState<Set<string>>(() => new Set());
  const [preset, setPreset] = useState<Preset>("week");
  const [lens, setLens] = useState<"threads" | "excluded">("threads");
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState("cost");
  const [bucket, setBucket] = useState<number>();
  const [dimension, setDimension] = useState<UsageDimension>("thread");
  const [placement, setPlacement] = useState<UsagePlacement>("completion");
  // One model, provider or instance the thread list is narrowed to from Spend by.
  const [facet, setFacet] = useState<string>();
  // Tri-state multi-select filters from the Overview band (unfiltered → include → exclude → unfiltered).
  const [providerFilters, setProviderFilters] = useState<TriStateFilter>({});
  const [modelFilters, setModelFilters] = useState<TriStateFilter>({});
  const [from, setFrom] = useState(() => { const day = new Date(); day.setHours(0, 0, 0, 0); return localDate(day); });
  const [to, setTo] = useState(() => localDate(new Date()));
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [focusKey, setFocusKey] = useState<string>();
  const [focusProvider, setFocusProvider] = useState(initialProvider ?? "openai");
  const [accountFilter, setAccountFilter] = useState("");
  const [rememberedAccount, setRememberedAccount] = useState<UsageAccount>();
  // Operator names for accounts, kept in this profile's config and never sent to peers.
  const [accountNames, setAccountNames] = useState<Record<string, string>>({});
  const [renaming, setRenaming] = useState<string>();
  const [savingName, setSavingName] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const [selectedKey, setSelectedKey] = useState<string>();
  const [selectedExcluded, setSelectedExcluded] = useState<OwnedUsageRow>();
  const [turn, setTurn] = useState<OwnedUsageRow>();
  const [scope, setScope] = useState<AnalysisScope>("turn");
  const [models, setModels] = useState<AnalysisModelChoice[]>([]);
  // An explicit pick; undefined follows the Usage analysis default model.
  const [model, setModel] = useState<string>();
  const [helperModels, setHelperModels] = useState<DesktopHelperModelSettings>();
  const [entryLimit, setEntryLimit] = useState("40");
  const [characterLimit, setCharacterLimit] = useState("20000");
  const [analysis, setAnalysis] = useState<UsageAnalysis>();
  const [dismissedCoverage, setDismissedCoverage] = useState<string>();
  const [resultsHeight, setResultsHeight] = useState(readStoredUsageResultsHeight);
  const resultsRef = useRef<HTMLDivElement>(null);
  const dragHeightRef = useRef<number | undefined>(undefined);
  const resizeCleanupRef = useRef<(() => void) | undefined>(undefined);
  const mounted = useRef(true);
  const readSeq = useRef(0);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      resizeCleanupRef.current?.();
    };
  }, []);

  const discoverPeers = useCallback(() => {
    if (!desktopApi?.readFederationActivity) return;
    void desktopApi.readFederationActivity({ includeHistory: false }).then((value) => {
      if (!mounted.current) return;
      const { health } = value;
      const local = usageInstanceLabels({ label: health.localLabel ?? "This instance",
        shortLabel: health.localLabel ? health.localShortLabel : undefined, profileName: health.localProfileName });
      setSources([{ ...local, target: { scope: "local" } },
        ...health.peers.filter((peer) => peer.id !== health.instanceId).map((peer) => ({
          ...usageInstanceLabels(peer), status: peer.status, target: { scope: "remote" as const, instanceId: peer.id },
        }))]);
    }).catch(() => { /* Reads still cover this instance. */ })
      .finally(() => { if (mounted.current) setPeersReady(true); });
  }, [desktopApi]);
  useEffect(() => { discoverPeers(); }, [discoverPeers]);
  // Opened again from another provider's surface: chart that provider's limits.
  const accountFilterRef = useRef(accountFilter);
  accountFilterRef.current = accountFilter;
  const selectAccountRef = useRef<(key: string) => void>(() => {});
  useEffect(() => desktopApi?.onUsageActivityFocusProvider?.((value) => {
    const provider = parseUsageLimitProvider(value);
    if (!provider) return;
    showLens(false);
    setFocusProvider(provider);
    setFocusKey(undefined);
    // A filter on another provider's account would hide the one asked for.
    const filter = accountFilterRef.current;
    if (filter && usageAccountProvider(filter) !== provider) selectAccountRef.current("");
  }), [desktopApi, showLens]);
  useEffect(() => {
    if (savings) return;
    const readModelSettings = () => void desktopApi?.readSettings?.({}).then((value) => {
      if (!mounted.current) return;
      setHelperModels(value.snapshot.models.helperModels);
      setAccountNames(value.snapshot.models.usageAccountNames ?? {});
    }).catch(() => { /* Automatic stays the default, and accounts keep their derived names. */ });
    readModelSettings();
    // Config writes are not broadcast. Coming back from Settings or another
    // window focuses this one, so a Helper model or account name change lands then.
    window.addEventListener("focus", readModelSettings);
    return () => window.removeEventListener("focus", readModelSettings);
  }, [desktopApi, savings]);

  const allSummary = useMemo(() => snapshot ? summarizeUsageActivity(snapshot.rows, snapshot.from, snapshot.to) : undefined, [snapshot]);
  const usageAccounts = useMemo(() => buildUsageAccounts(allSummary?.rows ?? [], snapshot?.accounts ?? [], accountNames, snapshot?.tokenAccounts ?? []),
    [allSummary, snapshot, accountNames]);
  const selectedAccount = usageAccounts.find((account) => account.key === accountFilter) ?? rememberedAccount;
  // A selected historical account may have no usage in the next period. Keep
  // its selection and show zero, rather than silently broadening to all accounts.
  const accountChoices = useMemo(
    () => rememberedAccount && !usageAccounts.some((account) => account.key === rememberedAccount.key)
      ? [...usageAccounts, rememberedAccount] : usageAccounts,
    [usageAccounts, rememberedAccount],
  );
  const accountLabels = useMemo(() => new Map(accountChoices.map((account) => [account.key, account.label])), [accountChoices]);
  // Spend per account over the whole period, for the account menu.
  const accountCosts = useMemo(() => {
    const costs = new Map<string, number>();
    for (const group of allSummary?.groups ?? []) {
      for (const row of group.rows) {
        const key = usageAccountKey(row);
        costs.set(key, (costs.get(key) ?? 0) + (row.line.priceStatus === "priced" && row.line.currency === "USD" ? row.line.totalCostMicros : 0));
      }
    }
    return costs;
  }, [allSummary]);
  // Spend by account, and the account on each thread row, only when there is more than one to tell apart.
  const multipleAccounts = accountCosts.size > 1;
  // Deduplicate before filtering: an unkeyed monitor copy must not become a
  // second charge when its authoritative live turn belongs to a known account.
  const summary = useMemo(() => snapshot && allSummary && accountFilter
    ? summarizeUsageActivity(allSummary.rows.filter((row) => usageAccountKey(row) === accountFilter), snapshot.from, snapshot.to)
    : allSummary, [snapshot, allSummary, accountFilter]);
  // Overview filters scope everything below the Overview except account
  // limits, which a provider or model cannot split.
  const hasOverviewFilters = hasTriStateFilter(providerFilters) || hasTriStateFilter(modelFilters);
  const scopedSummary = useMemo(() => snapshot && summary && hasOverviewFilters
    ? summarizeUsageActivity(summary.groups.flatMap((group) => group.rows).filter((row) =>
      matchesTriStateFilter(providerFilters, overviewRowProviderLabel(row.line))
      && matchesTriStateFilter(modelFilters, overviewRowModelKey(row.line))), snapshot.from, snapshot.to)
    : summary, [snapshot, summary, hasOverviewFilters, providerFilters, modelFilters]);
  const selectedGroup = selectedKey ? summary?.groups.find((group) => group.key === selectedKey) : undefined;
  const inspected = selectedGroup?.rows[0] ?? selectedExcluded;
  const analysisTarget = scope === "turn" && turn?.line.turnId ? turn : inspected;
  const analysisTurnId = scope === "turn" ? analysisTarget?.line.turnId : undefined;
  const currentAnalysisKey = analysisTarget ? analysisKey(analysisTarget, analysisTurnId) : undefined;
  const analyzing = analysis?.status === "running";
  const modelTarget = analysisTarget?.target;
  const modelTargetKey = modelTarget ? sourceId(modelTarget) : undefined;
  // Only an owner that lists a backend runs analysis on it. An older owner
  // lists none and would ask Codex for a Grok model, so it gets Codex only.
  const ownerBackends: readonly UsageAnalysisModelBackend[] = snapshot?.sources
    .find((source) => sourceId(source.target) === modelTargetKey)?.data?.analysisModelBackends ?? ["codex"];
  const ownerBackendsKey = ownerBackends.join(",");
  useEffect(() => {
    let disposed = false;
    setModels([]);
    // Before the owner's models arrive, and if they never do, a choice on a
    // backend this owner does not list is not sent to it.
    setModel((current) => current && ownerBackends.includes(parseAnalysisModelKey(current).backend) ? current : undefined);
    if (modelTarget) void desktopApi?.listBackends?.({ federationTarget: modelTarget }).then((value) => {
      if (disposed) return;
      const choices = ownerBackends.flatMap((kind) => {
        const backend = value.backends.find((item) => item.kind === kind);
        if (!backend || (kind !== "codex" && !backend.available)) return [];
        return (backend.launchpadOptions?.models ?? []).map((item) => ({ backend: kind, id: item.id, label: item.label ?? item.id, agent: backend.label }));
      });
      setModels(choices);
      // An agent this owner cannot run falls back to the default. A Codex
      // model stays selectable; the owner reports its availability.
      setModel((current) => current === undefined || parseAnalysisModelKey(current).backend === "codex"
        || choices.some((item) => analysisModelKey(item.backend, item.id) === current) ? current : undefined);
    }).catch(() => { /* The default stays selectable; the owner reports availability. */ });
    return () => { disposed = true; };
    // Refetch per owner, not per selected row.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [desktopApi, modelTargetKey, ownerBackendsKey]);

  const defaultModel = useMemo(() => defaultAnalysisModel(helperModels, models, ownerBackends),
    // ownerBackends is rebuilt each render; its key is stable.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [helperModels, models, ownerBackendsKey]);
  const selectedModel = model ?? defaultModel.value;
  const enabledSources = sources.filter((source) => isOnline(source) && !disabled.has(sourceId(source.target)));
  const offlineSources = sources.filter((source) => !isOnline(source));
  const limitPreset = preset === "reset" || preset === "five";
  const queryKey = JSON.stringify([enabledSources.map((source) => sourceId(source.target)), preset,
    preset === "custom" ? [from, to] : null, limitPreset ? [focusKey ?? null, accountFilter, focusProvider] : null]);
  const scopedLimits = (accounts: LimitAccount[]) => accountFilter
    ? accounts.filter((account) => limitUsageAccountKey(account) === accountFilter) : accounts;
  const scopedTokenAccounts = (accounts: AccountTokenAccount[]) => accountFilter
    ? accounts.filter((account) => accountTokenUsageAccountKey(account) === accountFilter) : accounts;

  const readAll = async (targets: Source[], start: number, end: number,
    includeAccountTokenUsage: (source: Source) => boolean, shouldContinue: () => boolean) => {
    const results: SourceResult[] = [];
    // At most four owners read at once. Each rejects a window over 31 days and
    // returns at most 5,000 rows, so a long or busy period is read in pieces.
    for (let offset = 0; offset < targets.length; offset += 4) {
      results.push(...await Promise.all(targets.slice(offset, offset + 4).map(async (source) => {
        try {
          return {
            ...source,
            data: await readUsageActivityInPieces((window, includeTokens) => desktopApi!.readUsageActivity!({
              from: window.from, to: window.to, federationTarget: source.target, includeTimeline: true,
              ...(includeTokens ? { includeAccountTokenUsage: true } : {}),
            }), { from: start, to: end }, { includeAccountTokenUsage: includeAccountTokenUsage(source), shouldContinue }),
          };
        } catch (cause) { return { ...source, error: String(cause) }; }
      })));
    }
    return results;
  };
  const accountsOf = (results: SourceResult[]) => buildLimitAccounts(results.filter((source) => source.data).map((source) => ({
    // An older owner reports Codex alone, in the single-reading fields.
    owner: source.label, target: source.target, current: source.data!.limitObservations ?? source.data!.limitObservation,
    history: [...source.data!.limitHistory ?? [], ...source.data!.providerLimitHistory ?? []],
  })));
  const tokenAccountsOf = (results: SourceResult[]) => buildAccountTokenAccounts(results.filter((source) => source.data).map((source) => ({
    owner: source.label, target: source.target, observations: source.data!.accountTokenUsage,
  })));

  const readSelection = async () => {
    if (!desktopApi?.readUsageActivity) return;
    const seq = ++readSeq.current;
    const now = Date.now();
    const end = preset === "custom" ? new Date(to).getTime() : now;
    const today = new Date(end); today.setHours(0, 0, 0, 0);
    // A limit preset starts where the account's window began. Until limits are
    // known, read the longest such window and narrow once they arrive.
    const known = limitStart(preset, focusAccount(scopedLimits(snapshot?.accounts ?? []), focusKey, focusProvider));
    let start = preset === "custom" ? new Date(from).getTime()
      : preset === "today" ? today.getTime()
      : preset === "day" ? end - DAY
      : preset === "week" ? end - 7 * DAY
      : preset === "month" ? end - 30 * DAY
      : preset === "quarter" ? end - 90 * DAY
      : known ?? end - (preset === "five" ? 5 * 3_600_000 : 8 * DAY);
    if (preset !== "custom") start = Math.max(start, end - MAX_WINDOW);
    if (!Number.isFinite(start) || !Number.isFinite(end) || start >= end || end - start > MAX_WINDOW) {
      // This supersedes any read in flight, which then returns without
      // clearing the busy state, so clear it here.
      setPending(false); setError("Choose a start before the end, within 90 days."); return;
    }
    // A refresh of the same selection keeps what the operator was looking at.
    const sameQuery = snapshot?.queryKey === queryKey;
    setPending(true); setError(undefined);
    if (!sameQuery) {
      setSelectedKey(undefined); setSelectedExcluded(undefined); setTurn(undefined); setBucket(undefined); setFacet(undefined);
      setProviderFilters({}); setModelFilters({});
    }
    // A superseded read stops issuing owner reads; its result is discarded below.
    const current = () => mounted.current && seq === readSeq.current;
    let results = await readAll(enabledSources, start, end, () => true, current);
    if (!mounted.current || seq !== readSeq.current) return;
    let accounts = accountsOf(results);
    // Only owners that answered: one that failed the first read asks again below,
    // so a retried answer is never mistaken for an older peer's.
    const initialTokenUsageBySource = new Map(results.filter((source) => source.data)
      .map((source) => [sourceId(source.target), source.data!.accountTokenUsage]));
    const resolved = limitStart(preset, focusAccount(scopedLimits(accounts), focusKey, focusProvider));
    if (resolved !== undefined && resolved < end) {
      const bounded = Math.max(resolved, end - MAX_WINDOW);
      if (Math.abs(bounded - start) > 60_000) {
        // Read once more over the window itself: from its start when it began
        // earlier than what was read, and when it began later, so the owners'
        // helper rollups and bars fit the window instead of straddling its start.
        // Account-wide daily token history is period-independent, so reuse the
        // first pass rather than polling `account/usage/read` a second time.
        results = (await readAll(enabledSources, bounded, end,
          (source) => !initialTokenUsageBySource.has(sourceId(source.target)), current)).map((source) => {
          const accountTokenUsage = source.data?.accountTokenUsage ?? initialTokenUsageBySource.get(sourceId(source.target));
          return source.data && accountTokenUsage ? { ...source, data: { ...source.data, accountTokenUsage } } : source;
        });
        if (!mounted.current || seq !== readSeq.current) return;
        accounts = accountsOf(results);
      }
      start = bounded;
    }
    const tokenAccounts = tokenAccountsOf(results);
    setSnapshot({ queryKey, from: start, to: end, preset, readAt: Date.now(), sources: results, accounts, tokenAccounts,
      // A narrowed window drops turns that finished before it began; they are
      // outside the window, not intervals that straddle its start.
      rows: results.flatMap((source) => (source.data?.rows ?? [])
        .filter((row) => row.line.completedAt === undefined || row.line.completedAt >= start)
        .map((row) => ({ ...row, owner: source.label, target: source.target }))) });
    setPending(false);
  };
  // A read that throws while building the page stops being busy and says so,
  // unless a later read has superseded it. readSelection takes its sequence
  // number before its first await, so it is current here.
  const refresh = async () => {
    const reading = readSelection();
    const seq = readSeq.current;
    try {
      await reading;
    } catch (cause) {
      if (!mounted.current || seq !== readSeq.current) return;
      setPending(false); setError(`Could not read usage: ${plainError(cause)}`);
    }
  };
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;
  const returningFromSavings = useRef(false);

  // Every selection change reads at once; a custom range waits for typing to
  // pause so each keystroke in a date field is not a read.
  useEffect(() => {
    if (savings) {
      returningFromSavings.current = true;
      return;
    }
    if (!peersReady || !desktopApi?.readUsageActivity) return;
    if (returningFromSavings.current) {
      returningFromSavings.current = false;
      const current = snapshotRef.current;
      if (current?.queryKey === queryKey && Date.now() - current.readAt < STALE_AFTER) return;
      discoverPeers();
    }
    const timer = window.setTimeout(() => void refreshRef.current(), preset === "custom" ? USAGE_CUSTOM_RANGE_DEBOUNCE_MS : 0);
    return () => window.clearTimeout(timer);
  }, [queryKey, peersReady, desktopApi, preset, savings, discoverPeers]);
  // Coming back to the window rereads data that has gone stale, and picks up
  // peers that connected meanwhile.
  useEffect(() => {
    if (savings) return;
    const onFocus = () => {
      const current = snapshotRef.current;
      if (!current || Date.now() - current.readAt < STALE_AFTER) return;
      discoverPeers();
      void refreshRef.current();
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [discoverPeers, savings]);

  const accountRows = useMemo(() => summary?.groups.flatMap((group) => group.rows) ?? [], [summary]);
  const included = useMemo(() => scopedSummary?.groups.flatMap((group) => group.rows) ?? [], [scopedSummary]);
  // Everything reported by a turn the period touches: the total's turns, those
  // that cross an edge, and those still running.
  const placeable = useMemo(() => (summary?.rows ?? []).filter((row) => snapshot
    && usageActivityCoverage(row, snapshot.from, snapshot.to) !== "unattributed"
    && matchesTriStateFilter(providerFilters, overviewRowProviderLabel(row.line))
    && matchesTriStateFilter(modelFilters, overviewRowModelKey(row.line))), [summary, snapshot, providerFilters, modelFilters]);
  const attribution = useMemo(() => snapshot ? attributeUsage(placeable, snapshot.from, snapshot.to) : undefined, [placeable, snapshot]);
  const bucketBounds = useMemo(() => snapshot ? usageBucketBounds(snapshot.from, snapshot.to) : [], [snapshot]);
  const instances = (snapshot?.sources ?? []).filter((source) => source.data).length;
  const shownDimension: UsageDimension = (dimension === "instance" && instances < 2) || (dimension === "account" && !multipleAccounts)
    ? "thread" : dimension;
  // The five most expensive threads (or models, providers, instances) get
  // chart colors; a thread keeps its color in every row, strip, and legend
  // entry. "Most expensive" is by what the chart shows: whole completed turns,
  // or what was used in the period, whichever turns used it.
  const { seriesIndex, ranking, memberOf, threadRows } = useMemo(() => {
    const completedGroups = scopedSummary?.groups ?? [];
    // A bucket member is the row's thread, model, provider or instance; its
    // thread is the group it rolls up to, so a helper counts as its parent.
    const rowThread = new Map(completedGroups.flatMap((group) => group.rows.map((row) => [row, group.key] as const)));
    // A turn outside the total stacks under its own thread, or its parent's
    // when only the parent finished a turn here.
    const groupKeys = new Set(completedGroups.map((group) => group.key));
    const threadOf = (row: OwnedUsageRow) => {
      const { backend, threadId, parentThreadId } = row.line;
      const own = usageThreadKey(backend, threadId);
      const parent = parentThreadId ? usageThreadKey(backend, parentThreadId) : own;
      return rowThread.get(row) ?? (!groupKeys.has(own) && groupKeys.has(parent) ? parent : own);
    };
    const memberOf = (row: OwnedUsageRow) => {
      const thread = threadOf(row);
      return { key: shownDimension === "thread" ? thread : usageDimensionValue(row, shownDimension), thread };
    };
    // Over the whole period, so a turn that lies inside it is exact even where
    // its split between bars is not.
    let ranking: Array<{ value: string; cost: number; estimated: number }>;
    if (placement === "completion" && shownDimension === "thread") {
      ranking = completedGroups.map((group) => ({ value: group.key, cost: group.cost, estimated: 0 }));
    } else {
      const costs = new Map<string, { cost: number; estimated: number }>();
      for (const row of placement === "used" ? placeable : included) {
        const { costMicros, estimatedMicros } = placement === "used" && snapshot ? usageIncurredIn(row, snapshot.from, snapshot.to)
          : { costMicros: row.line.priceStatus === "priced" && row.line.currency === "USD" ? row.line.totalCostMicros : 0, estimatedMicros: 0 };
        const { key } = memberOf(row);
        const known = costs.get(key);
        costs.set(key, { cost: (known?.cost ?? 0) + costMicros, estimated: (known?.estimated ?? 0) + estimatedMicros });
      }
      ranking = [...costs].map(([value, used]) => ({ value, ...used })).filter(({ cost }) => cost > 0 || shownDimension !== "thread")
        .sort((a, b) => b.cost - a.cost);
    }
    const seriesIndex = new Map(ranking.slice(0, USAGE_SERIES).map((item, index) => [item.value, index]));
    const threadRows = new Map(placeable.map((row) => [usageThreadKey(row.line.backend, row.line.threadId), row] as const));
    return { seriesIndex, ranking, memberOf, threadRows };
  }, [snapshot, scopedSummary, included, placeable, shownDimension, placement]);
  const activeFacet = shownDimension !== "thread" && facet !== undefined && ranking.some((item) => item.value === facet) ? facet : undefined;
  const buckets = useMemo(() => snapshot ? usageBuckets(placement === "used" ? placeable : included, snapshot.from, snapshot.to,
    (row) => seriesIndex.get(memberOf(row).key), memberOf, bucketBounds, placement) : undefined,
  [snapshot, included, placeable, placement, seriesIndex, memberOf, bucketBounds]);
  const selectedInterval = bucket === undefined ? undefined : buckets?.[bucket];
  const clearOverviewFilters = () => {
    setProviderFilters({});
    setModelFilters({});
  };
  const overviewFilterSummary = [
    ...Object.entries(providerFilters).map(([label, mode]) => `${mode === "include" ? "+" : "−"}${label}`),
    ...Object.entries(modelFilters).map(([name, mode]) => `${mode === "include" ? "+" : "−"}${name}`),
  ].join(", ");
  const filteredSummary = useMemo(() => snapshot && (selectedInterval || activeFacet !== undefined)
    ? summarizeUsageActivity(included.filter((row) => (!selectedInterval
      || (placement === "used" ? usageIncurredIn(row, selectedInterval.from, selectedInterval.to).costMicros > 0
        : row.line.completedAt! >= selectedInterval.from && row.line.completedAt! < selectedInterval.to))
      && (activeFacet === undefined || usageDimensionValue(row, shownDimension as Exclude<UsageDimension, "thread">) === activeFacet)),
    snapshot.from, snapshot.to)
    : scopedSummary, [snapshot, scopedSummary, included, selectedInterval, activeFacet, shownDimension, placement]);
  const normalizedSearch = search.toLocaleLowerCase();
  const groups = useMemo(() => {
    const base = filteredSummary?.groups ?? [];
    const matched = normalizedSearch
      ? base.filter((group) => `${group.title} ${group.rows[0].owner} ${group.rows[0].line.threadId}`.toLocaleLowerCase().includes(normalizedSearch))
      : [...base];
    return matched.sort((a, b) => sort === "tokens" ? (b.uncached + b.cached + b.output) - (a.uncached + a.cached + a.output)
      : sort === "recent" ? b.latestCompletedAt - a.latestCompletedAt : b.cost - a.cost);
  }, [filteredSummary, normalizedSearch, sort]);
  // A chart placed by use holds turns the total, and so the thread list, leaves
  // out: what each used in the selected bar, or in the whole period.
  const usedOutside = useMemo(() => {
    if (!snapshot || placement !== "used") return undefined;
    const { from, to } = selectedInterval ?? snapshot;
    const outside = new Set(summary?.excluded ?? []);
    return new Map(placeable.filter((row) => outside.has(row))
      .map((row) => [row, usageIncurredIn(row, from, to)] as const)
      .filter(([, used]) => used.costMicros > 0));
  }, [snapshot, summary, placeable, selectedInterval, placement]);
  const usedInBar = selectedInterval ? usedOutside : undefined;
  const onlyOutside = lens === "threads" && Boolean(usedInBar?.size);
  const excluded = useMemo(() => {
    const base = usedInBar ? [...usedInBar.keys()] : summary?.excluded ?? [];
    return normalizedSearch
      ? base.filter((row) => `${row.title} ${row.owner}`.toLocaleLowerCase().includes(normalizedSearch))
      : base;
  }, [summary, usedInBar, normalizedSearch]);
  const groupPresentation = useMemo(() => {
    const map = new Map<string, {
      strip: number[];
      stripMax: number;
      signals: ReturnType<typeof groupSignals>;
      modelNames: string;
      accountKeys: string[];
    }>();
    if (!snapshot || !filteredSummary) return map;
    for (const group of filteredSummary.groups) {
      const strip = usageSpendStrip(group.rows, snapshot.from, snapshot.to, bucketBounds);
      const stripMax = Math.max(1, ...strip);
      const signals = groupSignals(group);
      const helperSet = new Set(group.helperRows);
      const modelSet = new Set<string>();
      const accountSet = new Set<string>();
      for (const item of group.rows) {
        if (!helperSet.has(item) && !item.rollup) {
          modelSet.add(item.line.modelLabel ?? item.line.model ?? "Unknown model");
        }
        accountSet.add(usageAccountKey(item));
      }
      map.set(group.key, {
        strip,
        stripMax,
        signals,
        modelNames: [...modelSet].join(", "),
        accountKeys: [...accountSet],
      });
    }
    return map;
  }, [filteredSummary, snapshot, bucketBounds]);
  const total = useMemo(() => summary?.groups.reduce((value, group) => value + group.cost, 0) ?? 0, [summary]);
  const failures = (snapshot?.sources ?? []).filter((source) => source.error)
    .map((source) => ({ ...source, kind: unavailableKind(source.error!) }));
  const outdated = failures.filter((source) => source.kind === "outdated").map((source) => source.label);
  const offline = [...offlineSources.map((source) => source.label),
    ...failures.filter((source) => source.kind === "offline").map((source) => source.label)];
  const failed = failures.filter((source) => source.kind === "failed");
  const capped = (snapshot?.sources ?? []).filter((source) => source.data?.truncated).map((source) => source.label);
  const coverage = [
    outdated.length ? `${nameList(outdated)} ${outdated.length === 1 ? "needs" : "need"} a PwrAgent update to share usage` : "",
    offline.length ? `${nameList(offline)} ${offline.length === 1 ? "is" : "are"} offline` : "",
    failed.length ? `${nameList(failed.map((source) => source.label))} could not be read` : "",
    capped.length ? `${nameList(capped)} had too much usage to read in full; choose a shorter period for the rest` : "",
  ].filter(Boolean);
  const limitAccounts = scopedLimits(snapshot?.accounts ?? []);
  const tokenAccounts = scopedTokenAccounts(snapshot?.tokenAccounts ?? []);
  const legacyTokenOwners = tokenAccounts.length > 0
    ? (snapshot?.sources ?? [])
      .filter((source) => source.data && source.data.accountTokenUsage === undefined)
      .map((source) => source.label)
    : [];
  const focus = snapshot ? focusAccount(limitAccounts, focusKey, focusProvider) : undefined;
  // An account without a 5-hour limit reads the last 5 hours, and the line is
  // its longest limit, resets and all: the window is not that limit's.
  const fiveHour = fiveHourSeries(focus);
  const lineSeries = snapshot?.preset === "five" ? fiveHour ?? sinceResetSeries(focus) : sinceResetSeries(focus);
  // Only a window anchored on the limit ends now and belongs beside its reset.
  const forecast = snapshot?.preset === "reset" || (snapshot?.preset === "five" && fiveHour) ? limitForecast(lineSeries) : undefined;
  const coverageKey = coverage.join("|");
  // Only the turn's own account: another account's reset did not touch it.
  const inspectedTurn = turn ?? inspected;
  const inspectedLimits = inspectedTurn && limitAccounts.find((account) => limitUsageAccountKey(account) === usageAccountKey(inspectedTurn));
  const inspectedSeries = (snapshot?.preset === "five" ? fiveHourSeries(inspectedLimits) : undefined) ?? sinceResetSeries(inspectedLimits);
  const openThread = (row: OwnedUsageRow) => desktopApi?.openUsageThreadInMainWindow && isAppServerBackendKind(row.line.backend)
    ? () => void desktopApi.openUsageThreadInMainWindow!({
      backend: row.line.backend as AppServerBackendKind, threadId: row.line.threadId,
      ...row.target.scope === "remote" ? { federationTarget: row.target } : {},
    }).catch((cause: unknown) => { if (mounted.current) setError(`Could not open the thread: ${String(cause)}`); })
    : undefined;

  // A thread opens in the main window; a model, provider or instance narrows
  // the thread list to itself, and an account scopes the page. The legend and
  // the slice card both name members this way.
  const groupsByKey = useMemo(() => new Map((scopedSummary?.groups ?? []).map((group) => [group.key, group])), [scopedSummary]);
  const chartMember = (key: string): UsageChartMember => {
    if (shownDimension === "thread") {
      const group = groupsByKey.get(key);
      const row = group?.rows[0] ?? threadRows.get(key);
      return { title: group?.title ?? row?.title ?? key, onOpen: row ? openThread(row) : undefined };
    }
    if (shownDimension === "account") {
      const title = accountLabels.get(key) ?? key;
      return { title, filtered: accountFilter === key, filterTitle: `Show only ${title}: limits, spend and threads`,
        clearTitle: "Show all accounts", onFilter: () => selectAccount(accountFilter === key ? "" : key) };
    }
    return { title: key, filtered: activeFacet === key, onFilter: () => setFacet((current) => current === key ? undefined : key) };
  };

  const inspectGroup = (group: UsageGroup) => {
    setSelectedExcluded(undefined); setSelectedKey(group.key); setError(undefined);
    const turns = group.rows.filter((row) => row.line.priceStatus === "priced" && !row.rollup);
    setTurn([...turns.length ? turns : group.rows].sort((a, b) => b.line.totalCostMicros - a.line.totalCostMicros)[0]);
    setScope("turn");
  };
  const inspectExcluded = (row: OwnedUsageRow) => {
    setSelectedKey(undefined); setSelectedExcluded(row); setTurn(undefined); setScope("recent"); setError(undefined);
  };
  const closeInspector = () => { setSelectedKey(undefined); setSelectedExcluded(undefined); setTurn(undefined); };
  const selectAccount = (key: string) => {
    setAccountFilter(key); closeInspector(); setBucket(undefined); setFacet(undefined); setRenaming(undefined);
    clearOverviewFilters();
    const account = accountChoices.find((item) => item.key === key);
    setRememberedAccount(account);
    setFocusKey(account?.limitKey);
  };
  selectAccountRef.current = selectAccount;
  const saveAccountName = async (account: UsageAccount, value: string) => {
    if (!account.nameKey || !desktopApi?.writeSettingsConfig || savingName) return;
    const name = value.trim();
    setSavingName(true);
    try {
      // Start from the stored names, so a rename in another window is not undone.
      const stored = (await desktopApi.readSettings?.({}))?.snapshot.models.usageAccountNames ?? accountNames;
      const next = { ...stored };
      if (name) next[account.nameKey] = name;
      else delete next[account.nameKey];
      const result = await desktopApi.writeSettingsConfig({ patch: { models: { usageAccountNames: next } } });
      if (!mounted.current) return;
      setAccountNames(result.snapshot.models.usageAccountNames ?? next);
      if (name) setRememberedAccount((current) => current?.key === account.key ? { ...current, label: name } : current);
      setRenaming(undefined);
    } catch (cause) {
      if (mounted.current) setError(`Could not save the account name: ${plainError(cause)}`);
    } finally {
      if (mounted.current) setSavingName(false);
    }
  };
  const runAnalysis = () => {
    const target = analysisTarget;
    const key = currentAnalysisKey;
    if (!target || !key || !desktopApi?.analyzeUsageActivity || analyzing) return;
    const turnId = analysisTurnId;
    const choice = parseAnalysisModelKey(selectedModel);
    const started = { key, startedAt: Date.now(), owner: target.owner,
      modelLabel: models.find((item) => analysisModelKey(item.backend, item.id) === selectedModel)?.label
        ?? (selectedModel === defaultModel.value ? defaultModel.label : choice.id) };
    setAnalysis({ ...started, status: "running" });
    const settle = (next: UsageAnalysis) => { if (mounted.current) setAnalysis(next); };
    // Codex is sent as before, so a request to an older owner is unchanged.
    void desktopApi.analyzeUsageActivity({ backend: target.line.backend as AppServerBackendKind, threadId: target.line.threadId,
      ...turnId ? { turnId } : {}, federationTarget: target.target, model: choice.id,
      ...choice.backend !== "codex" ? { modelBackend: choice.backend } : {},
      entryLimit: Number(entryLimit), characterLimit: Number(characterLimit) })
      .then((result) => settle({ ...started, status: "done", result }))
      .catch((cause: unknown) => settle({ ...started, status: "failed", error: plainError(cause) }));
  };
  // The grip under the thread list sets its height; double-click returns it to filling the window.
  const resizeResults = (event: ReactPointerEvent<HTMLDivElement>) => {
    resizeCleanupRef.current?.();
    const grip = event.currentTarget;
    const startY = event.clientY;
    const startHeight = resultsRef.current?.getBoundingClientRect().height ?? USAGE_RESULTS_MIN_HEIGHT;
    let latest: number | undefined;
    let frameId: number | undefined;
    grip.setPointerCapture?.(event.pointerId);
    const applyLiveHeight = () => {
      frameId = undefined;
      if (latest === undefined || !mounted.current) return;
      const resultsEl = resultsRef.current;
      if (resultsEl) {
        resultsEl.style.flex = "none";
        resultsEl.style.height = `${latest}px`;
      }
      grip.setAttribute("aria-valuenow", String(Math.round(latest)));
    };
    const move = (next: PointerEvent) => {
      latest = clampUsageResultsHeight(startHeight + next.clientY - startY);
      dragHeightRef.current = latest;
      if (frameId === undefined) {
        frameId = window.requestAnimationFrame(applyLiveHeight);
      }
    };
    const cleanup = () => {
      if (frameId !== undefined) {
        window.cancelAnimationFrame(frameId);
        frameId = undefined;
      }
      dragHeightRef.current = undefined;
      grip.removeEventListener("pointermove", move);
      grip.removeEventListener("pointerup", end);
      grip.removeEventListener("pointercancel", end);
      if (resizeCleanupRef.current === cleanup) resizeCleanupRef.current = undefined;
    };
    const end = () => {
      cleanup();
      // A click without a drag leaves a list that fills the window as it was.
      if (latest !== undefined) {
        applyLiveHeight();
        if (mounted.current) setResultsHeight(latest);
        writeStoredUsageResultsHeight(latest);
      }
    };
    resizeCleanupRef.current = cleanup;
    grip.addEventListener("pointermove", move);
    grip.addEventListener("pointerup", end);
    grip.addEventListener("pointercancel", end);
  };
  const nudgeResults = (delta: number) => {
    const next = clampUsageResultsHeight((resultsHeight ?? resultsRef.current?.getBoundingClientRect().height ?? USAGE_RESULTS_MIN_HEIGHT) + delta);
    setResultsHeight(next);
    writeStoredUsageResultsHeight(next);
  };
  const toggleSource = (id: string) => setDisabled((current) => {
    const next = new Set(current);
    if (next.has(id)) next.delete(id);
    else if (enabledSources.length > 1) next.add(id);
    return next;
  });

  const effectiveResultsHeight = dragHeightRef.current ?? resultsHeight;

  const usageLens = <div className="usage-segmented usage-lens" role="group" aria-label="Usage view">
    <button type="button" aria-pressed={!savings} onClick={() => showLens(false)}>Limits and spend</button>
    <button type="button" aria-pressed={savings} onClick={() => showLens(true)}>Savings</button>
  </div>;
  if (savings) return <UsageSavingsView desktopApi={desktopApi} lens={usageLens} />;

  return <div className="usage-workspace" aria-label="Usage Activity" aria-busy={pending}>
    <div className="usage-controls" title={`Times in ${LOCAL_TIME_ZONE}`}>
      {usageLens}
      <div className="usage-instances" role="group" aria-label="Instances">
        {sources.map((source) => {
          const id = sourceId(source.target);
          const online = isOnline(source);
          return <button type="button" key={id} className={`usage-instance${online ? "" : " is-offline"}`}
            aria-pressed={online && !disabled.has(id)} disabled={!online} onClick={() => toggleSource(id)}
            aria-label={source.shortLabel ? source.label : undefined}
            title={online ? source.label : `${source.label} is offline`}><i aria-hidden="true" />{source.shortLabel ?? source.label}</button>;
        })}
      </div>
      <label className="usage-account-filter"><span className="usage-sr-only">Account</span><Select value={accountFilter} onChange={selectAccount} options={[
        { value: "", label: "All accounts", description: `${usageAccounts.length} ${usageAccounts.length === 1 ? "account" : "accounts"}` },
        ...accountChoices.map((account) => ({ value: account.key, label: account.label,
          description: [account.detail, money(accountCosts.get(account.key) ?? 0)].filter(Boolean).join(" · ") })),
      ]} /></label>
      <div className="usage-segmented" role="group" aria-label="Period">
        {PRESETS.map((item) => <button type="button" key={item.value} aria-pressed={preset === item.value}
          title={item.value === "five" && focus && !fiveHour ? "The last 5 hours. This account has no 5-hour limit." : item.title}
          onClick={() => setPreset(item.value)}>{item.label}</button>)}
      </div>
      {preset === "custom" ? <><label className="usage-date">From <input type="datetime-local" value={from} onChange={(event) => setFrom(event.target.value)} /></label>
        <label className="usage-date">To <input type="datetime-local" value={to} onChange={(event) => setTo(event.target.value)} /></label></> : null}
      <span className="usage-controls__spacer" />
      <span className="usage-controls__asof">{snapshot ? `Read ${usageClock(snapshot.readAt)}` : LOCAL_TIME_ZONE}</span>
      <button type="button" className="usage-button" disabled={pending || !desktopApi?.readUsageActivity} onClick={() => void refresh()}>{pending ? <><PendingSpinner pairing="paired" size="sm" />Reading…</> : "Refresh"}</button>
    </div>
    {error ? <p role="alert" className="usage-error">{error}</p> : null}
    {coverage.length && coverageKey !== dismissedCoverage ? <div className="usage-coverage" role="status"><span className="usage-status-dot is-partial" aria-hidden="true" />
      <span className="usage-coverage__text">Not included: {coverage.join(" · ")}.</span>
      <button type="button" className="usage-icon-button usage-coverage__dismiss" aria-label="Dismiss notice"
        title="Hide until a different set of instances is missing" onClick={() => setDismissedCoverage(coverageKey)}>×</button>
      {failures.length ? <details className="usage-coverage__details"><summary>Details</summary>
        <ul>{failures.map((source) => <li key={sourceId(source.target)}><strong>{source.label}</strong> {source.error}</li>)}</ul></details> : null}
    </div> : null}
    {snapshot && summary ? <>
      {selectedAccount ? <div className="usage-account-scope" role="group" aria-label="Account scope">
        {renaming === selectedAccount.key ? <form className="usage-account-scope__rename" onSubmit={(event) => {
          event.preventDefault();
          void saveAccountName(selectedAccount, String(new FormData(event.currentTarget).get("name") ?? ""));
        }}>
          <label><span className="usage-sr-only">Account name</span><input name="name" autoFocus maxLength={60} disabled={savingName}
            defaultValue={selectedAccount.nameKey ? accountNames[selectedAccount.nameKey] ?? "" : ""} placeholder={selectedAccount.label}
            onKeyDown={(event) => { if (event.key === "Escape") { event.preventDefault(); setRenaming(undefined); } }} /></label>
          <button type="submit" className="usage-button" disabled={savingName}>{savingName ? "Saving…" : "Save"}</button>
          <button type="button" className="usage-link" onClick={() => setRenaming(undefined)}>Cancel</button>
          <span className="usage-subtle">Only this profile shows this name. Leave blank for the default.</span>
        </form> : <>
          <span className="usage-account-scope__text">Showing <strong>{selectedAccount.label}</strong>{selectedAccount.unknown
            ? ". No account was recorded for these turns: they ran before account tracking, or on a provider that reports none. Set an Account group in Settings → AI Providers to label new turns."
            : `${selectedAccount.detail ? ` · ${selectedAccount.detail}` : ""}. Limits, spend, chart and threads are this account only.`}</span>
          {selectedAccount.nameKey && desktopApi?.writeSettingsConfig
            ? <button type="button" className="usage-link" onClick={() => setRenaming(selectedAccount.key)}>Rename</button> : null}
        </>}
        <button type="button" className="usage-link" onClick={() => selectAccount("")}>All accounts</button>
      </div> : null}
      <UsageOverviewBand
        groups={summary.groups}
        from={snapshot.from}
        to={snapshot.to}
        providerFilters={providerFilters}
        onToggleProvider={(providerLabel) => setProviderFilters((current) => cycleTriStateFilter(current, providerLabel))}
        onRemoveProviderFilter={(providerLabel) => setProviderFilters((current) => removeTriStateFilterKey(current, providerLabel))}
        modelFilters={modelFilters}
        onToggleModel={(modelName) => setModelFilters((current) => cycleTriStateFilter(current, modelName))}
        onRemoveModelFilter={(modelName) => setModelFilters((current) => removeTriStateFilterKey(current, modelName))}
        onClearModelFilters={() => setModelFilters({})}
        onClearFilters={clearOverviewFilters}
        readable={snapshot.sources.some((source) => source.data)}
      />
      <UsageLimitsBand accounts={limitAccounts} focusKey={focus?.key} onFocus={setFocusKey} now={snapshot.to}
        accountLabel={(limit) => { const key = limitUsageAccountKey(limit); return key ? accountLabels.get(key) : undefined; }} />
      {/* Account-wide, like the limits above: compared against every measured turn, not the Overview's filter. */}
      <UsageAccountTokenTrend accounts={tokenAccounts} focusKey={focusKey ?? focus?.key} onFocus={setFocusKey}
        accountLabel={(account) => { const key = accountTokenUsageAccountKey(account); return key ? accountLabels.get(key) : undefined; }}
        measuredRows={accountRows} now={snapshot.readAt} legacyOwnerLabels={legacyTokenOwners} />
      {attribution ? <UsageAttributionBand attribution={attribution} from={snapshot.from} now={snapshot.to}
        onShowNotCounted={() => setLens("excluded")} /> : null}
      {buckets ? <UsageTimeline buckets={buckets} selected={bucket} onSelect={setBucket}
        placement={placement} onPlacement={(next) => { setPlacement(next); setBucket(undefined); }}
        dimension={shownDimension} onDimension={(next) => { setDimension(next); setFacet(undefined); }}
        dimensions={["thread", "model", "provider", ...multipleAccounts ? ["account" as const] : [], ...instances > 1 ? ["instance" as const] : []]}
        series={ranking.slice(0, USAGE_SERIES).map((item) => ({ ...chartMember(item.value), cost: usageMoneyEstimate(item.cost, item.estimated) }))}
        member={chartMember}
        limit={lineSeries ? { label: limitLabel(lineSeries), points: lineSeries.points, resets: lineSeries.resets, began: unseenWindowStart(lineSeries) } : undefined}
        forecast={forecast} /> : null}
      <div className={`usage-results${inspected ? " has-inspector" : ""}`} ref={resultsRef}
        style={effectiveResultsHeight === undefined ? undefined : { flex: "none", height: effectiveResultsHeight }}>
        <section className="usage-results__main" aria-label="Usage results">
          <div className="usage-results__toolbar">
            {lens === "threads" ? <span className="usage-results__title"><span className="usage-eyebrow">Threads</span> <span className="usage-subtle">{filteredSummary?.groups.length ?? 0}{filteredSummary !== summary ? ` of ${summary.groups.length}` : ""}</span></span>
              : <button type="button" className="usage-link" onClick={() => setLens("threads")}>← Threads</button>}
            {selectedInterval && (lens === "threads" || usedInBar) ? <button type="button" className="usage-chip" aria-label="Clear time filter"
              onClick={() => setBucket(undefined)}>{placement === "used" ? "Used" : "Completed"} {usageBucketLabel(selectedInterval, snapshot.to)}<span aria-hidden="true">×</span></button> : null}
            <span className="usage-controls__spacer" />
            <label className="usage-search"><span className="usage-sr-only">Find a thread</span><input placeholder="Find a thread…" value={search} onChange={(event) => setSearch(event.target.value)} /></label>
            {lens === "threads" ? <label><span className="usage-sr-only">Sort threads</span><Select value={sort} onChange={setSort} options={[
              { value: "cost", label: "Highest cost" }, { value: "tokens", label: "Most tokens" }, { value: "recent", label: "Latest completion" },
            ]} /></label> : null}
          </div>
          {usedOutside && lens === "threads" && (usedInBar || usedOutside.size) ? <p className="usage-list-note">
            {usedInBar ? "Completed turns that used something in this bar, at their whole cost." : "Completed turns only."}
            {usedOutside.size ? <> The {usedInBar ? "bar" : "chart"} also holds usage from {usedOutside.size} {usedOutside.size === 1 ? "turn" : "turns"} outside the total. <button type="button" className="usage-link"
              onClick={() => setLens("excluded")}>List {usedOutside.size === 1 ? "it" : "them"}</button></> : null}</p> : null}
          {activeFacet !== undefined && lens === "threads" ? <div className="usage-filter-note">{DIMENSION_LABELS[shownDimension]}: {activeFacet}<button type="button" onClick={() => setFacet(undefined)}>Clear {DIMENSION_LABELS[shownDimension].toLocaleLowerCase()} filter ×</button></div> : null}
          {hasOverviewFilters && lens === "threads" ? <div className="usage-filter-note">Overview filter: {overviewFilterSummary}<button type="button" onClick={clearOverviewFilters}>Clear filters ×</button></div> : null}
          {lens === "excluded" ? <p className="usage-list-note">Only work that both started and finished in this period counts toward the total.
            These did not, or were never tied to a turn. Their prices are shown for context and are not part of any total above.</p> : null}
          {lens === "threads" ? <div className="usage-list-head"><span>Thread / instance</span><span>When</span><span>Signals</span><span>Input · cached</span><span>API-eq.</span></div> : null}
          <div className="usage-thread-list">
            {lens === "threads" ? groups.slice(0, 250).map((group) => {
              const row = group.rows[0];
              const series = shownDimension === "thread" ? seriesIndex.get(group.key) : undefined;
              const presentation = groupPresentation.get(group.key);
              const strip = presentation?.strip ?? [];
              const stripMax = presentation?.stripMax ?? 1;
              const signals = presentation?.signals ?? [];
              const modelNames = presentation?.modelNames ?? "";
              const groupAccounts = multipleAccounts && !accountFilter ? (presentation?.accountKeys ?? []) : [];
              const accountName = groupAccounts.length === 1 ? accountLabels.get(groupAccounts[0])
                : groupAccounts.length > 1 ? `${groupAccounts.length} accounts` : undefined;
              return <button type="button" key={group.key} className={`usage-thread usage-thread--series-${series ?? "other"}`}
                aria-label={`Inspect ${group.title}`} aria-pressed={selectedGroup?.key === group.key} onClick={() => inspectGroup(group)}>
                <span className="usage-thread__identity"><i className={`usage-thread__swatch usage-series--${series ?? "other"}`} aria-hidden="true" />
                  <span><strong>{group.title}</strong><small>{row.owner}{modelNames ? ` · ${modelNames}` : ""}{accountName ? ` · ${accountName}` : ""}{group.helperThreads ? ` · ${group.helperThreads} ${group.helperThreads === 1 ? "helper" : "helpers"}, ${money(group.helperCost)} included` : ""}</small></span></span>
                <span className="usage-thread__strip" aria-hidden="true">{strip.map((cost, index) =>
                  <i key={index} style={cost > 0 ? { opacity: 0.3 + 0.7 * cost / stripMax } : undefined} className={cost > 0 ? `usage-series--${series ?? "other"}` : undefined} />)}</span>
                <UsageSignals signals={signals} />
                <span className="usage-thread__tokens">{compact(group.uncached + group.cached)}<small>{Math.round(group.cached / Math.max(1, group.uncached + group.cached) * 100)}% cached</small></span>
                <span className="usage-thread__cost"><strong>{money(group.cost)}</strong><small>{group.unpriced ? `${group.unpriced} unpriced` : `${total ? Math.round(group.cost / total * 100) : 0}%`}</small></span>
              </button>;
            }) : excluded.slice(0, 250).map((row) => <button type="button" className="usage-thread usage-thread--excluded" key={`${row.line.backend}:${row.line.usageLineId}`}
              aria-label={`Inspect ${row.title}`} aria-pressed={selectedExcluded === row} onClick={() => inspectExcluded(row)}>
              <span className="usage-thread__identity"><span><strong>{row.title}</strong><small>{row.owner} · started {time(row.line.startedAt ?? row.line.createdAt)}</small></span></span>
              <span className="usage-thread__reason">{usageNotCountedReason(row, snapshot.from, snapshot.to)}</span>
              <span className="usage-thread__cost"><strong>{row.line.priceStatus === "priced" && row.line.currency === "USD" ? money(row.line.totalCostMicros) : "Unpriced"}</strong><small>{usedInBar?.has(row) ? `${usageMoneyEstimate(usedInBar.get(row)!.costMicros, usedInBar.get(row)!.estimatedMicros)} in this bar` : "not counted"}</small></span>
            </button>)}
            {(lens === "threads" ? groups : excluded).length === 0 ? <div className="usage-empty"><strong>{search || hasOverviewFilters || activeFacet !== undefined ? "No matching threads"
              : onlyOutside ? "No completed turns used anything in this bar" : "No usage in this period"}</strong><p>{search ? "Try a thread title or instance name." : hasOverviewFilters || activeFacet !== undefined ? "Try adjusting or clearing active filters."
              : onlyOutside ? "The turns outside the total made up all of it." : "Choose a longer period."}</p></div> : null}
            {(lens === "threads" ? groups : excluded).length > 250 ? <p className="usage-list-note">Showing 250 results. Filter by thread name or choose a shorter period.</p> : null}
          </div>
          <div className="usage-list-footer"><span>{summary.groups.length} threads · {summary.contained} turns in the total</span>
            {lens === "threads" && summary.excluded.length ? <button type="button" className="usage-link" title="Work that started before this period, finished after it, or never recorded an end"
              onClick={() => setLens("excluded")}>{summary.excluded.length} not counted</button>
              : <span>USD list-price estimate</span>}</div>
        </section>
        {inspected ? <UsageInspector group={selectedGroup} row={selectedExcluded} total={total} turn={turn}
          onTurn={(row) => { setTurn(row); setScope("turn"); }} onClose={closeInspector}
          onOpenThread={openThread(inspected)}
          resets={inspectedSeries ? { limit: limitLabel(inspectedSeries), at: seriesResetTimes(inspectedSeries) } : undefined}
          scope={scope} onScope={setScope}
          models={models} defaultModel={defaultModel} model={selectedModel} onModel={setModel}
          entryLimit={entryLimit} onEntryLimit={setEntryLimit} characterLimit={characterLimit} onCharacterLimit={setCharacterLimit}
          analysis={analysis?.key === currentAnalysisKey ? analysis : undefined} analyzing={analyzing} canAnalyze={Boolean(desktopApi?.analyzeUsageActivity && isAppServerBackendKind(inspected.line.backend))} onAnalyze={runAnalysis} /> : null}
      </div>
      <div className="usage-results-grip" role="separator" aria-orientation="horizontal" aria-label="Resize thread list"
        aria-valuenow={Math.round(effectiveResultsHeight ?? resultsRef.current?.getBoundingClientRect().height ?? USAGE_RESULTS_MIN_HEIGHT)}
        aria-valuemin={USAGE_RESULTS_MIN_HEIGHT} aria-valuemax={USAGE_RESULTS_MAX_HEIGHT} tabIndex={0}
        title="Drag to resize. Double-click to fit the window."
        onPointerDown={resizeResults}
        onDoubleClick={() => { setResultsHeight(undefined); writeStoredUsageResultsHeight(undefined); }}
        onKeyDown={(event) => {
          if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
          event.preventDefault();
          nudgeResults(event.key === "ArrowDown" ? 24 : -24);
        }}><span aria-hidden="true" /></div>
    </> : <div className="usage-empty usage-empty--initial" role="status">{pending || !peersReady
      ? <><span className="usage-eyebrow">Reading usage</span><p>Collecting limits and spend from your instances…</p></>
      : <><span className="usage-eyebrow">No usage read</span><p>Refresh to read usage from your instances.</p></>}</div>}
  </div>;
}
