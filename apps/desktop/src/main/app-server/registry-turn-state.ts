import type { AppServerCollaborationModeRequest } from "@pwragent/shared/contracts/agent";
import { buildPendingTurnId, isPendingTurnId } from "@pwragent/shared/turn-placeholder";
import type { TurnInputSource } from "@pwragent/owner-core/turn-input-source";
import type {
  AppServerBackendKind,
  AppServerThreadStatus,
  ThreadExecutionMode,
} from "@pwragent/shared/contracts/normalized-app-server";
import { buildThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import type { CodexRetryableOperation, PendingReviewStartRecord, ReviewSubAgentRecord, ReviewTerminal, StartingTurnOrigin } from "./backend-registry-types";
import {
  codexThreadHasActiveTurn,
  activeCodexOperation,
  idleCodexThreadActivity,
  transition,
  type CodexStartReservation,
  type CodexStatusObservation,
  type CodexThreadActivity,
  type CodexThreadActivityEvent,
  type ReviewChildLink,
  type CodexOperationPatch,
  type CodexOperationReceipt,
} from "./codex-thread-activity";
import { ReviewAdmissionQueue, type ReviewAdmission } from "./review-admission-queue";
import { buildActiveTurnKey, buildActiveTurnModeKey, parseActiveTurnKey, parseThreadTurnKeyBody } from "./thread-turn-keys";

type TurnIdentity = { backend: AppServerBackendKind; threadId: string; turnId: string };
type TurnInputSourceRecord = {
  source?: TurnInputSource;
  reviewFix?: boolean;
  admittedCodexTurnSequence?: number;
};
const turnInputSourceKey = ({ backend, threadId, turnId }: TurnIdentity): string => JSON.stringify([backend, threadId, turnId]);
type CodexTurnReference = string | Pick<TurnIdentity, "threadId" | "turnId">;
type TurnReference = string | TurnIdentity;
export type ReviewStartOwner = Readonly<Pick<TurnIdentity, "backend" | "threadId">>;
export type CodexStartDeliveryReceipt = Readonly<{ threadId: string; turnId: string; owner: object }>;

/** In-memory activity owner, constructed by the owner composition root. */
export class RegistryTurnState {
  readonly reviewQueue = new ReviewAdmissionQueue();
  private readonly activities = new Map<string, CodexThreadActivity>();
  private readonly otherProviderReviewActivities = new Map<string, {
    backend: Exclude<AppServerBackendKind, "codex">; threadId: string; state: CodexThreadActivity;
  }>();
  // These entries genuinely belong to other providers, not to Codex's model.
  private readonly otherProviderRegistrations = new Map<string, { turn: TurnIdentity; order: number }>();
  private readonly otherProviderTurnsByThread = new Map<string, Set<TurnIdentity>>();
  // The provider may bind a start to a different thread. Index the current
  // value by its destination, keeping the original receipt as its handle.
  private readonly originsByThread = new Map<string, Map<StartingTurnOrigin, StartingTurnOrigin>>();
  private readonly turnInputSources = new Map<string, TurnInputSourceRecord>();
  private readonly dispatchedModels = new Map<string, { turnId: string; model?: string; reasoningEffort?: string }>();
  private readonly registrationListeners = new Set<(turn: TurnIdentity) => void>();
  private readonly deletionListeners = new Set<(key: string) => void>();
  private readonly reservationReleaseListeners = new Set<(threadId: string) => void>();
  private readonly openReviewStartThreads = new Map<string, ReviewStartOwner>();
  private readonly reviewsByChild = new Map<string, {
    members: Map<number, ReviewSubAgentRecord>;
    byTurn?: ReadonlyMap<string, ReviewSubAgentRecord>;
  }>();
  private readonly reviewParents = new Map<string, Omit<ReviewChildLink, "key">>();
  private cachedLiveReviews: ReadonlyMap<string, ReviewSubAgentRecord> | undefined = new Map();
  private order = 0;
  private statusSequence = 0;
  private readonly emptyActivity = idleCodexThreadActivity();

  recordDispatchedModel(turn: TurnIdentity, settings: { model?: string; reasoningEffort?: string }): void {
    // The successful RPC reply can precede turn/started. Reads still require
    // the matching registered turn, and terminal cleanup owns retirement.
    this.dispatchedModels.set(buildThreadIdentityKey(turn.backend, turn.threadId), { turnId: turn.turnId, ...settings });
  }

  dispatchedModel(turn: TurnIdentity): { model?: string; reasoningEffort?: string } | undefined {
    const settings = this.dispatchedModels.get(buildThreadIdentityKey(turn.backend, turn.threadId));
    return settings?.turnId === turn.turnId ? { model: settings.model, reasoningEffort: settings.reasoningEffort } : undefined;
  }

  private forgetDispatchedModel(turn: TurnIdentity): void {
    const key = buildThreadIdentityKey(turn.backend, turn.threadId);
    if (this.dispatchedModels.get(key)?.turnId === turn.turnId) this.dispatchedModels.delete(key);
  }

  codex(threadId: string): CodexThreadActivity {
    return this.activities.get(threadId) ?? this.emptyActivity;
  }

  private transition(threadId: string, event: CodexThreadActivityEvent): CodexThreadActivity {
    const previous = this.codex(threadId);
    const next = transition(previous, event);
    if (previous === next) return next;
    this.commitCodexActivity(threadId, next);
    // Commit before invoking synchronous quit/restart listeners. No side map
    // of Codex registration keys is maintained.
    for (const turn of previous.turns) {
      if (turn.phase !== "announced") continue;
      if (next.turns.some(candidate => candidate.turnId === turn.turnId && candidate.phase === "announced")) continue;
      const key = buildActiveTurnKey("codex", threadId, turn.turnId);
      this.turnInputSources.delete(turnInputSourceKey({ backend: "codex", threadId, turnId: turn.turnId }));
      this.forgetDispatchedModel({ backend: "codex", threadId, turnId: turn.turnId });
      for (const listener of this.deletionListeners) listener(key);
    }
    if (previous.reservation && !next.reservation) {
      for (const listener of this.reservationReleaseListeners) listener(threadId);
    }
    return next;
  }

  private commitCodexActivity(threadId: string, next: CodexThreadActivity): void {
    // Like the old collections, an unobserved idle listing row owns no memory.
    // Keep high-water marks and request/history evidence when they do exist.
    const forget = next.phase === "idle" && next.statusWatermark === 0 && next.lifecycleStatusWatermark === 0
      && next.listingStatusWatermark === 0 && !next.observation
      && next.turns.length === 0 && next.operations.length === 0 && next.deliveries.length === 0
      && next.origins.length === 0 && next.reviewStarts.length === 0
      && next.liveReviews.length === 0 && next.reviewChildren.length === 0;
    if (forget) this.activities.delete(threadId);
    else this.activities.set(threadId, next);
  }

  hasActiveTurn(threadId: string, ignoreStartReservation = false): boolean {
    return codexThreadHasActiveTurn(this.codex(threadId), ignoreStartReservation);
  }

  reserveStart(threadId: string, kind: CodexStartReservation["kind"], owner: object = {}): object {
    this.transition(threadId, { type: "reserve", reservation: { kind, owner } });
    return owner;
  }

  releaseStart(threadId: string, owner: object | undefined): void {
    if (owner) this.transition(threadId, { type: "release", owner });
  }

  hasStartReservation(threadId: string): boolean { return Boolean(this.codex(threadId).reservation); }
  startReservationThreadIds(): string[] { return [...this.activities].filter(([, state]) => state.reservation).map(([id]) => id); }
  get startReservationCount(): number { return this.startReservationThreadIds().length; }

  beginStartDelivery(threadId: string, turnId: string): CodexStartDeliveryReceipt {
    const owner = {};
    this.transition(threadId, { type: "startDelivery", turnId, owner });
    return { threadId, turnId, owner };
  }
  endStartDelivery(receipt: CodexStartDeliveryReceipt): void {
    this.transition(receipt.threadId, { type: "finishDelivery", owner: receipt.owner });
  }
  canCommitStart(receipt: CodexStartDeliveryReceipt): boolean {
    return this.codex(receipt.threadId).deliveries.some(delivery => delivery.owner === receipt.owner && delivery.phase === "pending");
  }
  observeTurnTerminal(threadId: string, turnId: string | undefined): void {
    if (turnId) {
      this.turnInputSources.delete(turnInputSourceKey({ backend: "codex", threadId, turnId }));
      this.transition(threadId, { type: "terminalDelivery", turnId });
    }
  }
  hasPendingStartDelivery(threadId: string, turnId: string): boolean {
    return this.codex(threadId).deliveries.some(delivery => delivery.phase === "pending" && delivery.turnId === turnId);
  }
  pendingStartedTurnId(threadId: string): string | undefined {
    return this.codex(threadId).deliveries.find(delivery => delivery.phase === "pending" && !delivery.turnId.startsWith("pending:"))?.turnId;
  }

  registerTurn(reference: TurnReference, delivery?: CodexStartDeliveryReceipt): void {
    const turn = this.registeredIdentity(reference);
    const key = typeof reference === "string" ? reference : buildActiveTurnKey(reference.backend, reference.threadId, reference.turnId);
    if (!turn) throw new Error(`Invalid registered turn identity: ${key}`);
    if (turn.backend === "codex") {
      this.transition(turn.threadId, { type: "announced", turnId: turn.turnId, order: ++this.order, delivery: delivery?.owner });
      for (const listener of this.registrationListeners) listener(turn);
    } else if (!this.otherProviderRegistrations.has(key)) {
      const registered = { ...turn };
      this.otherProviderRegistrations.set(key, { turn: registered, order: ++this.order });
      const threadKey = buildThreadIdentityKey(turn.backend, turn.threadId);
      let turns = this.otherProviderTurnsByThread.get(threadKey);
      if (!turns) {
        turns = new Set();
        this.otherProviderTurnsByThread.set(threadKey, turns);
      }
      turns.add(registered);
      for (const listener of this.registrationListeners) listener(registered);
    }
  }

  unregisterTurn(reference: TurnReference): boolean {
    const turn = this.registeredIdentity(reference);
    const key = typeof reference === "string" ? reference : buildActiveTurnKey(reference.backend, reference.threadId, reference.turnId);
    if (!turn) return false;
    this.turnInputSources.delete(turnInputSourceKey(turn));
    this.forgetDispatchedModel(turn);
    if (turn.backend === "codex") {
      const registered = this.hasRegisteredTurn(turn);
      this.transition(turn.threadId, { type: "unregistered", turnId: turn.turnId });
      return registered;
    }
    const registered = this.otherProviderRegistrations.get(key);
    if (!registered) return false;
    this.otherProviderRegistrations.delete(key);
    const threadKey = buildThreadIdentityKey(registered.turn.backend, registered.turn.threadId);
    const turns = this.otherProviderTurnsByThread.get(threadKey)!;
    turns.delete(registered.turn);
    if (!turns.size) this.otherProviderTurnsByThread.delete(threadKey);
    for (const listener of this.deletionListeners) listener(key);
    return true;
  }

  hasRegisteredTurn(reference: TurnReference): boolean {
    const turn = this.registeredIdentity(reference);
    const key = typeof reference === "string" ? reference : buildActiveTurnKey(reference.backend, reference.threadId, reference.turnId);
    return turn?.backend === "codex"
      ? this.codex(turn.threadId).turns.some(candidate => candidate.turnId === turn.turnId && candidate.phase === "announced")
      : this.otherProviderRegistrations.has(key);
  }

  hasRegisteredTurnForThread({ backend, threadId }: Pick<TurnIdentity, "backend" | "threadId">): boolean {
    return backend === "codex"
      ? this.codex(threadId).turns.some((turn) => turn.phase === "announced")
      : this.otherProviderTurnsByThread.has(buildThreadIdentityKey(backend, threadId));
  }

  hasOtherRegisteredCodexTurn(threadId: string, turnId: string): boolean {
    return this.codex(threadId).turns.some(
      (turn) => turn.phase === "announced" && turn.turnId !== turnId,
    );
  }

  /** Threads with a registered turn or an active status reported by Codex, in no particular order. */
  *threadsWithObservedTurns(): Iterable<Pick<TurnIdentity, "backend" | "threadId">> {
    for (const [threadId, state] of this.activities) {
      if (state.providerStatus === "active" || state.turns.some((turn) => turn.phase === "announced")) {
        yield { backend: "codex", threadId };
      }
    }
    for (const turns of this.otherProviderTurnsByThread.values()) {
      const turn = turns.values().next().value;
      if (turn) yield { backend: turn.backend, threadId: turn.threadId };
    }
  }

  registeredOtherProviderTurnsForThread(thread: Pick<TurnIdentity, "backend" | "threadId">): TurnIdentity[] {
    return Array.from(this.otherProviderTurnsByThread.get(buildThreadIdentityKey(thread.backend, thread.threadId)) ?? []);
  }

  activeTurnIdForThread({ backend, threadId }: Pick<TurnIdentity, "backend" | "threadId">): string | undefined {
    if (backend !== "codex") {
      return this.otherProviderTurnsByThread.get(buildThreadIdentityKey(backend, threadId))?.values().next().value?.turnId;
    }
    let earliestOrder = Infinity;
    let turnId: string | undefined;
    for (const turn of this.codex(threadId).turns) {
      if (turn.execution && turn.execution.order < earliestOrder && !turn.turnId.startsWith("pending:")) {
        earliestOrder = turn.execution.order;
        turnId = turn.turnId;
      }
    }
    return turnId;
  }

  registeredTurnKeys(): string[] {
    const entries = Array.from(this.otherProviderRegistrations, ([key, { order }]): [string, number] => [key, order]);
    for (const [threadId, state] of this.activities) {
      for (const turn of state.turns) {
        if (turn.phase === "announced") entries.push([buildActiveTurnKey("codex", threadId, turn.turnId), turn.registration]);
      }
    }
    return entries.sort((left, right) => left[1] - right[1]).map(([key]) => key);
  }

  get registeredTurnCount(): number { return this.registeredTurnKeys().length; }
  onTurnRegistered(listener: (turn: TurnIdentity) => void): () => void {
    this.registrationListeners.add(listener);
    return () => { this.registrationListeners.delete(listener); };
  }
  onTurnUnregistered(listener: (key: string) => void): () => void {
    this.deletionListeners.add(listener);
    return () => { this.deletionListeners.delete(listener); };
  }
  onStartReservationReleased(listener: (threadId: string) => void): () => void {
    this.reservationReleaseListeners.add(listener);
    return () => { this.reservationReleaseListeners.delete(listener); };
  }

  private registeredIdentity(reference: TurnReference): TurnIdentity | undefined {
    if (typeof reference !== "string") return reference;
    const parsed = parseActiveTurnKey(reference);
    if (parsed?.backend === "codex") {
      const identity = this.codexIdentity(reference.slice("codex:".length));
      return identity ? { backend: "codex", ...identity } : parsed;
    }
    return parsed;
  }

  private codexIdentity(reference: CodexTurnReference): Pick<TurnIdentity, "threadId" | "turnId"> | undefined {
    if (typeof reference !== "string") return reference;
    const parsed = parseThreadTurnKeyBody(reference);
    if (parsed && this.codex(parsed.threadId).turns.some(turn => turn.turnId === parsed.turnId)) return parsed;
    // Iteration projections retain their canonical strings. Resolve a known
    // placeholder by its stored identity rather than guessing its separators.
    for (const [threadId, state] of this.activities) {
      const turn = state.turns.find(turn => buildActiveTurnModeKey(threadId, turn.turnId) === reference);
      if (turn) return { threadId, turnId: turn.turnId };
    }
    return parsed;
  }

  private turn(reference: CodexTurnReference) {
    const identity = this.codexIdentity(reference);
    return identity ? this.codex(identity.threadId).turns.find(turn => turn.turnId === identity.turnId) : undefined;
  }

  private transitionTurn(reference: CodexTurnReference, event: CodexThreadActivityEvent): void {
    const identity = this.codexIdentity(reference);
    if (!identity) throw new Error("Invalid Codex turn identity");
    this.transition(identity.threadId, event);
  }

  acceptExecution(key: CodexTurnReference, mode: ThreadExecutionMode): void {
    const turn = this.codexIdentity(key);
    if (!turn) throw new Error("Invalid Codex turn identity");
    this.transition(turn.threadId, { type: "executionAccepted", turnId: turn.turnId, mode, order: ++this.order });
  }

  resolveExecution(key: CodexTurnReference, registration: number, mode: ThreadExecutionMode): void {
    const turn = this.codexIdentity(key);
    if (!turn) throw new Error("Invalid Codex turn identity");
    this.transition(turn.threadId, { type: "executionResolved", turnId: turn.turnId, registration, mode, order: ++this.order });
  }

  registration(key: CodexTurnReference): number | undefined { return this.turn(key)?.registration; }
  executionMode(key: CodexTurnReference): ThreadExecutionMode | undefined { return this.turn(key)?.execution?.mode; }
  ownsExecution(key: CodexTurnReference): boolean { return Boolean(this.turn(key)?.execution); }
  changeExecution(key: CodexTurnReference, mode: ThreadExecutionMode): void {
    const identity = this.codexIdentity(key);
    if (identity) this.transition(identity.threadId, { type: "executionChanged", turnId: identity.turnId, mode });
  }
  forgetExecution(key: CodexTurnReference): void {
    const identity = this.codexIdentity(key);
    if (identity) this.transitionTurn(key, { type: "executionForgotten", turnId: identity.turnId });
  }

  executionEntries(): Array<[string, ThreadExecutionMode]> {
    const entries: Array<{ key: string; mode: ThreadExecutionMode; order: number }> = [];
    for (const [threadId, state] of this.activities) {
      for (const turn of state.turns) {
        if (turn.execution) entries.push({ key: buildActiveTurnModeKey(threadId, turn.turnId), ...turn.execution });
      }
    }
    return entries.sort((left, right) => left.order - right.order).map(({ key, mode }) => [key, mode]);
  }
  executionKeys(): string[] { return this.executionEntries().map(([key]) => key); }
  get executionCount(): number { return this.executionEntries().length; }

  collaborationMode(key: TurnReference): AppServerCollaborationModeRequest["mode"] | undefined {
    const identity = this.registeredIdentity(key);
    return identity?.backend === "codex"
      ? this.turn(identity)?.collaboration : undefined;
  }
  setCollaboration(key: TurnReference, mode?: AppServerCollaborationModeRequest["mode"]): void {
    const identity = this.registeredIdentity(key);
    if (identity?.backend === "codex") this.transition(identity.threadId, { type: "collaboration", turnId: identity.turnId, mode });
  }
  forgetCollaboration(key: TurnReference): void { this.setCollaboration(key); }
  collaborationKeys(): string[] {
    return [...this.activities].flatMap(([threadId, state]) => state.turns.filter(turn => turn.collaboration !== undefined)
      .map(turn => buildActiveTurnKey("codex", threadId, turn.turnId)));
  }

  markReview(key: CodexTurnReference): void {
    const identity = this.codexIdentity(key);
    if (identity) this.transition(identity.threadId, { type: "review", turnId: identity.turnId, active: true, order: ++this.order });
  }
  forgetReview(key: CodexTurnReference): void {
    const identity = this.codexIdentity(key);
    if (identity) this.transition(identity.threadId, { type: "review", turnId: identity.turnId, active: false, order: ++this.order });
  }
  isReview(key: CodexTurnReference): boolean { return this.turn(key)?.review?.phase === "active"; }
  reviewKeys(): string[] {
    return [...this.activities].flatMap(([id, state]) => state.turns.flatMap(turn => turn.review?.phase === "active"
      ? [{ key: buildActiveTurnModeKey(id, turn.turnId), order: turn.review.order }] : []))
      .sort((left, right) => left.order - right.order).map(({ key }) => key);
  }
  setReviewInterrupt(key: CodexTurnReference, interruptTurnId?: string): void {
    const identity = this.codexIdentity(key);
    if (identity) this.transition(identity.threadId, { type: "reviewInterrupt", turnId: identity.turnId, interruptTurnId, order: ++this.order });
  }
  forgetReviewInterrupt(key: CodexTurnReference): void { this.setReviewInterrupt(key); }
  reviewInterrupt(key: CodexTurnReference): string | undefined { return this.turn(key)?.review?.interruptTurnId; }
  reviewRootsForInterrupt(threadId: string, turnId: string): ReadonlySet<string> {
    const roots = this.codex(threadId).turns.filter(turn => turn.turnId !== turnId && turn.review?.interruptTurnId === turnId);
    return new Set(roots.sort((left, right) => left.review!.interruptOrder! - right.review!.interruptOrder!)
      .map(turn => turn.turnId));
  }

  retryOperation(threadId: string): CodexOperationReceipt | undefined { return activeCodexOperation(this.codex(threadId)); }
  assignRetry(threadId: string, operation: CodexRetryableOperation): void { this.transition(threadId, { type: "retry", operation }); }
  forgetRetry(threadId: string): void { this.transition(threadId, { type: "retry" }); }
  hasRetry(threadId: string): boolean { return Boolean(this.retryOperation(threadId)); }
  retryEntries(): Array<[string, CodexOperationReceipt]> {
    return [...this.activities].flatMap(([id, state]) => {
      const operation = activeCodexOperation(state);
      return operation ? [[id, operation] as [string, CodexOperationReceipt]] : [];
    });
  }
  retryOperations(): CodexOperationReceipt[] { return this.retryEntries().map(([, retry]) => retry); }
  private operationOwner(operation: CodexRetryableOperation): object {
    return "owner" in operation ? (operation as CodexOperationReceipt).owner : operation;
  }
  retryReceipt<Operation extends CodexRetryableOperation>(operation: Operation): Readonly<Operation> {
    // The receipt's kind and request never change; only lifecycle fields do.
    return (this.codex(operation.params.threadId).operations.find(receipt => receipt.owner === this.operationOwner(operation)) ?? operation) as Readonly<Operation>;
  }
  ownsRetry(threadId: string, operation: CodexRetryableOperation): boolean {
    return this.retryOperation(threadId)?.owner === this.operationOwner(operation);
  }
  updateRetry<Operation extends CodexRetryableOperation>(operation: Operation, patch: CodexOperationPatch): Readonly<Operation> {
    this.transition(operation.params.threadId, { type: "retryUpdated", owner: this.operationOwner(operation), patch });
    return this.retryReceipt(operation);
  }
  releaseRetryReceipt(operation: CodexRetryableOperation): void {
    this.transition(operation.params.threadId, { type: "retryReleased", owner: this.operationOwner(operation) });
  }

  reserveStatusSequence(): number { return ++this.statusSequence; }
  statusWatermark(threadId: string): number { return this.codex(threadId).statusWatermark; }
  lifecycleStatusWatermark(threadId: string): number { return this.codex(threadId).lifecycleStatusWatermark; }
  statusObservation(threadId: string): CodexStatusObservation | undefined { return this.codex(threadId).observation; }
  observeStatus(
    threadId: string,
    status: AppServerThreadStatus,
    sequence: number,
    source: "lifecycle" | "read" = "lifecycle",
  ): void {
    this.transition(threadId, { type: "observe", observation: { status, sequence }, order: ++this.order, source });
  }
  seedStatus(threadId: string, status?: AppServerThreadStatus, sequence = this.reserveStatusSequence()): AppServerThreadStatus | undefined {
    if (!status || (status !== "active" && !this.activities.has(threadId))) return status;
    return this.transition(threadId, { type: "seed", status, sequence, order: ++this.order }).providerStatus;
  }
  acknowledgeObservation(threadId: string, observation: CodexStatusObservation, sequence: number): void {
    this.transition(threadId, { type: "acknowledgeObservation", observation, sequence });
  }
  restoreObservation(threadId: string, sequence: number, previous?: CodexStatusObservation): void {
    this.transition(threadId, { type: "restoreObservation", sequence, previous, order: ++this.order });
  }
  providerActive(threadId: string): boolean { return this.codex(threadId).providerStatus === "active"; }
  providerActiveThreadIds(): string[] {
    return [...this.activities].filter(([, state]) => state.providerStatus === "active")
      .sort((left, right) => left[1].providerOrder! - right[1].providerOrder!).map(([id]) => id);
  }
  get providerActiveCount(): number { return this.providerActiveThreadIds().length; }

  addStartingOrigin(origin: StartingTurnOrigin): void {
    if (origin.backend === "codex") this.transition(origin.threadId, { type: "originAdded", origin, order: ++this.order });
    this.indexStartingOrigin(origin);
  }

  private indexStartingOrigin(owner: StartingTurnOrigin): void {
    const value = this.startingOrigin(owner);
    const key = buildThreadIdentityKey(value.backend, value.threadId);
    const entries = this.originsByThread.get(key) ?? new Map<StartingTurnOrigin, StartingTurnOrigin>();
    entries.set(owner, value);
    this.originsByThread.set(key, entries);
  }

  private unindexStartingOrigin(owner: StartingTurnOrigin): boolean {
    const value = this.startingOrigin(owner);
    const key = buildThreadIdentityKey(value.backend, value.threadId);
    const entries = this.originsByThread.get(key);
    if (!entries?.delete(owner)) return false;
    if (!entries.size) this.originsByThread.delete(key);
    return true;
  }

  rememberTurnInputSource(
    turn: TurnIdentity,
    source: TurnInputSource,
    admittedCodexTurnSequence?: number,
    reviewFix?: boolean,
  ): void {
    const key = turnInputSourceKey(turn);
    this.turnInputSources.set(key, {
      source,
      ...(reviewFix || this.turnInputSources.get(key)?.reviewFix ? { reviewFix: true } : {}),
      admittedCodexTurnSequence,
    });
  }

  markTurnReviewFix(turn: TurnIdentity): boolean {
    const key = turnInputSourceKey(turn);
    const existing = this.turnInputSources.get(key);
    if (existing?.reviewFix) return false;
    this.turnInputSources.set(key, { ...existing, reviewFix: true });
    return true;
  }

  readTurnInputSource(turn: TurnIdentity): TurnInputSource | undefined {
    return this.turnInputSources.get(turnInputSourceKey(turn))?.source;
  }

  readTurnReviewFix(turn: TurnIdentity): boolean | undefined {
    const record = this.turnInputSources.get(turnInputSourceKey(turn));
    return record ? record.reviewFix === true : undefined;
  }

  private readPendingCodexTurnInputRecord(
    threadId: string,
    observedSequence: number | undefined,
  ): TurnInputSourceRecord | undefined {
    const pending = this.turnInputSources.get(turnInputSourceKey({ backend: "codex", threadId, turnId: buildPendingTurnId(threadId) }));
    // A redelivered start for an older turn cannot consume a newer admission.
    if (observedSequence !== undefined && observedSequence <= (pending?.admittedCodexTurnSequence ?? -1)) return undefined;
    return pending;
  }

  readPendingCodexTurnInputSource(threadId: string, observedSequence: number | undefined): TurnInputSource | undefined {
    return this.readPendingCodexTurnInputRecord(threadId, observedSequence)?.source;
  }

  readPendingCodexTurnReviewFix(threadId: string, observedSequence: number | undefined): boolean | undefined {
    const pending = this.readPendingCodexTurnInputRecord(threadId, observedSequence);
    return pending ? pending.reviewFix === true : undefined;
  }

  /** Returns false when an older notification must leave the placeholder alone. */
  transferPendingCodexTurnInputSource(threadId: string, turnId: string, observedSequence: number | undefined): boolean {
    if (isPendingTurnId(threadId, turnId)) return true;
    const turn = { backend: "codex" as const, threadId, turnId };
    const pendingKey = turnInputSourceKey({ ...turn, turnId: buildPendingTurnId(threadId) });
    const pending = this.readPendingCodexTurnInputRecord(threadId, observedSequence);
    if (pending === undefined) return !this.turnInputSources.has(pendingKey);
    if (this.readTurnInputSource(turn) === undefined) {
      this.rememberTurnInputSource(turn, pending.source ?? "unknown", undefined, pending.reviewFix);
    }
    this.turnInputSources.delete(pendingKey);
    return true;
  }
  removeStartingOrigin(origin: StartingTurnOrigin): void {
    if (!this.unindexStartingOrigin(origin)) return;
    if (origin.backend === "codex") {
      this.transition(origin.threadId, { type: "originRemoved", origin });
    }
  }
  startingOriginsForThread(thread: Pick<TurnIdentity, "backend" | "threadId">): Iterable<StartingTurnOrigin> {
    return this.originsByThread.get(buildThreadIdentityKey(thread.backend, thread.threadId))?.values() ?? [];
  }
  startingOrigins(): StartingTurnOrigin[] {
    return [...this.originsByThread.values()].flatMap(entries => [...entries.values()]);
  }
  startingOrigin(owner: StartingTurnOrigin): StartingTurnOrigin {
    // The Codex reducer updates only the receipt value, never its owner.
    if (owner.backend !== "codex") return owner;
    return this.codex(owner.threadId).origins.find(origin => origin.owner === owner)?.value ?? owner;
  }
  bindStartingOrigin(origin: StartingTurnOrigin, turn: { threadId: string; turnId: string }): void {
    if (!this.unindexStartingOrigin(origin)) return;
    if (origin.backend === "codex") {
      this.transition(origin.threadId, { type: "originBound", origin, turn });
    } else {
      origin.threadId = turn.threadId;
      origin.turnId = turn.turnId;
    }
    this.indexStartingOrigin(origin);
  }

  private reviewTransition(identity: { backend: AppServerBackendKind; threadId: string }, event: CodexThreadActivityEvent): void {
    if (identity.backend === "codex") this.transition(identity.threadId, event);
    else {
      const key = buildThreadIdentityKey(identity.backend, identity.threadId);
      const previous = this.otherProviderReviewActivities.get(key)?.state ?? this.emptyActivity;
      const next = transition(previous, event);
      this.otherProviderReviewActivities.set(key, { backend: identity.backend, threadId: identity.threadId, state: next });
    }
  }

  private reviewActivity({ backend, threadId }: ReviewStartOwner): CodexThreadActivity {
    return backend === "codex" ? this.codex(threadId)
      : this.otherProviderReviewActivities.get(buildThreadIdentityKey(backend, threadId))?.state ?? this.emptyActivity;
  }

  reviewAdmissionsForThread(thread: ReviewStartOwner): readonly ReviewAdmission[] {
    return this.reviewQueue.list(thread);
  }
  reviewAdmissions(): PendingReviewStartRecord[] { return this.reviewQueue.list(); }
  reviewAdmission(id: string): PendingReviewStartRecord | undefined { return this.reviewQueue.get(id); }
  setReviewAdmission(record: PendingReviewStartRecord): void {
    let admission: ReviewAdmission;
    if (record.status === "started") {
      if (record.reviewThreadId === undefined || record.reviewTurnId === undefined) throw new Error("A started review admission requires its child and turn identities");
      admission = { ...record, status: record.status, reviewThreadId: record.reviewThreadId, reviewTurnId: record.reviewTurnId };
    } else if (record.status === "failed" || record.status === "cancelled") {
      if (record.error === undefined) throw new Error("A refused review admission requires its reason");
      admission = { ...record, status: record.status, error: record.error };
    } else admission = { ...record, status: record.status };
    this.reviewQueue.set(admission);
  }

  beginReviewStart({ backend, threadId }: ReviewStartOwner): ReviewStartOwner {
    const owner = { backend, threadId };
    this.reviewTransition(owner, { type: "reviewStartOpened", owner });
    this.openReviewStartThreads.set(buildThreadIdentityKey(backend, threadId), owner);
    return owner;
  }
  endReviewStart(owner: ReviewStartOwner): void {
    this.reviewTransition(owner, { type: "reviewStartClosed", owner });
    if (!this.reviewActivity(owner).reviewStarts.length) {
      this.openReviewStartThreads.delete(buildThreadIdentityKey(owner.backend, owner.threadId));
    }
  }
  recordReviewTerminal(terminal: ReviewTerminal): void {
    // A pending start can return any child identity, including a different provider.
    for (const thread of this.openReviewStartThreads.values()) {
      this.reviewTransition(thread, { type: "reviewTerminal", terminal });
    }
  }
  reviewStartTerminal(owner: ReviewStartOwner, key: string): ReviewTerminal | undefined {
    return this.reviewActivity(owner).reviewStarts.find(start => start.owner === owner)?.terminals
      .find(terminal => buildActiveTurnKey(terminal.backend, terminal.threadId, terminal.turnId) === key);
  }

  liveReviewRecords(): ReadonlyMap<string, ReviewSubAgentRecord> {
    return this.cachedLiveReviews ??= new Map([...this.reviewsByChild.values()].flatMap(child => [...child.members])
      .sort(([left], [right]) => left - right)
      .map(([, record]) => [buildActiveTurnKey(record.backend, record.reviewThreadId, record.turnId), record]));
  }
  liveReviewsForChild(backend: AppServerBackendKind, threadId: string): ReadonlyMap<string, ReviewSubAgentRecord> | undefined {
    const child = this.reviewsByChild.get(buildThreadIdentityKey(backend, threadId));
    if (!child) return undefined;
    return child.byTurn ??= new Map(Array.from(child.members.values(), record => [record.turnId, record]));
  }
  liveReviewForParent(backend: AppServerBackendKind, threadId: string, turnId?: string): ReviewSubAgentRecord | undefined {
    return this.reviewActivity({ backend, threadId }).liveReviews.find(({ record }) => !turnId || record.turnId === turnId)?.record;
  }
  private reviewMembership(record: ReviewSubAgentRecord) {
    return this.reviewActivity({ backend: record.parentBackend, threadId: record.parentThreadId }).liveReviews.find(
      entry => entry.record.backend === record.backend && entry.record.reviewThreadId === record.reviewThreadId
        && entry.record.turnId === record.turnId,
    );
  }
  activateReview(record: ReviewSubAgentRecord): void {
    const order = this.reviewMembership(record)?.order ?? ++this.order;
    this.reviewTransition({ backend: record.parentBackend, threadId: record.parentThreadId }, { type: "reviewActivated", record, order });
    const key = buildThreadIdentityKey(record.backend, record.reviewThreadId);
    const child = this.reviewsByChild.get(key) ?? { members: new Map<number, ReviewSubAgentRecord>() };
    child.members.set(order, record);
    child.byTurn = undefined;
    this.reviewsByChild.set(key, child);
    this.cachedLiveReviews = undefined;
  }
  finishReview(review: string | ReviewSubAgentRecord): void {
    const record = typeof review === "string" ? this.liveReviewRecords().get(review) : review;
    if (!record) return;
    const membership = this.reviewMembership(record);
    if (membership?.record !== record) return;
    this.reviewTransition({ backend: record.parentBackend, threadId: record.parentThreadId }, { type: "reviewFinished", record });
    const key = buildThreadIdentityKey(record.backend, record.reviewThreadId);
    const child = this.reviewsByChild.get(key)!;
    child.members.delete(membership.order);
    child.byTurn = undefined;
    if (!child.members.size) this.reviewsByChild.delete(key);
    this.cachedLiveReviews = undefined;
  }

  reviewChildParent(key: string): Omit<ReviewChildLink, "key"> | undefined { return this.reviewParents.get(key); }
  linkReviewChild(key: string, parent: Omit<ReviewChildLink, "key">): void {
    this.unlinkReviewChild(key);
    const { parentBackend, parentThreadId } = parent;
    this.reviewTransition({ backend: parentBackend, threadId: parentThreadId }, {
      type: "reviewChildLinked", link: { key, parentBackend, parentThreadId },
    });
    this.reviewParents.set(key, { parentBackend, parentThreadId });
  }
  unlinkReviewChild(key: string): void {
    const parent = this.reviewParents.get(key);
    if (!parent) return;
    this.reviewTransition({ backend: parent.parentBackend, threadId: parent.parentThreadId }, { type: "reviewChildUnlinked", key });
    this.reviewParents.delete(key);
  }
}
