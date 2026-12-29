import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { DreamingActor, DreamingSchedule } from "@pwragent/shared/automation-savings";
import type { FactoryProjectOption } from "@pwragent/shared/factory-projection";
import { Select } from "../../components/Select";
import {
  DREAMING_RESERVE_USD, dreamingActor, dreamingActorKey, dreamingExitLabel, dreamingRunBlock, dreamingStatusLabel,
} from "../federation-activity/savings-dreaming";
import { useDreamingAgents } from "../federation-activity/useDreamingAgents";
import {
  DreamingReader, groupSummary, type DreamingApi, type DreamingSnapshot, type Portfolio, type ScopedSchedule,
} from "./factory-dreaming";
import { DreamingResults, dollars, timeLabel } from "./FactoryDreamingResults";
import { FactorySlideover } from "./FactorySlideover";
import { factoryThreadTargetUrl, formatFactoryError } from "./prepare-for-merge";
import "./factory-dreaming.css";

type Props = {
  api: DreamingApi;
  projects: readonly FactoryProjectOption[];
  current: readonly FactoryProjectOption[];
  counts?: ReadonlyMap<string, number>;
  failures?: ReadonlyMap<string, string>;
  onClose: () => void;
};

const secondary = "button button--secondary factory-btn--sm";
const primary = "button button--primary factory-btn--sm";

function cadenceLabel(schedule: DreamingSchedule["schedule"]) {
  if (schedule?.kind !== "interval") return schedule?.kind ?? "Custom";
  if (schedule.unit === "hours" && schedule.every === 24) return "Daily";
  if (schedule.unit === "hours" && schedule.every === 168) return "Weekly";
  return "Every " + schedule.every + " " + schedule.unit;
}

export function FactoryDreaming({ api, projects, current, counts, failures, onClose }: Props) {
  const [groups, setGroups] = useState<Portfolio[]>([]);
  const [groupError, setGroupError] = useState<string>();
  const [revision, setRevision] = useState(0);
  const [group, setGroup] = useState("");
  const [target, setTarget] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [key, setKey] = useState(api.readFactoryPortfolios && current.length === 1 && !current[0]?.remoteOnly
    ? current[0]?.key : undefined);
  const byKey = useMemo(() => new Map(projects.map(project => [project.key, project])), [projects]);
  useEffect(() => {
    if (!api.readFactoryPortfolios) return;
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
  }, [api, revision]);

  const selected = groups.find(row => row.name === group);
  const members = selected ?? { members: current.map(p => ({ projectKey: p.key })), name: "", revision: 0 };
  const summary = groupSummary(members, byKey, counts);
  const choices = projects.filter(p => summary.keys.has(p.key));
  const selectedKey = key ?? target;
  const project = selectedKey ? byKey.get(selectedKey) : undefined;
  const invalid = selectedKey && (!project || project.remoteOnly || !summary.keys.has(selectedKey));
  const options = choices.map(p => ({
    value: p.key, label: p.label, disabled: p.remoteOnly,
    description: p.remoteOnly ? "Open Factory on the owner" : failures?.get(p.key) ?? p.path,
  }));
  return (
    <FactorySlideover title="Dreaming" titleId="factory-dreaming-title" testId="factory-dreaming"
      onClose={() => { if (!busy) onClose(); }}>
      <div className="factory-dream">
        <section>
          <div className="factory-dream__line">
            <h3>{selected?.name ?? "Factory selection"}</h3>
            <span>{summary.known} of {summary.keys.size} projects · {summary.items} items{summary.partial && " · Partial"}</span>
          </div>
          {groupError && <p role="alert">{groupError}</p>}
          {api.readFactoryPortfolios && <div className="factory-dream__line">
            {groups.length > 0 && <Select aria-label="Project group" disabled={busy} value={group}
              options={[{ value: "", label: "Factory selection" }, ...groups.map(g => ({ value: g.name, label: g.name }))]}
              onChange={name => { setGroup(name); setKey(undefined); setTarget(undefined); }} />}
            <Select aria-label="Scan scope" disabled={busy} value={key ?? ""}
              options={[{ value: "", label: "Entire local profile" }, ...options]}
              onChange={value => { setKey(value || undefined); setTarget(undefined); }} />
            {!key && options.length > 0 && <Select aria-label="Unassigned work destination" disabled={busy}
              value={target ?? ""} options={[{ value: "", label: "Unassigned · Preview only" },
                ...options.map(option => ({ ...option, label: "Unassigned → " + option.label }))]}
              onChange={value => setTarget(value || undefined)} />}
          </div>}
          {invalid ? <p role="alert">Project unavailable. Choose a local checkout or the entire profile.</p>
            : <p>Scan · {target ? "Unassigned work only → " + project?.label : project?.label ?? "Entire local profile, across project groups"} · Last 7 days</p>}
          {project && failures?.get(project.key) && <p role="alert">{failures.get(project.key)}</p>}
          {!api.readFactoryPortfolios && current.length > 0 && <p>{current.slice(0, 4).map(p => p.label).join(" · ")}
            {current.length > 4 && " and " + (current.length - 4) + " more"} · Project scans require an updated owner.</p>}
        </section>
        {!invalid && <DreamingSession key={JSON.stringify([key, target])} api={api} projects={byKey} projectKey={key} targetProjectKey={target}
          setBusy={setBusy} refreshGroups={() => setRevision(value => value + 1)} />}
      </div>
    </FactorySlideover>
  );
}

