import { WireErrorCode } from "../../packages/shared/src/contracts/pwf3";
import {
  connectActionsVersion, connectImageVersion, connectInboxVersion, connectLaunchVersion, connectLinkVersion, connectSteerVersion,
} from "../../packages/federation/src/pwf3-transport/connect-route";
import type { Way } from "./carriers";
import type { RemoteOwner } from "./gateway";

export type ConnectionState = "Connecting" | "Catching up" | "Live" | "Offline" | "Sign in" | "Identity changed"
  | "Storage unavailable" | "Access removed";

/** The last time a connection ended or failed, in this run of the app. */
export type Problem = { at: number; reason: string };

/** What the Keychain says of a saved sign-in. Only Swift can read it. */
export type SavedSignIn = { saved: boolean; since?: number };

/** This iPhone's account at PwrDrvr Connect. */
export type ConnectAccount = { signedIn: false } | { signedIn: true; workspace: string; since: number };

/** What this phone knows of one paired computer. Nothing here is a guess. */
export type Connection = {
  state: ConnectionState;
  /** There is an authenticated session right now. */
  session?: {
    since: number;
    /** What carries it now. */
    way: Way;
    scopes: number;
    /** The CONNECT version both ends speak. */
    connect: number;
    navigation: number;
  };
  /** When the last session ended. */
  until?: number;
  problem?: Problem;
  /** Absent while it is being read, and null when it could not be. */
  signIn?: SavedSignIn | null;
};

/** One word or two for a failure, from Swift or from the protocol. It holds no address, token or name. */
export function failure(error: unknown): string {
  if (error && typeof error === "object" && "code" in error && typeof error.code === "number") {
    const { code } = error;
    return "wire-" + (Object.entries(WireErrorCode).find(([, value]) => value === code)?.[0] ?? code);
  }
  const text = error instanceof Error ? error.message : error;
  if (text === "Could not authenticate computer") return "handshake";
  return typeof text === "string" && /^access:[a-z0-9-]{1,32}$/.test(text) ? text.slice(7) : "ended";
}

/** What happened, and what a person can do about it. */
export function explain(reason: string, name: string, kind: "cloudflare" | "tailscale" | "tailscale-direct" = "cloudflare", port?: number): { what: string; todo: string } {
  const status = /^http-(\d+)$/.exec(reason)?.[1];
  const awake = "Make sure " + name + " is awake and PwrAgent is open on it.";
  const tailnet = kind === "tailscale" || kind === "tailscale-direct";
  if (status) {
    if (kind === "tailscale" && Number(status) >= 500) {
      return { what: "Tailscale Serve couldn’t reach PwrAgent on " + name + ".",
        todo: "Open PwrAgent there." };
    }
    // 502 to 504 and 52x to 530 are Cloudflare speaking for a tunnel that is down.
    if (Number(status) >= 500) {
      return { what: "Cloudflare could not reach " + name + " (error " + status + ").",
        todo: awake + " There, Settings → Federation → PwrAgent Connect should say Online." };
    }
    return { what: "The address answered with error " + status + ".",
      todo: "On " + name + ", check Settings → Federation → PwrAgent Connect." };
  }
  switch (reason) {
    case "no-internet": return { what: "This iPhone was offline.", todo: "Check Wi-Fi or cellular data." };
    case "timeout":
    case "wire-ERR_DEADLINE_EXCEEDED": return tailnet
      ? { what: name + " didn’t answer over Tailscale.", todo: "Check that Tailscale is connected on both and " + name + " is awake." }
      : { what: name + " did not answer in time.", todo: awake };
    case "no-address": return tailnet
      ? { what: "This iPhone couldn’t find " + name + " on your tailnet.",
        todo: "Open Tailscale, connect to the same tailnet and turn on Use Tailscale DNS." }
      : { what: "This iPhone could not look up the address.",
        todo: "Check your internet connection. If it works, the address may have changed on " + name + "." };
    case "unreachable": return tailnet
      ? { what: name + " didn’t answer over Tailscale.", todo: "Check that Tailscale is connected on both and " + name + " is awake." }
      : { what: "The network dropped the connection.", todo: "Try again, or try another network." };
    case "refused": return kind === "tailscale-direct"
      ? { what: name + " isn’t accepting connections" + (port ? " on port " + port : "") + ".",
        todo: "Open PwrAgent there and check Settings → Federation → PwrAgent Connect." }
      : { what: name + " refused the connection.", todo: awake };
    case "tls": return kind === "tailscale"
      ? { what: "The HTTPS certificate for " + name + " wasn’t accepted.",
        todo: "Check HTTPS certificates in your tailnet’s DNS settings." }
      : { what: "A secure connection could not be made.",
        todo: "Some networks inspect traffic. Try another one, or turn off a VPN." };
    // Cloudflare let the phone through, and the computer closed the door.
    case "handshake": return tailnet
      ? { what: name + " didn’t accept the connection.",
        todo: "Check that PwrAgent Connect there says Online and lists this iPhone." }
      : { what: name + " did not answer this iPhone after the sign-in.",
        todo: "On " + name + ", check that Settings → Federation → PwrAgent Connect says Online and still lists this iPhone."
          + " If it does, install matching PwrAgent versions on both." };
    case "sign-in": return { what: "Cloudflare Access asked for a new sign-in.", todo: "Sign in to reconnect." };
    case "cancelled": return { what: "The sign-in was not finished.", todo: "Choose Sign in to try again." };
    case "connect-offline": return { what: name + " is not online at PwrDrvr Connect.", todo: awake };
    case "connect-no-answer": return { what: name + " did not answer through PwrDrvr Connect in time.", todo: awake };
    case "connect-limit": return { what: "PwrDrvr Connect allows no more connections for now.",
      todo: "Sign in to Cloudflare Access, or wait a few minutes." };
    case "connect-waiting": return { what: "This iPhone made many connections through PwrDrvr Connect, which limits them.",
      todo: "PwrAgent tries again by itself in a minute or two. Signing in to Cloudflare Access is sooner." };
    case "connect-failed": return { what: "PwrDrvr Connect could not make the connection.",
      todo: "PwrAgent tries again by itself. You can also sign in to Cloudflare Access." };
    case "failed": return tailnet
      ? { what: name + " didn’t accept the connection.",
        todo: "Check that PwrAgent Connect there says Online and lists this iPhone." }
      : { what: "The connection could not be made.", todo: awake };
    case "identity": return { what: "This iPhone’s key no longer matches the one " + name + " approved.",
      todo: "Forget " + name + " here, then pair it again." };
    case "storage": return { what: "This iPhone could not read its saved keys.",
      todo: "Unlock the iPhone. PwrAgent tries again by itself." };
    case "wire-ERR_SCOPE_DENIED":
    case "wire-ERR_AUTH_FAILED":
    case "wire-ERR_PEER_REVOKED": return { what: name + " refused this iPhone.",
      todo: "Forget " + name + " here, then pair it again if you still want access." };
    default: return { what: "The connection ended.", todo: "PwrAgent tries again by itself. " + awake };
  }
}

