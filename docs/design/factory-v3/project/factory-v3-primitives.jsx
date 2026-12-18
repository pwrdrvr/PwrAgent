/* Shared primitives. Icon paths are copied from
 * apps/desktop/src/renderer/src/icons/*.tsx (16px, stroke 1.75, currentColor). */

const ICON_PATHS = {
  pr: [["circle", { cx: 6, cy: 6, r: 2.5 }], ["circle", { cx: 6, cy: 18, r: 2.5 }], ["circle", { cx: 18, cy: 18, r: 2.5 }], ["path", { d: "M6 8.5v7" }], ["path", { d: "M18 15.5V11a2 2 0 0 0-2-2h-3" }], ["path", { d: "M15.5 6.5 13 9l2.5 2.5" }]],
  check: [["path", { d: "m5 12 5 5L20 7" }]],
  close: [["path", { d: "M18 6 6 18" }], ["path", { d: "m6 6 12 12" }]],
  clock: [["circle", { cx: 12, cy: 12, r: 8.5 }], ["path", { d: "M12 7.5V12l3 2" }]],
  server: [["rect", { x: 3, y: 4, width: 18, height: 7, rx: 2 }], ["rect", { x: 3, y: 13, width: 18, height: 7, rx: 2 }], ["path", { d: "M7 7.5h.01" }], ["path", { d: "M7 16.5h.01" }]],
  thread: [["path", { d: "M20 14a2 2 0 0 1-2 2H8l-4 3.5V6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2Z" }], ["path", { d: "M8 8.5h8" }], ["path", { d: "M8 12h5" }]],
  pause: [["path", { d: "M9 5v14" }], ["path", { d: "M15 5v14" }]],
  play: [["path", { d: "M6 3 20 12 6 21z" }]],
  handoff: [["path", { d: "m15 17 5-5-5-5" }], ["path", { d: "M4 18v-2a4 4 0 0 1 4-4h12" }]],
  queue: [["path", { d: "M4 6h16" }], ["path", { d: "M4 12h16" }], ["path", { d: "M4 18h10" }]],
  commit: [["circle", { cx: 12, cy: 12, r: 3.5 }], ["line", { x1: 2, y1: 12, x2: 8.5, y2: 12 }], ["line", { x1: 15.5, y1: 12, x2: 22, y2: 12 }]],
  shield: [["path", { d: "M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z" }]],
  refresh: [["path", { d: "M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8" }], ["path", { d: "M21 3v5h-5" }], ["path", { d: "M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16" }], ["path", { d: "M8 16H3v5" }]],
  zoomIn: [["circle", { cx: 11, cy: 11, r: 7 }], ["path", { d: "m20 20-3.5-3.5" }], ["path", { d: "M8 11h6" }], ["path", { d: "M11 8v6" }]],
  zoomOut: [["circle", { cx: 11, cy: 11, r: 7 }], ["path", { d: "m20 20-3.5-3.5" }], ["path", { d: "M8 11h6" }]],
  copy: [["rect", { x: 9, y: 9, width: 11, height: 11, rx: 2 }], ["path", { d: "M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" }]],
  popout: [["path", { d: "M14 5h5v5" }], ["path", { d: "m10 14 9-9" }], ["path", { d: "M19 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h4" }]],
  chevronDown: [["path", { d: "m6 9 6 6 6-6" }]],
  chevronRight: [["path", { d: "m9 18 6-6-6-6" }]],
  lock: [["rect", { x: 5, y: 11, width: 14, height: 10, rx: 2 }], ["path", { d: "M8 11V7a4 4 0 0 1 8 0v4" }]],
  review: [["circle", { cx: 11, cy: 11, r: 7 }], ["path", { d: "m20 20-3.5-3.5" }]],
  ban: [["circle", { cx: 12, cy: 12, r: 8 }], ["path", { d: "m6.5 6.5 11 11" }]],
  hourglass: [["path", { d: "M6 3h12" }], ["path", { d: "M6 21h12" }], ["path", { d: "M7.5 3v2.6a4 4 0 0 0 1.4 3.05L12 12l3.1-3.35a4 4 0 0 0 1.4-3.05V3" }], ["path", { d: "M7.5 21v-2.6a4 4 0 0 1 1.4-3.05L12 12l3.1 3.35a4 4 0 0 1 1.4 3.05V21" }], ["path", { d: "M9.5 18.5h5" }]],
  gauge: [["path", { d: "M3.5 18.5a9.5 9.5 0 1 1 17 0" }], ["path", { d: "M12 15l4-5" }], ["circle", { cx: 12, cy: 15, r: 1.25 }], ["path", { d: "M6.5 12.5h.01" }], ["path", { d: "M8.5 8.5h.01" }], ["path", { d: "M12 7h.01" }]],
  info: [["circle", { cx: 12, cy: 12, r: 9 }], ["path", { d: "M12 11v5" }], ["path", { d: "M12 7.5h.01" }]],
  user: [["path", { d: "M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2" }], ["circle", { cx: 12, cy: 7, r: 4 }]],
  merge: [["circle", { cx: 18, cy: 18, r: 3 }], ["circle", { cx: 6, cy: 6, r: 3 }], ["path", { d: "M6 21V9a9 9 0 0 0 9 9" }]],
  lightning: [["path", { d: "M13 2 3 14h9l-1 8 10-12h-9z" }]],
  pencil: [["path", { d: "M12 20h9" }], ["path", { d: "M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4Z" }]],
  package: [["path", { d: "M11 21.73a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73z" }], ["path", { d: "M12 22V12" }], ["path", { d: "m3.3 7 7.703 4.734a2 2 0 0 0 1.994 0L20.7 7" }]],
  history: [["path", { d: "M3 12a9 9 0 1 0 3-6.7L3 8" }], ["path", { d: "M3 3v5h5" }], ["path", { d: "M12 7v5l3 2" }]],
  mic: [["rect", { x: 9, y: 3, width: 6, height: 11, rx: 3 }], ["path", { d: "M5 11a7 7 0 0 0 14 0" }], ["path", { d: "M12 18v3" }]],
  plus: [["path", { d: "M12 5v14" }], ["path", { d: "M5 12h14" }]],
  help: [["circle", { cx: 12, cy: 12, r: 9 }], ["path", { d: "M9.5 9a2.5 2.5 0 0 1 4.9.8c0 1.7-2.4 2.2-2.4 3.7" }], ["path", { d: "M12 17h.01" }]],
  github: [["path", { d: "M9 19c-4.3 1.4-4.3-2.5-6-3m12 5v-3.5c0-1 .1-1.4-.5-2 2.8-.3 5.5-1.4 5.5-6a4.6 4.6 0 0 0-1.3-3.2 4.2 4.2 0 0 0-.1-3.2s-1.1-.3-3.5 1.3a12.3 12.3 0 0 0-6.2 0C6.5 2.8 5.4 3.1 5.4 3.1a4.2 4.2 0 0 0-.1 3.2A4.6 4.6 0 0 0 4 9.5c0 4.6 2.7 5.7 5.5 6-.6.6-.6 1.2-.5 2V21" }]],
  todo: [["rect", { x: 4, y: 4, width: 16, height: 16, rx: 3 }], ["path", { d: "m8.5 12 2.5 2.5 4.5-5" }]],
  linear: [["path", { d: "M4 13.5 10.5 20" }], ["path", { d: "M4 9.5 14.5 20" }], ["path", { d: "M5.5 6 18 18.5" }], ["path", { d: "M8.5 4.2 19.8 15.5" }]],
  snooze: [["path", { d: "M4 4h6l-6 7h6" }], ["path", { d: "M14 10h6l-6 7h6" }]],
};

