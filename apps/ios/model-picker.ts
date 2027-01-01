import { CODEX_SPEED_LABELS, type CodexSpeed } from "../../packages/shared/src/codex-speed";
import {
  effortAfterPersistent, effortBar, effortMeterHeights, MODEL_DEFAULT_EFFORT, PERSISTENT_EFFORT, splitEffortChoices,
} from "../../packages/shared/src/effort-levels";
import { icon } from "./images";
import { effortLabel, modelLabel, type LaunchPicks, type LaunchState } from "./launch";
import { bindSheetDismiss, openModalDialog } from "./list-controls";
import { recentRows, type Recent, type RecentRow } from "./recents";
import type { ConnectBackendOption, ConnectLaunchModel } from "./todos";

/** What the picker shows. `text` stands in for a model's name, and `lost` asks for a choice again. */
export type ModelPickerView = {
  backends: readonly ConnectBackendOption[];
  backend: string;
  state?: LaunchState;
  recents: readonly Recent[];
  computer: string;
  text?: string;
  lost?: string;
};

type Changes = {
  model(backend: string, model?: string): void;
  recent(backend: string, picks: LaunchPicks): void;
  setting(picks: LaunchPicks): void;
};

/** A list this short needs no search field. */
const searchFrom = 9;
const RECENT = "", BOLT = "M9.2 1 3 9.2h4L6.6 15 13 6.6H8.9z", CHECK = "m3 8.5 3.4 3.4L13 4.8";

function node<K extends keyof HTMLElementTagNameMap>(name: K, style = "", text = "") {
  const made = document.createElement(name);
  made.className = style;
  made.textContent = text;
  return made;
}

/** Ticks that rise with each level, filled up to the chosen one. */
function meter(efforts: readonly string[], effort: string | undefined) {
  const { levels } = effortBar(splitEffortChoices(efforts).stops), at = levels.indexOf(effort ?? "");
  const ticks = node("span", "meter");
  ticks.setAttribute("aria-hidden", "true");
  if (at >= 0) ticks.append(...effortMeterHeights(levels.length).map((height, i) => {
    const tick = node("i", i <= at ? "on" : "");
    tick.style.height = height + "px";
    return tick;
  }));
  return ticks;
}

const bolts = (speed: CodexSpeed | undefined) => Array.from(
  { length: speed === "ultrafast" ? 2 : speed === "fast" ? 1 : 0 }, () => icon("0 0 16 16", BOLT, "bolt"));

const shortEffort = (effort: string) => effort === "xhigh" ? "Extra" : effortLabel(effort);

/** "Codex, GPT-6.1 Terra, High reasoning, Fast" */
const inWords = (backend: string | undefined, model: string | undefined, effort: string | undefined, speed: CodexSpeed | undefined) =>
  [backend, model !== backend && model, effort && effortLabel(effort) + " reasoning", speed && speed !== "standard" && CODEX_SPEED_LABELS[speed]]
    .filter(Boolean).join(", ");

/** Every model whose provider, group or name holds each word of the query. */
export function searchModels(backends: readonly ConnectBackendOption[], query: string) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return backends.flatMap(backend => (backend.launch?.models ?? []).filter(model => {
    const text = [backend.label, model.group, model.label, model.id].join(" ").toLowerCase();
    return words.every(word => text.includes(word));
  }).map(model => ({ backend, model })));
}

let made = 0;

/**
 * One pill for the model, its reasoning level and its speed, and the sheet it
 * opens. A recent is a whole setting, so it closes the sheet. A model leaves
 * its level to choose, under the thumb.
 */
export class ModelPicker {
  readonly node = node("button", "model-pill");
  readonly sheet = node("dialog");
  private readonly tabs = node("div", "model-tabs");
  private readonly search = node("input", "model-search");
  private readonly list = node("div", "model-list");
  private readonly foot = node("div", "model-foot");
  private readonly close: () => void;
  private readonly id = "model-picker-" + ++made;
  private shown: ModelPickerView = { backends: [], backend: "", recents: [], computer: "" };
  private rows: RecentRow[] = [];
  private tab = RECENT;
  private drawn: Record<string, string> = {};
  private level?: string;

