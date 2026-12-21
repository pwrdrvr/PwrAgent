import { check } from "../src/pwf3/cbor-values";
import { connectAuthor } from "../src/connect";
import { deviceId, fields, inventory, readHistory, selectedRow, transcriptItems, openViewer, ReadError, type Machine } from "./viewer";

const byId = (id: string) => document.getElementById(id)!;
const button = (id: string) => byId(id) as HTMLButtonElement;
const content = byId("content");
const title = byId("title");
const status = byId("status");
const more = button("more");
const refresh = button("refresh");
const update = button("update");
const back = button("back");
const logout = button("logout");
const channel = new BroadcastChannel("connect-account");
let account: string;
let email: string;
let pair: CryptoKeyPair;
let key: string;
let current = new AbortController();
let display = 0;
let signedOut = false;

function element<K extends keyof HTMLElementTagNameMap>(tag: K, text = "") {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
}

function action(text: string, fn: () => void) {
  const node = element("button", text);
  node.onclick = fn;
  return node;
}

function reset(name: string) {
  display++;
  title.textContent = name;
  title.focus();
  content.replaceChildren();
  more.hidden = update.hidden = true;
  more.disabled = false;
  scrollTo(0, 0);
}

function begin(name: string) {
  current.abort();
  current = new AbortController();
  reset(name);
  return current.signal;
}

async function api<T>(path: string, body?: object, signal = current.signal): Promise<T> {
  const response = await fetch("/api/" + path, {
    method: body ? "POST" : "GET",
    headers: body ? { "Content-Type": "application/json" } : {},
    body: body ? JSON.stringify({ ...body, account }) : undefined,
    redirect: "error", cache: "no-store", signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
  });
  if (!response.ok) throw new Error("Account request declined");
  const data = await response.json();
  signal.throwIfAborted();
  return data;
}

// Generate outside the transaction. Concurrent first visits use a serialized
// read/write transaction to pick a single non-extractable key per account.
async function identity() {
  const candidate = await crypto.subtle.generateKey("Ed25519", false, ["sign", "verify"]) as CryptoKeyPair;
  return new Promise<CryptoKeyPair>((resolve, reject) => {
    const open = indexedDB.open("pwragent-connect", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("identities");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction("identities", "readwrite");
      const store = tx.objectStore("identities");
      const read = store.get(account);
      read.onsuccess = () => { if (!read.result) store.add(candidate, account); };
      tx.oncomplete = () => resolve(read.result ?? candidate);
      tx.onabort = () => reject(tx.error);
      db.close();
    };
  });
}

function stop() {
  signedOut = true;
  begin("Session ended");
  refresh.hidden = back.hidden = true;
  status.textContent = "Sign in again to check your account and device access.";
  content.append(action("Sign in", () => location.reload()));
}

channel.onmessage = event => { if (event.data === account) stop(); };
logout.onclick = async () => {
  stop();
  channel.postMessage(account);
  if (key) await api("release", { key }).catch(() => {});
  location.replace("/cdn-cgi/access/logout");
};
window.addEventListener("pagehide", stop);
window.addEventListener("pageshow", event => { if (event.persisted) location.reload(); });

interface Thread { title: string; backend: string; id: string }
type Viewer = Awaited<ReturnType<typeof openViewer>>;

