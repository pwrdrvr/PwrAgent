import type { AppFacts } from "./build";
import {
  accountProblem, explain, failure, grant, list, missing, permissions, remote, route, signedIn, status, when, type Connection, type ConnectAccount, type SavedSignIn, type Tone,
} from "./connection-facts";
import type { RemoteOwner } from "./gateway";
import type { Preferences, PreferenceStore } from "./preferences";

/** One paired computer as Settings shows it. */
export type SettingsComputer = {
  id: string;
  name: string;
  hostname: string;
  port?: number;
  team: string;
  /** The start of this phone's ID, as the computer's own list names it. */
  phone: string;
  key: string;
  connection: Connection;
};

function formatComputerAddress({ hostname, port, team }: Pick<SettingsComputer, "hostname" | "port" | "team">): string {
  if (team === "tailscale-direct" && port !== undefined) return `${hostname}:${port}`;
  if (team === "tailscale" && port !== undefined && port !== 443) return `${hostname}:${port}`;
  return hostname;
}

function isTailnetComputer(team: string): boolean {
  return team === "tailscale" || team === "tailscale-direct";
}

/** Computers behind a paired one. */
export type SettingsOthers = readonly { id: string; name: string; paired: boolean; owner: RemoteOwner }[];

/** What forgetting a computer takes with it. */
export type Kept = { drafts: number; replies: number; watched: number };

/** The threads and lists this phone keeps to show without a connection. */
export type SavedSize = { bytes: number; threads: number };

export type SettingsPage = { kind: "root" } | { kind: "computer"; id: string } | { kind: "pair" };

export interface SettingsPort {
  computers(): readonly SettingsComputer[];
  /** The computers behind one of them, or nothing when it cannot list them. Every redraw of the list asks, so only for the one on screen. */
  others(id: string): SettingsOthers | undefined;
  /** Show a page. The signal ends when the person leaves it. */
  push(name: string, previous: () => void, backLabel: string, page: SettingsPage): AbortSignal;
  /** Leave Settings, with the label of what is behind it. */
  leave(): void;
  behind(): string;
  voiceHostChanged?(): void;
  target: HTMLElement;
  preferences: PreferenceStore;
  app: AppFacts;
  /** Whether this build has voice. Its settings do nothing without it. */
  voice?: boolean;
  /** How long voice may start Full Access threads without a tap. `unsaved` is an older permission that may still be saved. */
  voiceLaunch?(): { scope: "ask" | "call" | "always"; unsaved: boolean };
  /** Ask again from now on, in a running call too. False when the saved permission could not be deleted. */
  askLaunch?(): Promise<boolean>;
  /** Computers that can start a thread now. */
  launchable(): readonly { id: string; name: string }[];
  invitation(target: HTMLElement): void;
  showThreads(id: string): void;
  kept(id: string): Kept;
  forget(id: string): Promise<void>;
  readSignIn(id: string): Promise<SavedSignIn>;
  signIn(id: string): void;
  signOut(id: string): Promise<void>;
  reconnect(id: string): void;
  /** The account at PwrDrvr Connect. Signing in opens the browser. It answers with what is so afterwards. */
  account(action: "status" | "signIn" | "signOut"): Promise<ConnectAccount>;
  /** Fails while the iPhone cannot read what it saved. */
  savedSize(): Promise<SavedSize>;
  clearSaved(): Promise<void>;
  copy(text: string): Promise<unknown>;
  storageFailed(): void;
}

type Row =
  | { kind: "fact"; label: string; value: string; note?: string; tone?: Tone }
  | { kind: "text"; text: string; tone?: Tone }
  | { kind: "link"; label: string; note?: string; tone?: Tone; run(): void }
  | { kind: "action"; label: string; run(): void; danger?: boolean; disabled?: boolean }
  | { kind: "choice"; label: string; note?: string; value: string; options: readonly (readonly [value: string, label: string])[]; set(value: string): void }
  | { kind: "switch"; label: string; note?: string; on: boolean; set(on: boolean): void };
type Section = { key: string; title?: string; rows: readonly (readonly [key: string, row: Row] | false | undefined)[]; foot?: string };
type Drawn = { node: HTMLElement; kind: Row["kind"]; draw(row: Row): void };

function el<K extends keyof HTMLElementTagNameMap>(name: K, style = "", text = "") {
  const node = document.createElement(name);
  node.className = style;
  node.textContent = text;
  return node;
}

