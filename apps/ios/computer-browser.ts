import { fields, tuple, type openViewer } from "../../packages/federation/relay/viewer";
import { check } from "../../packages/federation/src/pwf3/cbor-values";
import { connectImageVersion } from "../../packages/federation/src/pwf3-transport/connect-route";
import type { ViewerRoute } from "../../packages/federation/src/pwf3-client/session";
import { FALLBACK_REMOTE_MACHINE_LABEL, sanitizeMachineDisplayName } from "../../packages/shared/src/connect-display-labels";
import { age, work, type Computer, type Work } from "./dashboard";

type Viewer = Awaited<ReturnType<typeof openViewer>>;
type Desktop = { host: Computer; state: string; viewer?: Viewer; route: ViewerRoute<Viewer> };
type Entry = { id: string; name: string; access: number; manage: boolean; version: number; images: boolean; state: "included" };
type Visit = {
  gateway: Desktop;
  viewer: Viewer;
  scopes: number;
  lifetime: AbortController;
  expires: number;
  selected?: Entry;
  revision?: Uint8Array;
  reply?: { id: string; check: (target: ChosenComputer) => void };
};
export type ChosenComputer = Entry & { host: Computer; viewer: Viewer; signal: AbortSignal };

function action(title: string, run: () => void, detail?: string, row = false) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = row ? "computer-choice computer-destination" : "computer-choice";
  button.textContent = title;
  if (detail) {
    const note = document.createElement("small");
    note.textContent = detail;
    button.append(note);
  }
  button.onclick = () => { if (button.isConnected) run(); };
  return button;
}

/** Separate from the dashboard, its continuation, saved rows and names.
 * The sheet holds one page. Only the chosen computer follows a thread or
 * New out of the sheet, and only while the same gateway link is live. */
export class ComputerBrowser {
  private visit?: Visit;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(private readonly sheet: HTMLDialogElement, private readonly panel: HTMLElement, signal: AbortSignal,
    private readonly port: {
      label(host: Computer): string;
      start(target: ChosenComputer): void;
      open(item: Work): void;
      back(): void;
      ended(): void;
    }) {
    const closed = () => {
      if (!sheet.open && this.panel.childElementCount) this.clear();
    };
    sheet.addEventListener("close", closed);
    signal.addEventListener("abort", () => {
      sheet.removeEventListener("close", closed);
      this.clear();
    }, { once: true });
  }

  private current(visit: Visit) {
    return this.visit === visit && Date.now() < visit.expires && visit.gateway.viewer === visit.viewer
      && visit.viewer.scopes === visit.scopes;
  }

  selected(host: Computer, id: string): ChosenComputer | undefined {
    const visit = this.visit;
    if (!visit?.selected || visit.gateway.host !== host || visit.selected.id !== id || !this.current(visit)) return;
    return { ...visit.selected, host, viewer: visit.viewer, signal: visit.lifetime.signal };
  }

  refresh() {
    if (this.visit && !this.current(this.visit)) this.clear();
  }

  clear(only?: ChosenComputer) {
    const visit = this.visit;
    if (!visit || only && only.signal !== visit.lifetime.signal) return;
    this.visit = undefined;
    clearTimeout(this.timer);
    this.panel.replaceChildren();
    visit.lifetime.abort();
    if (visit.selected) this.port.ended();
    if (this.sheet.open) this.port.back();
  }

  showing() { return !!this.visit && this.sheet.open; }

  reopen() {
    this.refresh();
    const visit = this.visit;
    if (!visit?.selected || !visit.revision) return false;
    void this.page(visit, visit.revision, undefined, visit.selected);
    return true;
  }

  browse(gateway: Desktop) {
    return action("Other computers…", () => this.begin(gateway), "Through " + this.port.label(gateway.host));
  }

  begin(gateway: Desktop, reply?: Visit["reply"]) {
    if (!this.sheet.open || this.visit || !gateway.viewer || gateway.state !== "Live") return;
    const viewer = gateway.viewer;
    const visit: Visit = { gateway, viewer, scopes: viewer.scopes, lifetime: new AbortController(), expires: Date.now() + 110_000, reply };
    this.visit = visit;
    this.timer = setTimeout(() => this.clear(), 110_000);
    gateway.route.observe(visit.lifetime.signal, state => {
      if (state.kind !== "ready" || state.viewer !== viewer) this.clear();
    });
    if (this.current(visit)) void this.page(visit);
  }

