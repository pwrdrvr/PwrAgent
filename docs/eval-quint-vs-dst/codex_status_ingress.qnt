// Formal Quint specification of PwrAgent's Codex Provider Ingress Status
// Sequencing & Turn Readiness (codex-thread-activity.ts + backend-registry.ts).
// Captures the invariants repaired by PR #5064 and PR #5096:
//  - Separate statusWatermark vs lifecycleStatusWatermark
//  - Sequence reservation at ingress (before awaits)
//  - Read-only thread snapshots never re-asserting "active" after lifecycle events
//  - Post-await listener fan-out guard preventing stale idle from clearing an
//    active subsequent turn's thinking indicator
module codex_status_ingress {
  type EventKind = str // "turn_started" | "turn_completed" | "status_active" | "status_idle" | "read_active" | "read_idle"

  type PendingEvent = {
    id: int,
    kind: EventKind,
    turnId: int,
    reservedSeq: int,
    // Tracks whether state-observation completed and only listener fan-out remains
    // (models the post-await suspension point fixed in PR #5096).
    stage: str, // "pre_observe" | "pre_fanout"
  }

  var seqCounter: int
  var nextEventId: int
  var nextTurnId: int
  var statusWatermark: int
  var lifecycleStatusWatermark: int
  var providerStatus: str
  var activeTurnId: int
  // True once provider has emitted turn_started for current turn and not yet turn_completed
  var providerTurnRunning: bool
  var providerCurrentTurnId: int
  var listenerThinking: bool
  var pending: Set[PendingEvent]
  var lastAction: str

  // Effective busy state mirrored from codexThreadHasActiveTurn
  val threadHasActiveTurn: bool =
    activeTurnId > 0 or providerStatus == "active"

  action init = all {
    seqCounter' = 0,
    nextEventId' = 1,
    nextTurnId' = 1,
    statusWatermark' = 0,
    lifecycleStatusWatermark' = 0,
    providerStatus' = "none",
    activeTurnId' = 0,
    providerTurnRunning' = false,
    providerCurrentTurnId' = 0,
    listenerThinking' = false,
    pending' = Set(),
    lastAction' = "init",
  }

  // Provider starts a new turn; ingress synchronously reserves a status sequence
  // (PR #5064) and queues turn/started delivery.
  action ingressTurnStarted: bool = all {
    not(providerTurnRunning),
    nextTurnId <= 4,
    val tid = nextTurnId
    val seq = seqCounter + 1
    val ev: PendingEvent = {
      id: nextEventId,
      kind: "turn_started",
      turnId: tid,
      reservedSeq: seq,
      stage: "pre_observe",
    }
    all {
      seqCounter' = seq,
      nextEventId' = nextEventId + 1,
      nextTurnId' = nextTurnId + 1,
      providerTurnRunning' = true,
      providerCurrentTurnId' = tid,
      pending' = pending.union(Set(ev)),
      statusWatermark' = statusWatermark,
      lifecycleStatusWatermark' = lifecycleStatusWatermark,
      providerStatus' = providerStatus,
      activeTurnId' = activeTurnId,
      listenerThinking' = listenerThinking,
      lastAction' = "ingressTurnStarted",
    }
  }

  // Provider emits thread/status/changed(active) while a turn is running.
  action ingressStatusActive: bool = all {
    providerTurnRunning,
    nextEventId <= 12,
    val seq = seqCounter + 1
    val ev: PendingEvent = {
      id: nextEventId,
      kind: "status_active",
      turnId: providerCurrentTurnId,
      reservedSeq: seq,
      stage: "pre_observe",
    }
    all {
      seqCounter' = seq,
      nextEventId' = nextEventId + 1,
      pending' = pending.union(Set(ev)),
      nextTurnId' = nextTurnId,
      providerTurnRunning' = providerTurnRunning,
      providerCurrentTurnId' = providerCurrentTurnId,
      statusWatermark' = statusWatermark,
      lifecycleStatusWatermark' = lifecycleStatusWatermark,
      providerStatus' = providerStatus,
      activeTurnId' = activeTurnId,
      listenerThinking' = listenerThinking,
      lastAction' = "ingressStatusActive",
    }
  }