/** Why signing in to PwrDrvr Connect, or out of it, did not work. */
export function accountProblem(reason: string) {
  switch (reason) {
    case "cancelled": return "The sign-in was not finished.";
    case "connect-denied": return "The sign-in was refused in the browser.";
    case "storage": return "This iPhone could not read its saved sign-in. Unlock it and try again.";
    case "no-internet": return "This iPhone is offline. Check Wi-Fi or cellular data.";
    default: return "PwrDrvr Connect did not answer. Check your connection and try again.";
  }
}

export type Tone = "ok" | "warn" | "";
export type Fact = { value: string; note?: string; tone: Tone };

const day = 86400000;
/** A time as a person says it: only the hour today, and the date before that. */
export function when(at: number, now = Date.now()) {
  const date = new Date(at), today = new Date(now).toDateString() === date.toDateString();
  const time = date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  if (today) return time;
  return date.toLocaleDateString(undefined, { day: "numeric", month: "short", ...(now - at > 300 * day && { year: "numeric" }) }) + ", " + time;
}

/** What carries a session now, by the name that Settings and the copied facts use. */
export function route(way: Way, name = "the computer"): Fact {
  switch (way) {
    case "tailscale-direct": return { value: "Direct over tailnet", note: "Straight to " + name + " through Tailscale.", tone: "" };
    case "tailscale": return { value: "Tailscale Serve", note: "Through Tailscale’s HTTPS address.", tone: "" };
    case "cloudflare": return { value: "Cloudflare", tone: "" };
    case "relay": return { value: "Connect relay", note: "PwrDrvr Connect passes on data that it cannot read.", tone: "" };
    case "direct-lan": return { value: "Direct QUIC", note: "Straight to " + name + " on the same network.", tone: "" };
    case "direct-wan": return { value: "Direct QUIC", note: "Straight to " + name + " over the internet.", tone: "" };
  }
}

/**
 * The one line that says whether this phone is connected. It says so only
 * with a session. A saved sign-in or old rows are not a connection.
 */
export function status(connection: Connection, name: string): Fact {
  const { state, session, until } = connection;
  if (session && (state === "Live" || state === "Catching up")) {
    const prefix = session.way === "tailscale-direct"
      ? "Direct over tailnet since "
      : "Over " + (session.way === "relay" ? "the " : "") + route(session.way).value + " since ";
    return { value: "Connected", note: prefix + when(session.since)
      + (state === "Catching up" ? ". Threads are still loading." : "."), tone: "ok" };
  }
  const last = until ? "Last connected " + when(until) + "." : "";
  switch (state) {
    case "Sign in": return { value: "Sign-in required", note: "Cloudflare Access needs you to sign in before this iPhone can connect.", tone: "warn" };
    case "Access removed": return { value: "Access removed",
      note: name + " no longer lets this iPhone in. Someone may have chosen Revoke or Unlink this computer there.", tone: "warn" };
    case "Identity changed": return { value: "Can’t connect", note: "The key on this iPhone changed.", tone: "warn" };
    case "Storage unavailable": return { value: "Can’t connect", note: "Waiting for this iPhone’s storage.", tone: "warn" };
    case "Offline": return { value: "Not connected", note: ("Trying again by itself. " + last).trim(), tone: "warn" };
    default: return { value: "Connecting…", note: last || undefined, tone: "" };
  }
}

