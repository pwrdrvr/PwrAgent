import { reviewFloor } from "@pwragent/shared/factory-workflow";
import { useEffect, useMemo, useRef, useState } from "react";
import { formatFactoryBackendName, type FactoryProjectOption } from "@pwragent/shared/factory-projection";
import {
  BUILTIN_PR_LATE_WORKFLOW_ID,
  FACTORY_LAUNCH_REQUEST_CEILINGS,
  factoryLaunchTurnsPerBranch,
  type FactoryLocalItem,
  type FactoryRoleAlternative,
  type FactoryProjectSetupRequest,
  type FactoryProjectSetupSnapshot,
  type FactoryPromptSnippet,
} from "@pwragent/shared/factory-workflow";
import { factoryDailyLimitNote, factoryDailyTurnsNote } from "@pwragent/shared/factory-budget";
import { formatSpendUsd } from "@pwragent/shared/setup-proposal";
import { Select } from "../../components/Select";
import type { DesktopApi } from "../../lib/desktop-api";
import { useUnsavedSettingsChanges } from "../settings/UnsavedSettingsChanges";
import { FactoryVerifyEnvironment } from "./FactoryVerifyEnvironment";
import { FactoryLaunchSteps } from "./FactoryLaunchSteps";
import {
  changeLaunchModel, decisionCallsOffRequest, launchDraft, launchRequest, launchRoles, launchThreads, type LaunchDraft,
} from "./factory-launch-policy";

type Snapshot = FactoryProjectSetupSnapshot;
type Props = {
  projects: FactoryProjectOption[];
  initialProjectKey?: string;
  items: readonly FactoryLocalItem[];
  snippets: readonly FactoryPromptSnippet[];
  api: DesktopApi;
  onSaved: (snapshot: Snapshot) => void;
  onPolicy: (projectKey: string) => void;
};

export function FactoryLaunchSetup(props: Props) {
  const [selected, select] = useState(props.initialProjectKey ?? props.projects[0]?.key);
  const project = props.projects.find((row) => row.key === selected);
  const [busy, setBusy] = useState(false);
  const [dirty, setDirty] = useState(false);
  return (
    <div className="factory-launch">
      <label>Project
        <Select value={selected ?? ""} disabled={busy || dirty}
          options={props.projects.map((row) => ({
            value: row.key, label: row.label, description: row.path + (row.remoteOnly ? " · Remote" : ""),
          }))} onChange={select} />
      </label>
      {project?.remoteOnly ? <p>Configure this repository on its owning machine · {project.peers?.map((peer) => peer.instanceLabel).join(", ")}</p>
        : project ? <LaunchProject key={project.key} {...props} projectKey={project.key} setBusy={setBusy} setDirty={setDirty} />
          : <p>Choose a registered project to inspect its policy.</p>}
    </div>
  );
}

