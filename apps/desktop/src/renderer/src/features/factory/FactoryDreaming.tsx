import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { DreamingActor, DreamingSchedule } from "@pwragent/shared/automation-savings";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import type { FactoryProjectOption } from "@pwragent/shared/factory-projection";
import { Select } from "../../components/Select";
import {
  DREAMING_RESERVE_USD, dreamingActor, dreamingActorKey, dreamingExitLabel, dreamingRunBlock, dreamingStatusLabel,
} from "../federation-activity/savings-dreaming";
import { useDreamingAgents } from "../federation-activity/useDreamingAgents";
import {
  DreamingReader, dreamingCount, dreamingScanLabel, groupSummary, oldDreamingScan, supportsScopedDreaming, type DreamingApi, type DreamingSnapshot, type Portfolio, type ScopedSchedule,
} from "./factory-dreaming";
import { DreamingResults, dollars, timeLabel } from "./FactoryDreamingResults";
import { factoryThreadTargetUrl, formatFactoryError } from "./prepare-for-merge";
import "./factory-dreaming.css";

type Props = {
  api: DreamingApi;
  projects: readonly FactoryProjectOption[];
  current: readonly FactoryProjectOption[];
  focusCard?: DreamingActor & { id: string; projectKey?: string };
  backends?: readonly BackendSummary[];
  failures?: ReadonlyMap<string, string>;
  active: boolean;
  scopeIdentity?: string;
  initialScope?: string;
  onCount?: (label?: string) => void;
};

const secondary = "button button--secondary factory-btn--sm";
const primary = "button button--primary factory-btn--sm";

function cadenceLabel(schedule: DreamingSchedule["schedule"]) {
  if (schedule?.kind !== "interval") return schedule?.kind ?? "Custom";
  if (schedule.unit === "hours" && schedule.every === 24) return "Daily";
  if (schedule.unit === "hours" && schedule.every === 168) return "Weekly";
  return "Every " + schedule.every + " " + schedule.unit;
}

type Feedback = { text: string; failed?: boolean; writing?: boolean };

// Keep the original scope and its admission lock mounted through a pending
// request. Only switch the visible project once the receipt is published.
export function FactoryDreaming(props: Props) {
  const [pinned, pin] = useState<Props>();
  const [feedback, setFeedback] = useState<Feedback>({ text: "" });
  const lastFilter = useRef(props.scopeIdentity);
  useEffect(() => {
    if (!pinned && lastFilter.current !== props.scopeIdentity) setFeedback({ text: "" });
    lastFilter.current = props.scopeIdentity;
  }, [pinned, props.scopeIdentity]);
  const shown = pinned ?? props;
  return <DreamingScopePanel key={shown.scopeIdentity} {...shown} active={props.active}
    busy={Boolean(pinned)} setBusy={value => pin(value ? props : undefined)}
    feedback={feedback} setFeedback={setFeedback} />;
}

