/* Factory v3 window + prototype review chrome. */

const LIVE_AFTER = {
  spec: (i) => ["Approved", `Implementing on ${FX_HOSTS[i.thread.host]}…`],
  ci_failed: (i) => ["Fix sent", `Fixing ${i.ci.failing[0]} on ${FX_HOSTS[i.thread.host]}…`],
  conflicts: (i) => ["Rebase sent", `Rebasing onto ${i.base} on ${FX_HOSTS[i.thread.host]}…`],
  findings: (i) => ["Fix sent", `Fixing 2 findings on ${FX_HOSTS[i.thread.host]}…`],
  needs_review: (i) => ["Review started", `Managed review running on ${i.headOid}…`],
  draft: () => ["Marked ready", "Ready for review on GitHub · checks and review starting…"],
};

function isTyping(target) {
  if (!target) return false;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable
    || !!target.closest?.("[role='combobox'], [role='textbox']");
}

function FactoryApp({ initialView, initialSub, initialOverlay, scenario, keyboard }) {
  const [scope, setScope] = React.useState("all");
  const [scopeOpen, setScopeOpen] = React.useState(false);
  const [view, setView] = React.useState(initialView || "queue");
  const [sub, setSub] = React.useState(initialSub || "kanban");
  const [overlay, setOverlay] = React.useState(initialOverlay || null);
  const [policyTab, setPolicyTab] = React.useState("autopilot");
  const [autopilot, setAutopilot] = React.useState("off");
  const [runtime, setRuntime] = React.useState({});
  const [busy, setBusy] = React.useState(false);
  const [fresh, setFresh] = React.useState("Updated 2m ago");
  const [toast, setToast] = React.useState(null);
  const rowRefs = React.useRef({});
  const items = scenario === "empty" ? FX_ITEMS.filter((i) => i.section === "background") : FX_ITEMS;
  const { ready, needs } = queueSections(items, scope);
  const order = ready.concat(needs);
  const [selectedId, setSelectedId] = React.useState(order[0] ? order[0].id : null);
  const [boardSel, setBoardSel] = React.useState(null);
  const current = view === "queue" ? items.find((i) => i.id === selectedId) : items.find((i) => i.id === boardSel);

  const patch = (id, p) => setRuntime((r) => ({ ...r, [id]: { ...(r[id] || {}), ...p } }));
  const say = (t) => { setToast(t); setTimeout(() => setToast(null), 1800); };
  const isOpen = (id) => !(runtime[id] && ["merged", "sent", "snoozed"].includes(runtime[id].phase));
  const step = (dir) => {
    if (!order.length) return;
    const idx = Math.max(0, order.findIndex((i) => i.id === selectedId));
    const next = order[Math.min(order.length - 1, Math.max(0, idx + dir))];
    setSelectedId(next.id);
    const el = rowRefs.current[next.id]; if (el) { el.focus({ preventScroll: true }); el.scrollIntoView({ block: "nearest" }); }
  };
  const advance = (fromId) => {
    if (view !== "queue") return;
    setTimeout(() => {
      const idx = order.findIndex((i) => i.id === fromId);
      const next = order.slice(idx + 1).concat(order.slice(0, idx)).find((i) => isOpen(i.id) && i.id !== fromId);
      if (next) setSelectedId(next.id);
    }, 700);
  };
  const merge = (item) => {
    patch(item.id, { phase: "merging" });
    setTimeout(() => {
      if (item.id === "pwrgit#812") patch(item.id, { phase: "failed", error: "Head moved to 4c1d2e9 after review. Nothing was merged." });
      else { patch(item.id, { phase: "merged", mergeOid: "9af01c2", tombLabel: "Merged into main" }); advance(item.id); }
    }, 1100);
  };
  const act = (action, arg) => {
    const item = current; if (!item) return;
    const rt = runtime[item.id] || {};
    const mergeable = item.kind === "ready" || (item.kind === "cant_undo" && rt.ack);
    switch (action) {
      case "primary":
        if (item.kind === "ready" || item.kind === "cant_undo") { if (mergeable) merge(item); return; }
        if (LIVE_AFTER[item.kind]) { const [tomb, live] = LIVE_AFTER[item.kind](item); patch(item.id, { phase: "sent", tombLabel: tomb, live }); advance(item.id); }
        return;
      case "mkey":
        if (!mergeable || rt.phase === "merging") return;
        if (rt.phase === "armed") merge(item); else patch(item.id, { phase: "armed" });
        return;
      case "disarm": if (rt.phase === "armed") patch(item.id, { phase: "idle" }); return;
      case "ack": patch(item.id, { ack: arg }); return;
      case "method": patch(item.id, { method: METHODS[(METHODS.indexOf(rt.method || "Squash") + 1) % 3] }); return;
      case "snooze": patch(item.id, { phase: "snoozed", tombLabel: "Snoozed until the head changes" }); advance(item.id); return;
      case "takeover": patch(item.id, { phase: "taken" }); return;
      case "pause": patch(item.id, { phase: "paused" }); return;
      case "handback": patch(item.id, { phase: "idle" }); return;
      case "recheck": patch(item.id, { phase: "idle" }); say("Evidence re-read · head 4c1d2e9 has no review yet"); return;
      case "next": step(1); return;
      case "feedback": say(`Feedback composer for “${item.thread.title}”`); return;
      case "open": say(`Opens “${item.thread.title}” on ${FX_HOSTS[item.thread.host]}`); return;
      default:
    }
  };
  const refresh = () => { setBusy(true); setTimeout(() => { setBusy(false); setFresh("Updated just now"); }, 900); };
  const jump = (target) => {
    if (target === "policy") { setPolicyTab("autopilot"); setOverlay("policy"); return; }
    setView("board"); setSub(target);
  };

  React.useEffect(() => {
    if (!keyboard) return undefined;
    const onKey = (e) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.isComposing || isTyping(e.target)) return;
      if (overlay) { if (e.key === "Escape") { e.preventDefault(); setOverlay(null); } return; }
      const k = e.key;
      const map = {
        j: () => step(1), ArrowDown: () => step(1), k: () => step(-1), ArrowUp: () => step(-1),
        1: () => setView("queue"), 2: () => setView("board"), 3: () => setView("backlog"),
        t: () => view === "board" && setSub(sub === "kanban" ? "timeline" : "kanban"),
        m: () => act("mkey"), M: () => setOverlay("merge"),
        r: () => current && current.kind === "needs_review" && act("primary"),
        f: () => current && (["ci_failed", "findings", "conflicts"].includes(current.kind) ? act("primary") : act("feedback")),
        Enter: () => current && !(current.kind === "ready" || current.kind === "cant_undo") && act("primary"),
        s: () => act("snooze"), o: () => act("open"), g: () => current && say(`Opens #${current.number} on GitHub`),
        c: () => current && say("Link copied"), n: () => setOverlay("brief"), p: () => setScopeOpen((x) => !x),
        "?": () => setOverlay("keys"),
        Escape: () => { if (scopeOpen) setScopeOpen(false); else if (runtime[current && current.id]?.phase === "armed") act("disarm"); else if (view === "board") setBoardSel(null); },
      };
      if (view !== "queue" && ["j", "k", "ArrowDown", "ArrowUp"].includes(k)) return;
      const fn = map[k]; if (fn) { e.preventDefault(); fn(); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const readyOpen = ready.filter((i) => isOpen(i.id));
  const needsOpen = needs.filter((i) => isOpen(i.id));
  const scopeLabel = scope === "all" ? "All projects" : projectLabel(scope);

  return (
    <div className="factory-window" data-testid="factory-window">
      {/* Row 1: canonical titlebar — unchanged. */}
      <header className="factory-titlebar">
        <span className="factory-titlebar__lights" aria-hidden="true"><i /><i /><i /></span>
        <span className="brand-lockup"><span className="brand-lockup__mark">P</span>PwrAgent<span className="brand-lockup__sep">·</span><span className="brand-lockup__eyebrow">FACTORY</span></span>
        <span className="factory-titlebar__spacer" />
        <span className="factory-titlebar-spend">Today $18.40 of $40</span>
        <button className="factory-mode-pill" data-mode={autopilot} aria-expanded={overlay === "policy" ? "true" : "false"} aria-haspopup="dialog"
          onClick={() => { setPolicyTab("autopilot"); setOverlay(overlay === "policy" ? null : "policy"); }} data-testid="factory-autopilot-pill">
          <span className="factory-mode-dot" />Autopilot · {autopilot === "off" ? "Off" : autopilot === "observe" ? "Observe" : "Semi"}
        </button>
        <button className="button button--ghost button--icon" aria-label="Director Voice" title="Director Voice"><Icon name="mic" /></button>
      </header>

      {/* Row 2: the one workspace bar. */}
      <nav className="factory-viewbar" aria-label="Factory">
        <div className="factory-viewbar__left">
          <button className="factory-scope" aria-haspopup="menu" aria-expanded={scopeOpen ? "true" : "false"} onClick={() => setScopeOpen(!scopeOpen)} data-testid="factory-scope">
            <Icon name="package" size={14} /><span>{scopeLabel}</span><Icon name="chevronDown" size={12} />
          </button>
        </div>
        <div className="segmented" role="tablist" aria-label="View" data-testid="factory-views">
          <button role="tab" aria-selected={view === "queue" ? "true" : "false"} onClick={() => setView("queue")}>Queue <span className="count" data-hot={needsOpen.length + readyOpen.length ? "true" : "false"}>{needsOpen.length + readyOpen.length}</span></button>
          <button role="tab" aria-selected={view === "board" ? "true" : "false"} onClick={() => setView("board")}>Board</button>
          <button role="tab" aria-selected={view === "backlog" ? "true" : "false"} onClick={() => setView("backlog")}>Backlog <span className="count">{FX_BACKLOG.filter((b) => scope === "all" || b.project === scope).length}</span></button>
        </div>
        <div className="factory-viewbar__right">
          {view === "board" ? (
            <div className="segmented segmented--sm" role="tablist" aria-label="Board layout">
              <button role="tab" aria-selected={sub === "kanban" ? "true" : "false"} onClick={() => setSub("kanban")}>Kanban</button>
              <button role="tab" aria-selected={sub === "timeline" ? "true" : "false"} onClick={() => setSub("timeline")}>Timeline</button>
            </div>
          ) : null}
          <button className="button button--secondary" onClick={() => setOverlay("brief")} data-testid="factory-new-brief"><Icon name="plus" size={13} />Brief</button>
          <span className="factory-freshness" aria-live="polite">{busy ? "Refreshing…" : fresh}</span>
          <button className="button button--ghost button--icon factory-refresh" data-busy={busy ? "true" : "false"} aria-label="Refresh" title="Refresh" onClick={refresh}><Icon name="refresh" size={15} /></button>
          <button className="button button--ghost button--icon" aria-label="Keyboard shortcuts" title="Keyboard shortcuts (?)" onClick={() => setOverlay("keys")}><Icon name="help" size={15} /></button>
        </div>
      </nav>

      {scopeOpen ? (
        <div className="factory-scope-menu" role="menu">
          <button role="menuitemradio" aria-checked={scope === "all" ? "true" : "false"} onClick={() => { setScope("all"); setScopeOpen(false); }}>
            <Icon name="package" size={14} /><span>All projects</span><span className="muted num">{FX_ITEMS.length}</span></button>
          <hr />
          <div className="menu-eyebrow">Pinned</div>
          {FX_PROJECTS.map((p) => (
            <button key={p.key} role="menuitemradio" aria-checked={scope === p.key ? "true" : "false"} onClick={() => { setScope(p.key); setScopeOpen(false); }}>
              <span /><span>{p.label}</span><span className="muted num">{FX_ITEMS.filter((i) => i.project === p.key).length}</span></button>
          ))}
          <hr />
          <button role="menuitem"><Icon name="plus" size={14} /><span>Add project…</span><span /></button>
        </div>
      ) : null}

      <main className="factory-body">
        {view === "queue" ? (
          <div className="factory-split">
            <QueueRail items={items} scope={scope} selectedId={selectedId} runtime={runtime} onSelect={setSelectedId}
              onMergeAll={() => setOverlay("merge")} onJump={jump} autopilot={autopilot} rowRefs={rowRefs} />
            {order.length ? <DecisionDrawer item={current} rt={current && runtime[current.id]} act={act} /> : (
              <section className="factory-drawer"><div className="drawer-scroll"><p className="muted">When something needs you, its proof and the one decision appear here.</p></div></section>
            )}
          </div>
        ) : view === "board" ? (
          <Board items={items} scope={scope} sub={sub} selectedId={boardSel} onSelect={setBoardSel} onClose={() => setBoardSel(null)}
            runtime={runtime} act={act} onBatch={() => say("Batch sheet: 2 fixes · 1 rebase · 1 review, each pinned to its head")} />
        ) : (
          <Backlog scope={scope} onPolicy={() => { setPolicyTab("loop"); setOverlay("policy"); }} />
        )}
      </main>

      {overlay === "merge" ? (
        <MergeAllSheet items={readyOpen} held={FX_HELD} onClose={() => setOverlay(null)}
          onMerged={(id) => patch(id, { phase: "merged", mergeOid: "9af01c2", tombLabel: "Merged into main" })} />
      ) : null}
      {overlay === "brief" ? <BriefSlideover scope={scope} onClose={() => setOverlay(null)} /> : null}
      {overlay === "policy" ? <PolicySlideover tab={policyTab} mode={autopilot} setMode={setAutopilot} onClose={() => setOverlay(null)} /> : null}
      {overlay === "keys" ? <ShortcutsSheet onClose={() => setOverlay(null)} /> : null}
      {toast ? <div className="toast" role="status">{toast}</div> : null}
    </div>
  );
}

/* ---------- Review chrome (not product UI) ---------- */

const ROUTES = {
  queue: { view: "queue" }, board: { view: "board", sub: "kanban" }, timeline: { view: "board", sub: "timeline" },
  backlog: { view: "backlog" }, "merge-all": { view: "queue", overlay: "merge" }, keys: { view: "queue", overlay: "keys" },
  policy: { view: "queue", overlay: "policy" }, empty: { view: "queue", scenario: "empty" },
};

function Prototype() {
  const read = () => (location.hash || "#queue").slice(1);
  const [route, setRoute] = React.useState(read() in ROUTES ? read() : "queue");
  const [theme, setTheme] = React.useState("auto");
  const [nonce, setNonce] = React.useState(0);
  React.useEffect(() => {
    const on = () => { const r = read(); if (r in ROUTES) { setRoute(r); setNonce((n) => n + 1); } };
    window.addEventListener("hashchange", on); return () => window.removeEventListener("hashchange", on);
  }, []);
  const go = (r) => { location.hash = r; setRoute(r); setNonce((n) => n + 1); };
  const cfg = ROUTES[route];
  const app = (k, kb) => (
    <FactoryApp key={route + nonce + k} initialView={cfg.view} initialSub={cfg.sub} initialOverlay={cfg.overlay} scenario={cfg.scenario} keyboard={kb} />
  );
  return (
    <div className="proto">
      <div className="proto__bar">
        <strong>Factory v3</strong>
        <span>Surface</span>
        <div className="segmented" role="tablist" aria-label="Surface">
          {[["queue", "Queue"], ["merge-all", "Merge all"], ["board", "Board"], ["timeline", "Timeline"], ["backlog", "Backlog"], ["policy", "Autopilot"], ["keys", "Keys"], ["empty", "Inbox zero"]].map(([r, l]) => (
            <button key={r} role="tab" aria-selected={route === r ? "true" : "false"} onClick={() => go(r)}>{l}</button>
          ))}
        </div>
        <span>Theme</span>
        <div className="segmented" role="tablist" aria-label="Theme">
          {[["auto", "Auto"], ["dark", "Dark"], ["light", "Light"], ["split", "Both"]].map(([t, l]) => (
            <button key={t} role="tab" aria-selected={theme === t ? "true" : "false"} onClick={() => setTheme(t)}>{l}</button>
          ))}
        </div>
        <span>Try <Kbd>j</Kbd> <Kbd>k</Kbd> <Kbd>m</Kbd><Kbd>m</Kbd> <Kbd>?</Kbd></span>
      </div>
      <div className="proto__stage" data-split={theme === "split" ? "true" : "false"}>
        {theme === "split" ? (
          <>
            <div className="proto__frame pa-dark">{app("d", true)}</div>
            <div className="proto__frame pa-light">{app("l", false)}</div>
          </>
        ) : (
          <div className={"proto__frame" + (theme === "dark" ? " pa-dark" : theme === "light" ? " pa-light" : "")}>{app("a", true)}</div>
        )}
      </div>
    </div>
  );
}

ReactDOM.createRoot(document.getElementById("root")).render(<Prototype />);
