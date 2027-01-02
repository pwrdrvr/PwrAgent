import { createHash } from "node:crypto";
import type { AppServerBackendKind, AppServerThreadMessageOrigin } from "@pwragent/shared/contracts/normalized-app-server";
import type { ThreadGoalView } from "@pwragent/shared/contracts/thread-goal";
import type { CausalMessagingContext } from "@pwragent/shared/messaging-causal-context";
import { downstreamCausalMessagingContext, mergeCausalMessagingContext } from "./causal-messaging-context";

type Thread = { backend: AppServerBackendKind; threadId: string };
type Turn = Thread & { turnId: string };

const AMBIGUOUS: CausalMessagingContext = { causalMessagingAmbiguous: true };
const threadKey = ({ backend, threadId }: Thread) => `${backend}:${threadId}`;

/** The context without the undefined fields a merge leaves. */
const compact = (context: CausalMessagingContext) =>
  downstreamCausalMessagingContext({ kind: "pwragent", ...context });

/** One goal on a thread. Codex gives a goal no id, and its times are in seconds. */
const goalRecordId = (goal: ThreadGoalView) =>
  `goal:${goal.createdAt ?? 0}:${createHash("sha256").update(goal.objective).digest("hex").slice(0, 16)}`;

/**
 * Who a turn acts for when a provider starts it by itself: a Claude wake-up,
 * an answer to a finished background task, a Codex goal turn. PwrAgent sent no
 * message, so without this the turn has no contact and reads as the operator's.
 *
 * The turn that scheduled the work decides, not the thread's latest turn.
 * Otherwise a contact's wake-up would gain the operator's authority as soon as
 * the operator wrote, and the operator's own would lose it once a contact did.
 */
export class SelfStartedTurnAuthority {
  /** A thread runs one turn at a time, so its newest self-started turn is enough. */
  private readonly newest = new Map<string, {
    turnId: string; context: Promise<CausalMessagingContext>; joined: CausalMessagingContext[];
  }>();
  /** Everyone each thread has worked for since launch, for a turn nothing can name. */
  private readonly requesters = new Map<string, CausalMessagingContext>();
  private readonly goals = new Map<string, { id: string; context: Promise<CausalMessagingContext> }>();

  constructor(private readonly ports: {
    /** What work caused by this turn may carry of its contact. */
    readTurn: (turn: Turn) => Promise<CausalMessagingContext>;
    read: (thread: Thread, id: string) => Promise<AppServerThreadMessageOrigin | undefined>;
    persist: (thread: Thread, id: string, origin: AppServerThreadMessageOrigin) => Promise<void>;
    turnRecordId: (turnId: string) => string;
  }) {}

  /** A request started a turn, or joined one. */
  noteRequest(thread: Thread, context: CausalMessagingContext): void {
    const key = threadKey(thread);
    const earlier = this.requesters.get(key);
    this.requesters.set(key, compact(earlier ? mergeCausalMessagingContext([earlier, context]) : context));
  }

  /**
   * The narrowest authority of the turns that can have scheduled the work.
   * With none named it is that of everyone the thread has worked for.
   */
  async scheduled(thread: Thread, turnIds: readonly string[] | undefined): Promise<CausalMessagingContext> {
    const fallback = this.requesters.get(threadKey(thread)) ?? {};
    if (!turnIds?.length) return fallback;
    try {
      return compact(mergeCausalMessagingContext(
        await Promise.all(turnIds.map(async (turnId) => await this.ports.readTurn({ ...thread, turnId }))),
      ));
    } catch {
      return AMBIGUOUS;
    }
  }

  /**
   * Binds the turn before it can call a tool: a read waits for the record.
   * A provider can name what scheduled the turn after the turn opened, so a
   * second call for the same turn replaces the first.
   */
  bind(turn: Turn, resolve: () => Promise<CausalMessagingContext>): Promise<CausalMessagingContext> {
    const key = threadKey(turn);
    const current = this.newest.get(key);
    const { context: earlier, joined = [] } = current?.turnId === turn.turnId ? current : {};
    const context = (async () => {
      const before = await earlier;
      const scheduled = await resolve().catch(() => AMBIGUOUS);
      const next = joined.length ? compact(mergeCausalMessagingContext([scheduled, ...joined])) : scheduled;
      // The operator's own turns need no record, and so cost no write.
      if (Object.keys(next).length || Object.keys(before ?? {}).length) {
        await this.ports.persist(turn, this.ports.turnRecordId(turn.turnId), { kind: "pwragent", ...next });
      }
      return next;
    })();
    this.newest.set(key, { turnId: turn.turnId, context, joined });
    return context;
  }

  /** A steer joined the turn. Call it before the steer is saved, so a later `bind` cannot drop it. */
  join(turn: Turn, context: CausalMessagingContext): void {
    const newest = this.newest.get(threadKey(turn));
    if (newest?.turnId === turn.turnId) newest.joined.push(context);
  }

  /** The turn's context once it is recorded, or undefined for a turn somebody requested. */
  bound(turn: Thread & { turnId?: string }): Promise<CausalMessagingContext> | undefined {
    const newest = this.newest.get(threadKey(turn));
    return newest && newest.turnId === turn.turnId ? newest.context : undefined;
  }

  /**
   * A goal belongs to whoever set it, however many turns it runs and whoever
   * else writes meanwhile. Codex reports a goal's progress with the turn that
   * made it, so only the first report of a goal says who set it.
   */
  observeGoal(threadId: string, goal: ThreadGoalView, turnId: string | undefined): void {
    const id = goalRecordId(goal);
    if (this.goals.get(threadId)?.id === id) return;
    const thread: Thread = { backend: "codex", threadId };
    this.goals.set(threadId, { id, context: (async () => {
      try {
        const saved = await this.ports.read(thread, id);
        if (saved) return downstreamCausalMessagingContext(saved);
        // Without a turn the goal came from the operator's own goal control.
        const context = turnId ? await this.ports.readTurn({ ...thread, turnId }) : {};
        await this.ports.persist(thread, id, { kind: "pwragent", ...context });
        return context;
      } catch {
        return AMBIGUOUS;
      }
    })() });
  }

  /** The operator set this goal, even if a contact had set the same one. */
  async operatorSetGoal(threadId: string, goal: ThreadGoalView): Promise<void> {
    const id = goalRecordId(goal);
    this.goals.set(threadId, { id, context: Promise.resolve({}) });
    await this.ports.persist({ backend: "codex", threadId }, id, { kind: "pwragent" });
  }

  /** Whose goal this is, or undefined for a goal PwrAgent never saw being set. */
  async goalContext(threadId: string, goal?: ThreadGoalView): Promise<CausalMessagingContext | undefined> {
    const known = this.goals.get(threadId);
    if (known && (!goal || known.id === goalRecordId(goal))) return await known.context;
    if (!goal) return undefined;
    const saved = await this.ports.read({ backend: "codex", threadId }, goalRecordId(goal));
    return saved && downstreamCausalMessagingContext(saved);
  }
}