function LaunchProject(props: Props & {
  projectKey: string;
  setBusy: (busy: boolean) => void;
  setDirty: (dirty: boolean) => void;
}) {
  const { api, projectKey, setBusy, setDirty } = props;
  const setup = api.factoryProjectSetup;
  const [saved, setSaved] = useState<Snapshot>();
  const [draft, setDraft] = useState<LaunchDraft>();
  const [preview, setPreview] = useState<Snapshot>();
  // Editing invalidates permission to save, but newly discovered worktrees
  // must remain available for further exclusions before tracking is saved.
  const [inventory, setInventory] = useState<Snapshot>();
  const [error, setError] = useState<string>();
  const [feedback, setFeedback] = useState("");
  const [pending, setPending] = useState(false);
  const [reload, setReload] = useState(0);
  const epoch = useRef(0);
  const inFlight = useRef(false);
  const actionButton = useRef<HTMLButtonElement>(null);
  const restoreActionFocus = useRef(false);
  useEffect(() => {
    if (pending || !restoreActionFocus.current) return;
    restoreActionFocus.current = false;
    if (document.activeElement === document.body) actionButton.current?.focus();
  }, [pending, preview, saved, error]);
  const report = (cause: unknown) => setError(cause instanceof Error ? cause.message : "The owner did not respond.");
  useEffect(() => {
    if (!setup) return;
    const requests = epoch;
    const ticket = ++requests.current;
    setPending(true);
    setBusy(true);
    setError(undefined);
    void setup({ projectKey }).then((result) => {
      if (ticket !== epoch.current) return;
      if (result.projectKey !== projectKey) throw new Error("The owner returned a different project.");
      setSaved(result);
    }).catch((cause) => {
      if (ticket === epoch.current) report(cause);
    }).finally(() => {
      if (ticket === epoch.current) {
        setPending(false);
        setBusy(false);
      }
    });
    return () => { requests.current++; };
  }, [setup, projectKey, reload, setBusy]);

  function edit(next?: LaunchDraft) {
    setDraft(next);
    if (!next) setInventory(undefined);
    setDirty(Boolean(next));
    setFeedback("");
    setError(undefined);
    setPreview(undefined);
  }
  const saveHeld = Boolean(preview && (!preview.ownership.complete
    || (draft?.attest && (preview.plan.holds.length
      || (preview.codingBudget?.mode === "unlimited" && !preview.codingBudget.effectiveUnlimited)))));
  async function submit(write: boolean) {
    if (!saved || !draft || (write && (!preview || saveHeld))) return false;
    return send(() => launchRequest(saved, draft, write ? preview : undefined), write);
  }
  async function send(request: () => FactoryProjectSetupRequest, write: boolean) {
    if (pending || !saved || !setup || inFlight.current) return false;
    const ticket = ++epoch.current;
    // Disabling the pressed button blurs it, and turning decision calls off
    // removes it. Focus the primary action again only if the operator has not
    // already moved to a different control during the read.
    restoreActionFocus.current = Boolean(document.activeElement?.closest(".factory-launch-actions"));
    inFlight.current = true;
    setPending(true);
    setBusy(true);
    setError(undefined);
    try {
      const result = await setup(request());
      if (ticket !== epoch.current) return false;
      if (result.projectKey !== projectKey || result.owner.instanceId !== saved.owner.instanceId) {
        throw new Error("Project ownership changed. Reload the project before continuing.");
      }
      if (!write) {
        setPreview(result);
        setInventory(result);
      } else {
        edit();
        setSaved(result);
        setFeedback("Saved on " + result.owner.label);
        props.onSaved(result);
      }
      return true;
    } catch (cause) {
      if (ticket === epoch.current) {
        setPreview(undefined);
        report(cause);
      }
      return false;
    } finally {
      inFlight.current = false;
      if (ticket === epoch.current) {
        setPending(false);
        setBusy(false);
      }
    }
  }
  useUnsavedSettingsChanges(draft ? {
    label: "PR Late", save: () => submit(true), discard: () => edit(),
    isSaving: () => inFlight.current,
    saveUnavailableReason: !preview || saveHeld
      ? "Keep editing to preview changes and resolve any holds before saving, or discard your changes."
      : undefined,
  } : undefined);

  if (!setup) return <p role="alert">Open Factory on a machine with project setup available.</p>;
  return (
    <>
      {saved && (
        <>
          <div>
            <strong>{saved.owner.label} · {saved.tracked ? "Tracked" : "Untracked"}</strong>
            <p>{saved.projectKey}</p>
            <p>Saved · {saved.workflow.workflowName} · Revision <code>{saved.revision}</code></p>
          </div>
          {(!saved.ownership.complete || saved.ownership.warnings.length > 0) && (
            <div role="status">
              {!saved.ownership.complete && <strong>Dispatch held until ownership is confirmed</strong>}
              {saved.ownership.warnings.map((warning, index) => <p key={index}>{warning}</p>)}
            </div>
          )}
          {saved.verifyEnvironment && <FactoryVerifyEnvironment policy={saved.verifyEnvironment} />}
          {!draft && <LaunchSummary snapshot={saved} />}
          {!draft && (
            <div className="factory-launch-actions">
              <button ref={actionButton} type="button" className="button button--primary" disabled={pending} onClick={() => edit(launchDraft(saved))}>
                {saved.assignment.workflowId === BUILTIN_PR_LATE_WORKFLOW_ID ? "Edit PR Late" : "Start from PR Late"}
              </button>
              {saved.tracked && <button type="button" className="button button--secondary" disabled={pending}
                onClick={() => props.onPolicy(projectKey)}>Autopilot controls</button>}
              {saved.assignment.decisionCalls && <button type="button" className="button button--secondary" disabled={pending}
                onClick={() => void send(() => decisionCallsOffRequest(saved), true)}>Turn off decision calls</button>}
            </div>
          )}
          {draft && (
            <fieldset disabled={pending}>
              <legend>PR Late · Unsaved changes</legend>
              <LaunchControls saved={inventory ?? saved} draft={draft} edit={edit} disabled={pending}
                items={props.items} snippets={props.snippets} />
              {preview && <div role="status">
                <h3>Owner preview</h3>
                <LaunchSummary snapshot={preview} />
                {!preview.ownership.complete && <p>Save held until ownership is confirmed. Preview again after reconnecting the peer.</p>}
                {draft.attest && <p>{draft.codingBudgetMode === "unlimited"
                  ? "Saving disables the Factory dollar limit for verified subscription coding turns on this exact plan. Metered decision calls, non-dollar ceilings and provider limits still apply."
                  : "Saving confirms the cost guarantees above for this exact plan, including retries and fallback."}</p>}
              </div>}
              <div className="factory-launch-actions">
                <button ref={actionButton} type="button" className="button button--primary" onClick={() => void submit(Boolean(preview && !saveHeld))}>
                  {saveHeld ? "Preview again" : preview ? "Save PR Late" : "Preview changes"}
                </button>
                <button type="button" className="button button--secondary" onClick={() => edit()}>Discard changes</button>
              </div>
            </fieldset>
          )}
          <div className="factory-launch-actions">
            <button type="button" className="factory-link-btn"
              onClick={() => void api.openFactorySettings?.({ destination: "forge-tools" }).catch(report)}>
              Agent forge tools
            </button>
            <button type="button" className="factory-link-btn"
              onClick={() => void api.openFactorySettings?.({ destination: "pr-automation" }).catch(report)}>
              Pull request automation
            </button>
          </div>
        </>
      )}
      {pending && <p role="status">Checking with the owner…</p>}
      {feedback && <p role="status">{feedback}</p>}
      {error && <p role="alert">{error} {draft ? "Your draft is intact. Discard to reload the saved revision." : ""}</p>}
      {!draft && <button type="button" className="factory-link-btn" disabled={pending}
        onClick={() => { setFeedback(""); setReload((value) => value + 1); }}>Reload from owner</button>}
    </>
  );
}