  // Provider emits turn/completed for the running turn.
  action ingressTurnCompleted: bool = all {
    providerTurnRunning,
    nextEventId <= 12,
    val seq = seqCounter + 1
    val ev: PendingEvent = {
      id: nextEventId,
      kind: "turn_completed",
      turnId: providerCurrentTurnId,
      reservedSeq: seq,
      stage: "pre_observe",
    }
    all {
      seqCounter' = seq,
      nextEventId' = nextEventId + 1,
      providerTurnRunning' = false,
      pending' = pending.union(Set(ev)),
      nextTurnId' = nextTurnId,
      providerCurrentTurnId' = providerCurrentTurnId,
      statusWatermark' = statusWatermark,
      lifecycleStatusWatermark' = lifecycleStatusWatermark,
      providerStatus' = providerStatus,
      activeTurnId' = activeTurnId,
      listenerThinking' = listenerThinking,
      lastAction' = "ingressTurnCompleted",
    }
  }

  // Provider emits thread/status/changed(idle) once a turn finishes (may race turn/completed or next turn!).
  action ingressStatusIdle: bool = all {
    not(providerTurnRunning),
    providerCurrentTurnId > 0,
    nextEventId <= 12,
    val seq = seqCounter + 1
    val ev: PendingEvent = {
      id: nextEventId,
      kind: "status_idle",
      turnId: providerCurrentTurnId,
      reservedSeq: seq,
      stage: "pre_observe",
    }
    all {
      seqCounter' = seq,
      nextEventId' = nextEventId + 1,
      pending' = pending.union(Set(ev)),
      nextTurnId' = nextTurnId,
      providerTurnRunning' = providerTurnRunning,
      providerCurrentTurnId' = providerCurrentTurnId,
      statusWatermark' = statusWatermark,
      lifecycleStatusWatermark' = lifecycleStatusWatermark,
      providerStatus' = providerStatus,
      activeTurnId' = activeTurnId,
      listenerThinking' = listenerThinking,
      lastAction' = "ingressStatusIdle",
    }
  }

  // Concurrent thread/read snapshot started with a reserved sequence; may return stale "active" or "idle".
  action ingressReadSnapshot(reportedActive: bool): bool = all {
    nextEventId <= 12,
    val seq = seqCounter + 1
    val ev: PendingEvent = {
      id: nextEventId,
      kind: if (reportedActive) "read_active" else "read_idle",
      turnId: 0,
      reservedSeq: seq,
      stage: "pre_observe",
    }
    all {
      seqCounter' = seq,
      nextEventId' = nextEventId + 1,
      pending' = pending.union(Set(ev)),
      nextTurnId' = nextTurnId,
      providerTurnRunning' = providerTurnRunning,
      providerCurrentTurnId' = providerCurrentTurnId,
      statusWatermark' = statusWatermark,
      lifecycleStatusWatermark' = lifecycleStatusWatermark,
      providerStatus' = providerStatus,
      activeTurnId' = activeTurnId,
      listenerThinking' = listenerThinking,
      lastAction' = "ingressReadSnapshot",
    }
  }

  // Pure codex-thread-activity.ts observe reducer step + backend-registry.ts ingress observe stage.
  action observeEvent(ev: PendingEvent): bool = all {
    ev.in(pending),
    ev.stage == "pre_observe",
    val isRead = ev.kind == "read_active" or ev.kind == "read_idle"
    val obsStatus =
      if (ev.kind == "turn_started" or ev.kind == "status_active" or ev.kind == "read_active") "active"
      else "idle"
    // PR #5064: stale thread/status/changed is dropped before observing
    val staleStatusDropped =
      (ev.kind == "status_active" or ev.kind == "status_idle")
        and ev.reservedSeq < lifecycleStatusWatermark
    // PR #5096: read-only snapshot never asserts "active" once lifecycle events exist
    val readActiveBlocked =
      isRead and obsStatus == "active" and lifecycleStatusWatermark > 0
    val nextLifecycleWm =
      if (staleStatusDropped or isRead) lifecycleStatusWatermark
      else if (ev.reservedSeq > lifecycleStatusWatermark) ev.reservedSeq
      else lifecycleStatusWatermark
    val floor =
      if (not(isRead) and obsStatus != "active") lifecycleStatusWatermark
      else statusWatermark
    val acceptObservation =
      not(staleStatusDropped)
        and not(readActiveBlocked)
        and ev.reservedSeq >= floor
    val nextStatusWm =
      if (acceptObservation and ev.reservedSeq > statusWatermark) ev.reservedSeq
      else statusWatermark
    val nextProviderStatus =
      if (acceptObservation) obsStatus
      else providerStatus
    val nextActiveTurn =
      if (ev.kind == "turn_started") ev.turnId
      else if (ev.kind == "turn_completed" and activeTurnId == ev.turnId) 0
      else activeTurnId
    val needsFanout = not(isRead) and not(staleStatusDropped)
    val fanoutEv: PendingEvent = { ...ev, stage: "pre_fanout" }
    all {
      statusWatermark' = nextStatusWm,
      lifecycleStatusWatermark' = nextLifecycleWm,
      providerStatus' = nextProviderStatus,
      activeTurnId' = nextActiveTurn,
      pending' =
        if (needsFanout) pending.exclude(Set(ev)).union(Set(fanoutEv))
        else pending.exclude(Set(ev)),

      seqCounter' = seqCounter,
      nextEventId' = nextEventId,
      nextTurnId' = nextTurnId,
      providerTurnRunning' = providerTurnRunning,
      providerCurrentTurnId' = providerCurrentTurnId,
      listenerThinking' = listenerThinking,
      lastAction' = "observeEvent",
    }
  }

