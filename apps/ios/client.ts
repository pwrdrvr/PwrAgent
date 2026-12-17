import { fields, openViewer, tuple, type Machine, type PhoneIdentity, type ViewerSocket } from "../../packages/federation/relay/viewer";
import { check } from "../../packages/federation/src/pwf3/cbor-values";
import { connectAuthor, connectKey, hostId } from "../../packages/federation/src/connect";

type Thread = { id: string; backend: string; title: string };
type Computer = Machine & { device: string; team: string };
type Pending = { id: string; created: number; text: string; thread: Thread; device: string; host: string };
type Viewer = Awaited<ReturnType<typeof openViewer>>;
type Cursor = string | Uint8Array;

declare global {
  interface Window {
    webkit: { messageHandlers: { phone: { postMessage(body: Record<string, string>): Promise<string> } } };
    pairPhone(url: string): Promise<void>;
  }
}

function vault(action: string, slot: string, data = "") {
  return window.webkit.messageHandlers.phone.postMessage({ action, slot, data });
}

const from64 = (data: string) => Uint8Array.from(atob(data), character => character.charCodeAt(0));
const to64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
// Only Swift can open the protected WebSocket. PWF3 records cross this
// bridge in order, with one outstanding receive and a bounded send queue.
class PhoneSocket extends EventTarget implements ViewerSocket {
  readonly protocol = "pwragent-fed.v3";
  private readonly id = crypto.randomUUID();
  private sending = Promise.resolve();
  private closed = false;
  bufferedAmount = 0;

  constructor(private readonly host: Computer, private readonly signal: AbortSignal) {
    super();
    signal.addEventListener("abort", this.close, { once: true });
  }

  private call(action: string, extra: Record<string, string> = {}) {
    return window.webkit.messageHandlers.phone.postMessage({ slot: this.host.id, id: this.id, action, ...extra });
  }

  async open(interactive: boolean) {
    const state = await this.call("open", {
      host: this.host.hostname, team: this.host.team, interactive: interactive ? "yes" : "no",
    });
    return state === "ready" && !this.closed;
  }

  close = () => {
    if (this.closed) return;
    this.closed = true;
    this.signal.removeEventListener("abort", this.close);
    void this.call("close").catch(() => {});
    this.dispatchEvent(new Event("close"));
  };

  send(bytes: Uint8Array) {
    if (this.closed || bytes.length > 65559 || this.bufferedAmount + bytes.length > 262144) return this.close();
    this.bufferedAmount += bytes.length;
    this.sending = this.sending.then(async () => {
      if (!this.closed) await this.call("send", { data: to64(bytes) });
      this.bufferedAmount -= bytes.length;
    }).catch(this.close);
    if (!this.reading) void this.receive();
  }

  private reading = false;
  private async receive() {
    this.reading = true;
    try {
      while (!this.closed) {
        const data = from64(await this.call("next")).buffer;
        if (!this.closed) this.dispatchEvent(new MessageEvent("message", { data }));
      }
    } catch { this.close(); }
  }
}

const token = (base64: string) => base64.replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
const byId = (id: string) => document.getElementById(id)!;
const content = byId("main");
const status = byId("status");
const back = byId("back");
const refresh = byId("refresh");
const footer = document.querySelector("footer")!;
const editor = document.querySelector("textarea")!;
const send = byId("send") as HTMLButtonElement;
const receipt = byId("receipt");
const title = byId("title");
let computers: Computer[] = [];
let lifetime = new AbortController();
let signingIn: AbortSignal | undefined;
let rejoin: (() => void) | undefined;
const drafts = new Map<string, string>();

function element<K extends keyof HTMLElementTagNameMap>(name: K, text: string, style = "") {
  const node = document.createElement(name);
  node.textContent = text;
  node.className = style;
  return node;
}

function button(text: string, run: () => void, style = "") {
  const node = element("button", text, style);
  node.onclick = run;
  return node;
}