function LaunchSummary({ snapshot }: { snapshot: Snapshot }) {
  const { automation, workflow, plan, localPolicy } = snapshot;
  const rows = new Map(snapshot.preview.map((row) => [row.stepId, row]));
  const current = snapshot.assignment.workflowId === BUILTIN_PR_LATE_WORKFLOW_ID;
  const unlimitedEffective = snapshot.codingBudget?.effectiveUnlimited === true;
  const codingMode = unlimitedEffective ? "unlimited" as const : "capped" as const;
  const limitNote = factoryDailyLimitNote(snapshot.dailyLimits ?? [], codingMode);
  const turnsNote = factoryDailyTurnsNote(automation.spendUsd, automation.turnMaxUsd, factoryLaunchTurnsPerBranch(workflow), codingMode);
  return (
    <section>
      <h3>{workflow.workflowName} · {automation.paused ? "Paused" : automation.mode === "live" ? "Live requested" : "Observation only"}</h3>
      <p>{snapshot.eligibleThreadRefs.length} eligible threads · {automation.excludedThreadRefs.length} excluded</p>
      <p>Local Autopilot · {localPolicy?.autopilotMode ?? "Off"} · Effective mode · {snapshot.effectiveMode}</p>
      {localPolicy?.autopilotMode !== "semi_auto" && <p>Track this project and select Semi-auto in Autopilot controls to allow automatic steps.</p>}
      {(current || snapshot.decisionCalls) && <p>Decision calls · {snapshot.decisionCalls
        ? "Allowed · Up to " + usd(snapshot.decisionCalls.maxUsd) + " each" : "Not separately allowed"}</p>}
      {current && (
        <>
          <p>Open PR · {snapshot.openPrAuthority === "auto_ready" ? "Ready after verification" : "Ask"} ·
            Repairs · {automation.repairAuthority === "auto_push" ? "Allow pushes" : "Ask"} ·
            Merge · {automation.mergeAuthority === "auto_low" ? "Low risk only" : "Observe"}</p>
          {unlimitedEffective ? (
            <>
              <p>Coding turns · Dollar limit disabled (subscription plan) · Metered daily limit · {usd(automation.spendUsd)} · Jev guarantee · {usd(automation.jevMaxUsd)}</p>
              {plan.subscriptionCoding?.coveredPlans && plan.subscriptionCoding.coveredPlans.length > 0 && (
                <p>Covered plans · {plan.subscriptionCoding.coveredPlans.join(" · ")}</p>
              )}
            </>
          ) : (
            <p>Effective daily limit · {usd(automation.spendUsd)} · Turn guarantee · {usd(automation.turnMaxUsd)} · Jev guarantee · {usd(automation.jevMaxUsd)}</p>
          )}
          {snapshot.codingBudget?.mode === "unlimited" && !unlimitedEffective && snapshot.codingBudget.holdReason && (
            <p>Subscription unlimited held · {snapshot.codingBudget.holdReason}</p>
          )}
          {unlimitedEffective && plan.subscriptionCoding?.disclosures?.map((note, i) => <p key={"sub-" + i}>{note}</p>)}
          {limitNote && <p>{limitNote}</p>}
          {turnsNote && <p>{turnsNote}</p>}
          <ul>{Object.entries(launchRoles).map(([role, label]) => (
            <li key={role}>{label} · {automation.models[role as keyof typeof launchRoles] || "Unspecified"}</li>
          ))}</ul>
          {plan.summaries.map((summary, i) => <p key={i}>{summary}</p>)}
          {plan.holds.map((reason, i) => <p key={i}>Held · {reason}</p>)}
          {snapshot.dispatchHolds?.map((hold, i) => <DispatchHold key={i} hold={hold} />)}
          <ol>{workflow.steps.map((step) => {
            const row = rows.get(step.id);
            return <li key={step.id}>
              <strong>{step.label}</strong> · {row?.automatic ? "Automatic" : "Held"} · {row?.reason || "No owner decision"}
              {step.kind === "prompt" && <details><summary>Saved prompt</summary>{step.text ?? step.snippetId}</details>}
              {step.kind === "review" && <p>{step.resolveFindings === false
                ? "No automatic repairs" : `Auto-fix · ${step.fixRounds} rounds`}</p>}
            </li>;
          })}</ol>
        </>
      )}
    </section>
  );
}

