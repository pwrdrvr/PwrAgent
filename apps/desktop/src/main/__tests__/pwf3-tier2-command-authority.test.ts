import { decideThreadAuthority } from "@pwragent/owner-core/thread-origin";
import { FEDERATION_CAPABILITIES } from "@pwragent/shared/contracts/federation";
import { Pwf3GrantScope, WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { commands } from "@pwragent/shared/contracts/pwf3-registry";
import { expect, it } from "vitest";
import { sample } from "./helpers/pwf3-operation-sample";
import { network } from "./helpers/pwf3-desktop-network";
import { ownerFamilies, resourceId } from "./helpers/pwf3-owner-families";

type Client = Awaited<ReturnType<typeof network>>["client"];
type Command = Parameters<Client["dispatch"]>[0];

const own = { backend: "codex", threadId: "t" } as const;
const foreign = { backend: "codex", threadId: "foreign" } as const;
let nextId = 0;

/** The receipt, or the error the caller was given. */
async function send(client: Client, body: object) {
  const request = { ...body, requestId: "request-" + ++nextId, createdAtMs: BigInt(Date.now()) } as Command;
  return await client.dispatch(request).then(receipt => ({ receipt, code: undefined }),
    (error: { code?: number }) => ({ receipt: undefined, code: error.code }));
}

/**
 * A rule the owner breaks today. `violations` reports what broke. A fixture
 * that stops working reports nothing, so it fails here and cannot pass as the
 * known gap. When the owner is fixed this fails too: change it to `it`.
 */
function knownGap(name: string, violations: () => Promise<unknown[]>) {
  it.fails(name, async () => {
    const found = await violations().catch(error => {
      console.error(error);
      return [];
    });
    expect(found).toEqual([]);
  });
}

/** A viewer whose first hop lost the operate grant and kept manage. */
async function narrowed() {
  const graph = await network(true);
  const { client, owner, viewer, gateway, first } = graph;
  const services = await ownerFamilies(graph);
  for (const node of [owner, viewer, gateway]) node!.caps.splice(0, node!.caps.length, ...FEDERATION_CAPABILITIES);
  first.pin.scopes = first.server.receiveScopes & ~Pwf3GrantScope.SCOPE_THREAD_OPERATE;
  first.server.refresh();
  owner.engine.origins.created(decideThreadAuthority({
    actor: "another-viewer", directAdmin: false, fullThreadAccess: false, canOperate: true,
  }), foreign.backend, foreign.threadId);
  return { ...graph, ...services, client };
}

// RFC 9: without broader authority, a peer may change only the threads its
// own origin created. These thread mutations need the manage grant alone, so
// the origin fence is all that protects another origin's thread.
const unfenced = ["schedule.upsert", "schedule.cancel", "schedule.run", "execution.set", "execution.queue",
  "execution.cancel", "runtime.option", "thread.jobMonitor", "dependency.write"];
// Whether RFC 9 means these to be fenced is undecided. They change this
// owner's presentation or recents, or carry a Factory run's own authority.
const undecided = ["thread.reaction", "thread.pin", "files.record", "factory.continuation"];

async function admittedOnForeignThread() {
  const { client } = await narrowed();
  const admitted: string[] = [];
  let fenced = 0;
  for (const [tag, schema] of Object.entries(commands)) {
    try {
      schema.target.parse(foreign, "encode", []);
    } catch {
      continue;
    }
    const { receipt, code } = await send(client, { tag, target: foreign, typedInput: sample(schema.input.describe()) });
    // A receipt means the owner admitted the command for that thread.
    if (receipt) admitted.push(tag);
    if (code === E.ERR_LINK_ORIGIN_FENCED) fenced++;
  }
  expect(fenced).toBeGreaterThan(20);
  return admitted;
}

it("admits no other command for another origin's thread without the operate grant", async () => {
  const admitted = await admittedOnForeignThread();
  expect(admitted.filter(tag => !unfenced.includes(tag) && !undecided.includes(tag))).toEqual([]);
});

knownGap("fences every thread mutation that needs only the manage grant", async () => {
  const admitted = await admittedOnForeignThread();
  return admitted.filter(tag => unfenced.includes(tag));
});

knownGap("creates no schedule or wait on another origin's thread", async () => {
  const { client, families, actions, waits } = await narrowed();
  await expect(client.dispatch({ tag: "thread.rename", target: foreign, typedInput: { title: "Taken" }, requestId: "rename",
    createdAtMs: BigInt(Date.now()) })).rejects.toMatchObject({ code: E.ERR_LINK_ORIGIN_FENCED });
  for (const name of ["schedule", "dependency"]) await send(client, { ...families[name]!.body("one"), target: foreign });
  return [...actions.list(foreign), ...waits.active()].filter(row => row.threadId === foreign.threadId);
});

// RFC 8.6: a to-do write carries its target, item ID and revision. The owner
// must refuse one whose card is on another thread or whose revision is stale.
const compact = {
  "todo.write": { title: "Renamed", status: "done" },
  "todo.resolve": {},
  "todo.check": { checked: true },
  "todo.access": { peerId: "viewer", enabled: true },
} as const;

async function compactTodo(tag: keyof typeof compact, threadId: string, updatedAt: (now: number) => number) {
  const graph = await network(false);
  const { cards } = await ownerFamilies(graph);
  const { todo } = cards.add({ ...own, threadId: "t", input: { title: "Card", items: ["Step"],
    action: { type: "start_thread", prompt: "Go" } } });
  const revision = Buffer.alloc(16);
  revision.writeBigUInt64BE(BigInt(updatedAt(todo.updatedAt)), 8);
  const itemId = tag === "todo.check" ? todo.id + ":" + todo.items![0]!.id : todo.id;
  const { receipt } = await send(graph.client, { tag, target: { kind: "thread", thread: { ...own, threadId } },
    typedInput: { itemId, revision, ...compact[tag] } });
  return { before: todo, after: cards.get(todo.id)!, receipt };
}

const compactTags = Object.keys(compact) as (keyof typeof compact)[];
for (const tag of compactTags) {
  knownGap(tag + " refuses a card on another thread", async () => {
    const { before, after, receipt } = await compactTodo(tag, "other", now => now);
    return receipt?.outcome === "completed" ? [{ before, after }] : [];
  });
  knownGap(tag + " refuses a stale card revision", async () => {
    const { before, after, receipt } = await compactTodo(tag, "t", now => now - 1);
    return receipt?.outcome === "completed" ? [{ before, after }] : [];
  });
}

knownGap("todo.write keeps a card open when asked to, and applies its title", async () => {
  const graph = await network(false);
  const { cards, card } = await ownerFamilies(graph);
  const { id } = card("t", "Before");
  const { receipt } = await send(graph.client, { tag: "todo.write", target: { kind: "thread", thread: own },
    typedInput: { itemId: id, revision: Buffer.alloc(16), title: "After", status: "open" } });
  const { status, title } = cards.get(id)!;
  return receipt?.outcome === "completed" && (status !== "open" || title !== "After") ? [{ status, title }] : [];
});

knownGap("todo.review refuses a stale review revision", async () => {
  const graph = await network(false);
  const { reviews, review } = await ownerFamilies(graph);
  const { receipt } = await send(graph.client, { tag: "todo.review", target: { kind: "thread", thread: own },
    typedInput: { reviewId: review.id, thread: own, revision: Buffer.alloc(16), status: "dismissed" } });
  return receipt?.outcome === "completed" ? [reviews.get(review.id)!.status] : [];
});

knownGap("notifications.dismiss refuses a notice on another thread", async () => {
  const graph = await network(false);
  const { center } = await ownerFamilies(graph);
  const { receipt } = await send(graph.client, { tag: "notifications.dismiss", target: foreign, typedInput: { requestId: "n1" } });
  return receipt?.outcome === "completed" ? [center.snapshot().unread.map(item => item.id)] : [];
});

knownGap("notifications.manage does not report completion for an enable it ignores", async () => {
  const graph = await network(false);
  const { center } = await ownerFamilies(graph);
  const before = center.snapshot();
  const { receipt } = await send(graph.client, { tag: "notifications.manage", target: own,
    typedInput: { requestId: "missing", enabled: true } });
  expect(center.snapshot()).toEqual(before);
  return receipt?.outcome === "completed" ? ["completed"] : [];
});

// The recorder tests answer these with a fixed outcome. The production
// authority reads a versioned operation, which the compact form never sends.
knownGap("compact checkout commands reach the production authority", async () => {
  const graph = await network(false);
  const { families, allocations } = await ownerFamilies(graph);
  await send(graph.client, families.checkout!.body("one"));
  const [held] = allocations();
  const target = { authority: "owner", holder: "viewer", allocationId: held!.allocationId,
    generation: BigInt(held!.generation), expiry: 0n };
  const attempts = {
    request: await send(graph.client, { tag: "checkout.request", target: { owner: "owner" },
      typedInput: { resourceId, holder: "viewer", units: 1, durationMs: 10000n } }),
    release: await send(graph.client, { tag: "checkout.release", target, typedInput: {} }),
  };
  expect(allocations()).toEqual([held]);
  // An uncertain receipt tells the caller an effect may have happened.
  return Object.entries(attempts).flatMap(([name, { receipt }]) => receipt?.state === "uncertain" ? [name] : []);
});