function displayHost(host: Machine) {
  const signal = begin(host.label);
  back.hidden = false;
  back.onclick = list;
  const slot = "connect-pin/" + account + "/" + host.id;
  const pin = localStorage.getItem(slot);
  if (pin && pin !== host.key) {
    status.textContent = "Computer identity changed. Unlink and sign in again on the computer.";
    return;
  }
  localStorage.setItem(slot, host.key);
  let viewer: Viewer | undefined;
  let selected: Thread | undefined;
  let attempts = 0;
  let retry: ReturnType<typeof setTimeout>;
  let renewal: ReturnType<typeof setTimeout>;
  let stale: ReturnType<typeof setTimeout>;
  let recovery: ReturnType<typeof setTimeout> | undefined;
  let latest = false;
  signal.addEventListener("abort", () => {
    clearTimeout(recovery);
    clearTimeout(retry);
    clearTimeout(renewal);
    clearTimeout(stale);
  });

  // Page one can span many screens. A background refresh is safe only
  // while following the tail, and never while using a paging control.
  const following = () => latest && document.activeElement !== more && document.activeElement !== update
    && window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 2;

  async function load(next?: Uint8Array | string, background = false) {
    if (!viewer || signal.aborted) return;
    clearTimeout(recovery);
    recovery = undefined;
    latest = !next;
    if (!next && !background) reset(selected?.title ?? host.label);
    const generation = ++display;
    const thread = selected;
    if (!background) {
      more.disabled = true;
      status.textContent = "Reading from " + host.label + "…";
    }
    try {
      const [header, page] = await Promise.all([
        thread && !next ? selectedRow(viewer, thread, "compact") : undefined,
        thread ? readHistory(viewer, thread, next)
          : viewer.read("collection.read", inventory(next)),
      ]);
      if (generation !== display) return;
      if (background && !following()) {
        update.hidden = false;
        return;
      }
      const rows = thread ? transcriptItems(page.get(1)) : page.get(6);
      check(Array.isArray(rows));
      if (thread && header) title.textContent = thread.title = String(header.get(4) || "Untitled thread");
      const fragment = new DocumentFragment();
      const messages = new Map<string, HTMLElement>();
      for (const item of rows) {
        const row = fields(item);
        if (thread) {
          const role = String(row.get(2));
          const article = element("article");
          if (role === "user") article.className = "user";
          const text = element("p", String(row.get(3)));
          if (role === "assistant") messages.set(String(row.get(1)), text);
          article.append(element("strong", connectAuthor(role, row.get(4))), text);
          fragment.append(article);
        } else {
          const id = row.get(1), backend = row.get(17);
          check(typeof id === "string" && typeof backend === "string");
          const name = String(row.get(4) || "Untitled thread");
          const rowButton = action(name, () => {
            selected = { title: name, backend, id };
            back.onclick = () => { selected = undefined; back.onclick = list; void load(); };
            void load();
          });
          rowButton.append(element("small", backend));
          fragment.append(rowButton);
        }
      }
      const previous = content.firstElementChild;
      if (background) content.replaceChildren(fragment);
      else if (thread) content.prepend(fragment);
      else content.append(fragment);
      if (!content.childElementCount) content.append(element("p", thread ? "No messages yet." : "No local threads."));
      if (thread && !next) viewer.followText(page, (id, text, fresh) => {
        if (selected !== thread || signal.aborted) return false;
        let target = messages.get(id);
        if (fresh) {
          if (!rows.length && !messages.size) content.replaceChildren();
          const article = element("article");
          target = element("p");
          messages.set(id, target);
          article.append(element("strong", connectAuthor("assistant", "message")), target);
          content.append(article);
        }
        if (!target) return false;
        target.append(text);
        return true;
      });
      const cursor = page.get(thread ? 2 : 7);
      more.hidden = !cursor;
      more.disabled = false;
      more.textContent = thread ? "Earlier messages" : "More threads";
      more.onclick = () => void load(cursor as string | Uint8Array);
      status.textContent = "Connected · Read only";
      if (background) scrollTo(0, document.documentElement.scrollHeight);
      else if (thread && previous) previous.scrollIntoView({ block: "end" });
    } catch (error) {
      if (generation !== display) return;
      if (background) update.hidden = false;
      status.textContent = error instanceof ReadError ? "The computer declined this read. Try refreshing."
        : "Could not load this page.";
      more.disabled = false;
    }
  }

  const renew = async () => {
    const label = /Android|iPhone|iPad/i.test(navigator.userAgent) ? "Mobile browser" : "Web browser";
    const result = await api<{ until: number }>("activate", { key, label }, signal);
    clearTimeout(stale);
    stale = setTimeout(stop, Math.max(0, result.until - Date.now()));
    renewal = setTimeout(() => { void renew().catch(() => { if (!signal.aborted) stop(); }); }, 60000);
  };
  const offline = () => {
    if (signal.aborted) return;
    viewer = undefined;
    reset(selected?.title ?? host.label);
    status.textContent = "Computer offline · Reconnecting…";
    retry = setTimeout(() => void dial(), Math.min(30000, 1000 * 2 ** Math.min(5, attempts++)));
  };
  async function dial() {
    if (signal.aborted) return;
    status.textContent = "Connecting to " + host.label + "…";
    try {
      viewer = await openViewer(host, pair, signal, refreshThread => {
        if (!refreshThread || !selected || !following()) {
          update.hidden = false;
          return;
        }
        // The reader may scroll away during the delay or the owner read.
        recovery ??= setTimeout(() => {
          recovery = undefined;
          if (following()) void load(undefined, true);
          else update.hidden = false;
        }, 400);
      }, offline,
        (_scopes, close) => close());
      attempts = 0;
      await load();
    } catch { offline(); }
  }
  update.onclick = refresh.onclick = () => { if (viewer) void load(); else displayHost(host); };
  status.textContent = "Authorizing this device…";
  void renew().then(dial).catch(() => { if (!signal.aborted) stop(); });
}

async function list() {
  if (signedOut) return;
  const signal = begin("Computers");
  back.hidden = true;
  refresh.hidden = false;
  refresh.onclick = list;
  status.textContent = "Finding your computers…";
  const manage = (label: string, verb: string, operation: string, params: object) => {
    const row = element("div");
    row.className = "row";
    row.append(element("span", label), action(verb, async () => {
      if (!confirm(verb + " " + label + "?")) return;
      try {
        await api(operation, params, signal);
        if (operation === "revoke" && "key" in params && params.key === key) {
          channel.postMessage(account);
          stop();
        } else await list();
      } catch {
        if (!signal.aborted) status.textContent = "Could not make that change. Refresh to check.";
      }
    }));
    content.append(row);
  };
  try {
    const { hosts, devices } = await api<{ hosts: Machine[]; devices: { label: string; key: string }[] }>("list", {}, signal);
    status.textContent = email;
    for (const host of hosts) {
      const item = action(host.label, () => displayHost(host));
      item.disabled = !host.provisioned;
      item.append(element("small", host.provisioned ? "View threads" : "Setting up…"));
      content.append(item);
    }
    if (!hosts.length) content.append(element("p", "On your computer, open Settings → Federation and sign in to PwrAgent Connect with this account."));
    if (devices.length || hosts.length) content.append(element("h2", "Manage access"));
    for (const device of devices) {
      const label = device.key === key ? "This browser" : device.label + " · " + device.key.slice(0, 8);
      manage(label, "Revoke", "revoke", { key: device.key });
    }
    for (const host of hosts) manage(host.label, "Unlink", "remove", { host: host.id });
  } catch { if (!signal.aborted) stop(); }
}

async function start() {
  const user = await api<{ account: string; email: string }>("me");
  account = user.account;
  email = user.email;
  pair = await identity();
  key = await deviceId(pair);
  await list();
}

void start().catch(() => {
  if (!signedOut) status.textContent = "Sign-in failed. Use a current browser with site storage enabled and reload.";
});