function begin(name: string, previous?: () => void) {
  lifetime.abort();
  lifetime = new AbortController();
  rejoin = undefined;
  content.replaceChildren();
  title.textContent = name;
  status.textContent = "";
  back.hidden = !previous;
  back.onclick = previous ?? null;
  refresh.hidden = footer.hidden = true;
  send.disabled = true;
  receipt.replaceChildren();
  editor.value = "";
  return lifetime.signal;
}

async function remember(next: Computer[]) {
  await vault("write", "hosts", JSON.stringify(next));
  computers = next;
}

function home() {
  const signal = begin("PwrAgent");
  content.append(element("h1", "Computers"));
  for (const host of computers) {
    const row = element("div", "", "row");
    const choose = button(host.label, () => connect(host));
    choose.append(element("small", host.device.slice(0, 8) + " · " + host.hostname));
    const forget = async () => {
      await remember(computers.filter(item => item.id !== host.id));
      await vault("forget", host.id);
      if (!signal.aborted) home();
    };
    const remove = button("Forget", () => {
      row.replaceChildren(button("Cancel", home),
        button("Forget and clear pending reply", () => void forget().catch(storageFailure)));
    });
    row.append(choose, remove);
    content.append(row);
  }
  content.append(element("p", "On your computer, open Settings → Federation → PwrAgent Connect → Pair iPhone. Scan the QR code with your iPhone Camera."));
  const url = element("input", "");
  url.placeholder = "Or paste a pairing link";
  url.setAttribute("aria-label", "Pairing link");
  url.autocapitalize = "none";
  url.autocomplete = "off";
  content.append(url, button("Review link", () => void window.pairPhone(url.value.trim())));
}

function storageFailure() {
  status.textContent = "Couldn’t access device storage. Unlock your iPhone and try again.";
}

const loaded = vault("read", "hosts").then(value => {
  computers = JSON.parse(value || "[]") as Computer[];
  home();
});
void loaded.catch(storageFailure);

window.pairPhone = async link => {
  await loaded;
  try {
    const url = new URL(link);
    check(link.length <= 2048 && url.protocol === "pwragent-mobile:" && url.host === "pair");
    const get = (name: string) => url.searchParams.get(name) ?? "";
    const id = get("id"), key = get("key"), nonce = get("nonce"), hostname = get("host");
    const expires = Number(get("expires"));
    check(hostId.test(id) && connectKey.test(key) && /^[\w-]{32}$/.test(nonce));
    const team = get("team");
    check(get("access") === "oauth" && /^[a-z0-9-]+\.cloudflareaccess\.com$/.test(team));
    check(hostname.length <= 253
      && /^(?:[a-z0-9-]+\.)+[a-z]{2,63}$/.test(hostname));
    check(expires > Date.now() && expires <= Date.now() + 600000);
    const previous = computers.find(item => item.id === id);
    check(!previous || (previous.key === key && previous.hostname === hostname && previous.team === team));
    check(!!previous || computers.length < 32);
    const label = get("name").slice(0, 64) || hostname;
    const signal = begin("Pair computer", home);
    const pair = async () => {
      const device = token(await vault("public", id));
      const digest = await crypto.subtle.digest("SHA-256",
        new TextEncoder().encode("PwrAgent pairing v3/" + nonce + "/" + device));
      const code = Array.from(new Uint8Array(digest).slice(0, 4), b => b.toString(16).padStart(2, "0")).join("").toUpperCase();
      if (signal.aborted) return;
      const host = { id, key, hostname, team, device, label, protocol: 3, provisioned: true };
      connect(host, undefined, { expires, nonce, code });
    };
    content.append(element("h1", label), element("p", hostname),
      element("p", "Sign in through Cloudflare Access, then compare the code on both screens."),
      button("Sign in and pair", () => void pair().catch(storageFailure), "primary"));
  } catch {
    status.textContent = "Invalid, expired or changed link. Scan a new code on your computer.";
  }
};

