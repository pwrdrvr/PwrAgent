/* Batch merge sheet, Brief slide-over, Autopilot & Delivery loop slide-over,
 * shortcuts sheet. Production dialogs use useModalDialog. */

function MergeAllSheet({ items, held, onClose, onMerged }) {
  const [excluded, setExcluded] = React.useState({});
  const [status, setStatus] = React.useState({});
  const [running, setRunning] = React.useState(false);
  const [done, setDone] = React.useState(false);
  const included = items.filter((i) => !excluded[i.id]);
  const start = async () => {
    setRunning(true);
    const order = included.slice();
    const next = {};
    order.forEach((i) => { next[i.id] = { s: "queued", label: "Queued" }; });
    setStatus({ ...next });
    for (const i of order) {
      next[i.id] = { s: "merging", label: "Merging…" }; setStatus({ ...next });
      await new Promise((r) => setTimeout(r, 900));
      if (i.id === "pwrgit#812") {
        next[i.id] = { s: "skipped", label: "Skipped: head moved to 4c1d2e9" };
      } else {
        next[i.id] = { s: "merged", label: "Merged ✓" };
        onMerged(i.id);
      }
      setStatus({ ...next });
    }
    setRunning(false); setDone(true);
  };
  const merged = Object.values(status).filter((x) => x.s === "merged").length;
  const skipped = Object.values(status).filter((x) => x.s === "skipped" || x.s === "failed").length;
  return (
    <div className="scrim" onClick={(e) => { if (e.target === e.currentTarget && !running) onClose(); }}>
      <section className="sheet" role="dialog" aria-modal="true" aria-labelledby="merge-all-title" data-testid="factory-merge-all-sheet">
        <header className="sheet__head">
          <Icon name="merge" />
          <h2 id="merge-all-title">{done ? `Merged ${merged} of ${included.length}` : `Merge ${included.length} ready pull requests`}</h2>
          <span className="muted" style={{ marginLeft: "auto", fontSize: 12 }}>Each merge is pinned to the head shown</span>
        </header>
        <div className="sheet__excl" data-none={held.length ? "false" : "true"} data-testid="factory-merge-all-held">
          <Icon name="info" size={14} />
          {held.length ? <span><b>{held.length} held:</b> {held.map((h) => `#${h.id.split("#")[1]} ${h.why}`).join(" · ")}</span> : <span>Nothing held back.</span>}
        </div>
        <ul className="sheet__list">
          {items.map((i) => {
            const st = status[i.id];
            return (
              <li key={i.id} className="mrow" data-excluded={excluded[i.id] ? "true" : "false"}>
                <input id={"inc-" + i.id} type="checkbox" aria-label={`Include #${i.number}`} checked={!excluded[i.id]} disabled={running || done}
                  onChange={(e) => setExcluded({ ...excluded, [i.id]: !e.target.checked })} />
                <RepoPill project={i.project} />
                <PrChip item={i} />
                <span className="mrow__title">{i.title}</span>
                <span className="mono" style={{ fontSize: 11.5 }}>{i.headOid}</span>
                <span className="rollback" data-careful={i.rollback.careful ? "true" : "false"}>{i.rollback.careful ? "Careful revert" : "Clean revert"}</span>
                <span className="mrow__status" data-s={st ? st.s : excluded[i.id] ? "queued" : "queued"}>
                  {st ? st.label : excluded[i.id] ? "Excluded" : "Will merge"}
                </span>
              </li>
            );
          })}
        </ul>
        <footer className="sheet__foot">
          <span>Squash · into <span className="mono">main</span> · one at a time, stops on nothing</span>
          <span className="spacer" />
          {done ? (
            <>
              {skipped ? <span style={{ color: "var(--status-warning-text)" }}>{skipped} skipped stay in Needs you</span> : null}
              <button className="button button--primary" onClick={onClose}>Done</button>
            </>
          ) : (
            <>
              <button className="button button--ghost" disabled={running} onClick={onClose}>Cancel</button>
              <button className="button button--primary" disabled={running || !included.length} onClick={start} data-testid="factory-merge-all-confirm">
                {running ? "Merging…" : `Merge ${included.length} into main`}
              </button>
            </>
          )}
        </footer>
      </section>
    </div>
  );
}

function BriefSlideover({ scope, onClose }) {
  const [text, setText] = React.useState("Add a 'Revert' action to merged Queue tombstones that opens a revert PR pinned to the merge commit.");
  const project = scope === "all" ? "PwrAgent" : projectLabel(scope);
  return (
    <div className="scrim" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <aside className="slideover" role="dialog" aria-modal="true" aria-labelledby="brief-title" data-testid="factory-brief">
        <header className="sheet__head"><h2 id="brief-title">New brief</h2>
          <button className="button button--ghost button--icon" style={{ marginLeft: "auto" }} aria-label="Close" onClick={onClose}><Icon name="close" /></button></header>
        <div />
        <div className="slideover__body">
          <div className="field"><label htmlFor="brief-project">Project</label>
            <button id="brief-project" className="factory-scope" style={{ maxWidth: "none" }}><span>{project}</span><Icon name="chevronDown" size={12} /></button></div>
          <div className="field"><label htmlFor="brief-text">What should change</label>
            <textarea id="brief-text" value={text} onChange={(e) => setText(e.target.value)} /></div>
          <ul className="gate-list">
            <li><span>New worktree · {project} · Codex on MacBook Pro</span><span className="muted">Change</span></li>
            <li><span><b>Stops at Human Review</b> — never merges</span><span className="muted">Policy</span></li>
          </ul>
        </div>
        <footer className="sheet__foot"><span>Lands in Board → Draft / Building</span><span className="spacer" />
          <button className="button button--ghost" onClick={onClose}>Cancel</button>
          <button className="button button--primary" onClick={onClose}>Start brief <Kbd>⌘⏎</Kbd></button></footer>
      </aside>
    </div>
  );
}

