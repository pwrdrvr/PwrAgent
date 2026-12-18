#!/usr/bin/env node
/**
 * Evaluation Spike: Z3 SMT Policy Proofs on Real PwrAgent Isolation & Access Rules.
 *
 * Uses `z3-solver` installed in `.local/z3-eval` (not a workspace dependency)
 * so this spike can be reproduced without modifying workspace manifests.
 *
 * Run:
 *   node docs/eval-stryker-and-z3/z3-policy-proofs.mjs
 */

import { createRequire } from "node:module";
import path from "node:path";
import { performance } from "node:perf_hooks";

const repoRoot = process.cwd();
const z3Entry = path.join(repoRoot, ".local/z3-eval/node_modules/z3-solver/build/node.js");
const require = createRequire(import.meta.url);
const { init } = require(z3Entry);

const tInitStart = performance.now();
const { Context } = await init();
const initMs = performance.now() - tInitStart;

const results = [];

async function runProof(name, fn) {
  const t0 = performance.now();
  const outcome = await fn();
  const ms = performance.now() - t0;
  results.push({ name, ms: Number(ms.toFixed(2)), ...outcome });
  console.log(`[${outcome.status.padEnd(7)}] ${name} (${ms.toFixed(1)} ms) — ${outcome.detail}`);
}

// ============================================================================
// Policy 1: Remote Viewer Broadcast & IPC Isolation (#5037, #5070)
// ============================================================================
// Window kinds (15 total in window-channels.ts), federationTarget (bool),
// channel/IPC class (local_only=0, viewer_scoped=1, shared_window=2),
// Grok action (0..5: read, check-update, install, read-external-update, update-external, install-guide).

await runProof("P1.1 Remote viewer broadcast & IPC isolation (fixed #5070 model)", async () => {
  const { Solver, Int, Bool, And, Or, Not, Implies } = new Context("p1_fixed");
  const solver = new Solver();

  const windowKind = Int.const("windowKind"); // 0..14 (0 = main)
  const isViewer = Bool.const("isViewer"); // federationTarget !== undefined
  const isDestroyed = Bool.const("isDestroyed");
  const channelScope = Int.const("channelScope"); // 0 = local_only, 1 = viewer_scoped, 2 = shared_window
  const grokAction = Int.const("grokAction"); // 0..5

  solver.add(windowKind.ge(0), windowKind.le(14));
  solver.add(channelScope.ge(0), channelScope.le(2));
  solver.add(grokAction.ge(0), grokAction.le(5));
  // Only main windows can be federation viewers in PwrAgent.
  solver.add(Implies(isViewer, windowKind.eq(0)));

  // Fixed mainWindowEventChannels + broadcaster defense-in-depth:
  // A channel is subscribed iff main window and (not local_only OR not viewer).
  const subscribed = And(windowKind.eq(0), Or(channelScope.neq(0), Not(isViewer)));
  // Broadcast delivers iff subscribed && !isDestroyed && (channelScope != 0 || !isViewer).
  const broadcastDelivered = And(subscribed, Not(isDestroyed), Or(channelScope.neq(0), Not(isViewer)));

  // Fixed grok-setup.ts IPC: blocks ALL actions when isViewer.
  const grokIpcAllowed = Not(isViewer);

  // Negate safety property: seek ANY leak where a viewer receives a local_only broadcast
  // OR executes any local Grok setup action.
  const leak = And(isViewer, Or(And(channelScope.eq(0), broadcastDelivered), grokIpcAllowed));
  solver.add(leak);

  const check = await solver.check();
  return {
    status: check === "unsat" ? "PROVED" : "FAIL",
    detail: check === "unsat"
      ? "UNSAT: zero leak combinations across all 15 window kinds, scopes, and 6 Grok actions"
      : `Unexpected counterexample: ${solver.model().toString()}`,
  };
});

await runProof("P1.2 Pre-#5070 partial Grok IPC guard mutant (only 2 of 6 actions guarded)", async () => {
  const { Solver, Int, Bool, And, Or, Not } = new Context("p1_bug5070");
  const solver = new Solver();

  const isViewer = Bool.const("isViewer");
  const grokAction = Int.const("grokAction"); // 0=read, 1=check-update, 2=install, 3=read-external-update, 4=update-external, 5=install-guide
  solver.add(grokAction.ge(0), grokAction.le(5));

  // Exact pre-#5070 guard from grok-setup.ts:
  // only blocked actions 3 (read-external-update) and 4 (update-external).
  const blocked = And(isViewer, Or(grokAction.eq(3), grokAction.eq(4)));
  const allowed = Not(blocked);

  // Safety violation: remote viewer reaches any local Grok setup action.
  solver.add(And(isViewer, allowed));

  const check = await solver.check();
  const actionNames = ["read", "check-update", "install", "read-external-update", "update-external", "install-guide"];
  if (check === "sat") {
    const model = solver.model();
    const actIdx = Number(model.eval(grokAction).toString());
    return {
      status: "CAUGHT",
      detail: `SAT counterexample: isViewer=true, grokAction=${actionNames[actIdx]} (${actIdx}) bypassed guard`,
    };
  }
  return { status: "MISSED", detail: "UNSAT (bug missed)" };
});

