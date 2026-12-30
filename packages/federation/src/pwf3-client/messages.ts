import type { Dispatch, Receipt } from "@pwragent/shared/contracts/pwf3-registry";

type Start = Extract<Dispatch, { tag: "turn.start" }>;
type Steer = Extract<Dispatch, { tag: "turn.steer" }>;
type Queue = Extract<Dispatch, { tag: "turn.queue" }>;
type Identity = Pick<Start, "owner" | "target" | "requestId" | "createdAtMs" | "callerScope">;
type Content = Pick<Start["typedInput"], "input" | "resources">;
type Settings = Omit<Start["typedInput"], keyof Content | "joinRunning" | "queuePolicy" | "connectImages">;
type Submit = { kind: "submit"; busy: "reject" | "queue"; settings?: Settings };
type Join = { kind: "join"; mountCreatedThreads?: false };
type Exact = { kind: "steer" } & Omit<Steer["typedInput"], keyof Content>;
type Enqueue = { kind: "queue"; settings?: Omit<Queue["typedInput"], keyof Content> };
export type Delivery = Submit | Join | Exact | Enqueue;

type Body = Content & {
  /** Existing CONNECT 9 references keep their original digest through recovery. */
  previousImages?: Start["typedInput"]["connectImages"];
};

export function messageCommand(key: Identity, body: Body, delivery: Submit | Join): Start;
export function messageCommand(key: Identity, body: Content, delivery: Exact): Steer;
export function messageCommand(key: Identity, body: Content, delivery: Enqueue): Queue;
/** One preparation boundary. Retain the original tags as durable receipt namespaces. */
export function messageCommand(key: Identity, body: Body, delivery: Delivery): Start | Steer | Queue {
  const { previousImages, ...content } = body;
  const { owner, target, requestId, createdAtMs, callerScope } = key;
  const common = { owner, target, requestId, createdAtMs, ...(callerScope !== undefined && { callerScope }),
    payloadHash: new Uint8Array(32) };
  if (delivery.kind === "steer") {
    const { kind: _kind, ...options } = delivery;
    return structuredClone({ ...common, tag: "turn.steer", typedInput: { ...options, ...content } });
  }
  if (delivery.kind === "queue") {
    return structuredClone({ ...common, tag: "turn.queue", typedInput: { ...delivery.settings, ...content } });
  }
  const options = delivery.kind === "join" ? {
    joinRunning: true as const, queuePolicy: "queue" as const,
    ...(delivery.mountCreatedThreads === false && { mountCreatedThreads: false as const }),
  } : { ...delivery.settings, queuePolicy: delivery.busy };
  return structuredClone({ ...common, tag: "turn.start", typedInput: {
    ...options, ...content, ...(previousImages?.length && { connectImages: previousImages }),
  } });
}

type StartReceipt = Extract<Receipt, { tag: "turn.start" }>;
export type MessageDecision =
  | { kind: "sent"; turnId: string }
  | { kind: "completed"; turnId?: string }
  | { kind: "queued"; queueEntryId: string }
  | { kind: "failed" | "cancelled" | "unknown" };

/** An admission record alone proves neither queue insertion nor backend delivery. */
export function messageDecision(receipt: StartReceipt): MessageDecision {
  const { state, outcome, queueEntryId, result } = receipt;
  const turnId = result && "turnId" in result ? result.turnId : undefined;
  if (state === "completed") {
    if (outcome === "failed" || outcome === "cancelled") return { kind: outcome };
    // A terminal event can overtake its corresponding started event.
    if (outcome === "completed") return { kind: "completed", turnId };
  }
  if (state === "dispatched" && turnId) return { kind: "sent", turnId };
  if (state === "accepted" && queueEntryId) return { kind: "queued", queueEntryId };
  return { kind: "unknown" };
}