function DreamingScopePanel({ api, projects, current, backends, failures, active, initialScope, onCount, focusCard,
  busy, setBusy, feedback, setFeedback }: Props & {
  busy: boolean;
  setBusy: (value: boolean) => void;
  feedback: Feedback;
  setFeedback: (feedback: Feedback) => void;
}) {
  const [groups, setGroups] = useState<Portfolio[]>([]);
  const [groupError, setGroupError] = useState<string>();
  const [revision, setRevision] = useState(0);
  const [group, setGroup] = useState("");
  const [target, setTarget] = useState<string>();
  const scoped = supportsScopedDreaming(api);
  const [scope, setScope] = useState<string | undefined>(!onCount ? "" : scoped ? initialScope
    : initialScope === "" ? "" : undefined);
  const key = scope || undefined;
  const appliedCard = useRef<Props["focusCard"]>(undefined);
  useEffect(() => {
    if (appliedCard.current === focusCard || !focusCard?.projectKey || !scoped || busy) return;
    if (!current.some(p => p.key === focusCard.projectKey && !p.remoteOnly)) return;
    appliedCard.current = focusCard;
    setGroup("");
    setScope(focusCard.projectKey);
    setTarget(undefined);
  }, [busy, current, focusCard, scoped]);
  useEffect(() => () => onCount?.(undefined), [onCount]);
  const byKey = useMemo(() => new Map(projects.map(project => [project.key, project])), [projects]);
  useEffect(() => {
    if (!scoped || !api.readFactoryPortfolios) return;
    let active = true;
    void api.readFactoryPortfolios().then(response => {
      if (active) {
        setGroups(response.groups);
        setGroupError(undefined);
      }
    }, cause => {
      if (active) {
        setGroups([]);
        setGroupError(formatFactoryError(cause, "Could not load project groups. Refresh to retry."));
      }
    });
    return () => { active = false; };
  }, [api, revision, scoped]);

  const selected = groups.find(row => row.name === group);
  const members = selected ?? { members: current.map(p => ({ projectKey: p.key })), name: "", revision: 0 };
  const summary = groupSummary(members, byKey);
  const choices = projects.filter(p => summary.keys.has(p.key));
  const selectedKey = key ?? target;
  const project = selectedKey ? byKey.get(selectedKey) : undefined;
  const invalid = scope === undefined || (group && (!selected || !selectedKey)) || selectedKey && (!project || project.remoteOnly || !summary.keys.has(selectedKey));
  const options = choices.map(p => ({
    value: p.key, label: p.label, disabled: p.remoteOnly,
    description: p.remoteOnly ? "Open Factory on the owner" : failures?.get(p.key) ?? p.path,
  }));
  return (
    <div className="factory-dream factory-dream--tab" data-testid="factory-dreaming" role="tabpanel"
      aria-label="Dreaming" hidden={!active} tabIndex={0}>
      <div className="factory-dream__content">
        <section className="factory-dream__scope">
          <div className="factory-dream__line">
            <h2>{invalid ? "Choose what to scan" : target ? "Unassigned work → " + project?.label
              : project?.label ?? "Entire local profile"} · 7 days</h2>
            {selected && <span>{summary.known} of {summary.keys.size} {summary.keys.size === 1 ? "project" : "projects"}{summary.partial && " · Partial"}</span>}
          </div>
          {groupError && <p role="alert">{groupError}</p>}
          {scoped && <div className="factory-dream__line">
            {groups.length > 0 && <Select aria-label="Project group" disabled={busy} value={group}
              options={[{ value: "", label: "Factory selection" }, ...groups.map(g => ({ value: g.name, label: g.name }))]}
              onChange={name => {
                const list = groups.find(row => row.name === name)?.members;
                const only = list?.length === 1 ? byKey.get(list[0]!.projectKey) : undefined;
                setFeedback({ text: "" });
                setGroup(name);
                setScope(name ? only?.remoteOnly ? undefined : only?.key : initialScope);
                setTarget(undefined);
              }} />}
            <Select aria-label="Scan scope" disabled={busy} value={scope ?? "choose"}
              options={[...(scope === undefined ? [{ value: "choose", label: "Choose a project", disabled: true }] : []),
                { value: "", label: "Entire local profile" }, ...options]}
              onChange={value => { setFeedback({ text: "" }); if (!value) setGroup(""); setScope(value); setTarget(undefined); }} />
            {!group && scope === "" && options.length > 0 && <Select aria-label="Unassigned work destination" disabled={busy}
              value={target ?? ""} options={[{ value: "", label: "Unassigned · Preview only" },
                ...options.map(option => ({ ...option, label: "Unassigned → " + option.label }))]}
              onChange={value => { setFeedback({ text: "" }); setTarget(value || undefined); }} />}
          </div>}
          {invalid && <p>{choices.length && choices.every(p => !p.remoteOnly)
            ? "Choose one project to scan, or select Entire local profile."
            : "Choose a local project, open Factory on the project’s owner, or select Entire local profile."}</p>}
          {choices.length > 1 && <div className="factory-dream__projects">
            {choices.slice(0, 4).map(p => <button type="button" key={p.key} className={secondary}
              disabled={busy || p.remoteOnly} aria-pressed={p.key === scope} onClick={() => {
                setScope(p.key);
                setTarget(undefined);
                setFeedback({ text: "" });
              }}>{p.label}{p.remoteOnly && " · Remote"}</button>)}
            {choices.length > 4 && <span>+{choices.length - 4} in Scan scope</span>}
          </div>}
          {project && failures?.get(project.key) && <p role="alert">{failures.get(project.key)}</p>}
          {!scoped && <p>Profile only. Update the owner for project scans and worktree proposals.</p>}
          {!scoped && invalid && <button type="button" className={secondary}
            onClick={() => setScope("")}>Use entire local profile</button>}
        </section>
        {feedback.text && <div className="factory-dream__feedback" role={feedback.failed ? "alert" : "status"}>{feedback.text}</div>}
        {!invalid && <DreamingSession key={JSON.stringify([key, target])} active={active} onCount={onCount} feedback={feedback} api={api} projects={byKey} projectKey={key} targetProjectKey={target}
          setBusy={setBusy} focusCard={focusCard} backends={backends} setFeedback={setFeedback} refreshGroups={() => setRevision(value => value + 1)} />}
      </div>
    </div>
  );
}