function DispatchHold({ hold }: { hold: NonNullable<Snapshot["dispatchHolds"]>[number] }) {
  const { roles, model, threadBackend, threads, reason, alternatives, alternativeCount } = hold;
  const more = alternativeCount - alternatives.length;
  return (
    <div>
      <p>Cannot run now · {roles.map((role) => launchRoles[role]).join(", ")} · {model} · {threads} {formatFactoryBackendName(threadBackend)} {threads === 1 ? "thread" : "threads"}</p>
      <p>{reason}</p>
      {alternatives.length > 0
        ? <ul>{alternatives.map((item) => (
          <li key={item.backend + item.model}>Could run instead · {formatFactoryBackendName(item.backend)} / {item.model} · {
            item.approval === "approved_fallback" ? "Approved fallback" : "Needs your approval"}</li>
        ))}{more > 0 && <li>{more} more</li>}</ul>
        : <p>No other model can run {roles.length === 1 ? "this step" : "these steps"} now.</p>}
    </div>
  );
}

function usd(value?: number) {
  return value === undefined ? "Unconfirmed" : formatSpendUsd(value);
}

function RoleModels({ role, draft, choices, edit, disabled }: {
  role: "investigation" | "review" | "repair";
  draft: LaunchDraft;
  choices: NonNullable<Snapshot["codingChoices"]>;
  edit: (draft: LaunchDraft) => void;
  disabled: boolean;
}) {
  const label = launchRoles[role];
  const options = draft.automation.modelOptions?.[role];
  const id = draft.automation.models[role] ?? "";
  const primary = choices.find(row => row.model === id);
  const rows: FactoryRoleAlternative[] = [{
    model: id, backend: primary?.backend ?? "", accountRef: options?.accountRef ?? primary?.accountRef ?? "",
    reasoningEffort: options?.reasoningEffort, contextWindow: options?.contextWindow,
  }, ...options?.alternatives ?? []];
  const [announcement, announce] = useState("");
  const container = useRef<HTMLDivElement>(null);
  const offered = choices.filter(row => row.roles.includes(role)
    && (role !== "review" || !reviewFloor(row.backend, row.model, "high")));
  function change([first, ...alternatives]: FactoryRoleAlternative[]) {
    const next = changeLaunchModel(draft, role, first?.model ?? "");
    const reordered = first && alternatives.length + 1 === rows.length
      && rows.every(row => [first, ...alternatives].includes(row))
      && [first, ...alternatives].some((row, index) => row !== rows[index]);
    const modelOptions = { ...next.automation.modelOptions };
    if (first) {
      modelOptions[role] = {
        accountRef: first.accountRef, reasoningEffort: first.reasoningEffort, contextWindow: first.contextWindow,
        ...(alternatives.length ? { alternatives } : {}),
      };
    } else delete modelOptions[role];
    edit({ ...next, ...(reordered ? { turn: draft.turn, jev: draft.jev } : {}),
      codingBudgetMode: draft.codingBudgetMode, automation: { ...next.automation, modelOptions } });
  }
  const available = offered.filter(choice => !rows.some(row => row.model === choice.model));
  const pick = (model: string, index: number) => {
    const choice = offered.find(row => row.model === model);
    if (!choice) return;
    const { backend, accountRef, contextWindow, reasoningEfforts } = choice;
    rows[index] = { model, backend, accountRef, contextWindow,
      reasoningEffort: role === "review" && reasoningEfforts.includes("high") ? "high" : undefined };
    change(rows);
  };
  return <div className="factory-role-models" ref={container}>
    <span className="factory-role-models__announcement" role="status">{announcement}</span>
    <strong>{label}</strong>
    {rows.map((row, index) => {
      const choice = offered.find(option => option.model === row.model && option.accountRef === row.accountRef);
      const efforts = choice?.reasoningEfforts.filter(value => role !== "review"
        || !reviewFloor(choice.backend, row.model, value)) ?? [];
      return <div key={index} className="factory-launch-grid">
        <label>{label} · {index + 1}
          <Select value={row.model} disabled={disabled} options={[
            ...(!choice ? [{ value: row.model, label: row.model ? row.model + " · verify account, plan and role" : "Choose model" }] : []),
            ...[...choice ? [choice] : [], ...available].map(option => ({
              value: option.model, label: formatFactoryBackendName(option.backend) + " / " + option.model,
            })),
          ]} onChange={model => pick(model, index)} />
        </label>
        {!!efforts.length && <label>Effort
          <Select value={row.reasoningEffort ?? ""} disabled={disabled} options={[
            { value: "", label: role === "review" && choice?.backend === "codex" ? "High minimum" : "Model default" },
            ...efforts.map(value => ({ value, label: value })),
          ]} onChange={value => { rows[index] = { ...row, reasoningEffort: value || undefined }; change(rows); }} />
        </label>}
        <div className="factory-launch-actions">
          {index > 0 && <button className="factory-link-btn" type="button" disabled={disabled}
            aria-label={"Move up " + label + " model " + (index + 1) + " " + row.model}
            onClick={() => {
              const next = rows.slice();
              next.splice(index, 1);
              next.splice(index - 1, 0, row);
              change(next);
              announce(row.model + " moved to position " + index);
              requestAnimationFrame(() => container.current?.querySelectorAll(".factory-launch-grid")[index - 1]
                ?.querySelector<HTMLButtonElement>('[role="combobox"]')?.focus());
            }}>Move up</button>}
          {row.model && <button className="factory-link-btn" type="button" disabled={disabled}
            aria-label={"Remove " + label + " model " + (index + 1) + " " + row.model}
            onClick={() => change(rows.filter(other => other !== row))}>Remove</button>}
        </div>
        {choice?.sessionRequirement && <p>{choice.sessionRequirement}</p>}
      </div>;
    })}
    {id && rows.length < 4 && !!available.length && <label>Add {label.toLowerCase()} model
      <Select value="" disabled={disabled} options={[{ value: "", label: "Choose alternative" },
        ...available.map(row => ({ value: row.model, label: formatFactoryBackendName(row.backend) + " / " + row.model }))]}
        onChange={model => pick(model, rows.length)} />
    </label>}
    {role === "review" && <p>Codex requires GPT-6.2-Sol or higher at High or above. Low effort is unavailable for reviews.</p>}
  </div>;
}