  constructor(private readonly changes: Changes, signal: AbortSignal) {
    this.node.type = "button";
    this.node.setAttribute("aria-haspopup", "dialog");
    this.node.onclick = () => this.open();
    const { sheet, tabs, search, list, foot } = this;
    sheet.className = "model-sheet";
    sheet.tabIndex = -1;
    sheet.setAttribute("aria-labelledby", this.id);
    const grabber = node("div", "sheet-grabber"), header = node("div", "row"), heading = node("h2", "", "Model");
    grabber.setAttribute("aria-hidden", "true");
    heading.id = this.id;
    const done = node("button", "sheet-done", "Done");
    done.type = "button";
    header.append(heading, done);
    tabs.setAttribute("role", "group");
    tabs.setAttribute("aria-label", "Providers");
    search.type = "search";
    search.placeholder = "Search models";
    search.setAttribute("aria-label", "Search models");
    search.autocapitalize = "none";
    search.autocomplete = "off";
    search.spellcheck = false;
    search.enterKeyHint = "search";
    search.oninput = () => { list.scrollTop = 0; this.draw(); };
    search.onkeydown = event => { if (event.key === "Enter") search.blur(); };
    // A drag here scrolls. Only the top of the sheet drags it away.
    for (const part of [tabs, list, foot]) part.addEventListener("pointerdown", event => event.stopPropagation());
    sheet.append(grabber, header, tabs, search, list, foot);
    this.close = bindSheetDismiss(sheet, { signal });
    done.onclick = this.close;
    signal.addEventListener("abort", () => {
      if (sheet.open) sheet.close();
      sheet.remove();
    }, { once: true });
    document.body.append(sheet);
    this.wait("");
  }

  show(view: ModelPickerView) {
    this.shown = view;
    const { backends, backend, state, text, lost } = view, { model, effort, speed, gone = [] } = state ?? {};
    const provider = backends.find(({ id }) => id === backend);
    // A model without the setting leaves nothing to choose here. The composer offers to reset it.
    const asks = lost ?? (model?.efforts.length && (gone.includes("effort") || !effort) ? "Choose reasoning"
      : gone.includes("speed") && model && model.speeds.length > 1 ? "Choose a speed" : undefined);
    const name = asks ?? text ?? (model ? modelLabel(model) : provider?.label ?? "");
    const level = !asks && model?.efforts.length ? effort : undefined;
    if (level && level !== PERSISTENT_EFFORT) this.level = level;
    if (this.changed("pill", [asks, name, level, model?.efforts, speed])) {
      this.node.className = asks ? "model-pill lost" : "model-pill";
      const levelNode = node("span", "level");
      if (level) levelNode.append(meter(model!.efforts, level), node("span", "", shortEffort(level)));
      this.node.replaceChildren(node("span", "name", name), ...level ? [" ", levelNode] : [], ...asks ? [] : bolts(speed),
        icon("0 0 10 10", "m2 3.6 3 3 3-3", "chevron"));
      this.node.setAttribute("aria-label", "Model: " + [name, level && shortEffort(level)].filter(Boolean).join(" ")
        + (provider?.label && provider.label !== name ? " (" + provider.label + ")" : "")
        + (!asks && speed && speed !== "standard" ? ", " + CODEX_SPEED_LABELS[speed] : ""));
    }
    this.node.hidden = !name;
    this.node.disabled = !backends.length;
    // The composer shows this again on every keystroke. Only an open sheet needs its rows.
    if (this.sheet.open) {
      this.rows = recentRows(view.recents, backends);
      this.draw();
    }
  }

  /** Words in place of a model while there is no list to choose from. */
  wait(text: string) { this.show({ backends: [], backend: "", recents: [], computer: "", text }); }

  dismiss() { if (this.sheet.open) this.sheet.close(); }

  private open() {
    if (this.node.disabled || this.sheet.open) return;
    this.rows = recentRows(this.shown.recents, this.shown.backends);
    this.tab = this.rows.length ? RECENT : this.shown.backend;
    this.search.value = "";
    this.draw();
    openModalDialog(this.sheet);
    this.list.scrollTop = 0;
    for (const chosen of this.sheet.querySelectorAll('.model-tabs [aria-pressed="true"], .model-list [aria-pressed="true"]')) {
      chosen.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    }
  }

  /** Draw a part again only when it differs. That keeps the scroll, the focus and the finger. */
  private changed(part: string, facts: unknown) {
    const now = JSON.stringify(facts);
    if (this.drawn[part] === now) return false;
    this.drawn[part] = now;
    return true;
  }

