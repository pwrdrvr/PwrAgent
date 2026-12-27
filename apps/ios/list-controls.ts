import type { Review, Work } from "./dashboard";
import type { Tab } from "./dashboard-state";

// UI filters only. Project labels are neither unique identities nor action targets.
const searches = new Map<Tab, string>();
let project = "";
/** Choose the project that was chosen when the app stopped. */
export function chooseProject(name: string) { project = name; }
const get = (id: string) => document.getElementById(id)!;
const drawer = get("drawer") as HTMLDialogElement;
const sheet = get("filter-sheet") as HTMLDialogElement;
const computersSheet = get("computers-sheet") as HTMLDialogElement;
const list = get("project-list");
const input = get("query") as HTMLInputElement;
const searchbar = get("searchbar");
const clear = get("clear-view");
const search = get("search");
const heading = get("project-title");

const SPRING: KeyframeAnimationOptions = { duration: 260, easing: "cubic-bezier(.22, 1, .36, 1)" };
const FADE: KeyframeAnimationOptions = { duration: 150, easing: "ease" };

export function openModalDialog(dialog: HTMLDialogElement) {
  if (!dialog.open) dialog.showModal();
  // Move initial focus to the dialog container so WebKit does not draw a
  // focus-visible ring around the first header button (Done) on touch open.
  dialog.focus({ preventScroll: true });
}

export function bindSheetDismiss(dialog: HTMLDialogElement, options: AddEventListenerOptions = {}) {
  const local = new window.AbortController();
  const listenerOptions = { signal: local.signal };
  options.signal?.addEventListener("abort", () => local.abort(), { once: true });
  let drag: { id: number; y: number; tracking: boolean; samples: { y: number; t: number }[] } | undefined;
  let anim: Animation | undefined;

  function stopAnim() {
    anim?.cancel();
    anim = undefined;
  }

  function closeAnimated() {
    if (!dialog.open) return;
    stopAnim();
    if (typeof dialog.animate !== "function") {
      dialog.style.transform = "";
      dialog.close();
      return;
    }
    const current = dialog.style.transform || "translateY(0px)";
    dialog.style.transform = "";
    const height = Math.max(dialog.getBoundingClientRect().height, 260);
    const a = reducedMotion()
      ? dialog.animate([{ opacity: 1 }, { opacity: 0 }], FADE)
      : dialog.animate([{ transform: current }, { transform: "translateY(" + height + "px)" }], SPRING);
    anim = a;
    void a.finished.then(() => {
      if (anim !== a) return;
      anim = undefined;
      if (dialog.open) dialog.close();
    }, () => {});
  }

  dialog.addEventListener("click", event => {
    if (event.target !== dialog) return;
    const rect = dialog.getBoundingClientRect();
    if (event.clientY < rect.top || event.clientY > rect.bottom
      || event.clientX < rect.left || event.clientX > rect.right) {
      closeAnimated();
    }
  }, listenerOptions);

  dialog.addEventListener("pointerdown", event => {
    if (!dialog.open || !event.isPrimary || event.button !== 0) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest("input, textarea, select, button")) return;
    if (dialog.scrollTop > 0) return;
    const rect = dialog.getBoundingClientRect();
    // Allow drag-down from the grabber/header or anywhere while scrolled to top.
    if (event.clientY < rect.top) return;
    drag = { id: event.pointerId, y: event.clientY, tracking: false, samples: [{ y: event.clientY, t: event.timeStamp }] };
  }, listenerOptions);

  window.addEventListener("pointermove", event => {
    if (!drag || drag.id !== event.pointerId || !dialog.open) return;
    const dy = event.clientY - drag.y;
    if (!drag.tracking) {
      if (dy <= -10 || dialog.scrollTop > 0) {
        drag = undefined;
        return;
      }
      if (dy < 10) return;
      drag.tracking = true;
      stopAnim();
    }
    drag.samples.push({ y: event.clientY, t: event.timeStamp });
    const cutoff = event.timeStamp - VELOCITY_WINDOW_MS;
    while (drag.samples.length > 2 && drag.samples[1]!.t <= cutoff) drag.samples.shift();
    dialog.style.transform = "translateY(" + Math.max(0, dy) + "px)";
  }, listenerOptions);

  const finishDrag = (event?: PointerEvent) => {
    if (!drag || (event && drag.id !== event.pointerId)) return;
    const current = drag;
    drag = undefined;
    if (!current.tracking) return;
    const dy = event ? Math.max(0, event.clientY - current.y) : 0;
    const first = current.samples[0]!;
    const last = current.samples[current.samples.length - 1]!;
    const velocity = last.t > first.t ? (last.y - first.y) / (last.t - first.t) : 0;
    if (event && (dy >= 72 || (dy >= 24 && velocity >= 0.5))) {
      closeAnimated();
    } else {
      const from = dialog.style.transform || "translateY(" + dy + "px)";
      dialog.style.transform = "";
      if (dy > 0 && typeof dialog.animate === "function" && !reducedMotion()) {
        anim = dialog.animate([{ transform: from }, { transform: "translateY(0px)" }], SPRING);
      }
    }
  };

  window.addEventListener("pointerup", event => finishDrag(event), listenerOptions);
  window.addEventListener("pointercancel", () => finishDrag(), listenerOptions);
  dialog.addEventListener("touchmove", event => {
    if (drag?.tracking && event.cancelable) event.preventDefault();
  }, { ...listenerOptions, passive: false });
  dialog.addEventListener("close", () => {
    stopAnim();
    drag = undefined;
    dialog.style.transform = "";
  }, listenerOptions);

  return closeAnimated;
}

