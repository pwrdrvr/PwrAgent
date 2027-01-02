/** The ways to a paired computer: its address behind Cloudflare Access, or the account at PwrDrvr Connect. */
export type Carrier = "cloudflare" | "connect";
/** What carries a session now. Connect's relay can hand it to a direct link. */
export type Way = "tailscale" | "tailscale-direct" | "cloudflare" | "relay" | "direct-lan" | "direct-wan";

/** What Swift says of one try: "ready" or "sign-in". A failure is thrown, as a word for `failure`. */
type Open = (carrier: Carrier) => Promise<string>;

/** Nobody is signed in to Connect on this iPhone. */
const signedOut = "access:connect-sign-in";
/** The computer does not let this iPhone in through Connect, whatever happens to the network. */
const refused = ["access:connect-declined", "access:connect-unlisted"];
/** Swift made no offer, to stay within what the service allows. Asking it again costs nothing. */
const waiting = "access:connect-waiting";
export const waitingMs = 15_000;
/** There was no network to ask with. A moment later there can be one. */
const unasked = ["access:no-internet", "access:no-address", "access:unreachable"];
export const refusedMs = 300_000;
/** After refusals in a row. A computer that starts refuses until its phone gateway is open. */
const refusals = [15_000, 60_000, refusedMs];
/** How long the first way is alone. A good network answers sooner, and a dead address can take 20 seconds to say so. */
export const headstartMs = 2500;
/** How long one race asks again. Two slow failures would otherwise keep each other going. */
const raceMs = 20_000;
/** How long a way that did not work goes second. */
export const staleMs = 300_000;
/** After failures of Connect in a row. It allows 120 offers an hour, and each reconnect would spend one. */
const rests = [0, 15_000, 30_000, 60_000, 120_000];

const word = (error: unknown) => error instanceof Error ? error.message : String(error);

type Memory = {
  refusal?: { at: number; ms: number };
  refusals: number;
  /** When Cloudflare last failed, asked for a sign-in, or was too slow. */
  poorAt?: number;
  failures: number;
  rest?: { at: number; ms: number; why: string };
};

/** What this run of the app has learnt about the ways to each computer. */
export class Ways {
  private readonly known = new Map<string, Memory>();
  private readonly listeners = new Set<() => void>();
  /** How often the network changed. Failures from before the last time say nothing. */
  changes = 0;
  constructor(private readonly now = () => Date.now()) {}

  private of(computer: string) {
    let memory = this.known.get(computer);
    if (!memory) this.known.set(computer, memory = { failures: 0, refusals: 0 });
    return memory;
  }

  /** A clock that was set back must not make anything last longer. */
  private within(at: number | undefined, ms: number) {
    const past = at === undefined ? -1 : this.now() - at;
    return past >= 0 && past < ms;
  }

  /** This computer does not let this iPhone in through Connect. */
  refused(computer: string) {
    const { refusal } = this.of(computer);
    return !!refusal && this.within(refusal.at, refusal.ms);
  }

  /** When to ask it again after a refusal, from now. Without one, only signing in to Cloudflare helps. */
  askAgain(computer: string) {
    const { refusal } = this.of(computer);
    return refusal && (this.refused(computer) ? Math.max(1000, refusal.at + refusal.ms - this.now()) : 1000);
  }

  /** Why Connect failed, while it is too early to ask it again. */
  resting(computer: string) {
    const { rest } = this.of(computer);
    return rest && this.within(rest.at, rest.ms) ? rest.why : undefined;
  }

  /** Which ways to try, the likelier one first. Cloudflare has no quota, so it is first until it fails. */
  order(computer: string): Carrier[] {
    if (this.refused(computer) || this.resting(computer)) return ["cloudflare"];
    return this.within(this.of(computer).poorAt, staleMs) ? ["connect", "cloudflare"] : ["cloudflare", "connect"];
  }

  worked(computer: string, carrier: Carrier) {
    const memory = this.of(computer);
    if (carrier === "cloudflare") memory.poorAt = undefined;
    else {
      memory.failures = memory.refusals = 0;
      memory.rest = memory.refusal = undefined;
    }
  }