function put(node: HTMLElement, text: string | undefined) {
  if (node.textContent !== (text ?? "")) node.textContent = text ?? "";
  node.hidden = !text;
}

/** Order the children without moving one that is already in place, so focus and an open menu stay. */
function order(parent: HTMLElement, nodes: readonly HTMLElement[]) {
  const kept = new Set<Element>(nodes);
  for (const child of [...parent.children]) if (!kept.has(child)) child.remove();
  let at = parent.firstElementChild;
  for (const node of nodes) {
    if (node === at) at = at.nextElementSibling;
    else parent.insertBefore(node, at);
  }
}

let ids = 0;
function drawn(row: Row): Drawn {
  const label = el("span", "set-label"), note = el("small", "set-note");
  let current = row;
  switch (row.kind) {
    case "text": {
      const node = el("p", "set-row set-text");
      return { node, kind: row.kind, draw(next) {
        if (next.kind !== "text") return;
        put(node, next.text);
        node.className = "set-row set-text " + (next.tone ?? "");
      } };
    }
    case "fact": {
      const node = el("div", "set-row"), value = el("span", "set-value");
      node.append(label, value, note);
      return { node, kind: row.kind, draw(next) {
        if (next.kind !== "fact") return;
        put(label, next.label);
        put(value, next.value);
        put(note, next.note);
        value.className = "set-value " + (next.tone ?? "");
      } };
    }
    case "link": {
      const node = el("button", "set-row set-link");
      node.type = "button";
      node.append(label, note);
      node.onclick = () => { if (current.kind === "link") current.run(); };
      return { node, kind: row.kind, draw(next) {
        if (next.kind !== "link") return;
        current = next;
        put(label, next.label);
        put(note, next.note);
        note.className = "set-note " + (next.tone ?? "");
      } };
    }
    case "action": {
      const node = el("button", "set-row set-action");
      node.type = "button";
      node.onclick = () => { if (current.kind === "action" && !current.disabled) current.run(); };
      return { node, kind: row.kind, draw(next) {
        if (next.kind !== "action") return;
        current = next;
        put(node, next.label);
        node.classList.toggle("danger", !!next.danger);
        // It stays focusable, so VoiceOver keeps its place while the label says what is happening.
        node.setAttribute("aria-disabled", String(!!next.disabled));
      } };
    }
    case "choice": {
      const node = el("label", "set-row set-choice"), value = el("span", "set-value"), select = el("select");
      label.setAttribute("aria-hidden", "true");
      value.setAttribute("aria-hidden", "true");
      note.id = "set-note-" + ++ids;
      node.append(label, value, select, note);
      select.onchange = () => { if (current.kind === "choice") current.set(select.value); };
      let options = "";
      return { node, kind: row.kind, draw(next) {
        if (next.kind !== "choice") return;
        current = next;
        put(label, next.label);
        put(note, next.note);
        select.setAttribute("aria-label", next.label);
        if (next.note) select.setAttribute("aria-describedby", note.id);
        else select.removeAttribute("aria-describedby");
        const signature = JSON.stringify(next.options);
        // A menu can be open. Replace its options only when they differ.
        if (signature !== options) {
          options = signature;
          select.replaceChildren(...next.options.map(([id, text]) => new window.Option(text, id)));
        }
        if (select.value !== next.value) select.value = next.value;
        put(value, next.options.find(([id]) => id === next.value)?.[1]);
      } };
    }
    case "switch": {
      const node = el("label", "set-row set-switch"), input = el("input");
      input.type = "checkbox";
      input.setAttribute("role", "switch");
      label.setAttribute("aria-hidden", "true");
      note.id = "set-note-" + ++ids;
      node.append(label, input, note);
      input.onchange = () => { if (current.kind === "switch") current.set(input.checked); };
      return { node, kind: row.kind, draw(next) {
        if (next.kind !== "switch") return;
        current = next;
        put(label, next.label);
        put(note, next.note);
        input.setAttribute("aria-label", next.label);
        if (next.note) input.setAttribute("aria-describedby", note.id);
        else input.removeAttribute("aria-describedby");
        input.checked = next.on;
      } };
    }
  }
}

/** Groups of rows that update in place. */
class Groups {
  private readonly sections = new Map<string, { node: HTMLElement; title: HTMLElement; card: HTMLElement; foot: HTMLElement; rows: Map<string, Drawn> }>();

  constructor(private readonly target: HTMLElement, private readonly head: readonly HTMLElement[] = []) {}