export function reducedMotion() {
  return window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
}

function hideSearch() {
  searchbar.hidden = true;
  search.setAttribute("aria-pressed", "false");
  input.blur();
}

function leaveList() {
  document.body.classList.remove("compact");
  sheet.close();
  computersSheet.close();
  drawer.close();
  drawer.classList.remove("preview");
  heading.classList.remove("pill");
  heading.style.removeProperty("--hidden-w");
  list.replaceChildren();
  clear.hidden = true;
  search.classList.remove("active");
  search.removeAttribute("aria-label");
  hideSearch();
}

export function listControls(signal: AbortSignal, actions: {
  view: () => Tab;
  items: () => Work[];
  canCreate?: () => boolean;
  createThread?: (projectLabel?: string) => void;
  beforeFilterChange: () => void;
  searchChanged: (empty: boolean) => void;
  browse: () => void;
  reset: () => void;
  settings: () => void;
}) {
  const listeners = new window.AbortController();
  const options = { signal: listeners.signal };
  const projects = get("projects");
  const highlightHook: { sync?: () => void } = {};
  let drawerAnim: Animation | undefined;
  let lastProjectsSignature = "";

  function stopDrawerAnim() {
    drawerAnim?.cancel();
    drawerAnim = undefined;
  }

  function clearProjectsList() {
    lastProjectsSignature = "";
    list.replaceChildren();
  }

  function choose(name: string) {
    stopDrawerAnim();
    drawer.close();
    actions.beforeFilterChange();
    project = name;
    searches.delete("Threads");
    hideSearch();
    actions.browse();
  }

  function fillProjects() {
    const counts = new Map<string, number>();
    for (const item of actions.items()) {
      if (item.project) counts.set(item.project, (counts.get(item.project) ?? 0) + 1);
    }
    const sorted = [...counts.keys()].sort((a, b) => a.localeCompare(b));
    const creatable = actions.canCreate?.() ?? false;
    const signature = JSON.stringify([project, creatable, sorted.map(name => [name, counts.get(name)!])]);
    if (signature === lastProjectsSignature && (list.childElementCount > 0 || !counts.size && list.textContent)) {
      highlightHook.sync?.();
      return;
    }
    lastProjectsSignature = signature;
    const rows = document.createDocumentFragment();
    const focused = list.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.project : undefined;
    let replacement: HTMLElement | undefined;
    for (const name of sorted) {
      const n = counts.get(name)!;
      const wrap = document.createElement("div");
      wrap.className = "project-row";
      const row = document.createElement("button");
      row.dataset.project = name;
      row.setAttribute("aria-label", name + ", " + n + (n === 1 ? " thread" : " threads"));
      if (name === project) row.setAttribute("aria-current", "true");
      const label = document.createElement("span");
      label.textContent = name;
      const count = document.createElement("small");
      count.textContent = String(n);
      row.append(label, count);
      row.onclick = () => choose(name);
      wrap.append(row);
      if (creatable && actions.createThread) {
        const add = document.createElement("button");
        add.type = "button";
        add.className = "project-new";
        add.textContent = "+";
        add.setAttribute("aria-label", "New thread in " + name);
        add.onclick = () => {
          stopDrawerAnim();
          drawer.close();
          actions.createThread?.(name);
        };
        wrap.append(add);
      }
      rows.append(wrap);
      if (name === focused) replacement = row;
    }
    if (!counts.size) rows.append("No projects in loaded threads.");
    list.replaceChildren(rows);
    highlightHook.sync?.();
    if (focused) (replacement ?? get("close-drawer")).focus({ preventScroll: true });
  }

  function openProjects(animate = true) {
    bound.cancel();
    stopDrawerAnim();
    hideSearch();
    if (drawer.open) drawer.close();
    drawer.classList.remove("preview");
    heading.classList.remove("pill");
    heading.style.removeProperty("--hidden-w");
    heading.textContent = "Projects";
    fillProjects();
    openModalDialog(drawer);
    if (animate && typeof drawer.animate === "function") {
      drawerAnim = reducedMotion()
        ? drawer.animate([{ opacity: 0 }, { opacity: 1 }], FADE)
        : drawer.animate([{ transform: "translateX(-100%)" }, { transform: "translateX(0)" }], SPRING);
    }
    list.querySelector<HTMLElement>("[aria-current]")?.focus({ preventScroll: true });
  }

  function closeDrawerAnimated() {
    if (!drawer.open) return;
    stopDrawerAnim();
    if (typeof drawer.animate !== "function") {
      drawer.close();
      return;
    }
    const anim = reducedMotion()
      ? drawer.animate([{ opacity: 1 }, { opacity: 0 }], FADE)
      : drawer.animate([{ transform: "translateX(0)" }, { transform: "translateX(-100%)" }], SPRING);
    drawerAnim = anim;
    void anim.finished.then(() => {
      if (drawerAnim !== anim) return;
      drawerAnim = undefined;
      if (drawer.open) drawer.close();
    }, () => {});
  }

  projects.addEventListener("click", () => openProjects(true), options);
  get("close-drawer").addEventListener("click", closeDrawerAnimated, options);
  drawer.addEventListener("click", event => {
    if (event.target === drawer && event.clientX > drawer.getBoundingClientRect().right) closeDrawerAnimated();
  }, options);
  drawer.addEventListener("close", () => {
    stopDrawerAnim();
    if (!drawer.open) {
      drawer.classList.remove("preview");
      heading.classList.remove("pill");
      heading.style.removeProperty("--hidden-w");
      heading.textContent = "Projects";
      clearProjectsList();
    }
  }, options);
  get("settings").addEventListener("click", () => {
    stopDrawerAnim();
    drawer.close();
    actions.settings();
  }, options);
  const drawerNew = get("drawer-new-thread");
  drawerNew.addEventListener("click", () => {
    stopDrawerAnim();
    drawer.close();
    actions.createThread?.(project || undefined);
  }, options);
  const dockNew = get("new-thread");
  dockNew.addEventListener("click", () => {
    hideSearch();
    actions.createThread?.(project || undefined);
  }, options);
  const closeFilters = bindSheetDismiss(sheet, options);
  const closeComputers = bindSheetDismiss(computersSheet, options);
  get("options").addEventListener("click", () => {
    hideSearch();
    openModalDialog(sheet);
  }, options);
  get("close-filters").addEventListener("click", closeFilters, options);
  get("close-computers").addEventListener("click", closeComputers, options);
  search.addEventListener("click", () => {
    if (!searchbar.hidden) return hideSearch();
    searchbar.hidden = false;
    search.setAttribute("aria-pressed", "true");
    input.focus();
  }, options);
  get("done-search").addEventListener("click", hideSearch, options);
  input.addEventListener("keydown", event => {
    if (event.key === "Enter" || event.key === "Escape") hideSearch();
  }, options);
  input.addEventListener("input", () => {
    actions.beforeFilterChange();
    searches.set(actions.view(), input.value);
    actions.searchChanged(!input.value.trim());
  }, options);
  clear.addEventListener("click", () => {
    actions.beforeFilterChange();
    searches.delete(actions.view());
    if (actions.view() === "Threads") project = "";
    hideSearch();
    actions.reset();
  }, options);

  const bound = bindDrawer(() => openProjects(false), fillProjects, choose, clearProjectsList, stopDrawerAnim, options);
  highlightHook.sync = bound.syncHighlight;
  signal.addEventListener("abort", () => {
    bound.cancel();
    stopDrawerAnim();
    listeners.abort();
    leaveList();
  }, { once: true });

  return {
    filtered: () => !!project || !!searches.get(actions.view())?.trim(),
    viewFilter: (forTab = actions.view()) => ({
      project: forTab === "Threads" ? project : "",
      query: (searches.get(forTab) ?? "").trim(),
    }),
    dismiss() {
      bound.cancel();
      stopDrawerAnim();
      if (drawer.open) drawer.close();
      hideSearch();
      sheet.close();
      computersSheet.close();
    },
    update(items: Work[], scope: string, filterName: string, coverage: { allLive: boolean; inventoryComplete: boolean }) {
      const tab = actions.view();
      document.body.classList.add("compact");
      const creatable = actions.canCreate?.() ?? false;
      dockNew.hidden = !creatable;
      drawerNew.hidden = !creatable;
      get("status").classList.toggle("live", coverage.allLive);
      get("filter-title").textContent = tab + " filters";
      const hasProject = project && items.some(item => item.project === project);
      if (coverage.inventoryComplete && !hasProject) project = "";
      // Live updates never cancel an in-flight pull; fillProjects preserves
      // any highlighted project by name even when rows move.
      if (drawer.open) fillProjects();
      const selected = tab === "Threads" ? project : "";
      const query = searches.get(tab) ?? "";
      if (input.value !== query) input.value = query;
      input.placeholder = "Search loaded " + tab.toLowerCase();
      const trimmed = query.trim();
      if (trimmed) search.setAttribute("aria-label", "Search, " + trimmed);
      else search.removeAttribute("aria-label");
      search.classList.toggle("active", !!trimmed);
      // Keep the filter intent across expiry without displaying a purged owner's label.
      const projectLabel = selected && !hasProject ? "Selected project" : selected;
      const active = [projectLabel, scope === "All" ? "" : scope, filterName, trimmed].filter(Boolean).join(" · ");
      clear.hidden = !active;
      clear.textContent = active ? "×  " + active : "";
      clear.setAttribute("aria-label", "Clear filters " + active);
      const attention = get("attention");
      const needs = items.filter(item => item.group === "Needs you").length;
      if (needs) attention.dataset.count = needs > 99 ? "99+" : String(needs);
      else delete attention.dataset.count;
      attention.setAttribute("aria-label", needs ? "Attention, " + needs + " need you" : "Attention");
      const term = trimmed.toLowerCase();
      const contains = (text: string) => text.toLowerCase().includes(term);
      const review = (pr: Review, fallback: string) => !term
        || [pr.title || fallback, pr.repo, pr.org, String(pr.number)].some(contains);
      return {
        searching: !!term,
        review,
        thread: (item: Work) => (!selected || item.project === selected) && (!term
          || [item.title, item.project, item.summary, item.state, item.backend].some(contains)
          || item.reviews.some(pr => review(pr, item.title))),
      };
    },
  };
}