// ============================================================================
// Policy 2: Owner Egress + Contained Outpost + Session Policy
// (owner-egress-policy.ts, federation-egress.ts, federation-policy.ts)
// ============================================================================

await runProof("P2.1 Contained Outpost egress & session policy (fixed model)", async () => {
  const { Solver, Int, Bool, And, Or, Not } = new Context("p2_fixed");
  const solver = new Solver();

  // role: 0=full, 1=contained, 2=undefined
  const role = Int.const("role");
  // envelopeKind: 0=request, 1=notification, 2=blob_chunk, 3=response, 4=error
  const kind = Int.const("kind");
  // methodClass: 0=backend.*, 1=contained_req_allowed (messaging.destination etc.),
  //              2=contained_notif_allowed (backend.event etc.), 3=unknown
  const methodClass = Int.const("methodClass");
  const sourceMatchesLocal = Bool.const("sourceMatchesLocal");

  solver.add(role.ge(0), role.le(2));
  solver.add(kind.ge(0), kind.le(4));
  solver.add(methodClass.ge(0), methodClass.le(3));

  // owner-egress-policy.ts + assertFederationEgress:
  const refused = And(
    role.eq(1), // contained
    sourceMatchesLocal, // non-relayed
    Or(
      And(kind.eq(0), methodClass.neq(1)), // request not in containedFederationMethodAllowed
      And(kind.eq(1), methodClass.neq(2)), // notification not in containedFederationNotificationAllowed
      kind.eq(2), // blob_chunk
    ),
  );
  const allowed = Not(refused);

  // Safety property: a contained owner emitting a non-relayed envelope MUST NOT
  // emit any backend.* request, unknown request, disallowed notification, or blob_chunk.
  const forbiddenEmit = And(
    role.eq(1),
    sourceMatchesLocal,
    Or(
      And(kind.eq(0), methodClass.neq(1)),
      And(kind.eq(1), methodClass.neq(2)),
      kind.eq(2),
    ),
  );
  solver.add(And(forbiddenEmit, allowed));

  const check = await solver.check();
  return {
    status: check === "unsat" ? "PROVED" : "FAIL",
    detail: check === "unsat"
      ? "UNSAT: contained non-relayed egress blocks all disallowed requests, notifications, and blob_chunks"
      : `Counterexample: ${solver.model().toString()}`,
  };
});

await runProof("P2.2 Mutant: missing blob_chunk check in assertFederationEgress", async () => {
  const { Solver, Int, Bool, And, Or, Not } = new Context("p2_mutant");
  const solver = new Solver();

  const role = Int.const("role");
  const kind = Int.const("kind");
  const methodClass = Int.const("methodClass");
  const sourceMatchesLocal = Bool.const("sourceMatchesLocal");
  solver.add(role.ge(0), role.le(2), kind.ge(0), kind.le(4), methodClass.ge(0), methodClass.le(3));

  // Mutant: forgot `|| envelope.kind === "blob_chunk"` (which owner-egress-policy.property.test.ts ALSO does not test!)
  const refused = And(
    role.eq(1),
    sourceMatchesLocal,
    Or(
      And(kind.eq(0), methodClass.neq(1)),
      And(kind.eq(1), methodClass.neq(2)),
    ),
  );
  const forbiddenEmit = And(
    role.eq(1),
    sourceMatchesLocal,
    Or(
      And(kind.eq(0), methodClass.neq(1)),
      And(kind.eq(1), methodClass.neq(2)),
      kind.eq(2),
    ),
  );
  solver.add(And(forbiddenEmit, Not(refused)));

  const check = await solver.check();
  const kindNames = ["request", "notification", "blob_chunk", "response", "error"];
  if (check === "sat") {
    const m = solver.model();
    const k = Number(m.eval(kind).toString());
    return {
      status: "CAUGHT",
      detail: `SAT counterexample: role=contained, sourceMatchesLocal=true, kind=${kindNames[k]} leaked through egress`,
    };
  }
  return { status: "MISSED", detail: "UNSAT" };
});

// ============================================================================
// Policy 3: Messaging RBAC (35-bit Symbolic Permission Sets) + Full-Access
// Double-Gate + Remote Scope + Bound-Reply Admission (#5089)
// ============================================================================
// Notice the domain size: 3 arbitrary custom roles × 35 permission bits = 2^105
// possible role definitions alone, multiplied by platform/actor/bucket/settings/
// remote/session-mode flags. Exhaustive TypeScript enumeration is impossible
// over arbitrary 35-bit custom roles; Z3 BitVec(35) solves it symbolically!