  draw(sections: readonly Section[]) {
    const nodes = sections.map(({ key, title, rows, foot }) => {
      let section = this.sections.get(key);
      if (!section) {
        const node = el("section", "set-group");
        node.dataset.section = key;
        const heading = el("h2"), card = el("div", "set-card"), note = el("p", "set-foot");
        node.append(heading, card, note);
        this.sections.set(key, section = { node, title: heading, card, foot: note, rows: new Map() });
      }
      put(section.title, title);
      put(section.foot, foot);
      const next = new Map<string, Drawn>();
      for (const entry of rows) {
        if (!entry) continue;
        const [id, row] = entry, prior = section.rows.get(id);
        const kept = prior?.kind === row.kind ? prior : drawn(row);
        kept.draw(row);
        next.set(id, kept);
      }
      section.rows = next;
      order(section.card, [...next.values()].map(({ node }) => node));
      return section.node;
    });
    order(this.target, [...this.head, ...nodes]);
  }
}

const counted = (count: number, one: string, many = one + "s") => count + " " + (count === 1 ? one : many);

/** Space as iOS counts it, by the thousand. */
export function space(bytes: number) {
  const kb = Math.ceil(bytes / 1000);
  return kb < 1000 ? kb + " KB" : (bytes / 1e6).toFixed(bytes < 1e7 ? 1 : 0) + " MB";
}

/** What Forget deletes, said before it does. */
export function forgets(name: string, { drafts, replies, watched }: Kept, tailscale = false) {
  return [
    "This iPhone’s key for " + name + (tailscale ? "" : " and its Cloudflare sign-in"),
    drafts ? counted(drafts, "unsent draft") + ", with any images" : "",
    replies ? counted(replies, "reply", "replies") + " that " + name + " has not confirmed. They may still arrive there" : "",
    watched ? "The star on " + counted(watched, "watched thread") : "",
    "Recent model choices made for " + name,
    "Threads and lists saved here from " + name + " and the computers behind it",
    tailscale ? "Tailscale isn’t changed" : "",
  ].filter(Boolean);
}

/**
 * Facts to send to someone who helps. It names computers and their addresses,
 * and never a key, a sign-in token, a message or a draft.
 */
export function diagnostics(app: AppFacts, computers: readonly SettingsComputer[], behind: SettingsPort["others"], now = Date.now()) {
  const lines = ["PwrAgent Mobile " + app.version, "Source commit " + app.commit + (app.configuration ? " · " + app.configuration : ""),
    app.system ? "iOS " + app.system : "", new Date(now).toISOString()].filter(Boolean);
  if (!computers.length) lines.push("", "No paired computers");
  for (const computer of computers) {
    const { id, name, team, phone, key, connection } = computer;
    const address = formatComputerAddress(computer);
    const { session, problem, until } = connection;
    lines.push("", name, "  Status: " + status(connection, name).value + " (" + connection.state + ")");
    if (session) {
      lines.push("  Connected since: " + new Date(session.since).toISOString(), "  Route: " + route(session.way).value + " (" + session.way + ")", "  Access: " + (grant(session.scopes) || "None") + " (" + session.scopes + ")",
        "  Protocol: CONNECT " + session.connect + ", NAVIGATION " + session.navigation);
    } else if (until) lines.push("  Last connected: " + new Date(until).toISOString());
    if (team === "tailscale-direct") {
      lines.push("  Direct over tailnet", "  Address: " + address);
    } else if (team === "tailscale") {
      lines.push("  Tailscale Serve", "  Address: " + address);
    } else {
      lines.push("  Cloudflare Access: " + signedIn(connection).value, "  Address: " + address, "  Team: " + team);
    }
    lines.push("  Phone " + phone + ", computer key " + key);
    if (problem) lines.push("  Last problem: " + problem.reason + " at " + new Date(problem.at).toISOString());
    for (const other of behind(id) ?? []) {
      lines.push("  Through it: " + other.name + " (" + (session ? other.owner.state : "not known now") + ", access " + (other.owner.access ?? "none")
        + ", version " + (other.owner.version ?? "below 7") + ")");
    }
  }
  return lines.join("\n");
}

export class SettingsScreen {
  private page: SettingsPage | undefined;
  private groups?: Groups;
  private lifetime?: AbortSignal;
  private hero?: { name: HTMLElement; state: HTMLElement; note: HTMLElement };
  private confirming?: "forget" | "saved";
  /** What the phone saved. The size is absent while it is first read, and null when it could not be. */
  private saved: { size?: SavedSize | null; at: number; clearing?: boolean } = { at: -Infinity };
  /** The account is absent while it is first read. */
  private connect: { account?: ConnectAccount; busy?: "signIn" | "signOut"; problem?: string } = {};
  private copied = "";
  /** Says to VoiceOver what a sighted person sees change. */
  private live?: HTMLElement;
  private readonly signIns = new Map<string, { value?: SavedSignIn | null; asked: string }>();