  // Post-await fan-out to listeners (observeTurnListeners in backend-registry.ts).
  // PR #5096 added the recheck against lifecycleStatusWatermark here!
  action fanoutEvent(ev: PendingEvent): bool = all {
    ev.in(pending),
    ev.stage == "pre_fanout",
    val staleFanoutDropped =
      (ev.kind == "status_active" or ev.kind == "status_idle")
        and ev.reservedSeq < lifecycleStatusWatermark
    val nextThinking =
      if (staleFanoutDropped) listenerThinking
      else if (ev.kind == "turn_started" or ev.kind == "status_active") true
      else if (ev.kind == "turn_completed") (activeTurnId > 0)
      else if (ev.kind == "status_idle") false
      else listenerThinking
    all {
      pending' = pending.exclude(Set(ev)),
      listenerThinking' = nextThinking,

      seqCounter' = seqCounter,
      nextEventId' = nextEventId,
      nextTurnId' = nextTurnId,
      statusWatermark' = statusWatermark,
      lifecycleStatusWatermark' = lifecycleStatusWatermark,
      providerStatus' = providerStatus,
      activeTurnId' = activeTurnId,
      providerTurnRunning' = providerTurnRunning,
      providerCurrentTurnId' = providerCurrentTurnId,
      lastAction' = "fanoutEvent",
    }
  }

  action step = any {
    ingressTurnStarted,
    ingressStatusActive,
    ingressTurnCompleted,
    ingressStatusIdle,
    all {
      nondet rep = Set(true, false).oneOf()
      ingressReadSnapshot(rep),
    },
    all {
      pending.filter(e => e.stage == "pre_observe").size() > 0,
      nondet e = pending.filter(x => x.stage == "pre_observe").oneOf()
      observeEvent(e),
    },
    all {
      pending.filter(e => e.stage == "pre_fanout").size() > 0,
      nondet e = pending.filter(x => x.stage == "pre_fanout").oneOf()
      fanoutEvent(e),
    },
  }

  // --- Invariants ---

  // I1: lifecycleStatusWatermark never exceeds statusWatermark? No — a stale lifecycle
  //     active can bump lifecycleStatusWatermark without bumping statusWatermark if
  //     a read already advanced statusWatermark! Instead: lifecycleStatusWatermark <= seqCounter
  //     and statusWatermark <= seqCounter.
  val invWatermarksBounded: bool =
    statusWatermark <= seqCounter and lifecycleStatusWatermark <= seqCounter

  // I2 (PR #5096 mid-turn thinking clearance):
  // Once turn_started has been fanned out (and no newer turn_completed has been observed),
  // a stale status_idle from an earlier turn must NEVER clear listenerThinking while
  // activeTurnId > 0 and providerTurnRunning and no turn_completed for activeTurnId is pending.
  val invNoStaleIdleClearanceDuringActiveTurn: bool =
    (activeTurnId > 0
      and providerTurnRunning
      and providerCurrentTurnId == activeTurnId
      and not(pending.exists(e => e.kind == "turn_started" and e.turnId == activeTurnId)))
      implies listenerThinking

  // I3 (PR #5096 read-active after terminal):
  // If no turn is running at the provider and all lifecycle events have drained,
  // a stale read_active must NOT leave providerStatus == "active".
  val invIdleAfterDrainDespiteStaleReads: bool =
    (not(providerTurnRunning)
      and lifecycleStatusWatermark > 0
      and activeTurnId == 0
      and not(pending.exists(e => e.kind == "turn_started" or e.kind == "turn_completed" or e.kind == "status_idle")))
      implies (providerStatus != "active")

  val allInvariants: bool =
    invWatermarksBounded
      and invNoStaleIdleClearanceDuringActiveTurn
      and invIdleAfterDrainDespiteStaleReads
}