type Sample = { x: number; t: number };
type Drag = { id: number; x: number; y: number; tracking: boolean; samples: Sample[] };

const VELOCITY_WINDOW_MS = 80;
const REVERSAL_SLOP_PX = 10;

function recordSample(samples: Sample[], x: number, t: number) {
  const last = samples[samples.length - 1];
  if (last && t <= last.t) last.x = x;
  else samples.push({ x, t });
  const cutoff = t - VELOCITY_WINDOW_MS;
  while (samples.length > 2 && samples[1]!.t <= cutoff) samples.shift();
}

function instantaneousVelocity(samples: Sample[], isRelease: boolean): number {
  if (samples.length < 2) return 0;
  let endIndex = samples.length - 1;
  if (isRelease) {
    const last = samples[endIndex]!;
    const prev = samples[endIndex - 1]!;
    // Pointer lift-off often repeats the last move position a few ms later.
    if (last.x === prev.x && last.t - prev.t <= 40 && endIndex >= 2) endIndex--;
    else if (last.x === prev.x && last.t - prev.t <= 40) {
      // Single move followed immediately by release at the same x.
      const dt = prev.t - samples[0]!.t;
      return dt > 0 ? (prev.x - samples[0]!.x) / dt : 0;
    }
  }
  const end = samples[endIndex]!;
  const windowStart = end.t - VELOCITY_WINDOW_MS;
  const windowed: Sample[] = [];
  for (let i = 0; i <= endIndex; i++) {
    const sample = samples[i]!;
    if (sample.t < windowStart) continue;
    if (!windowed.length && i > 0) {
      const before = samples[i - 1]!;
      const span = sample.t - before.t;
      const ratio = span > 0 ? (windowStart - before.t) / span : 1;
      windowed.push({ x: before.x + (sample.x - before.x) * ratio, t: windowStart });
    }
    windowed.push(sample);
  }
  if (windowed.length < 2) return 0;
  let maxPoint = windowed[0]!;
  let minPoint = windowed[0]!;
  for (const point of windowed) {
    if (point.x >= maxPoint.x) maxPoint = point;
    if (point.x <= minPoint.x) minPoint = point;
  }
  if (end.x < maxPoint.x - REVERSAL_SLOP_PX && end.t > maxPoint.t) {
    return (end.x - maxPoint.x) / (end.t - maxPoint.t);
  }
  if (end.x > minPoint.x + REVERSAL_SLOP_PX && end.t > minPoint.t) {
    return (end.x - minPoint.x) / (end.t - minPoint.t);
  }
  const start = windowed[0]!;
  return (end.x - start.x) / Math.max(1, end.t - start.t);
}