  constructor(private readonly port: SettingsPort) {}

  get open() { return !!this.page; }

  show(page: SettingsPage = { kind: "root" }, focusVoice = false): void {
    const { port } = this;
    const computer = page.kind === "computer" ? port.computers().find(({ id }) => id === page.id) : undefined;
    // It can have been forgotten meanwhile.
    if (page.kind === "computer" && !computer) return this.show();
    const root = page.kind === "root";
    const signal = port.push(root ? "Settings" : page.kind === "pair" ? "Pair a computer" : computer!.name,
      () => { if (root) port.leave(); else this.show(); }, root ? "‹ " + port.behind() : "‹ Settings", page);
    this.page = page;
    this.lifetime = signal;
    this.confirming = undefined;
    // Leaving the page can take long enough to make an old size wrong.
    if (!this.saved.clearing) this.saved = { at: -Infinity };
    this.copied = "";
    this.hero = undefined;
    signal.addEventListener("abort", () => {
      if (this.lifetime !== signal) return;
      this.page = this.groups = this.hero = this.lifetime = undefined;
    }, { once: true });
    if (page.kind === "pair") {
      port.invitation(port.target);
      return;
    }
    const live = this.live = el("p", "set-live");
    live.setAttribute("role", "status");
    if (computer) {
      const head = el("header", "set-hero"), name = el("h1"), state = el("p", "set-state"), note = el("p", "set-foot");
      state.setAttribute("role", "status");
      head.append(name, state, note);
      this.hero = { name, state, note };
      this.groups = new Groups(port.target, [live, head]);
    } else this.groups = new Groups(port.target, [live]);
    this.update();
    if (focusVoice) {
      const choice = port.target.querySelector<HTMLSelectElement>('[data-section="voice"] select');
      choice?.focus({ preventScroll: true });
      choice?.scrollIntoView?.({ block: "center" });
    }
    if (root && !this.connect.busy) void this.ask("status");
  }

  private async ask(action: "status" | "signIn" | "signOut") {
    const mine = this.connect = { account: this.connect.account, ...(action !== "status" && { busy: action }) };
    if (mine.busy) this.update();
    const next = await this.port.account(action).then(account => ({ account }), (error: unknown) =>
      // What is there now is for the phone to say, whether or not that worked.
      this.port.account("status").catch(() => mine.account).then(account => ({ account, problem: accountProblem(failure(error)) })));
    if (this.connect !== mine) return;
    this.connect = next;
    this.update();
    if (action !== "status" && this.live) {
      this.live.textContent = this.connect.problem ?? (next.account?.signedIn ? "Signed in to PwrDrvr Connect" : "Signed out of PwrDrvr Connect");
    }
  }

  private connectAccount(): Section {
    const { account, busy, problem } = this.connect, on = account?.signedIn;
    return {
      key: "connect", title: "PwrDrvr Connect",
      foot: "A second way to your computers, for when Cloudflare Access has signed this iPhone out. On each computer, sign in to the same account and turn on"
        + " Settings → Experimental → Direct connections → iPhones without Cloudflare. Signing in here pairs nothing and gives no access by itself.",
      rows: [
        problem !== undefined && ["problem", { kind: "text", text: problem, tone: "warn" }],
        ["account", { kind: "fact", label: "Sign-in", value: !account ? problem ? "Unknown" : "Checking…" : on ? "Signed in" : "Not signed in", tone: on ? "ok" : "",
          note: on ? "Workspace " + account.workspace + ", since " + when(account.since) + "." : undefined }],
        ["sign", { kind: "action", label: busy === "signIn" ? "Signing in…" : busy ? "Signing out…" : on ? "Sign out of PwrDrvr Connect" : "Sign in to PwrDrvr Connect",
          disabled: !!busy || !account && problem === undefined, run: () => void this.ask(on ? "signOut" : "signIn") }],
      ],
    };
  }