  private show(visit: Visit, message: string, choices: HTMLElement[] = [], restart = false) {
    const status = document.createElement("p");
    status.className = "computers-hint";
    status.setAttribute("role", "status");
    status.tabIndex = -1;
    status.textContent = message;
    const back = action(restart ? "‹ Other computers" : "‹ Back", () => {
      if (this.visit !== visit) return;
      this.clear();
      if (restart) this.begin(visit.gateway);
    });
    back.setAttribute("aria-label", restart ? "Check other computers again" : "Back");
    this.panel.replaceChildren(back, status, ...choices);
    this.sheet.scrollTop = 0;
    status.focus({ preventScroll: true });
  }

  private async page(visit: Visit, revision?: Uint8Array, cursor?: Uint8Array, entry?: Entry) {
    if (!this.current(visit) || !this.sheet.open) return this.refresh();
    const { viewer, gateway, lifetime } = visit;
    this.show(visit, entry ? "Loading threads…" : "Checking computers…");
    try {
      const params = entry ? tuple("threads", revision, entry.id, cursor) : tuple("scan", revision, cursor);
      const reply = await viewer.read("connect.computers", params, undefined, lifetime.signal);
      if (!this.current(visit) || !this.sheet.open) return this.refresh();
      const token = reply.get(1), rows = reply.get(2), next = reply.get(3);
      check(token instanceof Uint8Array && token.length === 16 && Array.isArray(rows));
      check(next === undefined || next instanceof Uint8Array && next.length === 16);
      check(!cursor || revision?.every((byte, index) => token[index] === byte));
      const choices: HTMLElement[] = [];
      const through = "Through " + this.port.label(gateway.host);
      if (!entry) {
        for (const row of rows) {
          const value = fields(row);
          const id = value.get(1), code = value.get(5);
          check(typeof id === "string" && typeof code === "string");
          const name = (sanitizeMachineDisplayName(value.get(2), { instanceId: id }) ?? FALLBACK_REMOTE_MACHINE_LABEL) + " · " + code;
          const rights = value.get(3);
          check(rights === 3 || rights === 7 || rights === 15);
          const version = Number(value.get(4));
          const target: Entry = { id, name, access: rights & 7, manage: rights === 15, version,
            images: value.get(6) === true && version >= connectImageVersion, state: "included" };
          const hint = target.access === 3 ? "Read only" : visit.reply?.id === id ? "Check reply" : undefined;
          choices.push(action(name, () => void this.page(visit, token, undefined, target), hint, true));
        }
        choices.sort((a, b) => (a.textContent ?? "").localeCompare(b.textContent ?? "", undefined, { numeric: true }));
        if (next) choices.push(action("Keep looking", () => void this.page(visit, token, next)));
        const lead = visit.reply ? "Look for “Check reply” · " + through : through;
        this.show(visit, rows.length ? lead : next ? "None in this batch." : "No more computers to check.", choices);
        return;
      }
      visit.selected = entry;
      visit.revision = token;
      clearTimeout(this.timer);
      visit.expires = Date.now() + 880_000;
      this.timer = setTimeout(() => this.clear(), 880_000);
      const use = (run: (target: ChosenComputer) => void) => {
        const target = this.selected(gateway.host, entry.id);
        if (!target || !this.sheet.open) return this.clear();
        this.panel.replaceChildren();
        this.sheet.close();
        run(target);
      };
      // A receipt may point to an old thread outside the first page. Only
      // open it after the user selects its freshly verified owner by ID.
      const pending = visit.reply;
      visit.reply = undefined;
      if (pending?.id === entry.id && entry.access === 7) return use(pending.check);
      if (entry.manage && (viewer.scopes & 15) === 15 && viewer.actions && entry.version >= 7) {
        choices.push(action("New thread", () => use(this.port.start), "Choose a project on " + entry.name));
      }
      for (const row of rows) {
        const item = work(gateway.host, row);
        choices.push(action(item.title, () => use(() => this.port.open({ ...item, remote: entry.id, machine: entry.name })),
          [item.project, item.state === "Recent" ? "" : item.state, age(item.updated)].filter(Boolean).join(" · "), true));
      }
      if (next) choices.push(action("Older threads", () => void this.page(visit, token, next, entry)));
      this.show(visit, entry.name + " · " + through + (rows.length ? "" : " · No threads here"), choices, true);
    } catch {
      if (!this.current(visit) || !this.sheet.open) return this.refresh();
      visit.selected = undefined;
      this.show(visit, "Unavailable right now. Check again to refresh the list.", [
        action("Check again", () => {
          this.clear();
          this.begin(gateway, visit.reply);
        }),
      ]);
    }
  }
}
