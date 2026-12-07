/* Queue rail + proof & decision drawer. */

const NEEDS_ORDER = { cant_undo: 0, blocked: 1, needs_review: 2 };

function queueSections(items, scope) {
  const scoped = items.filter((i) => scope === "all" || i.project === scope);
  const ready = scoped.filter((i) => i.section === "ready");
  const needs = scoped.filter((i) => i.section === "needs")
    .sort((a, b) => NEEDS_ORDER[a.reason] - NEEDS_ORDER[b.reason]);
  const background = scoped.filter((i) => i.section === "background");
  return { ready, needs, background };
}

function RailRow({ item, selected, showRepo, rt, onSelect, rowRef }) {
  const tomb = rt && (rt.phase === "merged" || rt.phase === "sent" || rt.phase === "snoozed");
  return (
    <div ref={rowRef} role="option" tabIndex={selected ? 0 : -1} aria-selected={selected ? "true" : "false"}
      className="rail-row" data-tombstone={tomb ? "true" : "false"} data-testid="factory-queue-row"
      onClick={() => onSelect(item.id)}>
      <div className="rail-row__line">
        {showRepo ? <RepoPill project={item.project} /> : null}
        <PrChip item={item} />
        <span className="rail-row__title">{item.title}</span>
      </div>
      <div className="rail-row__line">
        {tomb ? (
          <span className="rail-row__merged"><Icon name={rt.phase === "merged" ? "merge" : rt.phase === "snoozed" ? "snooze" : "check"} size={13} />{rt.tombLabel}</span>
        ) : (
          <>
            <ReasonPill reason={item.section === "ready" ? "ready" : item.reason} />
            <span className="rail-row__reason">{item.reasonLine}</span>
          </>
        )}
        <HostBadge host={item.host} live={item.live} />
        <span className="rail-row__age">{item.age}</span>
      </div>
    </div>
  );
}

function QueueRail({ items, scope, selectedId, runtime, onSelect, onMergeAll, onJump, autopilot, rowRefs }) {
  const { ready, needs, background } = queueSections(items, scope);
  const showRepo = scope === "all";
  const open = (list) => list.filter((i) => !(runtime[i.id] && ["merged", "sent", "snoozed"].includes(runtime[i.id].phase)));
  const readyOpen = open(ready);
  const waiting = open(needs).length + readyOpen.length;
  const building = background.filter((i) => i.column === "building").length;
  const active = background.length;
  const empty = ready.length + needs.length === 0;
  return (
    <aside className="factory-rail" aria-label="Decision queue">
      <div className="factory-rail__scroll" role="listbox" aria-label="Pull requests waiting on you">
        {empty ? (
          <div className="rail-empty" data-testid="factory-queue-empty">
            <h3>Inbox zero</h3>
            <p style={{ margin: 0 }}>{active} pull requests are building in the background. Nothing needs you.</p>
            <div className="decision__secondary">
              <button className="button button--secondary" onClick={() => onJump("kanban")}>View Board</button>
              <button className="button button--ghost" onClick={() => onJump("timeline")}>Timeline</button>
            </div>
          </div>
        ) : null}
        {ready.length ? (
          <section aria-label="Ready to land">
            <div className="rail-section__head">
              Ready to land <span className="count">{readyOpen.length}</span>
              {readyOpen.length >= 2 ? (
                <button className="button button--primary" data-testid="factory-merge-all" onClick={onMergeAll}>
                  <Icon name="merge" size={13} />Merge all ready ({readyOpen.length})
                </button>
              ) : null}
            </div>
            {ready.map((i) => (
              <RailRow key={i.id} item={i} selected={i.id === selectedId} showRepo={showRepo} rt={runtime[i.id]} onSelect={onSelect}
                rowRef={(el) => { rowRefs.current[i.id] = el; }} />
            ))}
          </section>
        ) : null}
        {needs.length ? (
          <section aria-label="Needs you">
            <div className="rail-section__head">Needs you <span className="count">{open(needs).length}</span></div>
            {needs.map((i) => (
              <RailRow key={i.id} item={i} selected={i.id === selectedId} showRepo={showRepo} rt={runtime[i.id]} onSelect={onSelect}
                rowRef={(el) => { rowRefs.current[i.id] = el; }} />
            ))}
          </section>
        ) : null}
      </div>
      <div className="factory-pacing" data-testid="factory-pacing">
        <b className="num">{waiting}</b>&nbsp;waiting on you ·
        <button onClick={() => onJump("timeline")}>{active} active in background</button>·
        <button onClick={() => onJump("kanban")}>{building} drafts</button>
      </div>
    </aside>
  );
}