  /** Ask for confirmation, or stop asking. The button that was tapped is gone, so its place takes the focus. */
  private confirm(section: "forget" | "saved", asking = true) {
    this.confirming = asking ? section : undefined;
    this.update();
    const place = this.port.target.querySelector<HTMLElement>("[data-section=" + section + "] " + (asking ? ".set-text" : ".danger"));
    if (asking) place?.setAttribute("tabindex", "-1");
    place?.focus();
    place?.scrollIntoView?.({ block: "nearest" });
  }

  /** Draw the page again with what is true now. */
  update() {
    const { page, groups, port } = this;
    if (!page || !groups || page.kind === "pair") return;
    const computers = port.computers().map(computer => this.known(computer));
    if (page.kind === "root") return groups.draw(this.root(computers));
    const computer = computers.find(({ id }) => id === page.id);
    if (computer) groups.draw(this.computer(computer));
  }

  /** Read the saved sign-in again whenever the connection has changed. */
  private known(computer: SettingsComputer): SettingsComputer {
    if (isTailnetComputer(computer.team)) return computer;
    const { id, connection } = computer;
    const asked = JSON.stringify([connection.state, connection.session?.since, connection.problem?.at]);
    let entry = this.signIns.get(id);
    if (entry?.asked !== asked) {
      // A session proves a sign-in, so a read from before it says nothing now.
      const old = connection.session && !entry?.value?.saved ? undefined : entry?.value;
      this.signIns.set(id, entry = { value: old, asked });
      const current = entry;
      void this.port.readSignIn(id).then(value => { current.value = value; }, () => { current.value = null; }).then(() => {
        if (this.signIns.get(id) === current) this.update();
      });
    }
    return { ...computer, connection: { ...connection, signIn: entry.value } };
  }

  /** The list is saved as it changes, which is also when this page is drawn. Ask again then, but not each time. */
  private readSaved() {
    const { saved } = this, now = Date.now(), waited = now - saved.at;
    if (saved.clearing || waited >= 0 && waited < 5000) return;
    saved.at = now;
    void this.port.savedSize().catch(() => null).then(size => {
      // Leaving and deleting start a new record, so an answer from before them shows nowhere.
      saved.size = size;
      this.update();
    });
  }

  private async clearSaved() {
    const signal = this.lifetime;
    this.saved = { ...this.saved, clearing: true };
    this.confirm("saved", false);
    const done = await this.port.clearSaved().then(() => true, () => false);
    // What is there now is for the phone to say, whether or not that worked.
    this.saved = { at: -Infinity };
    this.update();
    if (this.lifetime !== signal) return;
    if (!done) this.port.storageFailed();
    else if (this.live) this.live.textContent = "Saved threads deleted";
  }

  private savedThreads(): Section {
    this.readSaved();
    const { size, clearing } = this.saved, confirming = this.confirming === "saved";
    return {
      key: "saved", title: confirming ? "Delete saved threads?" : "Saved threads",
      foot: confirming ? "Pairings, sign-ins, drafts and stars stay. Lists and threads are saved again as you use them."
        : "Threads you opened, and your lists, show at once and without a connection. Up to 200 threads stay, for 30 days after this iPhone last read them.",
      rows: confirming ? [
        ["what", { kind: "text", text: "This deletes the threads and lists saved on this iPhone, for every computer. Nothing is deleted on your computers." }],
        ["yes", { kind: "action", label: "Delete saved threads", danger: true, run: () => void this.clearSaved() }],
        ["no", { kind: "action", label: "Keep saved threads", run: () => this.confirm("saved", false) }],
      ] : [
        ["size", { kind: "fact", label: "On this iPhone",
          value: clearing ? "Deleting…" : size === undefined ? "Checking…" : !size ? "Unknown"
            : (size.threads ? counted(size.threads, "thread") : "No threads") + " · " + space(size.bytes),
          note: size === null && !clearing ? "This iPhone could not read its saved threads." : undefined }],
        ["ask", { kind: "action", label: "Delete saved threads…", danger: true, disabled: clearing, run: () => this.confirm("saved") }],
      ],
    };
  }

  private choose(change: Partial<Preferences>) {
    const saved = this.port.preferences.set(change);
    this.update();
    saved.catch(() => this.port.storageFailed());
  }

  /** The button goes with the permission, so what is true now takes the focus. */
  private async askLaunch() {
    const signal = this.lifetime, asked = this.port.askLaunch!();
    this.update();
    const deleted = await asked;
    this.update();
    if (this.lifetime !== signal) return;
    if (this.live) this.live.textContent = deleted ? "Voice will ask before Full Access" : "This iPhone couldn’t delete the saved Full Access permission";
    const place = this.port.target.querySelector<HTMLElement>("[data-section=voice] .set-text");
    place?.setAttribute("tabindex", "-1");
    place?.focus();
  }