function PolicySlideover({ tab: initialTab, mode, setMode, onClose }) {
  const [tab, setTab] = React.useState(initialTab || "autopilot");
  return (
    <div className="scrim" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <aside className="slideover" role="dialog" aria-modal="true" aria-labelledby="policy-title" data-testid="factory-policy-slideover">
        <header className="sheet__head"><h2 id="policy-title">Autopilot &amp; delivery</h2>
          <button className="button button--ghost button--icon" style={{ marginLeft: "auto" }} aria-label="Close" onClick={onClose}><Icon name="close" /></button></header>
        <div className="tabs" role="tablist" style={{ padding: "0 18px" }}>
          <button role="tab" aria-selected={tab === "autopilot" ? "true" : "false"} onClick={() => setTab("autopilot")}>Autopilot</button>
          <button role="tab" aria-selected={tab === "loop" ? "true" : "false"} onClick={() => setTab("loop")}>Delivery loop</button>
          <button role="tab" aria-selected={tab === "ledger" ? "true" : "false"} onClick={() => setTab("ledger")}>Observe ledger</button>
        </div>
        <div className="slideover__body">
          {tab === "autopilot" ? (
            <>
              <div className="field"><label>Mode</label>
                <div className="segmented" role="radiogroup">
                  {["off", "observe", "semi"].map((m) => (
                    <button key={m} role="radio" aria-pressed={mode === m ? "true" : "false"} onClick={() => setMode(m)}>{m === "off" ? "Off" : m === "observe" ? "Observe" : "Semi"}</button>
                  ))}
                </div></div>
              <p style={{ margin: 0, color: "var(--text-secondary)" }}>
                {mode === "semi" ? "Autopilot fixes failing checks, rebases and starts managed reviews. It never merges; merges stay in your Queue." : mode === "observe" ? "Autopilot records what it would do in the ledger and changes nothing." : "Autopilot does nothing. Everything waits in your Queue."}
              </p>
              <ul className="gate-list">
                <li><span>Daily spend cap</span><span className="num">$40</span></li>
                <li><span>Always-human paths</span><span className="mono" style={{ fontSize: 11 }}>**/migrations/**, **/auth/**</span></li>
                <li><span>Hosts</span><span>MacBook Pro, M5-Max, Mac Studio</span></li>
              </ul>
              <p className="muted" style={{ margin: 0 }}>Hosts the shipped FactoryPolicyPanel content unchanged, minus its Back button.</p>
            </>
          ) : tab === "loop" ? (
            <>
              <p style={{ margin: 0, color: "var(--text-secondary)" }}>Linear issues in <b>Ready for agent</b> become Backlog items. Dispatch starts a worktree that stops at Human Review.</p>
              <ul className="gate-list">
                <li><span>Linear team</span><span>PWR</span></li>
                <li><span>Pickup</span><span>Manual dispatch from Backlog</span></li>
                <li><span>Max in flight</span><span className="num">4</span></li>
              </ul>
              <p className="muted" style={{ margin: 0 }}>Hosts the shipped FactoryDeliveryLoopPanel content unchanged.</p>
            </>
          ) : (
            <p className="muted" style={{ margin: 0 }}>The observe ledger from FactoryPolicyPanel, unchanged.</p>
          )}
        </div>
        <footer className="sheet__foot"><span className="spacer" /><button className="button button--primary" onClick={onClose}>Save</button></footer>
      </aside>
    </div>
  );
}

const SHORTCUTS = [
  ["Move", [["j / ↓", "Next item"], ["k / ↑", "Previous item"], ["1 · 2 · 3", "Queue · Board · Backlog"], ["t", "Board: Kanban ↔ Timeline"], ["p", "Project scope"]]],
  ["Decide", [["m", "Merge (press twice)"], ["⇧ M", "Merge all ready…"], ["r", "Start managed review"], ["f", "Fix, or give feedback"], ["⏎", "Run the primary action"], ["s", "Snooze until head changes"]]],
  ["Open", [["o", "Open owning thread"], ["g", "Open on GitHub"], ["c", "Copy PR link"], ["n", "New brief"], ["Esc", "Close / disarm"], ["?", "This sheet"]]],
];

function ShortcutsSheet({ onClose }) {
  return (
    <div className="scrim" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <section className="sheet" role="dialog" aria-modal="true" aria-labelledby="keys-title" style={{ gridTemplateRows: "auto minmax(0,1fr)", width: "min(560px, calc(100% - 32px))" }}>
        <header className="sheet__head"><h2 id="keys-title">Keyboard</h2>
          <span className="muted" style={{ fontSize: 12 }}>Off while typing in a field</span>
          <button className="button button--ghost button--icon" style={{ marginLeft: "auto" }} aria-label="Close" onClick={onClose}><Icon name="close" /></button></header>
        <div className="shortcuts">
          {SHORTCUTS.map(([group, rows]) => (
            <React.Fragment key={group}>
              <h3>{group}</h3>
              {rows.map(([k, d]) => <div key={k}><span>{d}</span><span style={{ display: "flex", gap: 3 }}>{k.split(" ").filter((x) => x !== "/" && x !== "·").map((x) => <Kbd key={x}>{x}</Kbd>)}</span></div>)}
            </React.Fragment>
          ))}
        </div>
      </section>
    </div>
  );
}

Object.assign(window, { MergeAllSheet, BriefSlideover, PolicySlideover, ShortcutsSheet });