  failed(computer: string, carrier: Carrier, error?: unknown) {
    const memory = this.of(computer), why = word(error);
    if (carrier === "cloudflare") {
      memory.poorAt = this.now();
      return;
    }
    // The last answer is the one that counts.
    memory.refusal = undefined;
    if (refused.includes(why)) memory.refusal = { at: this.now(), ms: refusals[Math.min(memory.refusals++, refusals.length - 1)] };
    else if (why === waiting) memory.rest = { at: this.now(), ms: waitingMs, why };
    // Only what the service itself said counts. Without a network it was not asked.
    else if (why.startsWith("access:connect-") && why !== signedOut) {
      memory.rest = { at: this.now(), ms: rests[Math.min(memory.failures++, rests.length - 1)], why };
    }
  }

  /** Another network can have what this one did not. A refusal has nothing to do with it. */
  networkChanged() {
    for (const memory of this.known.values()) {
      memory.poorAt = memory.rest = undefined;
      memory.failures = 0;
    }
    this.changes++;
    for (const listener of [...this.listeners]) listener();
  }

  onChange(listener: () => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** The person signed in, or was away: anything can be different. */
  clear() { this.known.clear(); }
}

/**
 * Open one way to a computer. `undefined` means that only signing in to
 * Cloudflare Access can help now.
 *
 * Both ways end at the same handshake with the key this iPhone pinned, and
 * give the same rights. So the first that answers is as good as the other. The
 * second starts when the first fails, or does not answer in time.
 */
export function openCarrier(open: Open, close: (carrier: Carrier) => void, { interactive, computer, ways, pairing, stopped }: {
  /** The person is signing in to Cloudflare Access. Only that way is meant. */
  interactive: boolean;
  computer: string;
  ways: Ways;
  /** The computer has not approved this iPhone yet. Connect never pairs one. */
  pairing?: boolean;
  stopped(): boolean;
}): Promise<Carrier | undefined> {
  const only = interactive || pairing;
  const resting = only ? undefined : ways.resting(computer);
  const left: Carrier[] = only ? ["cloudflare"] : ways.order(computer);
  const from = Date.now();
  return new Promise((resolve, reject) => {
    const running = new Set<Carrier>();
    let done = false, again = false, timer: ReturnType<typeof setTimeout> | undefined;
    let access = true, problem: unknown;
    let second: unknown = resting && new Error(resting);

    const start = () => {
      clearTimeout(timer);
      const carrier = done || stopped() ? undefined : left.shift();
      if (!carrier) {
        if (!running.size) finish();
        return;
      }
      again = false;
      running.add(carrier);
      open(carrier).then(state => settle(carrier, state === "ready"), (error: unknown) => settle(carrier, false, error));
      if (left.length) timer = setTimeout(start, headstartMs);
    };

    const settle = (carrier: Carrier, ready: boolean, error?: unknown) => {
      running.delete(carrier);
      // It came too late, or nobody waits any more. What it says was not asked.
      if (done || stopped()) {
        if (ready) close(carrier);
        if (!running.size) finish();
        return;
      }
      if (ready) {
        ways.worked(computer, carrier);
        for (const late of running) {
          if (late === "cloudflare") ways.failed(computer, late);
          close(late);
        }
        return finish(carrier);
      }
      ways.failed(computer, carrier, error);
      if (carrier === "connect") second = error;
      else if (error === undefined) access = false;
      else problem = error;
      if (left.length && !again) start();
      if (!running.size) return finish();
      // The other can be a dead address, which says nothing for 20 seconds.
      if (only || again || !unasked.includes(word(error))) return;
      const past = Date.now() - from;
      if (past < 0 || past >= raceMs) return;
      again = true;
      left.push(carrier);
      timer = setTimeout(start, headstartMs);
    };

    const finish = (carrier?: Carrier) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (carrier) return resolve(carrier);
      if (access) return reject(problem ?? new Error("access:cancelled"));
      // Trying again can help, and signing in to Cloudflare is not the only way.
      if (second !== undefined && word(second) !== signedOut && !refused.includes(word(second)) && !ways.refused(computer)) return reject(second);
      resolve(undefined);
    };
    start();
  });
}