  private copy(computers: readonly SettingsComputer[]) {
    void this.port.copy(diagnostics(this.port.app, computers, id => this.port.others(id))).then(() => {
      this.copied = "Copied";
      if (this.live) this.live.textContent = "Diagnostics copied";
    }, () => { this.copied = "Couldn’t copy. Try again"; }).then(() => { this.update(); });
  }

  private copyRow(computers: readonly SettingsComputer[]) {
    return ["copy", { kind: "action", label: this.copied || "Copy diagnostics", run: () => this.copy(computers) }] as const;
  }

  private root(computers: readonly SettingsComputer[]): Section[] {
    const { port } = this, { current } = port.preferences;
    const launchable = port.launchable(), chosen = current.computer;
    const voice = current.voiceComputer, launch = port.voiceLaunch?.() ?? { scope: "ask", unsaved: false };
    const missing = voice && !computers.some(({ id }) => id === voice.id);
    const away = chosen && !launchable.some(({ id }) => id === chosen.id);
    return [{
      key: "computers", title: "Computers",
      foot: computers.length ? undefined : "Your agents and repositories stay on your computers. Pair one to see its threads here.",
      rows: [
        ...computers.map(({ id, name, connection }) => {
          const { value, tone } = status(connection, name);
          return [id, { kind: "link", label: name, note: [value, grant(connection.session?.scopes)].filter(Boolean).join(" · "), tone,
            run: () => this.show({ kind: "computer", id }) }] as const;
        }),
        ["pair", { kind: "link", label: computers.length ? "Pair another computer" : "Pair a computer", run: () => this.show({ kind: "pair" }) }],
      ],
    }, ...(computers.length ? [this.connectAccount()] : []), {
      key: "start", title: "New threads",
      foot: "Full Access is not offered as a default. A computer can still open on it, and the new thread shows that before you start.",
      rows: [
        ["computer", { kind: "choice", label: "Start on", value: chosen?.id ?? "",
          note: away ? "Not reachable now. New threads open on another computer until it is." : undefined,
          options: [["", "First available"], ...launchable.map(({ id, name }) => [id, name] as const),
            ...(away ? [[chosen.id, chosen.name] as const] : [])],
          set: id => {
            const picked = launchable.find(computer => computer.id === id) ?? (id === chosen?.id ? chosen : undefined);
            this.choose({ computer: picked && { id: picked.id, name: picked.name } });
          } }],
        ["model", { kind: "choice", label: "Model", value: current.model,
          options: [["computer", "Same as the computer"], ["recent", "Last used on iPhone"]],
          note: current.model === "recent" ? "The model, level and speed of the last thread you started here, if the computer has them."
            : "What New Chat last used there.",
          set: value => this.choose({ model: value as Preferences["model"] }) }],
        ["access", { kind: "choice", label: "Access", value: current.access,
          options: [["computer", "Same as the computer"], ["default", "Default Access"], ["auto", "Auto"]],
          set: value => this.choose({ access: value as Preferences["access"] }) }],
      ],
    }, {
      key: "messages", title: "Messages",
      rows: [
        ["delivery", { kind: "choice", label: "While a thread works", value: current.delivery, options: [["steer", "Steer"], ["queue", "Queue"]],
          note: current.delivery === "steer" ? "Your reply joins the running turn." : "Your reply waits for a turn of its own.",
          set: value => this.choose({ delivery: value as Preferences["delivery"] }) }],
        ["enter", { kind: "switch", label: "Return key sends", on: current.enter === "send",
          note: current.enter === "send" ? "Shift-Return adds a line on a keyboard that has it." : undefined,
          set: on => this.choose({ enter: on ? "send" : "line" }) }],
      ],
    }, {
      key: "reading", title: "Reading",
      rows: [
        ["opens", { kind: "choice", label: "Open the app on", value: current.opens,
          options: [["last", "Where you left off"], ...(["Threads", "Attention", "Inbox", "Reviews"] as const).map(name => [name, name] as const)],
          set: value => this.choose({ opens: value as Preferences["opens"] }) }],
        ["text", { kind: "choice", label: "Text size", value: current.text,
          options: [["system", "Same as iPhone"], ["small", "Smaller"], ["large", "Larger"], ["largest", "Largest"]],
          set: value => this.choose({ text: value as Preferences["text"] }) }],
        ["links", { kind: "switch", label: "Open web links in PwrAgent", on: current.links === "app",
          note: current.links === "app" ? "Links open in a sheet over the thread." : "Links open in your browser or their own app.",
          set: on => this.choose({ links: on ? "app" : "browser" }) }],
      ],
    }, ...(port.voice ? [{
      key: "voice", title: "Voice",
      rows: [
        (computers.length > 1 || !!voice) && ["host", { kind: "choice", label: "Start calls on", value: voice?.id ?? "",
          note: missing ? "No longer paired. Choose a computer before calling."
            : voice ? "Applies to the next call. Calls won’t switch to another computer."
              : "Prefers a connected computer that reaches the most others.",
          options: [["", "Automatic"], ...computers.map(({ id, name }) => [id, name] as const),
            ...(missing ? [[voice.id, (voice.name || "Computer") + " (not paired)"] as const] : [])],
          set: id => {
            const picked = computers.find(item => item.id === id);
            if (id && !picked) return;
            this.choose({ voiceComputer: picked && { id, name: picked.name } });
            port.voiceHostChanged?.();
          } }],
        launch.unsaved && ["unsaved", { kind: "text", tone: "warn",
          text: "A saved Full Access permission may still be on this iPhone. It is off now, but can return when the app restarts. Delete it before then." }],
        ["launch", { kind: "text", text: launch.scope === "always"
          ? "Full Access: always. Voice starts these threads without asking, on every computer this iPhone can manage. Asking again won’t change existing threads."
          : launch.scope === "call" ? "Full Access: this call. Voice starts these threads without asking until it ends. Asking again won’t change existing threads."
          : "Full Access: Asks each time. Ask for a Full Access thread during a call to choose how long to allow it." }],
        (launch.scope !== "ask" || launch.unsaved) && ["elevate", { kind: "action",
          label: launch.scope === "ask" ? "Delete saved permission" : "Ask before Full Access", run: () => void this.askLaunch() }],
        ["approve", { kind: "switch", label: "Approve by voice", on: current.voiceApproval === "voice",
          note: "Off: approvals always need a tap.", set: on => this.choose({ voiceApproval: on ? "voice" : "tap" }) }],
      ],
    } satisfies Section] : []), ...(computers.length ? [this.savedThreads()] : []), {
      key: "phone", title: "This iPhone",
      foot: "Diagnostics name your computers and their addresses. They hold no keys, sign-in tokens, messages or drafts.",
      rows: [
        ["version", { kind: "fact", label: "PwrAgent Mobile", value: port.app.version }],
        ["commit", { kind: "fact", label: "Source commit", value: port.app.commit,
          note: port.app.configuration ? port.app.configuration + " build" : undefined }],
        this.copyRow(computers),
      ],
    }];
  }