function connect(host: Computer, selected?: Thread, invite?: { expires: number; nonce: string; code: string }) {
  const signal = begin(host.label, home);
  let viewer: Viewer | undefined;
  let revision = 0, attempts = 0, loading = false, dirty = false, submitting = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let update: ReturnType<typeof setTimeout> | undefined;
  let pending: Pending | undefined;
  let resolving = false, stale = false;
  let pairing = invite;
  const displayed = new Set<string>();
  let more: HTMLButtonElement | undefined;
  const draftKey = (thread: Thread) => JSON.stringify([host.id, thread.backend, thread.id]);
  const same = (thread: Thread) => selected && draftKey(thread) === draftKey(selected);
  if (invite) content.append(element("h1", "Compare on your computer"), element("code", invite.code),
    element("p", "Approve this iPhone only if the codes match."));
  signal.addEventListener("abort", () => { clearTimeout(retry); clearTimeout(update); });
  rejoin = () => connect(host, selected, pairing);
  const online = () => { status.textContent = "Encrypted · " + host.label; };

  function showPending(outcome?: "failed" | "cancelled") {
    if (!pending) return;
    resolving = false;
    send.disabled = true;
    const label = outcome ? "Turn " + outcome : "Unconfirmed reply";
    receipt.replaceChildren(element("span", label + " · " + pending.thread.title),
      button("Check delivery", () => void checkDelivery()),
      button("Resolve", () => resolvePending(outcome)));
  }

  function resolvePending(outcome?: "failed" | "cancelled") {
    const item = pending;
    if (submitting || !item) return;
    resolving = true;
    const original = element("textarea", "");
    original.readOnly = true;
    original.value = item.text;
    original.setAttribute("aria-label", "Original reply");
    const key = draftKey(item.thread);
    const hasDraft = () => drafts.get(key) || (same(item.thread) && editor.value);
    const resolve = async (restore: boolean) => {
      if (signal.aborted || submitting || pending !== item) return;
      if (restore) {
        // A newer draft belongs to the operator. Keep both texts available.
        if (hasDraft()) return resolvePending(outcome);
        drafts.set(key, item.text);
        if (same(item.thread)) editor.value = item.text;
      }
      submitting = true;
      try {
        await finish(item, restore ? "Draft restored. Check the thread before sending again." : "Receipt cleared");
      } catch { storageFailure(); }
      finally { submitting = false; }
    };
    const warning = outcome ? "Turn " + outcome + "." : "This reply may have arrived.";
    receipt.replaceChildren(element("span", warning + " Check the thread before resending."), original,
      button("Back", () => showPending(outcome)));
    if (!hasDraft()) {
      receipt.append(button("Restore draft", () => void resolve(true)));
    } else receipt.append(element("span", "Copy the original above to keep your newer draft."));
    receipt.append(button("Clear local receipt", () => void resolve(false)));
  }

  async function finish(item: Pending, message: string) {
    if (signal.aborted || pending !== item) return;
    await vault("write", host.id, "");
    if (signal.aborted) return;
    pending = undefined;
    resolving = false;
    receipt.textContent = message;
    send.disabled = stale;
  }

  async function checkDelivery(submit = false) {
    const item = pending;
    if (!item || submitting || resolving || !viewer || signal.aborted) return;
    submitting = true;
    send.disabled = true;
    receipt.textContent = submit ? "Sending…" : "Checking delivery…";
    try {
      check(item.device === host.device && item.host === host.id);
      if (submit) {
        await vault("write", host.id, JSON.stringify(item));
        if (signal.aborted) return;
        const key = draftKey(item.thread);
        if (drafts.get(key) === item.text) drafts.delete(key);
        if (same(item.thread) && editor.value === item.text) editor.value = "";
      }
      const result = await viewer.read(submit ? "thread.reply" : "thread.receipt",
        tuple(item.thread.id, item.thread.backend, item.id, submit ? item.created : undefined, submit ? item.text : undefined));
      if (signal.aborted) return;
      check(result.get(3) === item.id);
      const state = result.get(1), outcome = result.get(2);
      if (state === "completed" && (outcome === "failed" || outcome === "cancelled")) {
        if (drafts.get(draftKey(item.thread))) return showPending(outcome);
        drafts.set(draftKey(item.thread), item.text);
        if (same(item.thread) && !editor.value) editor.value = item.text;
        await finish(item, "Turn " + outcome + ". Check the thread before resending.");
      } else if (state === "dispatched" || state === "completed") {
        await finish(item, state === "completed" ? "Completed" : "Sent");
      } else if (state === "accepted" && result.get(4) === "queued") {
        receipt.replaceChildren(element("span", "Queued on computer"), button("Check delivery", () => void checkDelivery()));
      } else showPending();
    } catch {
      if (!signal.aborted) showPending();
    } finally { submitting = false; }
  }

  function clearUpdate() {
    clearTimeout(update);
    update = undefined;
  }

  function clearPage() {
    displayed.clear();
    more = undefined;
    content.replaceChildren();
  }

  function select(thread?: Thread) {
    revision++;
    clearUpdate();
    selected = thread;
    clearPage();
    title.textContent = thread?.title ?? host.label;
    back.onclick = thread ? () => select() : home;
    editor.value = thread ? drafts.get(draftKey(thread)) ?? "" : "";
    footer.hidden = true;
    void load();
  }

  editor.oninput = () => { if (selected) drafts.set(draftKey(selected), editor.value); };
  send.onclick = () => {
    if (!viewer || !selected || stale || pending || submitting || !editor.value.trim() || signal.aborted) return;
    if (new TextEncoder().encode(editor.value).length > 16384) {
      receipt.textContent = "Your message exceeds 16 KiB.";
      return;
    }
    pending = { id: crypto.randomUUID(), created: Date.now(), text: editor.value,
      thread: selected, device: host.device, host: host.id };
    void checkDelivery(true);
  };

  async function load(cursor?: Cursor) {
    if (signal.aborted || !viewer) return;
    if (loading) {
      // A second tap on the in-flight cursor must not reset paged history.
      if (!cursor) dirty = true;
      return;
    }
    if (!cursor) clearUpdate();
    loading = true;
    dirty = false;
    const version = ++revision;
    const thread = selected;
    const wasBottom = content.scrollHeight - content.scrollTop - content.clientHeight < 70;
    const top = content.scrollTop, height = content.scrollHeight;
    try {
      const page = thread
        ? await viewer.read("thread.readPage", tuple(thread.id, thread.backend, cursor))
        : await viewer.read("navigation.read", tuple(1, null, cursor, 50));
      if (signal.aborted || revision !== version) return;
      const rows = page.get(thread ? 1 : 6);
      check(Array.isArray(rows));
      if (thread && page.has(4)) title.textContent = thread.title = String(page.get(4) || "Untitled thread");
      const incoming = rows.map(item => {
        const row = fields(item);
        if (thread) {
          const role = String(row.get(2));
          const node = element("article", "", role === "user" ? "user" : "");
          node.append(element("small", connectAuthor(role, row.get(4))), document.createTextNode(String(row.get(3))));
          node.dataset.key = String(row.get(1));
          return node;
        }
        const id = String(row.get(1)), backend = String(row.get(17)), name = String(row.get(4) || "Untitled thread");
        const node = button(name, () => select({ id, backend, title: name }), "thread");
        node.dataset.key = JSON.stringify([id, backend]);
        node.append(element("small", backend));
        return node;
      });
      // A cursor extends the current view. Never detach or walk all the
      // previously displayed nodes just to add one page.
      if (!cursor) clearPage();
      more?.remove();
      more = undefined;
      const pageNodes = document.createDocumentFragment();
      for (const node of incoming) {
        const key = node.dataset.key!;
        if (displayed.has(key)) continue;
        displayed.add(key);
        pageNodes.append(node);
      }
      if (thread) content.prepend(pageNodes);
      else content.append(pageNodes);
      if (!displayed.size) content.append(element("p", thread ? "No messages yet." : "No local threads."));
      const next = page.get(thread ? 2 : 7) as Cursor | undefined;
      if (next) {
        more = button(thread ? "Earlier messages" : "More threads", () => void load(next));
        if (thread) content.prepend(more); else content.append(more);
      }
      footer.hidden = !thread || page.get(3) !== true;
      if (!cursor && !dirty) stale = false;
      send.disabled = stale || !!pending;
      if (thread && cursor) content.scrollTop = top + content.scrollHeight - height;
      else if (thread && wasBottom) content.scrollTop = content.scrollHeight;
      else content.scrollTop = top;
      if (!footer.hidden && pending) void checkDelivery();
      if (stale) status.textContent = "New activity · Refresh for latest";
      else online();
    } catch {
      if (!signal.aborted && version === revision) status.textContent = "Unable to read this page. Try refreshing.";
    } finally {
      loading = false;
      if (dirty) changed();
    }
  }

  function changed() {
    if (selected) {
      stale = true;
      send.disabled = true;
    }
    if (loading) { dirty = true; return; }
    // Coalesce from the first event. A busy owner may never be quiet for 400 ms.
    if (update !== undefined) return;
    update = setTimeout(() => {
      update = undefined;
      if (content.scrollHeight - content.scrollTop - content.clientHeight > 100) {
        status.textContent = "New activity · Refresh for latest";
      } else void load();
    }, 400);
  }
  refresh.onclick = () => void load();
  function offline() {
    // A failed Keychain read can close the socket and also reject dial().
    if (signal.aborted || retry !== undefined) return;
    clearUpdate();
    revision++;
    viewer = undefined;
    footer.hidden = refresh.hidden = true;
    if (!pairing) clearPage();
    status.textContent = pairing ? "Waiting for approval…" : "Offline · Reconnecting…";
    retry = setTimeout(() => {
      retry = undefined;
      void dial();
    }, pairing ? 1500 : Math.min(30000, 1000 * 2 ** Math.min(5, attempts)));
  }
  function signInRequired() {
    if (signal.aborted) return;
    status.textContent = "Cloudflare sign-in required";
    content.replaceChildren(element("p", host.hostname), button("Sign in", () => {
      content.replaceChildren();
      if (pairing) content.append(element("h1", "Compare on your computer"), element("code", pairing.code));
      void dial(true);
    }, "primary"));
  }
  async function dial(interactive = false) {
    if (signal.aborted) return;
    if (pairing && Date.now() >= pairing.expires) {
      status.textContent = "Pairing expired. Scan a new code.";
      return;
    }
    if (!host.team) {
      status.textContent = "This link needs Cloudflare Access. Forget this computer and pair again.";
      return;
    }
    const socket = new PhoneSocket(host, signal);
    try {
      const key = await vault("public", host.id);
      check(token(key) === host.device);
      if (signal.aborted) return;
      status.textContent = "Connecting through Cloudflare Access…";
      if (interactive) signingIn = signal;
      const ready = await socket.open(interactive).finally(() => {
        if (signingIn === signal) signingIn = undefined;
      });
      if (!ready) {
        socket.close();
        signInRequired();
        return;
      }
      if (pairing && Date.now() >= pairing.expires) {
        socket.close();
        status.textContent = "Pairing expired. Scan a new code.";
        return;
      }
      const identity: PhoneIdentity = {
        socket,
        key: from64(key),
        sign: async data => from64(await vault("sign", host.id, to64(data))),
        pairingNonce: attempts++ % 4 === 0 ? pairing?.nonce : undefined,
      };
      if (signal.aborted) return;
      viewer = await openViewer(host, identity, signal, changed, offline);
      if (signal.aborted) return;
      if (pairing) {
        await remember([...computers.filter(item => item.id !== host.id), host]);
        pairing = undefined;
      }
      pending = JSON.parse(await vault("read", host.id) || "null") ?? undefined;
      if (signal.aborted || !viewer) return;
      if (pending) showPending();
      send.disabled = !!pending;
      attempts = 0;
      refresh.hidden = false;
      online();
      select(selected ?? pending?.thread);
    } catch {
      socket.close();
      if (!signal.aborted) {
        if (interactive && attempts === 0) signInRequired();
        else offline();
      }
    }
  }
  status.textContent = "Connecting…";
  void dial(true);
}

document.addEventListener("visibilitychange", () => {
  // The system sign-in sheet can briefly background the bundled page.
  if (document.hidden && rejoin && signingIn !== lifetime.signal) lifetime.abort();
  else if (!document.hidden && lifetime.signal.aborted) rejoin?.();
});