function trackDrag(surface: HTMLElement, options: AddEventListenerOptions, start: (x: number) => boolean,
  paint: (dx: number, y: number, velocity: number) => void, release: (dx: number, velocity: number) => void, reset: () => void,
  direction: "right" | "left" | "both" = "both") {
  let drag: Drag | undefined;
  let touchStart: { x: number; y: number; eligible: boolean } | undefined;
  function cancel() {
    if (drag?.tracking) reset();
    drag = undefined;
    touchStart = undefined;
  }
  surface.addEventListener("touchstart", event => {
    if (event.touches.length !== 1) {
      touchStart = undefined;
      return;
    }
    const touch = event.touches[0]!;
    touchStart = { x: touch.clientX, y: touch.clientY, eligible: start(touch.clientX) };
  }, { ...options, passive: true });
  // Non-passive touchmove lock prevents iOS WKWebView/UIScrollView from
  // scrolling the underlying list once a horizontal drawer or back drag locks.
  surface.addEventListener("touchmove", event => {
    if (drag?.tracking) {
      if (event.cancelable) event.preventDefault();
      return;
    }
    if (!touchStart?.eligible || event.touches.length !== 1) return;
    const touch = event.touches[0]!;
    const dx = touch.clientX - touchStart.x;
    const dy = Math.abs(touch.clientY - touchStart.y);
    const validDirection = direction === "right" ? dx > 0 : direction === "left" ? dx < 0 : dx !== 0;
    if (Math.max(Math.abs(dx), dy) >= 8) {
      if (validDirection && Math.abs(dx) > dy) {
        if (event.cancelable) event.preventDefault();
      } else {
        touchStart.eligible = false;
      }
    }
  }, { ...options, passive: false });
  const clearTouch = () => { touchStart = undefined; };
  surface.addEventListener("touchend", clearTouch, { ...options, passive: true });
  surface.addEventListener("touchcancel", clearTouch, { ...options, passive: true });
  surface.addEventListener("pointerdown", event => {
    if (!event.isPrimary || event.button !== 0 || !start(event.clientX)) return;
    drag = {
      id: event.pointerId, x: event.clientX, y: event.clientY, tracking: false,
      samples: [{ x: event.clientX, t: event.timeStamp }],
    };
  }, options);
  window.addEventListener("pointerdown", event => { if (!event.isPrimary) cancel(); }, options);
  window.addEventListener("pointermove", event => {
    if (!drag || drag.id !== event.pointerId) return;
    recordSample(drag.samples, event.clientX, event.timeStamp);
    const dx = event.clientX - drag.x;
    if (!drag.tracking) {
      const dy = Math.abs(event.clientY - drag.y);
      if (Math.max(Math.abs(dx), dy) < 10) return;
      if (dy >= Math.abs(dx)) return cancel();
      if (direction === "right" && dx <= 0) return cancel();
      if (direction === "left" && dx >= 0) return cancel();
      drag.tracking = true;
      surface.setPointerCapture?.(event.pointerId);
    }
    paint(dx, event.clientY, instantaneousVelocity(drag.samples, false));
  }, options);
  window.addEventListener("pointerup", event => {
    if (!drag || drag.id !== event.pointerId) return;
    const current = drag;
    drag = undefined;
    touchStart = undefined;
    if (!current.tracking) return;
    recordSample(current.samples, event.clientX, event.timeStamp);
    const dx = event.clientX - current.x;
    release(dx, instantaneousVelocity(current.samples, true));
  }, options);
  for (const type of ["pointercancel", "blur", "resize", "pagehide"]) {
    window.addEventListener(type, cancel, options);
  }
  document.addEventListener("visibilitychange", cancel, options);
  return cancel;
}