  private draw() {
    const { backends, backend, state, computer } = this.shown, { rows, tabs, list, search } = this;
    if (this.tab === RECENT ? !rows.length : !backends.some(({ id }) => id === this.tab)) {
      this.tab = backends.some(({ id }) => id === backend) ? backend : backends[0]?.id ?? RECENT;
    }
    const choices = [...rows.length ? [[RECENT, "Recent"]] : [], ...backends.map(({ id, label }) => [id, label])];
    tabs.hidden = choices.length < 2;
    search.hidden = backends.reduce((count, { launch }) => count + (launch?.models.length ?? 0), 0) < searchFrom;
    const query = search.hidden ? "" : search.value.trim();
    if (this.changed("tabs", choices)) {
      tabs.replaceChildren(...choices.map(([id, label]) => {
        const tab = node("button", "", label);
        tab.type = "button";
        tab.dataset.tab = id;
        tab.onclick = () => {
          this.tab = id!;
          search.value = "";
          list.scrollTop = 0;
          this.draw();
        };
        return tab;
      }));
    }
    for (const tab of tabs.querySelectorAll("button")) tab.setAttribute("aria-pressed", String(!query && tab.dataset.tab === this.tab));

    if (this.changed("list", [query, this.tab, backends, rows, computer])) {
      list.replaceChildren(...query ? this.found(query) : this.tab === RECENT ? rows.map(row => this.recentRow(row))
        : this.provided(backends.find(({ id }) => id === this.tab)));
    }
    const { model, effort, speed } = state ?? {}, chosen = JSON.stringify([backend, model?.id]);
    const setting = JSON.stringify([backend, model ? { model: model.id, effort, speed } : {}]);
    for (const row of list.querySelectorAll("button")) {
      row.setAttribute("aria-pressed", String(row.dataset.recent ? row.dataset.recent === setting : row.dataset.model === chosen));
    }
    this.drawFoot();
  }

  private row(name: string, pick: () => void, ...runs: Node[]) {
    const row = node("button", "model-row");
    row.type = "button";
    row.append(icon("0 0 16 16", CHECK, "check"), node("span", "name", name), ...runs);
    row.onclick = pick;
    return row;
  }

  private recentRow(recent: RecentRow) {
    const { backend, model, picks } = recent, runs = node("span", "runs");
    if (model) runs.append(node("span", "provider", backend.label));
    if (picks.effort) runs.append(meter(model!.efforts, picks.effort), node("span", "level", shortEffort(picks.effort)));
    runs.append(...bolts(picks.speed));
    const name = model ? modelLabel(model) : backend.label;
    const row = this.row(name, () => {
      // Even one already on show. It can be the computer's default, and a tap makes it a choice.
      this.changes.recent(backend.id, picks);
      this.close();
    }, runs);
    row.dataset.recent = JSON.stringify([backend.id, picks]);
    row.setAttribute("aria-label", inWords(backend.label, name, picks.effort, picks.speed));
    return row;
  }

  private modelRow(backend: ConnectBackendOption, model: ConnectLaunchModel | undefined) {
    const row = this.row(model ? modelLabel(model) : backend.label, () => {
      this.changes.model(backend.id, model?.id);
      this.tab = backend.id;
      this.search.value = "";
      this.draw();
      if (this.foot.hidden) this.close();
    });
    row.dataset.model = JSON.stringify([backend.id, model?.id]);
    return row;
  }

  private provided(backend: ConnectBackendOption | undefined): Node[] {
    if (!backend) return [];
    const { launch } = backend, { computer } = this.shown, nodes: Node[] = [];
    if (!launch?.models.length) {
      return [this.modelRow(backend, undefined), node("p", "model-note", "Uses the model set on " + computer + ".")];
    }
    let group: string | undefined;
    for (const model of launch.models) {
      if (model.group && model.group !== group) nodes.push(node("h3", "", model.group));
      group = model.group;
      nodes.push(this.modelRow(backend, model));
    }
    if (launch.more) nodes.push(node("p", "model-note", launch.more + " more on " + computer));
    return nodes;
  }

  private found(query: string): Node[] {
    const nodes: Node[] = [], { backends, computer } = this.shown;
    let last: ConnectBackendOption | undefined;
    for (const { backend, model } of searchModels(backends, query)) {
      if (backend !== last) nodes.push(node("h3", "", backend.label));
      last = backend;
      nodes.push(this.modelRow(backend, model));
    }
    // A bounded list cannot say that the computer has no such model.
    const more = backends.reduce((count, { launch }) => count + (launch?.more ?? 0), 0);
    if (!nodes.length) nodes.push(node("p", "model-note", "No models match “" + query + "”."));
    if (more) nodes.push(node("p", "model-note", more + " more on " + computer + " can’t be searched here"));
    return nodes;
  }

