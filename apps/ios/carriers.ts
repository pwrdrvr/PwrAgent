/** The ways to a paired computer: its address behind Cloudflare Access, or the account at PwrDrvr Connect. */
export type Carrier = "cloudflare" | "connect";

/** What Swift says of one try. A failure is thrown, as a word for `failure`. */
type Open = (carrier: Carrier) => Promise<string>;

/** Nobody is signed in to Connect on this iPhone. */
const signedOut = "access:connect-sign-in";
/** Why Connect cannot help here, whatever happens to the network. Asking again soon only spends the account's offers. */
const refused = ["access:connect-declined", "access:connect-unlisted"];
export const refusedMs = 300_000;

const word = (error: unknown) => error instanceof Error ? error.message : String(error);

/**
 * Which computers have refused this iPhone at Connect. It is a memory of this
 * run alone, and a new sign-in or a return to the app starts it again.
 */
export class Refusals {
  private readonly until = new Map<string, number>();
  constructor(private readonly now = () => Date.now()) {}

  note(computer: string, error: unknown) {
    if (refused.includes(word(error))) this.until.set(computer, this.now() + refusedMs);
  }

  has(computer: string) {
    const until = this.until.get(computer) ?? 0, left = until - this.now();
    // A clock that was set back must not make it last longer.
    return left > 0 && left <= refusedMs;
  }

  clear(computer?: string) {
    if (computer === undefined) this.until.clear();
    else this.until.delete(computer);
  }
}

/**
 * Open the first way that works. `undefined` means that only signing in to
 * Cloudflare Access can help now.
 *
 * Both ways end at the same handshake with the key this iPhone pinned, and
 * give the same rights. So a way is chosen by whether it answers.
 */
export async function openCarrier(open: Open, { interactive, computer, refusals, pairing, stopped }: {
  /** The person is signing in to Cloudflare Access. Only that way is meant. */
  interactive: boolean;
  computer: string;
  refusals: Refusals;
  /** The computer has not approved this iPhone yet. Connect never pairs one. */
  pairing?: boolean;
  stopped(): boolean;
}): Promise<Carrier | undefined> {
  let problem: unknown, access = true;
  try {
    if (await open("cloudflare") === "ready") return "cloudflare";
    access = false;
  } catch (error) {
    problem = error;
    if (interactive) throw error;
  }
  if (interactive) return;
  if (!pairing && !stopped() && !refusals.has(computer)) {
    try {
      if (await open("connect") === "ready") return "connect";
    } catch (error) {
      refusals.note(computer, error);
      // Trying again can help, and signing in to Cloudflare is not the only way.
      if (!access && word(error) !== signedOut && !refusals.has(computer)) throw error;
    }
  }
  if (access) throw problem;
}