function Icon({ name, size, label, className }) {
  const parts = ICON_PATHS[name] || [];
  const a11y = label ? { role: "img", "aria-label": label } : { "aria-hidden": "true" };
  return (
    <svg className={"icon" + (className ? " " + className : "")} viewBox="0 0 24 24" width={size || 16} height={size || 16} {...a11y}>
      {parts.map(([tag, attrs], i) => React.createElement(tag, { key: i, ...attrs }))}
    </svg>
  );
}

const REASON_LABEL = { cant_undo: "Can't undo", blocked: "Blocked", needs_review: "Needs review", ready: "Ready" };

function ReasonPill({ reason }) {
  return <span className="pill pill--reason" data-reason={reason}>{REASON_LABEL[reason]}</span>;
}

function projectLabel(key) {
  return (FX_PROJECTS.find((p) => p.key === key) || {}).label || key;
}

function RepoPill({ project }) {
  return <span className="repo-pill">{projectLabel(project)}</span>;
}

/* Stand-in for <FactoryPrChip url summary />. In production the real chip
 * owns hover (PrStatusCard), right-click (PR menu) and click (opens GitHub). */
function PrChip({ item }) {
  if (!item.number) return <span className="pr-chip" data-state="draft" title="No pull request yet"><span className="pr-dot" />spec</span>;
  const repo = (FX_PROJECTS.find((p) => p.key === item.project) || {}).repo;
  return (
    <a className="pr-chip" data-state={item.state} href={`https://github.com/${repo}/pull/${item.number}`}
      target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()} title={`${repo}#${item.number} · ${item.state}`}>
      <span className="pr-dot" />#{item.number}
    </a>
  );
}

function HostBadge({ host, live }) {
  if (!host || (host === "local" && !live)) return null;
  return <span className="host-badge" data-live={live ? "true" : "false"}>{FX_HOSTS[host]}</span>;
}

function Kbd({ children }) { return <span className="kbd">{children}</span>; }

Object.assign(window, { Icon, ReasonPill, RepoPill, PrChip, HostBadge, Kbd, REASON_LABEL, projectLabel });