function DreamingSession({ active, onCount, feedback, api, projects, projectKey, targetProjectKey, setBusy, refreshGroups, backends, setFeedback, focusCard }: {
  api: DreamingApi;
  projects: ReadonlyMap<string, FactoryProjectOption>;
  projectKey?: string;
  targetProjectKey?: string;
  focusCard?: Props["focusCard"];
  active: boolean;
  onCount?: Props["onCount"];
  feedback: { text: string; failed?: boolean };
  setBusy: (busy: boolean) => void;
  backends?: readonly BackendSummary[];
  setFeedback: (feedback: { text: string; failed?: boolean; writing?: boolean }) => void;
  refreshGroups: () => void;
}) {
  const [reader] = useState(() => new DreamingReader());
  const [data, setData] = useState<DreamingSnapshot>();
  const [chosen, setChosen] = useState<DreamingActor>();
  const [hours, setHours] = useState("24");
  const [pending, setPending] = useState("");
  const locked = useRef(false);
  const load = useCallback((scan: boolean) =>
    reader.load(api, scan, projectKey, setData, targetProjectKey, focusCard),
  [api, reader, projectKey, targetProjectKey, focusCard]);
  useEffect(() => {
    void load(false);
    return () => reader.cancel();
  }, [load, reader]);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unsubscribe = api.onThreadTodosChanged?.(() => {
      clearTimeout(timer);
      timer = setTimeout(() => { if (!locked.current) void load(false); }, 300);
    });
    return () => { clearTimeout(timer); unsubscribe?.(); };
  }, [api, load]);

  const { schedule, result, preview } = data ?? {};
  useEffect(() => {
    if (!onCount || !data) return;
    if (data.scan) {
      onCount(dreamingScanLabel(data.scan, Date.now(), data.statusUnavailable, data.schedule));
      return () => onCount(undefined);
    }
    const count = dreamingCount(data.cards, data.preview?.proposals ?? [], projectKey, targetProjectKey);
    const coverage = data.preview?.coverage;
    const partial = !coverage || data.preview?.sampled || data.preview?.omittedFindings
      || coverage.failed || coverage.omitted || coverage.read !== coverage.eligible || data.truncated;
    const old = data.errors.length || (data.scannedAt && (oldDreamingScan(data.scannedAt, Date.now(), data.schedule)
      || (data.result?.last?.at ?? 0) > data.scannedAt));
    onCount(!count && (!data.preview || partial || old) ? "–" : String(count) + (partial ? "+" : "") + (old ? " old" : ""));
    return () => onCount(undefined);
  }, [data, onCount, projectKey, targetProjectKey, active]);
  const agents = useDreamingAgents(api, Boolean(active && data && !schedule));
  const last = result?.last;
  const actor = dreamingActor({ schedule, chosen, last: last?.actor });
  const options = new Map(agents.agents.map(agent => [dreamingActorKey(agent.actor), agent]));
  if (last && !options.has(dreamingActorKey(last.actor))) {
    options.set(dreamingActorKey(last.actor), { actor: last.actor, label: "Last Agent · " + last.actor.threadId });
  }
  const block = dreamingRunBlock({ now: Date.now(), actor, last, nextAllowedAt: result?.nextAllowedAt });
  const toggle = schedule?.status === "enabled" ? api.pauseAutomation : api.resumeAutomation;
  const scope = projectKey ? { projectKey } : targetProjectKey ? { targetProjectKey } : {};
  const describe = (row: ScopedSchedule) => row.projectKey ? projects.get(row.projectKey)?.label ?? row.projectKey
    : row.targetProjectKey ? "Unassigned → " + (projects.get(row.targetProjectKey)?.label ?? row.targetProjectKey)
      : "Entire local profile";
  const busy = Boolean(pending);
  const canSchedule = data?.scheduleKnown && !data.statusUnavailable && Boolean(result) && actor && !busy;

  async function act(label: string, task: () => Promise<string>, refresh = true, writing = refresh) {
    if (locked.current) return;
    locked.current = true;
    reader.cancel();
    setPending(label);
    setBusy(true);
    const source = projectKey ? projects.get(projectKey)?.label ?? projectKey
      : targetProjectKey ? "Unassigned → " + (projects.get(targetProjectKey)?.label ?? targetProjectKey) : "Entire local profile";
    setFeedback({ text: label, writing });
    try {
      const text = await task();
      if (refresh) await load(false);
      setFeedback({ text: text && writing ? source + " · " + text : text });
    } catch (cause) {
      setFeedback({ text: source + " · " + formatFactoryError(cause, "Could not complete the action. Refresh and try again."), failed: true });
    } finally {
      locked.current = false;
      setBusy(false);
      setPending("");
    }
  }

  function openThread(target: DreamingActor & { instanceId?: string }) {
    void act("Opening thread…", async () => {
      if (!api.openFactoryThread) throw new Error("Open the Agent in the main window.");
      await api.openFactoryThread(factoryThreadTargetUrl({
        backend: target.backend, threadId: target.threadId,
        ...(target.instanceId ? { federationTarget: { scope: "remote", instanceId: target.instanceId } } : {}),
      }));
      return "";
    }, false);
  }

  if (!data) return <p role="status">Reading Dreaming on this machine…</p>;
  const lastKey = last?.projectKey ?? last?.targetProjectKey;
  const lastScope = lastKey ? (last?.targetProjectKey ? "Unassigned → " : "") + (projects.get(lastKey)?.label ?? lastKey) : "Profile";
  return <>
    <section className="factory-dream__schedule">
      {data.scan && <p>Saved scan · {timeLabel(data.scan.at)} · {data.scan.sampled ? "Partial" : "Complete"}
        {oldDreamingScan(data.scan.at, Date.now(), schedule) && " · Out of date"} · {data.scan.actor.backend} · {data.scan.actor.threadId}</p>}
      <div className="factory-dream__line">
        <h3>{!data.scheduleKnown ? "Schedule unknown" : !schedule ? "Not scheduled"
          : (schedule.status === "enabled" ? "Scheduled" : "Paused") + " · " + cadenceLabel(schedule.schedule)}</h3>
        <button type="button" className={secondary} disabled={busy} onClick={() => void act("Refreshing…", async () => {
          refreshGroups();
          if (!schedule) void agents.refresh();
          const next = await load(false);
          return next.errors.length ? "Refresh incomplete. Check the owner errors above." : "";
        }, false)}>Refresh</button>
      </div>
      {schedule?.status === "enabled" && schedule.nextRunAt && <span>Next {timeLabel(schedule.nextRunAt)}</span>}
      {data.schedules.length > 0 && <details>
        <summary>{api.readDreamingSchedules ? "All schedules" : "Owner schedule"} · {data.schedules.length}{data.truncated && "+"}</summary>
        {data.schedules.map(row => <div key={row.id} className="factory-dream__row">
          <strong>{describe(row)} · {row.status === "enabled" ? "Scheduled" : "Paused"} · {cadenceLabel(row.schedule)}</strong>
          {row.status === "enabled" && row.nextRunAt !== undefined && <p>Next {timeLabel(row.nextRunAt)}</p>}
          {row.lastRunAt !== undefined && <p>Last scheduled run · {row.lastRunStatus} · {timeLabel(row.lastRunAt)}</p>}
          <button type="button" className={secondary} disabled={busy} onClick={() => openThread(row)}>
            Owner · {row.backend} · {row.threadId}
          </button>
        </div>)}
      </details>}
      {data.truncated && <p role="alert">Partial schedule list. Check Automations for other scopes before scheduling.</p>}
      <div className="factory-dream__line">
        {!schedule && <Select aria-label="Dreaming Agent" disabled={busy || !options.size}
          placeholder={agents.loading ? "Reading Agents…" : "Choose an Agent"} value={actor ? dreamingActorKey(actor) : ""}
          options={[...options].map(([value, entry]) => ({ value, label: entry.label }))}
          onChange={key => setChosen(options.get(key)?.actor)} />}
        {!schedule && agents.loadMore && <button type="button" className={secondary}
          disabled={busy || agents.loading} onClick={() => void agents.loadMore?.()}>Load more Agents</button>}
        {actor && <button type="button" className={secondary} disabled={busy}
          onClick={() => openThread(actor)}>Owner · {actor.backend} · {actor.threadId}</button>}
      </div>
      {!actor && !agents.loading && <p>{agents.error ? "Could not read Agents. Refresh to retry."
        : agents.loadMore ? "Showing part of the Agent list. Load more to see other local Full Access Agents."
        : options.size ? "Choose a local Full Access Agent to draft proposals."
          : "No local Full Access Agent found. Check Agents in the main window, then refresh."}</p>}
      <div className="factory-dream__line factory-dream__cadence">
        {!schedule && <Select aria-label="Cadence" value={hours} disabled={busy}
          options={[{ label: "Daily", value: "24" }, { label: "Weekly", value: "168" }]} onChange={setHours} />}
        <button type="button" className={secondary} disabled={!canSchedule || !(schedule ? toggle : api.createAutomation)}
          onClick={() => void act("Updating schedule…", async () => {
            if (!actor) throw new Error("Choose an Agent first.");
            const every = Number(hours);
            const response = schedule ? await toggle!({ automationId: schedule.id }) : await api.createAutomation!({
              ...actor, executionMode: "script", scriptSlug: "dreaming", name: "Dreaming",
              ...(projectKey || targetProjectKey ? { scriptInput: scope } : {}),
              taskPrompt: "Scan recurring spend and propose optimizations for review.",
              schedule: { kind: "interval", every, unit: "hours" }, dailyRunLimit: 1, enabled: true,
              nextRunAt: Date.now() + every * 3600000,
            });
            const expected = schedule?.status === "enabled" ? "paused" : "enabled";
            if (response.automation.status !== expected) throw new Error("Schedule change unconfirmed. Refresh before retrying.");
            return expected === "enabled" ? "Schedule enabled." : "Schedule paused.";
          })}>{schedule ? schedule.status === "enabled" ? "Pause" : "Resume" : "Schedule " + (hours === "24" ? "daily" : "weekly")}</button>
      </div>
      {schedule && api.openAutomationsWindow && <button type="button" className={secondary}
        onClick={() => void act("Opening Automations…", async () => {
          await api.openAutomationsWindow!();
          return "";
        }, false)}>Edit in Automations</button>}
      {last && <p>Last run · {lastScope} · {dreamingStatusLabel(last.status)} · {timeLabel(last.at)}
        {last.exit && " · " + dreamingExitLabel(last.exit, data.cards.length)}
        {" · "}{last.actor.backend} · {last.actor.threadId}</p>}
      {block?.reason === "running" && <p>Dreaming is active. Refresh to check for proposals.</p>}
      {block?.reason === "cooldown" && <p>One paid run a day for this profile. Run now available {timeLabel(block.until)}. Preview is still available.</p>}
      <div className="factory-dream__line factory-dream__actions">
        <button type="button" className={preview ? secondary : primary} disabled={busy || !api.dreaming}
          onClick={() => void act("Scanning…", async () => { await load(true); return ""; }, false)}>Preview scan</button>
        <button type="button" className={preview ? primary : secondary} disabled={busy || data.statusUnavailable || !result || !actor || !!block || !api.dreaming}
          onClick={() => void act("Requesting run…", async () => {
            const request = { action: "run" as const, actor: actor!, ...scope };
            await api.dreaming!(request);
            return "Run requested. Refresh to check the result.";
          })}>Run now</button>
      </div>
      <p>Preview can search project notes locally. It skips paid classification.
        A run drafts to-dos and reserves {dollars(DREAMING_RESERVE_USD)} for classification. Actual cost may be higher.
        Only you start a fix.</p>
      {data.statusUnavailable && data.result && <p role="status">Showing the last known results. Refresh to confirm the current state.</p>}
      {data.errors.map(message => <p key={message} role="alert">{message}</p>)}
    </section>
    <DreamingResults active={active} feedback={feedback} clearFeedback={() => setFeedback({ text: "" })} api={api} focusId={focusCard?.id} backends={backends} data={data} projects={projects} projectKey={projectKey} targetProjectKey={targetProjectKey} busy={busy}
      act={act} openThread={openThread} />
  </>;
}