function LaunchControls({ saved, draft, edit, items, snippets, disabled }: {
  saved: Snapshot;
  draft: LaunchDraft;
  edit: (draft: LaunchDraft) => void;
  items: readonly FactoryLocalItem[];
  snippets: readonly FactoryPromptSnippet[];
  disabled: boolean;
}) {
  const { automation } = draft;
  const limits = saved.requestCeilings ?? FACTORY_LAUNCH_REQUEST_CEILINGS;
  const change = (patch: Partial<typeof automation>) => edit({ ...draft, automation: { ...automation, ...patch } });
  const [filter, setFilter] = useState("");
  const exceptions = automation.excludedThreadRefs;
  const threads = useMemo(() => launchThreads(saved, items, exceptions), [saved, items, exceptions]);
  const visible = threads.filter(({ ref, item }) =>
    [ref, item?.title, item?.worktreePath].some((value) => value?.toLowerCase().includes(filter.trim().toLowerCase())));
  return (
    <>
      <section>
        <h3>Project and linked worktrees</h3>
        <p>Ordinary coding threads qualify without a Factory issue. A running turn, unfinished edits or an existing PR prevents publication.</p>
        <div className="factory-launch-actions">
          <button type="button" className="button button--secondary" aria-pressed={draft.tracked}
            onClick={() => edit({ ...draft, tracked: !draft.tracked })}>{draft.tracked ? "Tracked" : "Track project"}</button>
          <button type="button" className="button button--secondary" aria-pressed={automation.paused}
            onClick={() => change({ paused: !automation.paused })}>{automation.paused ? "Resume automation" : "Pause automation"}</button>
        </div>
        <details>
          <summary>Threads · {threads.length} known · {exceptions.length} excluded</summary>
          <label>Filter threads<input type="search" value={filter} onChange={(event) => setFilter(event.target.value)} /></label>
          {visible.length > 50 && <p>First 50 matches · Filter by thread or checkout to narrow the list.</p>}
          {visible.slice(0, 50).map(({ ref, item, eligible, excluded }) => (
            <div className="factory-launch-thread" key={ref}>
              <strong>{item?.title ?? ref}</strong>
              {item && <p>{item.worktreePath ?? item.branch} · {item.agentRunning ? "Turn running"
                : item.git.dirtyFiles || item.git.untrackedFiles ? "Unfinished edits"
                : item.disposition.nextStep?.blockedReason ?? item.disposition.nextStep?.step.label ?? "Waiting"}</p>}
              {excluded ? "Excluded" : eligible ? "Eligible" : "Eligibility unconfirmed"} · {" "}
              <button type="button" className="factory-link-btn"
                onClick={() => change({ excludedThreadRefs: excluded ? exceptions.filter((value) => value !== ref) : [...exceptions, ref] })}>
                {excluded ? "Remove exclusion" : "Exclude thread"}
              </button>
            </div>
          ))}
        </details>
      </section>
      <FactoryLaunchSteps steps={draft.steps} onChange={(steps) => edit({ ...draft, steps })}
        snippets={snippets} projectKey={saved.projectKey} disabled={disabled} />
      <section>
        <h3>Models and spend</h3>
        <p>Factory tries each role’s models in order before starting a turn. Investigation and repair stay on the thread’s provider.
          Each choice uses the same turn limit. Model changes clear both cost guarantees.</p>
        <div className="factory-launch-grid">
          {Object.entries(launchRoles).map(([key, label]) => {
            const role = key as keyof typeof launchRoles;
            if (saved.codingChoices?.length && role !== "fallback" && role !== "decision") {
              return <RoleModels key={role} role={role} draft={draft} choices={saved.codingChoices} edit={edit} disabled={disabled} />;
            }
            return <label key={role}>{label}
              <input value={automation.models[role] ?? ""} spellCheck={false}
                onChange={(event) => edit(changeLaunchModel(draft, role, event.target.value))} />
            </label>;
          })}
          <label>Daily limit (USD)
            <input inputMode="decimal" value={draft.daily} onChange={(event) => edit({ ...draft, daily: event.target.value })} />
          </label>
        </div>
        <p>Each project can use up to {limits.threadsPerProjectDay} threads a day.
          Each thread allows {limits.turnsPerThreadDay} coding attempts and {limits.decisionsPerThreadDay} decisions a day.
          Investigation, review, repair and fallback share the coding limit.</p>
        <p>Zero daily limit prevents automatic calls. Project ceilings still apply.</p>
        <div className="factory-launch-grid">
          <label>Coding turn budget
            <Select value={draft.codingBudgetMode} disabled={disabled} options={[
              { value: "capped", label: "Capped (per-turn USD)" },
              { value: "unlimited", label: "Subscription unlimited (no coding USD cap)" },
            ]} onChange={(value) => {
              const mode = value === "unlimited" ? "unlimited" : "capped";
              edit({
                ...draft, codingBudgetMode: mode,
                turn: mode === "unlimited" ? "" : draft.turn,
                attest: true,
              });
            }} />
          </label>
          {draft.codingBudgetMode !== "unlimited" && (
            <label>Coding turn maximum (USD)
              <input inputMode="decimal" value={draft.turn}
                onChange={(event) => edit({ ...draft, turn: event.target.value, attest: Boolean(event.target.value || draft.jev) })} />
            </label>
          )}
          <label>Jev call maximum (USD)
            <input inputMode="decimal" value={draft.jev}
              onChange={(event) => edit({ ...draft, jev: event.target.value, attest: Boolean(event.target.value || draft.turn || draft.codingBudgetMode === "unlimited") })} />
          </label>
        </div>
        <p>{draft.codingBudgetMode === "unlimited"
          ? "Disables the Factory dollar cap only for eligible verified subscription coding turns (investigation, review, repair, eligible fallback). Metered calls (Jev, OpenAI Decisions), paid fallbacks, paid overages and explicit repository/machine/fleet caps are never bypassed. Non-dollar daily ceilings and provider limits still apply."
          : "These are your guarantees for the provider, account and plan, including retries and fallback. Enter zero only for no marginal cost. Leave unknown costs blank to hold calls."}</p>
      </section>
      <section>
        <h3>Operator controls</h3>
        <div className="factory-launch-grid">
          <label>Automation
            <Select value={automation.mode} disabled={disabled} options={[
              { value: "observe", label: "Observe only" }, { value: "live", label: "Run when authorized" },
            ]} onChange={(mode) => change({ mode })} />
          </label>
          <label>Open PR
            <Select value={draft.ready ? "auto_ready" : "ask"} disabled={disabled} options={[
              { value: "ask", label: "Ask me first" }, { value: "auto_ready", label: "Open ready PR" },
            ]} onChange={(value) => edit({ ...draft, ready: value === "auto_ready" })} />
          </label>
          <label>Push repairs
            <Select value={automation.repairAuthority} disabled={disabled} options={[
              { value: "ask", label: "Ask me first" }, { value: "auto_push", label: "Allow repair pushes" },
            ]} onChange={(repairAuthority) => change({ repairAuthority })} />
          </label>
          <label>Merge
            <Select value={automation.mergeAuthority} disabled={disabled} options={[
              { value: "observe", label: "Observe only" }, { value: "auto_low", label: "Auto-merge low risk" },
            ]} onChange={(mergeAuthority) => change({ mergeAuthority })} />
          </label>
        </div>
        <p>To open a PR, allow the repository and thread in Git → Agent forge tools.</p>
        <p>For repairs, enable Auto-fix PR in Git, on the project and on the thread. Allow the event in Forge Automation.</p>
        <p>Low risk covers docs or tests only, up to 5 files and 80 changed lines. All checks, approvals and holds apply. Enable branch merges and approve_merge for this backend and repository in Git.</p>
      </section>
    </>
  );
}