  /** The chosen model's own level and speed. */
  private drawFoot() {
    const { foot } = this, { model, effort, speed, gone = [] } = this.shown.state ?? {};
    const efforts = model?.efforts ?? [], speeds = model && model.speeds.length > 1 ? model.speeds : [];
    foot.hidden = !(efforts.length || speeds.length);
    if (this.changed("foot", [model])) {
      foot.replaceChildren();
      if (foot.hidden || !model) return;
      const { stops, hasModelDefault } = splitEffortChoices(efforts), { levels, persistent } = effortBar(stops);
      foot.append(node("p", "for", modelLabel(model)));
      const shown = [...hasModelDefault ? [MODEL_DEFAULT_EFFORT] : [], ...levels];
      if (shown.length) {
        foot.append(this.choices("Reasoning", "effort", shown, effortLabel, shortEffort, value => this.changes.setting({ effort: value })));
      }
      if (persistent) {
        const label = node("label", "persistent"), input = node("input"), words = node("span", "", "Persistent");
        input.type = "checkbox";
        input.setAttribute("role", "switch");
        input.name = this.id + "-persistent";
        words.append(node("small", "", "May work for hours and use many more tokens"));
        label.append(words, input);
        input.onchange = () => {
          const back = effortAfterPersistent(levels, this.level, hasModelDefault ? MODEL_DEFAULT_EFFORT : undefined);
          this.changes.setting({ effort: input.checked ? PERSISTENT_EFFORT : back });
        };
        foot.append(label);
      }
      if (speeds.length) {
        const label = (value: string) => CODEX_SPEED_LABELS[value as CodexSpeed];
        foot.append(this.choices("Speed", "speed", speeds, label, label, value => this.changes.setting({ speed: value as CodexSpeed })));
      }
    }
    const at = [...foot.querySelectorAll<HTMLInputElement>(".effort input")].findIndex(input => input.value === effort);
    for (const [i, input] of foot.querySelectorAll<HTMLInputElement>(".effort input").entries()) {
      input.checked = i === at;
      input.parentElement!.classList.toggle("under", i < at);
    }
    for (const input of foot.querySelectorAll<HTMLInputElement>(".speed input")) input.checked = !gone.includes("speed") && input.value === speed;
    const toggle = foot.querySelector<HTMLInputElement>(".persistent input");
    if (toggle) {
      toggle.checked = effort === PERSISTENT_EFFORT;
      // Once on, it has nothing to go back to when it is all that the model offers.
      toggle.disabled = toggle.checked && !foot.querySelector(".effort");
    }
    const asks = (style: string, name: string, lost: boolean) => {
      const legend = foot.querySelector("." + style + " legend");
      if (!legend) return;
      legend.textContent = lost ? "Choose " + name.toLowerCase() : name;
      legend.className = lost ? "lost" : "";
    };
    asks("effort", "Reasoning", gone.includes("effort") || !effort);
    asks("speed", "Speed", gone.includes("speed"));
  }

  /** Every choice in reach at once. The browser's own radio buttons carry the keyboard and VoiceOver. */
  private choices(name: string, style: string, values: readonly string[], full: (value: string) => string,
    short: (value: string) => string, pick: (value: string) => void) {
    const group = node("fieldset", "choices " + style), row = node("div");
    const heights = effortMeterHeights(values.filter(value => value !== MODEL_DEFAULT_EFFORT).length);
    row.append(...values.map(value => {
      const label = node("label"), input = node("input");
      input.type = "radio";
      input.name = this.id + "-" + style;
      input.value = value;
      input.setAttribute("aria-label", full(value));
      // Not `change`: a tap on the one that is lit makes the computer's default a choice.
      input.onclick = () => pick(value);
      if (style === "effort" && value !== MODEL_DEFAULT_EFFORT) {
        const bar = node("i");
        bar.style.height = heights.shift() + "px";
        label.append(bar);
      }
      label.append(node("span", "", short(value)), input);
      return label;
    }));
    group.append(node("legend", "", name), row);
    return group;
  }
}