function DreamingSession({ api, projects, projectKey, targetProjectKey, setBusy, refreshGroups }: {
  api: DreamingApi;
  projects: ReadonlyMap<string, FactoryProjectOption>;
  projectKey?: string;
  targetProjectKey?: string;
  setBusy: (busy: boolean) => void;
  refreshGroups: () => void;
}) {
  const [reader] = useState(() => new DreamingReader());
  const [data, setData] = useState<DreamingSnapshot>();
  const [chosen, setChosen] = useState<DreamingActor>();
  const [hours, setHours] = useState("24");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [pending, setPending] = useState("");
  const locked = useRef(false);
  const load = useCallback((scan: boolean) => reader.load(api, scan, projectKey, setData, targetProjectKey), [api, reader, projectKey, targetProjectKey]);
  useEffect(() => {
    void load(false);
    return () => reader.cancel();
  }, [load, reader]);

  const { schedule, result, preview } = data ?? {};
  const agents = useDreamingAgents(api, Boolean(data && !schedule));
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
  const canSchedule = data?.scheduleKnown && Boolean(result) && actor && !busy;

  async function act(label: string, task: () => Promise<string>, refresh = true) {
    if (locked.current) return;
    locked.current = true;
    reader.cancel();
    setPending(label);
    setBusy(true);
    setError("");
    setNotice("");
    try {
      setNotice(await task());
      if (refresh) await load(Boolean(preview));
    } catch (cause) {
      setError(formatFactoryError(cause, "Could not complete the action. Refresh and try again."));
    } finally {
      locked.current = false;
      setBusy(false);
      setPending("");
    }
  }

  function openThread(target: DreamingActor) {
    void act("Opening thread…", async () => {
      if (!api.openFactoryThread) throw new Error("Open the Agent in the main window.");
      await api.openFactoryThread(factoryThreadTargetUrl(target));
      return "";
    }, false);
  }

  if (!data) return <p role="status">Reading Dreaming on this machine…</p>;
  return <>
    <section>
      <div className="factory-dream__line">
        <h3>{!data.scheduleKnown ? "Schedule unknown" : !schedule ? "Not scheduled"
          : (schedule.status === "enabled" ? "Scheduled" : "Paused") + " · " + cadenceLabel(schedule.schedule)}</h3>
        <button type="button" className={secondary} disabled={busy} onClick={() => void act("Refreshing…", async () => {
          refreshGroups();
          if (!schedule) void agents.refresh();
          await load(Boolean(preview));
          return "";
        }, false)}>Refresh</button>
      </div>
      {schedule && <p>{describe(schedule)}
        {schedule.status === "enabled" && schedule.nextRunAt && " · Next " + timeLabel(schedule.nextRunAt)}</p>}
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
        {actor && <button type="button" className={secondary} disabled={busy}
          onClick={() => openThread(actor)}>Owner · {actor.backend} · {actor.threadId}</button>}
      </div>
      {!actor && !agents.loading && <p>{agents.error ? "Could not read Agents. Refresh to retry."
        : options.size ? "Choose a local Full Access Agent to draft proposals."
          : "No local Full Access Agent found. Check Agents in the main window, then refresh."}</p>}
      <div className="factory-dream__line">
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
      {last && <p>Last profile run · {dreamingStatusLabel(last.status)} · {timeLabel(last.at)}
        {last.exit && " · " + dreamingExitLabel(last.exit, data.cards.length)}
        {" · "}{last.actor.backend} · {last.actor.threadId}</p>}
      {block?.reason === "running" && <p>Dreaming is active. Refresh to check for proposals.</p>}
      {block?.reason === "cooldown" && <p>Run now available {timeLabel(block.until)}. Preview is still available.</p>}
      <div className="factory-dream__line">
        <button type="button" className={preview ? secondary : primary} disabled={busy || !api.dreaming}
          onClick={() => void act("Scanning…", async () => { await load(true); return ""; }, false)}>Preview scan</button>
        <button type="button" className={preview ? primary : secondary} disabled={busy || !result || !actor || !!block || !api.dreaming}
          onClick={() => void act("Requesting run…", async () => {
            const request = { action: "run" as const, actor: actor!, ...scope };
            await api.dreaming!(request);
            return "Run requested. Refresh to check the result.";
          })}>Run now</button>
      </div>
      <p>Preview uses no inference. Runs draft to-dos for review and reserve up to {dollars(DREAMING_RESERVE_USD)} for classification.
        This is not a spending cap. Only you start a fix.</p>
      {data.errors.map(message => <p key={message} role="alert">{message}</p>)}
      {error && <p role="alert">{error}</p>}
      <p role="status">{pending || notice}</p>
    </section>
    <DreamingResults api={api} data={data} projects={projects} projectKey={projectKey} targetProjectKey={targetProjectKey} busy={busy}
      act={act} openThread={openThread} />
  </>;
}