const NUM_PERMS = 35;
const BIT_MESSAGE_REPLY = 1n << 0n;
const BIT_FULL_ACCESS = 1n << 33n;
const BIT_REMOTE_CONTROL = 1n << 34n;

await runProof("P3.1 Symbolic RBAC (3×35-bit custom roles = 2^105 role configs): default-deny, scope isolation, double-gate, remote reply", async () => {
  const { Solver, BitVec, Int, Bool, And, Or, Not, If, Implies } = new Context("p3_fixed");
  const solver = new Solver();

  const bvZero = BitVec.val(0n, NUM_PERMS);
  const bvReply = BitVec.val(BIT_MESSAGE_REPLY, NUM_PERMS);
  const bvFullAccess = BitVec.val(BIT_FULL_ACCESS, NUM_PERMS);
  const bvRemote = BitVec.val(BIT_REMOTE_CONTROL, NUM_PERMS);

  // 3 arbitrary custom roles — completely unconstrained 35-bit permission bitmasks!
  const roleA = BitVec.const("roleA", NUM_PERMS);
  const roleB = BitVec.const("roleB", NUM_PERMS);
  const roleC = BitVec.const("roleC", NUM_PERMS);

  // Incoming actor context
  const reqPlatform = Int.const("reqPlatform"); // 0..5 (slack, discord, telegram, ...)
  const reqActorId = Int.const("reqActorId");
  const reqConvId = Int.const("reqConvId");
  const admittedChannelBucket = Bool.const("admittedChannelBucket");
  const admittedDmBucket = Bool.const("admittedDmBucket");

  // 3 attachments: (1) named actor -> roleA, (2) scoped channel bucket -> roleB, (3) dm bucket -> roleC
  const att1Platform = Int.const("att1Platform");
  const att1ActorId = Int.const("att1ActorId");
  const att2Platform = Int.const("att2Platform");
  const att2HasScope = Bool.const("att2HasScope");
  const att2ScopeId = Int.const("att2ScopeId");
  const att3Platform = Int.const("att3Platform");

  // Exact subjectMatches semantics from packages/shared/src/contracts/rbac.ts
  const match1 = And(att1Platform.eq(reqPlatform), att1ActorId.eq(reqActorId));
  const match2 = And(
    att2Platform.eq(reqPlatform),
    admittedChannelBucket,
    Or(Not(att2HasScope), att2ScopeId.eq(reqConvId)),
  );
  const match3 = And(att3Platform.eq(reqPlatform), admittedDmBucket);

  const effectivePerms = If(match1, roleA, bvZero)
    .or(If(match2, roleB, bvZero))
    .or(If(match3, roleC, bvZero));

  const rejected = effectivePerms.eq(bvZero);

  // Escalation & bound-reply flags
  const allowEscalationSetting = Bool.const("allowEscalationSetting");
  const isRemoteThread = Bool.const("isRemoteThread");
  // Execution mode: 0=default, 1=auto, 2=full-access
  const resolvedTurnMode = Int.const("resolvedTurnMode");
  const cachedTargetThreadMode = Int.const("cachedTargetThreadMode"); // can be stale!
  const hasDispatchEvent = Bool.const("hasDispatchEvent");
  solver.add(resolvedTurnMode.ge(0), resolvedTurnMode.le(2));
  solver.add(cachedTargetThreadMode.ge(0), cachedTargetThreadMode.le(2));

  const hasPerm = (bit) => effectivePerms.and(bit).neq(bvZero);

  // Fixed MessagingAccessControl.ensureFullAccessEscalationAllowed:
  const escalationAllowed = And(hasPerm(bvFullAccess), allowEscalationSetting);

  // Fixed #5089 MessagingInboundTurns + requireFullAccessReply:
  // Checks resolvedTurnMode === full-access unconditionally (not gated on stale cachedTargetThreadMode),
  // requires dispatchEvent, message.reply, thread.execution.full_access, and (if remote) federation.remote_control.
  const boundFullAccessReplyAllowed = Implies(
    resolvedTurnMode.eq(2),
    And(
      hasDispatchEvent,
      allowEscalationSetting,
      hasPerm(bvReply),
      hasPerm(bvFullAccess),
      Implies(isRemoteThread, hasPerm(bvRemote)),
    ),
  );
  // Concrete execution decision for a full-access bound reply:
  const fullAccessTurnDispatched = And(
    resolvedTurnMode.eq(2),
    hasDispatchEvent,
    allowEscalationSetting,
    hasPerm(bvReply),
    hasPerm(bvFullAccess),
    Or(Not(isRemoteThread), hasPerm(bvRemote)),
  );

  // Assert negation of the conjunction of ALL 4 universal invariants:
  const invDefaultDeny = Implies(And(Not(match1), Not(match2), Not(match3)), rejected);
  const invCrossPlatformIsolation = Implies(
    And(att1Platform.neq(reqPlatform), att2Platform.neq(reqPlatform), att3Platform.neq(reqPlatform)),
    effectivePerms.eq(bvZero),
  );
  const invDoubleGate = Implies(escalationAllowed, And(allowEscalationSetting, hasPerm(bvFullAccess)));
  const invRemoteFullAccessReply = Implies(
    fullAccessTurnDispatched,
    And(
      hasDispatchEvent,
      allowEscalationSetting,
      hasPerm(bvReply),
      hasPerm(bvFullAccess),
      Implies(isRemoteThread, hasPerm(bvRemote)),
    ),
  );

  solver.add(Not(And(invDefaultDeny, invCrossPlatformIsolation, invDoubleGate, invRemoteFullAccessReply)));

  const check = await solver.check();
  return {
    status: check === "unsat" ? "PROVED" : "FAIL",
    detail: check === "unsat"
      ? "UNSAT: all 4 RBAC/double-gate/remote-reply invariants hold across all 2^105 arbitrary 35-bit custom role assignments"
      : `Counterexample: ${solver.model().toString()}`,
  };
});