/* ---------- Drawer ---------- */

function groupFiles(files) {
  const groups = { Logic: [], Tests: [], Docs: [] };
  files.forEach((f) => (groups[f.group] || (groups[f.group] = [])).push(f));
  return groups;
}

function ProofStrip({ item }) {
  const [openGroup, setOpenGroup] = React.useState(null);
  const groups = groupFiles(item.files);
  const add = item.files.reduce((n, f) => n + f.add, 0);
  const del = item.files.reduce((n, f) => n + f.del, 0);
  const ci = item.ci;
  const ciTone = !ci ? "info" : ci.failing.length ? "bad" : ci.passed < ci.total ? "warn" : "ok";
  const blastTone = item.blast.flags.some((f) => f[1] === "bad") ? "bad" : item.blast.flags.length ? "warn" : "ok";
  return (
    <section className="proof" aria-label="Proof" data-testid="factory-proof-strip">
      <p className="proof__summary">{item.summary}</p>
      {item.files.length ? (
        <div className="proof__groups">
          {Object.entries(groups).map(([g, list]) => (
            <button key={g} className={list.length ? "" : "zero"} aria-expanded={openGroup === g ? "true" : "false"}
              disabled={!list.length} onClick={() => setOpenGroup(openGroup === g ? null : g)}>
              {g} · <span className="num">{list.length}</span>
            </button>
          ))}
        </div>
      ) : null}
      {openGroup ? (
        <ul className="proof__files">
          {groups[openGroup].map((f) => (
            <li key={f.path}><span title={f.path}>{f.path}</span><span className="num"><span className="add">+{f.add}</span> <span className="del">−{f.del}</span></span></li>
          ))}
        </ul>
      ) : null}
      <div className="proof__grid">
        <div className="proof-chip" data-tone={ciTone}>
          <span className="proof-chip__label"><Icon name="check" size={12} />CI</span>
          <span className="proof-chip__value num">
            {!ci ? "No checks yet" : ci.failing.length ? `${ci.failing.length} failed · ${ci.failing[0]}` : ci.passed < ci.total ? `${ci.passed}/${ci.total} · running` : `${ci.passed}/${ci.total} passed`}
            {ci && ci.failing.length > 1 ? <small>{ci.failing.slice(1).join(", ")}</small> : null}
          </span>
        </div>
        <div className="proof-chip" data-tone={item.review ? item.review.tone : "info"}>
          <span className="proof-chip__label"><Icon name="review" size={12} />Review</span>
          <span className="proof-chip__value">{item.review ? item.review.value : "Spec only"}<small>{item.review ? item.review.detail : "Nothing to review yet"}</small></span>
        </div>
        <div className="proof-chip" data-tone={blastTone}>
          <span className="proof-chip__label"><Icon name="gauge" size={12} />Blast radius</span>
          <span className="proof-chip__value num">
            {item.files.length ? <>{item.files.length} files (<span className="add">+{add}</span> <span className="del">−{del}</span>)</> : "Spec"}
            <small>{item.blast.area}</small>
            {item.blast.flags.map(([f, tone]) => <span key={f} className="flag" data-tone={tone}>{f}</span>)}
          </span>
        </div>
        <div className="proof-chip" data-tone={item.rollback.careful ? "bad" : "ok"}>
          <span className="proof-chip__label"><Icon name="history" size={12} />Rollback</span>
          <span className="proof-chip__value">{item.rollback.value}<small>{item.rollback.detail}</small></span>
        </div>
      </div>
    </section>
  );
}

function Effect({ parts }) {
  return (
    <div className="decision__effect" data-testid="factory-decision-effect">
      {parts.map((p, i) => (
        <React.Fragment key={i}>
          {i ? <span className="sep">·</span> : null}
          {p}
        </React.Fragment>
      ))}
    </div>
  );
}

