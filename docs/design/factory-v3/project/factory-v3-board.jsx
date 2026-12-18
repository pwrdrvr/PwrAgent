/* Board (Kanban | Timeline) and Backlog. */

const COLUMNS = [
  ["needs", "Needs you"],
  ["building", "Draft / Building"],
  ["checks", "Checks & Review"],
  ["ready", "Ready to land"],
];

function KanbanCard({ item, selected, showRepo, onSelect }) {
  return (
    <div className="kcard" role="option" aria-selected={selected ? "true" : "false"} tabIndex={selected ? 0 : -1} onClick={() => onSelect(item.id)}>
      <div className="kcard__meta">{showRepo ? <RepoPill project={item.project} /> : null}<PrChip item={item} />
        {item.reason ? <ReasonPill reason={item.reason} /> : item.section === "ready" ? <ReasonPill reason="ready" /> : null}</div>
      <div className="kcard__title">{item.title}</div>
      <div className="kcard__meta"><span>{item.reasonLine}</span><HostBadge host={item.host} live={item.live} /><span style={{ marginLeft: "auto" }} className="num">{item.age}</span></div>
    </div>
  );
}

function Board({ items, scope, sub, selectedId, onSelect, onClose, runtime, act, onBatch }) {
  const scoped = items.filter((i) => scope === "all" || i.project === scope);
  const showRepo = scope === "all";
  const selected = scoped.find((i) => i.id === selectedId);
  const [railCol, setRailCol] = React.useState("needs");
  const unstarted = scoped.filter((i) => ["ci_failed", "needs_review", "findings", "conflicts"].includes(i.kind) && !(runtime[i.id] && runtime[i.id].phase === "sent"));
  const bar = (
    <div className="board__bar">
      <span className="num">{scoped.length} pull requests</span>
      {unstarted.length ? (
        <button className="button button--secondary" onClick={onBatch} style={{ marginLeft: "auto" }} data-testid="factory-board-batch">
          <Icon name="lightning" size={13} />Fix &amp; review {unstarted.length} unstarted…
        </button>
      ) : null}
    </div>
  );
  if (sub === "timeline") return <TimelineView items={scoped} bar={bar} showRepo={showRepo} />;
  const col = (key, label) => {
    const list = scoped.filter((i) => i.column === key);
    return (
      <section key={key} className="kanban__col" data-col={key} aria-label={label}>
        <h3>{label} <span className="count">{list.length}</span></h3>
        <div className="kanban__cards" role="listbox">
          {list.map((i) => <KanbanCard key={i.id} item={i} selected={i.id === selectedId} showRepo={showRepo} onSelect={(id) => { setRailCol(key); onSelect(id); }} />)}
        </div>
      </section>
    );
  };
  if (selected) {
    return (
      <div className="board">
        <div className="board__bar">
          <div className="segmented segmented--sm" role="tablist" aria-label="Column">
            {COLUMNS.map(([k, l]) => <button key={k} role="tab" aria-selected={railCol === k ? "true" : "false"} onClick={() => setRailCol(k)}>{l}</button>)}
          </div>
        </div>
        <div className="board-split">
          <div className="kanban">{col(railCol, COLUMNS.find((c) => c[0] === railCol)[1])}</div>
          <DecisionDrawer item={selected} rt={runtime[selected.id]} act={act} closable onClose={onClose} />
        </div>
      </div>
    );
  }
  return (
    <div className="board">
      {bar}
      <div className="kanban">{COLUMNS.map(([k, l]) => col(k, l))}</div>
    </div>
  );
}

function TimelineView({ items, bar, showRepo }) {
  const live = items.filter((i) => i.live);
  const seg = (i) => {
    const seed = (i.number || 7) % 9;
    return [["agent", 0, 22 + seed * 2], ["ci", 22 + seed * 2, 14], ["review", 36 + seed * 2, 10 + seed], ["you", 46 + seed * 3, i.section === "background" ? 0 : 18], ["blocked", 64 + seed * 3, i.kind === "conflicts" ? 20 : 0]];
  };
  return (
    <div className="board">
      {bar}
      <div className="timeline">
        <div className="agents-strip" aria-label="Active agents">
          {live.map((i) => (
            <div key={i.id} className="agent-tile"><b>{FX_HOSTS[i.host]}</b><span className="muted">{i.reasonLine}</span><span><PrChip item={i} /></span></div>
          ))}
        </div>
        <div className="tl">
          <div className="tl__legend">
            {[["agent", "Agent"], ["ci", "CI"], ["review", "Review"], ["you", "Waiting on you"], ["blocked", "Blocked"]].map(([b, l]) => <span key={b}><i style={{ background: `var(--dwell-${b})` }} />{l}</span>)}
          </div>
          {items.filter((i) => i.number).map((i) => (
            <div key={i.id} className="tl__row">
              <span className="tl__label">{showRepo ? <RepoPill project={i.project} /> : null}<PrChip item={i} /><span>{i.title}</span></span>
              <span className="tl__track">{seg(i).filter((s) => s[2] > 0).map(([b, l, w]) => <span key={b} className="tl__seg" data-b={b} style={{ left: l + "%", width: w + "%" }} />)}</span>
              <span className="num muted" style={{ textAlign: "right" }}>{i.age}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

const ORIGIN = {
  todo: (b) => <span className="origin"><Icon name="todo" size={13} />To-do · {FX_HOSTS[b.host]}</span>,
  linear: (b) => <span className="origin"><Icon name="linear" size={13} />Linear {b.id}</span>,
  github: (b) => <span className="origin"><Icon name="github" size={13} />Issue #{b.id.split("-")[1]}</span>,
};

function Backlog({ scope, onPolicy }) {
  const [filter, setFilter] = React.useState("all");
  const [sent, setSent] = React.useState({});
  const list = FX_BACKLOG.filter((b) => (scope === "all" || b.project === scope) && (filter === "all" || b.origin === filter));
  return (
    <div className="backlog" data-testid="factory-backlog">
      <div className="backlog__bar">
        <div className="segmented segmented--sm" role="tablist" aria-label="Source">
          {[["all", "All"], ["todo", "To-dos"], ["linear", "Linear"], ["github", "GitHub"]].map(([k, l]) => (
            <button key={k} role="tab" aria-selected={filter === k ? "true" : "false"} onClick={() => setFilter(k)}>{l}</button>
          ))}
        </div>
        <button className="button button--ghost" style={{ marginLeft: "auto" }} onClick={onPolicy}>Delivery loop settings</button>
      </div>
      <div className="backlog__list" role="list">
        {list.map((b) => {
          const blocked = b.deps && !b.deps.ready;
          return (
            <div key={b.id} className="brow" role="listitem">
              <div className="brow__main">
                <div className="brow__meta">{ORIGIN[b.origin](b)}{scope === "all" ? <RepoPill project={b.project} /> : null}<span className="num">{b.age}</span>
                  <span className="dep" data-ready={blocked ? "false" : "true"}>{blocked ? `Waiting on PR #${b.deps.pr}` : "Ready"}</span></div>
                <div className="brow__title">{b.title}</div>
                <div className="brow__stop"><Icon name="handoff" size={12} />{b.stop}</div>
              </div>
              <div className="brow__act">
                {sent[b.id] ? <span className="rail-row__merged"><Icon name="check" size={13} />Dispatched · in Board</span> : (
                  <button className={"button " + (blocked ? "button--secondary" : "button--primary")} onClick={() => setSent({ ...sent, [b.id]: true })}>
                    {blocked ? `Dispatch after #${b.deps.pr} merges` : "Dispatch"}
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

Object.assign(window, { Board, Backlog });