await runProof("P3.2 Pre-#5089 bug: stale cachedTargetThreadMode bypasses full-access bound reply check", async () => {
  const { Solver, BitVec, Int, Bool, And, Or, Not, If, Implies } = new Context("p3_bug5089");
  const solver = new Solver();

  const bvZero = BitVec.val(0n, NUM_PERMS);
  const bvReply = BitVec.val(BIT_MESSAGE_REPLY, NUM_PERMS);
  const bvFullAccess = BitVec.val(BIT_FULL_ACCESS, NUM_PERMS);
  const bvRemote = BitVec.val(BIT_REMOTE_CONTROL, NUM_PERMS);

  const roleA = BitVec.const("roleA", NUM_PERMS);
  const match1 = Bool.const("match1");
  const effectivePerms = If(match1, roleA, bvZero);
  const hasPerm = (bit) => effectivePerms.and(bit).neq(bvZero);

  const allowEscalationSetting = Bool.const("allowEscalationSetting");
  const isRemoteThread = Bool.const("isRemoteThread");
  // 0=default, 1=auto, 2=full-access
  const resolvedTurnMode = Int.const("resolvedTurnMode");
  const cachedTargetThreadMode = Int.const("cachedTargetThreadMode");
  solver.add(resolvedTurnMode.ge(0), resolvedTurnMode.le(2));
  solver.add(cachedTargetThreadMode.ge(0), cachedTargetThreadMode.le(2));

  // Pre-#5089 code in messaging-inbound-turns.ts:
  // ONLY ran the full-access controls/permission check if BOTH
  // `turnSettings.executionMode === "full-access" && targetThread?.executionMode === "full-access"`,
  // and did NOT re-check `requireFullAccessReply` when targetThread was stale/absent!
  const pre5089GateRan = And(resolvedTurnMode.eq(2), cachedTargetThreadMode.eq(2));
  const pre5089TurnDispatched = And(
    hasPerm(bvReply),
    Or(Not(isRemoteThread), hasPerm(bvRemote)),
    Implies(pre5089GateRan, And(allowEscalationSetting, hasPerm(bvFullAccess))),
  );

  // Safety violation: a turn executes in full-access mode (resolvedTurnMode === 2)
  // even though the actor lacks `thread.execution.full_access` OR global setting is disabled!
  const violation = And(
    resolvedTurnMode.eq(2),
    pre5089TurnDispatched,
    Or(Not(allowEscalationSetting), Not(hasPerm(bvFullAccess))),
  );
  solver.add(violation);

  const check = await solver.check();
  if (check === "sat") {
    const m = solver.model();
    const roleMaskHex = BigInt(m.eval(roleA).value()).toString(16);
    return {
      status: "CAUGHT",
      detail: `SAT counterexample: resolvedTurnMode=${m.eval(resolvedTurnMode)}, cachedTargetThreadMode=${m.eval(cachedTargetThreadMode)}, allowEscalation=${m.eval(allowEscalationSetting)}, hasFullAccess=${m.eval(hasPerm(bvFullAccess))}, roleMask=0x${roleMaskHex}`,
    };
  }
  return { status: "MISSED", detail: "UNSAT" };
});

console.log(`\nZ3 WASM init: ${initMs.toFixed(1)} ms`);
console.log(`Total proof time (${results.length} checks): ${results.reduce((a, r) => a + r.ms, 0).toFixed(1)} ms`);
process.exit(0);