const DRAWER_REVEAL_GAIN = 0.6;
const DRAWER_OPEN_RATIO = 0.3;
const DRAWER_SCRUB_ARM_PX = 56;

function bindDrawer(open: () => void, fill: () => void, choose: (name: string) => void,
  clearList: () => void, stopExternalAnim: () => void, options: AddEventListenerOptions) {
  const width = () => Math.min(320, Math.round(window.innerWidth * .78));
  const cancels = (velocity: number) => velocity <= -.5;
  const opens = (dx: number, velocity: number) => !cancels(velocity) && (snapped || dx >= DRAWER_OPEN_RATIO * width() || (dx > 24 && velocity >= .5));
  let selectedName: string | undefined;
  let anchorY: number | undefined;
  let lastHighlightY: number | undefined;
  let lastDx = 0;
  let lastY = 0;
  let lastVelocity = 0;
  let snapDx = 0;
  let scrubbing = false;
  let snapped = false;
  let preview = false;
  let scroll = 0;
  let holdTimer: number | undefined;
  let settling: Animation | undefined;

  function clearHold() {
    if (holdTimer !== undefined) {
      window.clearTimeout(holdTimer);
      holdTimer = undefined;
    }
  }

  function stopSettling() {
    settling?.cancel();
    settling = undefined;
  }

  function applyHighlight() {
    let matched = false;
    for (const row of list.querySelectorAll<HTMLElement>("[data-project]")) {
      const active = !!selectedName && row.dataset.project === selectedName;
      row.classList.toggle("highlight", active);
      if (active) matched = true;
    }
    if (selectedName && !matched) selectedName = undefined;
  }

  function currentTranslate(dx: number) {
    if (snapped) return 0;
    const w = width();
    return Math.min(0, dx / DRAWER_REVEAL_GAIN - w);
  }

  function snapOpenAndArm(fromTx: number) {
    scrubbing = true;
    if (snapped) return;
    snapped = true;
    snapDx = lastDx;
    drawer.style.transform = "translateX(0px)";
    if (fromTx < 0 && typeof drawer.animate === "function" && !reducedMotion()) {
      stopSettling();
      settling = drawer.animate([{ transform: "translateX(" + fromTx + "px)" }, { transform: "translateX(0px)" }], SPRING);
    }
  }

  function updateHeading(dx: number, velocity: number) {
    const w = width();
    const tx = currentTranslate(dx);
    const visiblePx = Math.max(0, w + tx);
    const hiddenPx = Math.max(0, w - visiblePx);
    heading.style.setProperty("--hidden-w", hiddenPx + "px");
    heading.classList.toggle("pill", preview && visiblePx < 190);
    if (!opens(dx, velocity)) heading.textContent = "Release to cancel";
    else if (!snapped && dx < DRAWER_OPEN_RATIO * w) heading.textContent = "Flick to open";
    else if (!scrubbing) heading.textContent = "Release to keep projects open";
    else if (selectedName) heading.textContent = "Release to browse " + selectedName;
    else heading.textContent = "Slide up or down to pick a project";
  }

  function highlight(y: number) {
    lastHighlightY = y;
    const bounds = list.getBoundingClientRect();
    if (y >= bounds.top && y <= bounds.bottom) {
      const row = document.elementFromPoint(35, Math.max(bounds.top + 1, Math.min(y, bounds.bottom - 1)))
        ?.closest<HTMLElement>("[data-project]");
      if (row?.dataset.project && selectedName !== row.dataset.project) {
        selectedName = row.dataset.project;
        applyHighlight();
      }
    }
    const delta = y < bounds.top + 48 ? -6 : y > bounds.bottom - 48 ? 6 : 0;
    if (!delta) return;
    const before = list.scrollTop;
    const maxScroll = Math.max(0, list.scrollHeight - list.clientHeight);
    list.scrollTop = Math.max(0, Math.min(maxScroll, before + delta));
    if (before !== list.scrollTop) scroll = window.requestAnimationFrame(() => highlight(y));
  }

  function reset() {
    stopSettling();
    clearHold();
    window.cancelAnimationFrame(scroll);
    if (preview) {
      drawer.open = false;
      clearList();
    }
    preview = scrubbing = snapped = false;
    selectedName = anchorY = lastHighlightY = undefined;
    lastDx = lastY = lastVelocity = snapDx = 0;
    drawer.classList.remove("preview");
    heading.classList.remove("pill");
    heading.style.removeProperty("--hidden-w");
    heading.textContent = "Projects";
    drawer.style.transform = "";
  }

  // Start the projects drawer from anywhere horizontally on #main when the
  // compact list is active and no bottom sheet or detail view is open.
  const cancel = trackDrag(get("main"), options, () =>
    document.body.classList.contains("compact") && !document.body.classList.contains("has-detail")
    && !sheet.open && !computersSheet.open
    && !(document.getElementById("new-thread-sheet") as HTMLDialogElement | null)?.open,
    (dx, y, velocity) => {
      stopExternalAnim();
      if (dx <= 0 && !snapped) return reset();
      if (!preview) {
        if (drawer.open) drawer.close();
        hideSearch();
        preview = true;
        drawer.classList.add("preview");
        fill();
        drawer.open = true;
        list.querySelector<HTMLElement>("[aria-current]")?.scrollIntoView?.({ block: "nearest" });
      }
      lastDx = dx;
      lastY = y;
      lastVelocity = velocity;
      const w = width();
      window.cancelAnimationFrame(scroll);
      // Allow pulling left past the cancel threshold or flinging left to
      // back out of a snapped scrub cleanly.
      if (snapped && (cancels(velocity) || dx < Math.max(24, snapDx - 72))) {
        snapped = scrubbing = false;
        selectedName = lastHighlightY = anchorY = undefined;
        applyHighlight();
      }
      const tx = currentTranslate(dx);
      if (!snapped) {
        stopSettling();
        drawer.style.transform = "translateX(" + tx + "px)";
      }
      const armDistance = Math.min(DRAWER_SCRUB_ARM_PX, Math.round(DRAWER_OPEN_RATIO * w));
      if (snapped || dx >= armDistance) {
        anchorY ??= y;
        if (!scrubbing && (Math.abs(anchorY - y) >= 12 || dx >= DRAWER_REVEAL_GAIN * w + 36)) {
          clearHold();
          snapOpenAndArm(tx);
        } else if (!scrubbing && holdTimer === undefined) {
          holdTimer = window.setTimeout(() => {
            holdTimer = undefined;
            if (!preview || scrubbing || lastDx < armDistance || cancels(lastVelocity)) return;
            snapOpenAndArm(currentTranslate(lastDx));
            highlight(lastY);
            updateHeading(lastDx, lastVelocity);
          }, 450);
        }
        if (scrubbing && (lastHighlightY === undefined || Math.abs(y - lastHighlightY) >= 1)) {
          highlight(y);
        }
      } else {
        clearHold();
        if (!scrubbing) anchorY = undefined;
        if (dx < DRAWER_OPEN_RATIO * w && scrubbing) {
          scrubbing = false;
          selectedName = lastHighlightY = undefined;
          applyHighlight();
        }
      }
      updateHeading(dx, velocity);
    }, (dx, velocity) => {
      const w = width();
      const tx = currentTranslate(dx);
      const name = scrubbing ? selectedName : undefined;
      const shouldBrowse = !cancels(velocity) && (snapped || dx >= DRAWER_OPEN_RATIO * w) && !!name;
      const shouldOpen = opens(dx, velocity);
      if (shouldBrowse) {
        reset();
        choose(name!);
        return;
      }
      if (shouldOpen) {
        reset();
        open();
        if (typeof drawer.animate === "function") {
          if (reducedMotion()) settling = drawer.animate([{ opacity: .4 }, { opacity: 1 }], FADE);
          else if (tx < 0) settling = drawer.animate([{ transform: "translateX(" + tx + "px)" }, { transform: "translateX(0)" }], SPRING);
        }
        return;
      }
      if (preview && typeof drawer.animate === "function") {
        clearHold();
        window.cancelAnimationFrame(scroll);
        heading.classList.remove("pill");
        const anim = reducedMotion()
          ? drawer.animate([{ opacity: 1 }, { opacity: 0 }], FADE)
          : drawer.animate([{ transform: "translateX(" + tx + "px)" }, { transform: "translateX(" + (-w) + "px)" }], SPRING);
        settling = anim;
        void anim.finished.then(() => { if (settling === anim) reset(); }, () => {});
      } else reset();
    }, reset, "right");

  const cancelClose = trackDrag(drawer, options, () => !preview, dx => {
    stopSettling();
    stopExternalAnim();
    drawer.style.transform = "translateX(" + Math.min(0, dx) + "px)";
  }, (dx, velocity) => {
    const w = width();
    const clamped = Math.min(0, dx);
    drawer.style.transform = "";
    const shouldClose = velocity <= -.5 || (velocity < .5 && dx < -.35 * w);
    if (shouldClose) {
      if (typeof drawer.animate === "function") {
        const anim = reducedMotion()
          ? drawer.animate([{ opacity: 1 }, { opacity: 0 }], FADE)
          : drawer.animate([{ transform: "translateX(" + clamped + "px)" }, { transform: "translateX(" + (-w) + "px)" }], SPRING);
        settling = anim;
        void anim.finished.then(() => {
          if (settling === anim) {
            settling = undefined;
            if (drawer.open) drawer.close();
          }
        }, () => {});
      } else drawer.close();
    } else if (clamped < 0 && typeof drawer.animate === "function" && !reducedMotion()) {
      settling = drawer.animate([{ transform: "translateX(" + clamped + "px)" }, { transform: "translateX(0)" }], SPRING);
    }
  }, () => { drawer.style.transform = ""; }, "left");

  return {
    cancel: () => { cancel(); cancelClose(); reset(); },
    syncHighlight: () => {
      if (!preview) return;
      applyHighlight();
      updateHeading(lastDx, lastVelocity);
    },
  };
}