  private computer(computer: SettingsComputer): Section[] {
    const { port, hero } = this, { id, name, connection } = computer, others = port.others(id), { state, session, problem } = connection;
    const address = formatComputerAddress(computer);
    const kind = computer.team === "tailscale-direct" ? "tailscale-direct" : computer.team === "tailscale" ? "tailscale" : "cloudflare";
    const now = status(connection, name), access = signedIn(connection), needs = missing(session);
    const why = problem && explain(problem.reason, name, kind, computer.port);
    if (hero) {
      put(hero.name, name);
      put(hero.state, now.value);
      hero.state.className = "set-state " + now.tone;
      put(hero.note, now.note);
    }
    const connecting = state === "Connecting";
    const confirming = this.confirming === "forget";
    const protection: Section = isTailnetComputer(computer.team) ? {
      key: "access", title: computer.team === "tailscale-direct" ? "Direct over tailnet" : "Tailscale Serve",
      foot: "Keep Tailscale connected on this iPhone and " + name + ". Cloudflare and PwrDrvr Connect aren’t used.",
      rows: [["host", { kind: "fact", label: "Address", value: address }]],
    } : {
      key: "access", title: "Cloudflare Access",
      foot: "Cloudflare decides when you sign in again and does not tell this iPhone."
        + (access.can === "sign-out" ? " Signing out keeps the pairing and your drafts." : ""),
      rows: [
        // The phone cannot be paired with, or reach, an address without it.
        ["protected", { kind: "fact", label: "Protects this address", value: "Yes" }],
        ["team", { kind: "fact", label: "Team", value: computer.team }],
        ["signed", { kind: "fact", label: "Sign-in", value: access.value, note: access.note, tone: access.tone }],
        // It keeps its place while the Keychain is read, and with it VoiceOver's.
        connection.signIn === undefined && state !== "Sign in"
          ? ["sign", { kind: "action", label: session ? "Sign out" : "Sign in", disabled: true, run() {} }] as const
          : access.can && ["sign", access.can === "sign-in" ? { kind: "action", label: "Sign in", disabled: connecting, run: () => port.signIn(id) }
          : { kind: "action", label: "Sign out", run: () => void port.signOut(id).catch(() => port.storageFailed()) }],
      ],
    };
    // What the person has to do comes first.
    const first = state === "Sign in";
    return [...(first ? [protection] : []), {
      key: "connection", title: "Connection",
      rows: [
        // A plain request to sign in is already the headline.
        // One from before the last session did not end it.
        why && !session && problem.at >= (connection.until ?? 0) && problem.reason !== "sign-in" && ["problem", { kind: "text", text: why.what + " " + why.todo, tone: "warn" }],
        why && session && ["last", { kind: "fact", label: "Last problem", value: when(problem.at), note: why.what }],
        // What it really uses now, which can change without a new connection.
        session && ["route", { kind: "fact", label: "Route", ...route(session.way, name) }],
        ["address", { kind: "fact", label: "Address", value: address }],
        ["ids", { kind: "fact", label: "This iPhone’s ID", value: computer.phone, note: "Computer key " + computer.key }],
        // Signing in is the way back in when Access asks for it.
        state !== "Sign in" && ["reconnect", { kind: "action", label: connecting ? "Connecting…" : session ? "Reconnect" : "Try now",
          disabled: connecting, run: () => port.reconnect(id) }],
      ],
    }, ...(first ? [] : [protection]), {
      key: "may", title: "What this iPhone may do",
      foot: session ? "To change this, open Settings → Federation → PwrAgent Connect on " + name + ". Choose Revoke " + computer.phone
        + ", then pair again and choose Allow reading or Allow reading and sending." : undefined,
      rows: session ? permissions(session).map(({ label, value, allowed }) =>
        [label, { kind: "fact", label, value: allowed && value !== "Allowed" ? "Allowed" : value, note: allowed && value !== "Allowed" ? value : undefined,
          tone: allowed ? "ok" : "" }] as const)
        : [["unknown", { kind: "text", text: "Known again when this iPhone connects." }]],
    }, ...(needs.length ? [{
      key: "update", title: "Update PwrAgent",
      rows: [["needs", { kind: "text", text: "Update PwrAgent on " + name + " for " + list(needs) + ".", tone: "warn" }] as const],
    }] : []), ...(!others && !session ? [] : [{
      key: "others", title: "Other computers through " + name,
      foot: others ? "Missing one? On " + name + ", Settings → Federation → PwrAgent Connect says what each computer needs. This iPhone cannot see their app versions." : undefined,
      rows: !others ? [["unknown", { kind: "text", text: session!.connect < 3 ? "Update PwrAgent on " + name + " to see them." : "Loading…" }]]
        : !others.length ? [["none", { kind: "text", text: "None connected to it now." }]]
          : others.map(other => {
            const { value, note, tone } = remote(other.owner, session, name);
            return [other.id, { kind: "fact", label: other.name, value, note: [note, other.paired ? "Also paired with this iPhone." : ""].filter(Boolean).join(" "), tone }] as const;
          }),
    } satisfies Section]), {
      key: "more",
      rows: [
        ["threads", { kind: "action", label: "Show its threads", run: () => port.showThreads(id) }],
        this.copyRow([computer]),
      ],
    }, {
      key: "forget", title: confirming ? "Forget " + name + "?" : undefined,
      foot: confirming ? name + " keeps this iPhone in its list until you choose Revoke " + computer.phone + " there. To use it here again, pair it again." : undefined,
      rows: confirming ? [
        ["what", { kind: "text", text: ["This deletes from this iPhone:", ...forgets(name, port.kept(id), isTailnetComputer(computer.team)).map(text => "• " + text + ".")].join("\n") }],
        port.preferences.current.voiceComputer?.id === id && ["voice", { kind: "text", text: "Start calls on will return to Automatic." }],
        ["yes", { kind: "action", label: "Forget " + name, danger: true, run: () => void port.forget(id).catch(() => port.storageFailed()) }],
        ["no", { kind: "action", label: "Keep " + name, run: () => this.confirm("forget", false) }],
      ] : [["ask", { kind: "action", label: "Forget this computer…", danger: true, run: () => this.confirm("forget") }]],
    }];
  }
}