/** Whether the person is signed in to Cloudflare Access, as far as this phone can tell. */
export function signedIn({ state, session, signIn }: Connection): Fact & { can: "sign-in" | "sign-out" | undefined } {
  // Access refused what was saved, whatever an earlier read of it said.
  if (state === "Sign in") return { value: "Not signed in", tone: "warn", can: "sign-in" };
  if (signIn === undefined) return { value: "Checking…", tone: "", can: undefined };
  if (signIn === null) return { value: "Unknown", note: "This iPhone could not read its saved sign-in.", tone: "", can: undefined };
  if (!signIn.saved) return { value: "Not signed in", tone: "warn", can: "sign-in" };
  const since = signIn.since ? "You signed in on this iPhone " + when(signIn.since) + "." : undefined;
  return session ? { value: "Signed in", note: since, tone: "ok", can: "sign-out" }
    // Only Cloudflare can say whether it still holds.
    : { value: "Saved", note: [since, "Cloudflare checks it the next time this iPhone connects."].filter(Boolean).join(" "), tone: "", can: "sign-out" };
}

/** The desktop's own words for what it granted. */
export function grant(scopes: number | undefined) {
  return scopes === undefined ? "" : (scopes & 7) === 7 ? "Read and send" : (scopes & 3) === 3 ? "Read only" : "";
}

/** What the phone may do on this computer, in plain words. */
export function permissions(session: Connection["session"]): { label: string; value: string; allowed: boolean }[] {
  if (!session) return [];
  const send = (session.scopes & 7) === 7;
  // An older computer grants sending without the right to start work.
  const manage = (session.scopes & 15) === 15;
  const row = (label: string, allowed: boolean, value = allowed ? "Allowed" : "Not allowed") => ({ label, allowed, value });
  return [
    row("Read threads, reviews and to-dos", (session.scopes & 3) === 3),
    row("Send replies and answer requests", send),
    row("Start threads and act on to-dos", manage),
    row("Open localhost pages", send, send ? "If the computer allows port forwarding" : undefined),
  ];
}

/** What a computer needs an update for, by the first version that has it. `send` marks what a read-only phone may not do anyway. */
const features: readonly (readonly [version: number, name: string, owner: boolean, send?: boolean])[] = [
  [3, "the threads of its other computers", false],
  [5, "opening threads on other computers", false],
  [connectActionsVersion, "new threads, to-dos and review checks on other computers", false],
  [connectActionsVersion, "new threads, to-dos and review checks", true],
  [connectLinkVersion, "localhost pages", false, true],
  [connectImageVersion, "photos in messages", true, true],
  [connectLaunchVersion, "choosing a model for a new thread", true, true],
  [connectInboxVersion, "approvals and questions in Inbox", true],
  [connectSteerVersion, "steering a running turn", true, true],
];

/** What the paired computer itself is too old for. */
export function missing(session: Connection["session"]): string[] {
  if (!session) return [];
  const sends = (session.scopes & 7) === 7;
  const names = features.filter(([version, , owner, send]) => session.connect < version && (sends || !send) && (!owner || version !== connectActionsVersion))
    .map(([, name]) => name);
  // It starts its own threads by its NAVIGATION version, not by CONNECT.
  if (session.navigation < 5) names.unshift("new threads and to-dos");
  if (session.navigation < 3) names.unshift("its current name");
  return names;
}

export function list(names: readonly string[]) {
  return names.length < 2 ? names.join("") : names.slice(0, -1).join(", ") + " and " + names.at(-1);
}

/** One computer behind the paired one. `through` is the paired one's version. */
export function remote(owner: RemoteOwner, session: Connection["session"], gateway: string): Fact {
  // Without a session these are the last known rows, and say nothing about now.
  if (!session) return { value: "Unknown", note: "Known again when " + gateway + " connects.", tone: "" };
  switch (owner.state) {
    case "not-responding": return { value: "Not responding", tone: "warn" };
    case "needs-update": return { value: "Update PwrAgent", note: "It is too old for this iPhone.", tone: "warn" };
    case "included": break;
    default: return { value: "Catching up", tone: "" };
  }
  const access = owner.access === 7 ? "Read and send" : owner.access ? "Read only" : "Summary only";
  // The gateway caps this, and its own row already asks for that update.
  const spoken = owner.version ?? 0;
  const names = owner.access ? features.filter(([version, , own, send]) => own && spoken < version && version <= session.connect
    && (owner.access === 7 || !send)).map(([, name]) => name) : [];
  return { value: "Reachable", note: access + "."
    + (names.length ? " Update PwrAgent on it for " + list(names) + "." : ""), tone: names.length ? "warn" : "ok" };
}