const METHODS = ["Squash", "Merge", "Rebase"];

function DecisionCard({ item, rt, act }) {
  const phase = rt ? rt.phase : "idle";
  const host = FX_HOSTS[item.thread.host];
  const thread = `“${item.thread.title}”`;
  const oid = <span className="mono">{item.headOid}</span>;
  const method = (rt && rt.method) || "Squash";
  const verb = method === "Squash" ? "Squash-merges" : method === "Rebase" ? "Rebases" : "Merges";
  const secondary = (
    <div className="decision__secondary">
      <button className="button button--ghost" onClick={() => act("feedback")}>Give feedback <Kbd>F</Kbd></button>
      <button className="button button--ghost" onClick={() => act("snooze")}>Snooze <Kbd>S</Kbd></button>
      <button className="button button--ghost" onClick={() => act("open")}>Open thread <Kbd>O</Kbd></button>
    </div>
  );

  if (phase === "merged") {
    return (
      <section className="decision" data-kind="done" aria-live="polite">
        <div className="decision__eyebrow">Landed</div>
        <div className="decision__result" data-tone="ok"><Icon name="check" size={14} />Merged into {item.base} as <span className="mono">{rt.mergeOid}</span></div>
        <div className="decision__secondary">
          <button className="button button--ghost" onClick={() => act("next")}>Next item <Kbd>J</Kbd></button>
          <button className="button button--ghost">Revert PR</button>
        </div>
      </section>
    );
  }
  if (phase === "failed") {
    return (
      <section className="decision" data-kind="failed" aria-live="polite">
        <div className="decision__eyebrow">Not merged</div>
        <div className="decision__result" data-tone="bad"><Icon name="ban" size={14} />{rt.error}</div>
        <Effect parts={["Nothing was merged", "Review and checks must cover the new head first"]} />
        <div className="decision__secondary">
          <button className="button button--secondary" onClick={() => act("recheck")}><Icon name="refresh" size={13} />Re-check evidence</button>
          <button className="button button--ghost" onClick={() => act("open")}>Open thread <Kbd>O</Kbd></button>
        </div>
      </section>
    );
  }
  if (phase === "sent" || ["running_fix", "review_running", "building"].includes(item.kind)) {
    const label = phase === "sent" ? rt.live : item.reasonLine;
    return (
      <section className="decision" data-kind="live" aria-live="polite">
        <div className="decision__eyebrow">In progress · nothing to decide</div>
        <div className="decision__live"><span className="scanner" />{label}</div>
        <Effect parts={[<>Pinned to {oid}</>, "Returns here when it needs you"]} />
        <div className="decision__secondary">
          <button className="button button--ghost" onClick={() => act("open")}>Open thread <Kbd>O</Kbd></button>
          <button className="button button--ghost">Stop</button>
        </div>
      </section>
    );
  }
  if (item.kind === "autopilot") {
    const owned = phase === "taken"; const paused = phase === "paused";
    return (
      <section className="decision" data-kind="autopilot" aria-live="polite">
        <div className="decision__eyebrow">Autopilot run · {host}</div>
        {owned ? (
          <div className="decision__owner"><b>You own this workspace until you hand it back.</b> Autopilot stopped after its current command.</div>
        ) : paused ? (
          <div className="decision__owner"><b>Paused.</b> Autopilot keeps the workspace and continues when you resume.</div>
        ) : (
          <div className="decision__live"><span className="scanner" />Autopilot is fixing 1 review finding on {host}…</div>
        )}
        <div className="decision__row">
          {owned ? (
            <button className="button button--secondary button--lg" onClick={() => act("handback")}>Hand back to Autopilot</button>
          ) : paused ? (
            <button className="button button--secondary button--lg" onClick={() => act("handback")}>Resume</button>
          ) : (
            <>
              <button className="button button--primary button--lg" onClick={() => act("takeover")}>Take over</button>
              <button className="button button--secondary button--lg" onClick={() => act("pause")}><Icon name="pause" size={13} />Pause</button>
            </>
          )}
        </div>
        {!owned && !paused ? <Effect parts={["Take over: you own the workspace, the agent stops cleanly", "Pause: agent keeps it and waits"]} /> : null}
      </section>
    );
  }

  let eyebrow, primary, effect, extra = null, disabled = false;
  const merging = phase === "merging";
  switch (item.kind) {
    case "ready":
    case "cant_undo": {
      const cant = item.kind === "cant_undo";
      disabled = cant && !(rt && rt.ack);
      eyebrow = cant ? <>Can't undo · read before merging</> : <>Ready to land</>;
      primary = merging ? <>Merging {oid}…</> : phase === "armed" ? <>Press M again to merge {oid}</> : <>{method} merge #{item.number} into {item.base}</>;
      effect = cant
        ? [<>{verb} {oid} into {item.base}</>, "Migration runs on every profile's next launch", <span className="del">Not cleanly revertable</span>]
        : [<>{verb} {oid} into {item.base}</>, "CI green", "Review covered", item.rollback.value];
      extra = cant ? (
        <label className="decision__ack">
          <input id={"ack-" + item.id} type="checkbox" checked={!!(rt && rt.ack)} onChange={(e) => act("ack", e.target.checked)} />
          <span>I read <span className="mono">0047-review-coverage.sql</span> and accept that a revert keeps the column.</span>
        </label>
      ) : null;
      break;
    }
    case "spec":
      eyebrow = "Spec approval · agent waiting";
      primary = <>Approve spec</>;
      effect = [<>{thread} on {host} starts implementing</>, "New worktree", "Stops at Human Review"];
      break;
    case "ci_failed":
      eyebrow = `Blocked · ${item.ci.failing.length} checks failing`;
      primary = <>Fix {item.ci.failing[0]}</>;
      effect = [<>Sends {item.ci.failing.length} failing logs to {thread} on {host}</>, <>Pinned to {oid}</>, "Never merges"];
      break;
    case "conflicts":
      eyebrow = "Blocked · conflicts with main";
      primary = <>Rebase onto {item.base}</>;
      effect = [<>{thread} on {host} rebases {oid} and pushes</>, "Review re-runs on the new head", "Never merges"];
      break;
    case "findings":
      eyebrow = "Blocked · open review findings";
      primary = <>Fix 2 findings</>;
      effect = [<>Sends 2 open findings to {thread} on {host}</>, <>Pinned to {oid}</>, "Never merges"];
      break;
    case "needs_review":
      eyebrow = "CI green · needs review";
      primary = <>Start managed review</>;
      effect = [<>Runs an independent read-only review on {oid}</>, "Never merges"];
      break;
    case "draft":
      eyebrow = "Draft · agent finished";
      primary = <>Mark ready for review</>;
      effect = [<>Converts #{item.number} from draft to ready on GitHub</>, "Triggers review and required checks"];
      break;
    default:
      return null;
  }
  const isMerge = item.kind === "ready" || item.kind === "cant_undo";
  const key = isMerge ? "M" : item.kind === "needs_review" ? "R" : item.kind === "draft" ? "⏎" : item.kind === "spec" ? "⏎" : "F";
  return (
    <section className="decision" data-kind={item.kind} aria-label="Decision" data-testid="factory-decision-card">
      <div className="decision__eyebrow">{eyebrow}</div>
      {extra}
      <div className="decision__row">
        <button className="button button--primary button--lg" data-testid="factory-decision-primary"
          disabled={disabled || merging} onClick={() => act("primary")}>
          {isMerge ? <Icon name="merge" size={14} /> : null}{primary}<Kbd>{key}</Kbd>
        </button>
        {isMerge ? (
          <button className="method-toggle" title="Merge method for this repository" onClick={() => act("method")}>
            {method} <Icon name="chevronDown" size={12} />
          </button>
        ) : null}
      </div>
      <Effect parts={effect} />
      {secondary}
    </section>
  );
}

function DrawerTabs({ item }) {
  const [tab, setTab] = React.useState("overview");
  const groups = groupFiles(item.files);
  return (
    <section>
      <div className="tabs" role="tablist">
        {[["overview", "Overview"], ["evidence", "Evidence & CI"], ["timeline", "Timeline & Threads"]].map(([id, label]) => (
          <button key={id} role="tab" aria-selected={tab === id ? "true" : "false"} onClick={() => setTab(id)}>{label}</button>
        ))}
      </div>
      <div style={{ paddingTop: 12, display: "grid", gap: 12 }}>
        {tab === "overview" ? (
          <>
            <h3 className="section-title">Changed files</h3>
            {item.files.length ? (
              <ul className="proof__files">
                {Object.entries(groups).flatMap(([, list]) => list).map((f) => (
                  <li key={f.path}><span>{f.group} · {f.path}</span><span className="num"><span className="add">+{f.add}</span> <span className="del">−{f.del}</span></span></li>
                ))}
              </ul>
            ) : <p className="muted" style={{ margin: 0 }}>No files yet.</p>}
            <h3 className="section-title">Landing risk</h3>
            <dl className="kv">
              <dt>Policy paths</dt><dd>{item.blast.flags.length ? item.blast.flags.map((f) => f[0]).join(", ") : "None matched"}</dd>
              <dt>Rollback</dt><dd>{item.rollback.value} — {item.rollback.detail}</dd>
              <dt>Base</dt><dd className="mono">{item.base}</dd>
            </dl>
          </>
        ) : tab === "evidence" ? (
          <>
            <h3 className="section-title">Checks at <span className="mono">{item.headOid || "—"}</span></h3>
            <ul className="check-list">
              {(item.ci ? item.ci.failing : []).map((c) => <li key={c} data-s="fail"><span className="dot" data-s="fail" /><span>{c}</span><a className="muted" href="#">Log</a></li>)}
              {item.ci ? <li><span className="dot" data-s="pass" /><span>{item.ci.passed} passing checks</span><span className="muted">collapsed</span></li> : null}
            </ul>
            <h3 className="section-title">Review triage</h3>
            <p className="muted" style={{ margin: 0 }}>Two-tier triage from the shipped FactoryReviewTriageSection: blocking findings first, then advisory.</p>
          </>
        ) : (
          <>
            <h3 className="section-title">Owning thread</h3>
            <dl className="kv"><dt>Thread</dt><dd>{item.thread.title}</dd><dt>Host</dt><dd>{FX_HOSTS[item.thread.host]}</dd></dl>
            <p className="muted" style={{ margin: 0 }}>Run timeline and dwell come from the shipped drawer timeline.</p>
          </>
        )}
      </div>
    </section>
  );
}

function DecisionDrawer({ item, rt, act, closable, onClose }) {
  if (!item) {
    return <section className="factory-drawer" aria-label="Decision"><div className="drawer-scroll"><p className="muted">Select an item.</p></div></section>;
  }
  const repo = (FX_PROJECTS.find((p) => p.key === item.project) || {}).repo;
  return (
    <section className="factory-drawer" aria-label="Decision" data-testid="factory-decision-drawer">
      <header className="drawer-head">
        <div className="drawer-head__top">
          <PrChip item={item} />
          <h2 className="drawer-head__title" tabIndex={-1}>{item.title}</h2>
          <div className="drawer-head__tools">
            <button className="button button--ghost button--icon" title="Copy link (C)" aria-label="Copy link"><Icon name="copy" /></button>
            <button className="button button--ghost button--icon" title="Open on GitHub (G)" aria-label="Open on GitHub"><Icon name="github" /></button>
            {closable ? <button className="button button--ghost button--icon" title="Close (Esc)" aria-label="Close" onClick={onClose}><Icon name="close" /></button> : null}
          </div>
        </div>
        <div className="drawer-head__meta">
          <RepoPill project={item.project} />
          <span className="mono">{repo}</span>
          <span className="mono">{item.branch} → {item.base}</span>
          {item.headOid ? <span className="mono">@ {item.headOid}</span> : null}
          <HostBadge host={item.host} live={item.live} />
        </div>
      </header>
      <div className="drawer-scroll">
        <ProofStrip key={item.id} item={item} />
        <DecisionCard item={item} rt={rt} act={act} />
        <DrawerTabs key={item.id + "-tabs"} item={item} />
      </div>
    </section>
  );
}

Object.assign(window, { queueSections, QueueRail, DecisionDrawer, METHODS });