// Let WebKit own vertical pans and text selection. A detail swipe reveals the
// live base layer underneath with -30% parallax and never triggers a composer
// action or opens the projects drawer on the view underneath.
export function bindBack(detail: HTMLElement, base: HTMLElement, back: HTMLElement,
  onPop?: (skipAnimation: boolean) => void) {
  let action: HTMLElement["onclick"];
  let settling: Animation[] = [];

  function stopSettling() {
    for (const anim of settling) anim.cancel();
    settling = [];
  }

  function clearStyles() {
    detail.style.transform = "";
    detail.style.opacity = "";
    base.style.transform = "";
    base.style.removeProperty("--scrim");
  }

  const cancel = trackDrag(detail, {}, x => {
    if (x > 20 || detail.hidden || back.hidden || !back.onclick) return false;
    stopSettling();
    action = back.onclick;
    return true;
  }, rawDx => {
    const dx = Math.max(0, rawDx);
    const w = window.innerWidth || 1;
    const progress = Math.min(1, dx / w);
    if (reducedMotion()) {
      detail.style.opacity = String(1 - progress * .65);
      base.style.transform = "";
    } else {
      detail.style.transform = "translateX(" + dx + "px)";
      base.style.transform = "translateX(" + (-0.3 * w * (1 - progress)) + "px)";
      base.style.setProperty("--scrim", String(0.35 * (1 - progress)));
    }
  }, (rawDx, velocity) => {
    const dx = Math.max(0, rawDx);
    const w = window.innerWidth || 1;
    const progress = Math.min(1, dx / w);
    const shouldPop = !back.hidden && back.onclick === action && velocity > -.5
      && (dx >= w * .35 || (dx > 24 && velocity >= .5));
    if (shouldPop) {
      if (typeof detail.animate === "function") {
        if (reducedMotion()) {
          const anim = detail.animate([{ opacity: 1 - progress * .65 }, { opacity: 0 }], FADE);
          settling = [anim];
          void anim.finished.then(() => {
            if (!settling.includes(anim)) return;
            settling = [];
            clearStyles();
            if (!detail.hidden && !back.hidden && back.onclick === action) {
              onPop?.(true);
              back.click();
            }
          }, () => {});
        } else {
          const detailAnim = detail.animate(
            [{ transform: "translateX(" + dx + "px)" }, { transform: "translateX(" + w + "px)" }], SPRING);
          const baseAnim = base.animate(
            [{ transform: "translateX(" + (-0.3 * w * (1 - progress)) + "px)" }, { transform: "translateX(0px)" }], SPRING);
          settling = [detailAnim, baseAnim];
          void detailAnim.finished.then(() => {
            if (!settling.includes(detailAnim)) return;
            settling = [];
            clearStyles();
            if (!detail.hidden && !back.hidden && back.onclick === action) {
              onPop?.(true);
              back.click();
            }
          }, () => {});
        }
      } else {
        clearStyles();
        onPop?.(true);
        back.click();
      }
      return;
    }
    clearStyles();
    if (dx > 0 && typeof detail.animate === "function") {
      if (reducedMotion()) {
        settling = [detail.animate([{ opacity: 1 - progress * .65 }, { opacity: 1 }], FADE)];
      } else {
        settling = [
          detail.animate([{ transform: "translateX(" + dx + "px)" }, { transform: "translateX(0px)" }], SPRING),
          base.animate([{ transform: "translateX(" + (-0.3 * w * (1 - progress)) + "px)" }, { transform: "translateX(-30%)" }], SPRING),
        ];
      }
    }
  }, () => {
    stopSettling();
    clearStyles();
  }, "right");

  return () => {
    stopSettling();
    cancel();
    clearStyles();
  };
}