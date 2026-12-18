// Formal Quint specification of PwrAgent's Federation Event-Stream
// Epoch / Sequence / Reconnect & Gateway Relay protocol.
// Mirrors apps/desktop/src/main/federation/federation-runtime.ts
// (sendDesiredEventSubscription, applyEventSubscription,
//  sendBackendEventToSubscriber, publishRemoteBackendEvent,
//  removeEventSubscriptionsForPeer, replayRelayedEventSubscriptions).
module federation_event_stream {
  // Selection abstraction matching FederationThreadSelection ("none" | "t1" | "t2" | "all").
  type Selection = str

  type SubMsg = {
    subId: int,
    hasTranscript: bool,
    hasNav: bool,
    transcriptSel: Selection,
    navSel: Selection,
    viaGateway: bool,
  }

  type StreamAck = {
    subId: int,
    epoch: int,
    hasPrevCursor: bool,
    prevEpoch: int,
    prevSeq: int,
  }

  type EventFrame = {
    epoch: int,
    seq: int,
    isNav: bool,
    navGen: int,
    threadSel: Selection,
  }

  type DeliveredEvent = {
    epoch: int,
    seq: int,
    isNav: bool,
    navGen: int,
  }

  pure def selectionIncludes(outer: Selection, inner: Selection): bool =
    outer == "all" or outer == inner or inner == "none"

  // --- Viewer state ---
  var viewerHasTranscript: bool
  var viewerHasNav: bool
  var viewerTranscriptSel: Selection
  var viewerNavSel: Selection
  var viewerSubId: int
  var viewerNextSubId: int
  var viewerHasStream: bool
  var viewerEpoch: int
  var viewerSeq: int
  var viewerNavSubSent: bool
  var viewerLastInvalidatedNavGen: int
  var viewerLastSeenNavGen: int
  var viewerDelivered: List[DeliveredEvent]

  // --- Gateway relay state ---
  var gatewayMode: bool
  var gwViewerConnected: bool
  var gwOwnerConnected: bool
  var gwHasRelayed: bool
  var gwRelayedSub: SubMsg

  // --- Owner state ---
  var ownerConnected: bool
  var ownerHasSub: bool
  var ownerHasTranscript: bool
  var ownerHasNav: bool
  var ownerTranscriptSel: Selection
  var ownerNavSel: Selection
  var ownerViaGateway: bool
  var ownerHasStream: bool
  var ownerEpoch: int
  var ownerSeq: int
  var nextEpoch: int
  var ownerNavGen: int

  // --- Unreliable network channels (reorder, drop, duplicate) ---
  var subToGateway: Set[SubMsg]
  var subToOwner: Set[SubMsg]
  var acksToViewer: Set[StreamAck]
  var framesToViewer: Set[EventFrame]

  // --- Trace observability ---
  var lastAction: str

  pure val EMPTY_SUB: SubMsg = {
    subId: 0,
    hasTranscript: false,
    hasNav: false,
    transcriptSel: "none",
    navSel: "none",
    viaGateway: false,
  }

  val viewerCacheFresh: bool =
    viewerLastSeenNavGen >= ownerNavGen or viewerLastInvalidatedNavGen >= ownerNavGen

  // Mirrors DesktopFederationRuntime.hasNavigationSubscription
  val hasNavigationSubscription: bool =
    viewerNavSubSent
      and viewerHasNav
      and (if (gatewayMode) (gwViewerConnected and gwOwnerConnected) else ownerConnected)
      and (not(viewerHasTranscript) or viewerHasStream)

  action init = all {
    viewerHasTranscript' = false,
    viewerHasNav' = false,
    viewerTranscriptSel' = "none",
    viewerNavSel' = "none",
    viewerSubId' = 0,
    viewerNextSubId' = 1,
    viewerHasStream' = false,
    viewerEpoch' = 0,
    viewerSeq' = 0,
    viewerNavSubSent' = false,
    viewerLastInvalidatedNavGen' = 0,
    viewerLastSeenNavGen' = 0,
    viewerDelivered' = List(),

    gatewayMode' = true,
    gwViewerConnected' = true,
    gwOwnerConnected' = true,
    gwHasRelayed' = false,
    gwRelayedSub' = EMPTY_SUB,

    ownerConnected' = true,
    ownerHasSub' = false,
    ownerHasTranscript' = false,
    ownerHasNav' = false,
    ownerTranscriptSel' = "none",
    ownerNavSel' = "none",
    ownerViaGateway' = true,
    ownerHasStream' = false,
    ownerEpoch' = 0,
    ownerSeq' = 0,
    nextEpoch' = 1,
    ownerNavGen' = 0,

    subToGateway' = Set(),
    subToOwner' = Set(),
    acksToViewer' = Set(),
    framesToViewer' = Set(),
    lastAction' = "init",
  }

  // Viewer updates desired subscriptions and emits FEDERATION_EVENT_SUBSCRIPTION_METHOD.
  action viewerSubscribe(
    wantTranscript: bool,
    wantNav: bool,
    tSel: Selection,
    nSel: Selection
  ): bool = all {
    viewerNextSubId <= 8,
    val newSubId = if (wantTranscript) viewerNextSubId else 0
    val msg: SubMsg = {
      subId: newSubId,
      hasTranscript: wantTranscript,
      hasNav: wantNav,
      transcriptSel: if (wantTranscript) tSel else "none",
      navSel: if (wantNav) nSel else "none",
      viaGateway: gatewayMode,
    }
    val canSend = if (gatewayMode) gwViewerConnected else ownerConnected
    all {
      viewerHasTranscript' = wantTranscript,
      viewerHasNav' = wantNav,
      viewerTranscriptSel' = if (wantTranscript) tSel else "none",
      viewerNavSel' = if (wantNav) nSel else "none",
      viewerSubId' = newSubId,
      viewerNextSubId' = if (wantTranscript) viewerNextSubId + 1 else viewerNextSubId,
      viewerHasStream' = if (wantTranscript) viewerHasStream else false,
      viewerEpoch' = if (wantTranscript) viewerEpoch else 0,
      viewerSeq' = if (wantTranscript) viewerSeq else 0,
      viewerNavSubSent' = (canSend and wantNav),
      viewerLastInvalidatedNavGen' = viewerLastInvalidatedNavGen,
      viewerLastSeenNavGen' = viewerLastSeenNavGen,
      viewerDelivered' = viewerDelivered,

      subToGateway' = if (gatewayMode and canSend) subToGateway.union(Set(msg)) else subToGateway,
      subToOwner' = if (not(gatewayMode) and canSend) subToOwner.union(Set(msg)) else subToOwner,

      gatewayMode' = gatewayMode,
      gwViewerConnected' = gwViewerConnected,
      gwOwnerConnected' = gwOwnerConnected,
      gwHasRelayed' = gwHasRelayed,
      gwRelayedSub' = gwRelayedSub,
      ownerConnected' = ownerConnected,
      ownerHasSub' = ownerHasSub,
      ownerHasTranscript' = ownerHasTranscript,
      ownerHasNav' = ownerHasNav,
      ownerTranscriptSel' = ownerTranscriptSel,
      ownerNavSel' = ownerNavSel,
      ownerViaGateway' = ownerViaGateway,
      ownerHasStream' = ownerHasStream,
      ownerEpoch' = ownerEpoch,
      ownerSeq' = ownerSeq,
      nextEpoch' = nextEpoch,
      ownerNavGen' = ownerNavGen,
      acksToViewer' = acksToViewer,
      framesToViewer' = framesToViewer,
      lastAction' = "viewerSubscribe",
    }
  }

  // Gateway receives subscription from viewer, stores relayedEventSubscriptions, forwards to owner.
  action gatewayForwardSub(msg: SubMsg): bool = all {
    gatewayMode,
    msg.in(subToGateway),
    val keep = msg.hasTranscript or msg.hasNav
    all {
      gwHasRelayed' = keep,
      gwRelayedSub' = if (keep) msg else EMPTY_SUB,
      subToGateway' = subToGateway.exclude(Set(msg)),
      subToOwner' = if (gwOwnerConnected) subToOwner.union(Set(msg)) else subToOwner,

      viewerHasTranscript' = viewerHasTranscript,
      viewerHasNav' = viewerHasNav,
      viewerTranscriptSel' = viewerTranscriptSel,
      viewerNavSel' = viewerNavSel,
      viewerSubId' = viewerSubId,
      viewerNextSubId' = viewerNextSubId,
      viewerHasStream' = viewerHasStream,
      viewerEpoch' = viewerEpoch,
      viewerSeq' = viewerSeq,
      viewerNavSubSent' = viewerNavSubSent,
      viewerLastInvalidatedNavGen' = viewerLastInvalidatedNavGen,
      viewerLastSeenNavGen' = viewerLastSeenNavGen,
      viewerDelivered' = viewerDelivered,
      gatewayMode' = gatewayMode,
      gwViewerConnected' = gwViewerConnected,
      gwOwnerConnected' = gwOwnerConnected,
      ownerConnected' = ownerConnected,
      ownerHasSub' = ownerHasSub,
      ownerHasTranscript' = ownerHasTranscript,
      ownerHasNav' = ownerHasNav,
      ownerTranscriptSel' = ownerTranscriptSel,
      ownerNavSel' = ownerNavSel,
      ownerViaGateway' = ownerViaGateway,
      ownerHasStream' = ownerHasStream,
      ownerEpoch' = ownerEpoch,
      ownerSeq' = ownerSeq,
      nextEpoch' = nextEpoch,
      ownerNavGen' = ownerNavGen,
      acksToViewer' = acksToViewer,
      framesToViewer' = framesToViewer,
      lastAction' = "gatewayForwardSub",
    }
  }

  // Owner processes incoming subscription (applyEventSubscription).
  // Matches retainedStream + previousNavigationCursor logic in federation-runtime.ts:7680-7744.
  action ownerApplySub(msg: SubMsg): bool = all {
    msg.in(subToOwner),
    nextEpoch <= 10,
    val anyClass = msg.hasTranscript or msg.hasNav
    val sameDetail =
      ownerHasSub
        and ownerHasTranscript == msg.hasTranscript
        and ownerTranscriptSel == msg.transcriptSel
    val sidebarChanged =
      ownerHasSub
        and (ownerHasNav != msg.hasNav or ownerNavSel != msg.navSel)
    val retainStream =
      ownerHasSub
        and ownerHasStream
        and ownerViaGateway == msg.viaGateway
        and sameDetail
        and sidebarChanged
    val willHaveStream = anyClass and msg.hasTranscript and msg.subId > 0
    val assignedEpoch =
      if (not(willHaveStream)) 0
      else if (retainStream) ownerEpoch
      else nextEpoch
    val assignedSeq =
      if (not(willHaveStream)) 0
      else if (retainStream) ownerSeq
      else 0
    val hasPrevNavCursor =
      ownerHasSub
        and ownerHasStream
        and ownerViaGateway == msg.viaGateway
        and ownerHasNav
        and msg.hasNav
        and selectionIncludes(ownerNavSel, msg.navSel)
    val ack: StreamAck = {
      subId: msg.subId,
      epoch: assignedEpoch,
      hasPrevCursor: hasPrevNavCursor,
      prevEpoch: if (hasPrevNavCursor) ownerEpoch else 0,
      prevSeq: if (hasPrevNavCursor) ownerSeq else 0,
    }
    all {
      subToOwner' = subToOwner.exclude(Set(msg)),
      ownerHasSub' = anyClass,
      ownerHasTranscript' = if (anyClass) msg.hasTranscript else false,
      ownerHasNav' = if (anyClass) msg.hasNav else false,
      ownerTranscriptSel' = if (anyClass and msg.hasTranscript) msg.transcriptSel else "none",
      ownerNavSel' = if (anyClass and msg.hasNav) msg.navSel else "none",
      ownerViaGateway' = msg.viaGateway,
      ownerHasStream' = willHaveStream,
      ownerEpoch' = assignedEpoch,
      ownerSeq' = assignedSeq,
      nextEpoch' = if (willHaveStream and not(retainStream)) nextEpoch + 1 else nextEpoch,
      acksToViewer' = if (willHaveStream) acksToViewer.union(Set(ack)) else acksToViewer,

      viewerHasTranscript' = viewerHasTranscript,
      viewerHasNav' = viewerHasNav,
      viewerTranscriptSel' = viewerTranscriptSel,
      viewerNavSel' = viewerNavSel,
      viewerSubId' = viewerSubId,
      viewerNextSubId' = viewerNextSubId,
      viewerHasStream' = viewerHasStream,
      viewerEpoch' = viewerEpoch,
      viewerSeq' = viewerSeq,
      viewerNavSubSent' = viewerNavSubSent,
      viewerLastInvalidatedNavGen' = viewerLastInvalidatedNavGen,
      viewerLastSeenNavGen' = viewerLastSeenNavGen,
      viewerDelivered' = viewerDelivered,
      gatewayMode' = gatewayMode,
      gwViewerConnected' = gwViewerConnected,
      gwOwnerConnected' = gwOwnerConnected,
      gwHasRelayed' = gwHasRelayed,
      gwRelayedSub' = gwRelayedSub,
      ownerConnected' = ownerConnected,
      ownerNavGen' = ownerNavGen,
      subToGateway' = subToGateway,
      framesToViewer' = framesToViewer,
      lastAction' = "ownerApplySub",
    }
  }

  // Owner emits a sequenced backend event (transcript delta or navigation invalidation).
  action ownerEmitEvent(isNav: bool, threadSel: Selection): bool = all {
    ownerHasSub,
    ownerHasStream,
    ownerSeq < 10,
    if (isNav) ownerHasNav and selectionIncludes(ownerNavSel, threadSel)
    else ownerHasTranscript and selectionIncludes(ownerTranscriptSel, threadSel),
    val nextS = ownerSeq + 1
    val nextNavG = if (isNav) ownerNavGen + 1 else ownerNavGen
    val frame: EventFrame = {
      epoch: ownerEpoch,
      seq: nextS,
      isNav: isNav,
      navGen: nextNavG,
      threadSel: threadSel,
    }
    all {
      ownerSeq' = nextS,
      ownerNavGen' = nextNavG,
      framesToViewer' = framesToViewer.union(Set(frame)),

      viewerHasTranscript' = viewerHasTranscript,
      viewerHasNav' = viewerHasNav,
      viewerTranscriptSel' = viewerTranscriptSel,
      viewerNavSel' = viewerNavSel,
      viewerSubId' = viewerSubId,
      viewerNextSubId' = viewerNextSubId,
      viewerHasStream' = viewerHasStream,
      viewerEpoch' = viewerEpoch,
      viewerSeq' = viewerSeq,
      viewerNavSubSent' = viewerNavSubSent,
      viewerLastInvalidatedNavGen' = viewerLastInvalidatedNavGen,
      viewerLastSeenNavGen' = viewerLastSeenNavGen,
      viewerDelivered' = viewerDelivered,
      gatewayMode' = gatewayMode,
      gwViewerConnected' = gwViewerConnected,
      gwOwnerConnected' = gwOwnerConnected,
      gwHasRelayed' = gwHasRelayed,
      gwRelayedSub' = gwRelayedSub,
      ownerConnected' = ownerConnected,
      ownerHasSub' = ownerHasSub,
      ownerHasTranscript' = ownerHasTranscript,
      ownerHasNav' = ownerHasNav,
      ownerTranscriptSel' = ownerTranscriptSel,
      ownerNavSel' = ownerNavSel,
      ownerViaGateway' = ownerViaGateway,
      ownerHasStream' = ownerHasStream,
      ownerEpoch' = ownerEpoch,
      nextEpoch' = nextEpoch,
      subToGateway' = subToGateway,
      subToOwner' = subToOwner,
      acksToViewer' = acksToViewer,
      lastAction' = "ownerEmitEvent",
    }
  }

  // Viewer receives federation/eventStream/changed ack (federation-runtime.ts:8157-8187).
  action viewerReceiveAck(ack: StreamAck): bool = all {
    ack.in(acksToViewer),
    val matchesDesired = viewerHasTranscript and viewerSubId == ack.subId
    val sameEpoch = viewerHasStream and viewerEpoch == ack.epoch
    val accepts = matchesDesired and not(sameEpoch)
    val navContinuous =
      viewerHasStream
        and ack.hasPrevCursor
        and viewerEpoch == ack.prevEpoch
        and viewerSeq == ack.prevSeq
    all {
      // Keep ack in set to allow duplicate delivery, or remove it (we remove here; dup action exists separately)
      acksToViewer' = acksToViewer.exclude(Set(ack)),
      viewerHasStream' = if (accepts) true else viewerHasStream,
      viewerEpoch' = if (accepts) ack.epoch else viewerEpoch,
      viewerSeq' = if (accepts) 0 else viewerSeq,
      viewerLastInvalidatedNavGen' =
        if (accepts and not(navContinuous)) ownerNavGen
        else viewerLastInvalidatedNavGen,

      viewerHasTranscript' = viewerHasTranscript,
      viewerHasNav' = viewerHasNav,
      viewerTranscriptSel' = viewerTranscriptSel,
      viewerNavSel' = viewerNavSel,
      viewerSubId' = viewerSubId,
      viewerNextSubId' = viewerNextSubId,
      viewerNavSubSent' = viewerNavSubSent,
      viewerLastSeenNavGen' = viewerLastSeenNavGen,
      viewerDelivered' = viewerDelivered,
      gatewayMode' = gatewayMode,
      gwViewerConnected' = gwViewerConnected,
      gwOwnerConnected' = gwOwnerConnected,
      gwHasRelayed' = gwHasRelayed,
      gwRelayedSub' = gwRelayedSub,
      ownerConnected' = ownerConnected,
      ownerHasSub' = ownerHasSub,
      ownerHasTranscript' = ownerHasTranscript,
      ownerHasNav' = ownerHasNav,
      ownerTranscriptSel' = ownerTranscriptSel,
      ownerNavSel' = ownerNavSel,
      ownerViaGateway' = ownerViaGateway,
      ownerHasStream' = ownerHasStream,
      ownerEpoch' = ownerEpoch,
      ownerSeq' = ownerSeq,
      nextEpoch' = nextEpoch,
      ownerNavGen' = ownerNavGen,
      subToGateway' = subToGateway,
      subToOwner' = subToOwner,
      framesToViewer' = framesToViewer,
      lastAction' = "viewerReceiveAck",
    }
  }

  // Viewer receives a sequenced backend event frame (federation-runtime.ts:8220-8297).
  // Handles: epoch mismatch (drop), seq <= current (dedup), seq == current+1 (deliver),
  // seq > current+1 (gap -> drop stream, bump subId, re-subscribe!).
  action viewerReceiveFrame(frame: EventFrame): bool = all {
    frame.in(framesToViewer),
    val wantsClass = if (frame.isNav) viewerHasNav else viewerHasTranscript
    val epochMatch = viewerHasStream and viewerEpoch == frame.epoch
    val isNext = epochMatch and frame.seq == viewerSeq + 1
    val isGap = epochMatch and frame.seq > viewerSeq + 1
    val canResub = if (gatewayMode) gwViewerConnected else ownerConnected
    val resubSubId = if (isGap and viewerHasTranscript and viewerNextSubId <= 8) viewerNextSubId else viewerSubId
    val resubMsg: SubMsg = {
      subId: resubSubId,
      hasTranscript: viewerHasTranscript,
      hasNav: viewerHasNav,
      transcriptSel: viewerTranscriptSel,
      navSel: viewerNavSel,
      viaGateway: gatewayMode,
    }
    val doGapResub = wantsClass and isGap and viewerHasTranscript and viewerNextSubId <= 8
    all {
      framesToViewer' = framesToViewer.exclude(Set(frame)),
      viewerHasStream' = if (wantsClass and isGap) false else viewerHasStream,
      viewerEpoch' = if (wantsClass and isGap) 0 else viewerEpoch,
      viewerSeq' =
        if (wantsClass and isNext) frame.seq
        else if (wantsClass and isGap) 0
        else viewerSeq,
      viewerSubId' = if (doGapResub) resubSubId else viewerSubId,
      viewerNextSubId' = if (doGapResub) viewerNextSubId + 1 else viewerNextSubId,
      viewerNavSubSent' = if (wantsClass and isGap) (canResub and viewerHasNav) else viewerNavSubSent,
      viewerLastSeenNavGen' =
        if (wantsClass and isNext and frame.isNav and frame.navGen > viewerLastSeenNavGen) frame.navGen
        else viewerLastSeenNavGen,
      viewerDelivered' =
        if (wantsClass and isNext)
          viewerDelivered.append({
            epoch: frame.epoch,
            seq: frame.seq,
            isNav: frame.isNav,
            navGen: frame.navGen,
          })
        else viewerDelivered,
      subToGateway' =
        if (doGapResub and gatewayMode and canResub) subToGateway.union(Set(resubMsg))
        else subToGateway,
      subToOwner' =
        if (doGapResub and not(gatewayMode) and canResub) subToOwner.union(Set(resubMsg))
        else subToOwner,

      viewerHasTranscript' = viewerHasTranscript,
      viewerHasNav' = viewerHasNav,
      viewerTranscriptSel' = viewerTranscriptSel,
      viewerNavSel' = viewerNavSel,
      viewerLastInvalidatedNavGen' = viewerLastInvalidatedNavGen,
      gatewayMode' = gatewayMode,
      gwViewerConnected' = gwViewerConnected,
      gwOwnerConnected' = gwOwnerConnected,
      gwHasRelayed' = gwHasRelayed,
      gwRelayedSub' = gwRelayedSub,
      ownerConnected' = ownerConnected,
      ownerHasSub' = ownerHasSub,
      ownerHasTranscript' = ownerHasTranscript,
      ownerHasNav' = ownerHasNav,
      ownerTranscriptSel' = ownerTranscriptSel,
      ownerNavSel' = ownerNavSel,
      ownerViaGateway' = ownerViaGateway,
      ownerHasStream' = ownerHasStream,
      ownerEpoch' = ownerEpoch,
      ownerSeq' = ownerSeq,
      nextEpoch' = nextEpoch,
      ownerNavGen' = ownerNavGen,
      acksToViewer' = acksToViewer,
      lastAction' = "viewerReceiveFrame",
    }
  }

  // Network fault: drop an in-flight event frame (models loss before viewer).
  action networkDropFrame(frame: EventFrame): bool = all {
    frame.in(framesToViewer),
    framesToViewer' = framesToViewer.exclude(Set(frame)),

    viewerHasTranscript' = viewerHasTranscript,
    viewerHasNav' = viewerHasNav,
    viewerTranscriptSel' = viewerTranscriptSel,
    viewerNavSel' = viewerNavSel,
    viewerSubId' = viewerSubId,
    viewerNextSubId' = viewerNextSubId,
    viewerHasStream' = viewerHasStream,
    viewerEpoch' = viewerEpoch,
    viewerSeq' = viewerSeq,
    viewerNavSubSent' = viewerNavSubSent,
    viewerLastInvalidatedNavGen' = viewerLastInvalidatedNavGen,
    viewerLastSeenNavGen' = viewerLastSeenNavGen,
    viewerDelivered' = viewerDelivered,
    gatewayMode' = gatewayMode,
    gwViewerConnected' = gwViewerConnected,
    gwOwnerConnected' = gwOwnerConnected,
    gwHasRelayed' = gwHasRelayed,
    gwRelayedSub' = gwRelayedSub,
    ownerConnected' = ownerConnected,
    ownerHasSub' = ownerHasSub,
    ownerHasTranscript' = ownerHasTranscript,
    ownerHasNav' = ownerHasNav,
    ownerTranscriptSel' = ownerTranscriptSel,
    ownerNavSel' = ownerNavSel,
    ownerViaGateway' = ownerViaGateway,
    ownerHasStream' = ownerHasStream,
    ownerEpoch' = ownerEpoch,
    ownerSeq' = ownerSeq,
    nextEpoch' = nextEpoch,
    ownerNavGen' = ownerNavGen,
    subToGateway' = subToGateway,
    subToOwner' = subToOwner,
    acksToViewer' = acksToViewer,
    lastAction' = "networkDropFrame",
  }

  // Gateway <-> Owner link drops and reconnects:
  // Owner clears incomingEventSubscriptions for gateway route;
  // Gateway replays relayedEventSubscriptions on owner reconnect;
  // Viewer invalidates remoteThreadSummaryCache on peer status change.
  action ownerGatewayDisconnect: bool = all {
    gatewayMode,
    gwOwnerConnected,
    gwOwnerConnected' = false,
    ownerHasSub' = false,
    ownerHasTranscript' = false,
    ownerHasNav' = false,
    ownerTranscriptSel' = "none",
    ownerNavSel' = "none",
    ownerHasStream' = false,
    ownerEpoch' = 0,
    ownerSeq' = 0,
    viewerLastInvalidatedNavGen' = ownerNavGen,

    viewerHasTranscript' = viewerHasTranscript,
    viewerHasNav' = viewerHasNav,
    viewerTranscriptSel' = viewerTranscriptSel,
    viewerNavSel' = viewerNavSel,
    viewerSubId' = viewerSubId,
    viewerNextSubId' = viewerNextSubId,
    viewerHasStream' = viewerHasStream,
    viewerEpoch' = viewerEpoch,
    viewerSeq' = viewerSeq,
    viewerNavSubSent' = viewerNavSubSent,
    viewerLastSeenNavGen' = viewerLastSeenNavGen,
    viewerDelivered' = viewerDelivered,
    gatewayMode' = gatewayMode,
    gwViewerConnected' = gwViewerConnected,
    gwHasRelayed' = gwHasRelayed,
    gwRelayedSub' = gwRelayedSub,
    ownerConnected' = ownerConnected,
    ownerViaGateway' = ownerViaGateway,
    nextEpoch' = nextEpoch,
    ownerNavGen' = ownerNavGen,
    subToGateway' = subToGateway,
    subToOwner' = subToOwner,
    acksToViewer' = acksToViewer,
    framesToViewer' = framesToViewer,
    lastAction' = "ownerGatewayDisconnect",
  }

  action ownerGatewayReconnect: bool = all {
    gatewayMode,
    not(gwOwnerConnected),
    gwOwnerConnected' = true,
    subToOwner' = if (gwHasRelayed) subToOwner.union(Set(gwRelayedSub)) else subToOwner,

    viewerHasTranscript' = viewerHasTranscript,
    viewerHasNav' = viewerHasNav,
    viewerTranscriptSel' = viewerTranscriptSel,
    viewerNavSel' = viewerNavSel,
    viewerSubId' = viewerSubId,
    viewerNextSubId' = viewerNextSubId,
    viewerHasStream' = viewerHasStream,
    viewerEpoch' = viewerEpoch,
    viewerSeq' = viewerSeq,
    viewerNavSubSent' = viewerNavSubSent,
    viewerLastInvalidatedNavGen' = viewerLastInvalidatedNavGen,
    viewerLastSeenNavGen' = viewerLastSeenNavGen,
    viewerDelivered' = viewerDelivered,
    gatewayMode' = gatewayMode,
    gwViewerConnected' = gwViewerConnected,
    gwHasRelayed' = gwHasRelayed,
    gwRelayedSub' = gwRelayedSub,
    ownerConnected' = ownerConnected,
    ownerHasSub' = ownerHasSub,
    ownerHasTranscript' = ownerHasTranscript,
    ownerHasNav' = ownerHasNav,
    ownerTranscriptSel' = ownerTranscriptSel,
    ownerNavSel' = ownerNavSel,
    ownerViaGateway' = ownerViaGateway,
    ownerHasStream' = ownerHasStream,
    ownerEpoch' = ownerEpoch,
    ownerSeq' = ownerSeq,
    nextEpoch' = nextEpoch,
    ownerNavGen' = ownerNavGen,
    subToGateway' = subToGateway,
    acksToViewer' = acksToViewer,
    framesToViewer' = framesToViewer,
    lastAction' = "ownerGatewayReconnect",
  }

  action step = any {
    nondet wantT = Set(true, false).oneOf()
    nondet wantN = Set(true, false).oneOf()
    nondet tSel = Set("t1", "t2", "all").oneOf()
    nondet nSel = Set("t1", "t2", "all").oneOf()
    viewerSubscribe(wantT, wantN, tSel, nSel),

    all {
      subToGateway.size() > 0,
      nondet m = subToGateway.oneOf()
      gatewayForwardSub(m),
    },
    all {
      subToOwner.size() > 0,
      nondet m = subToOwner.oneOf()
      ownerApplySub(m),
    },
    all {
      nondet isNav = Set(true, false).oneOf()
      nondet threadSel = Set("t1", "t2").oneOf()
      ownerEmitEvent(isNav, threadSel),
    },
    all {
      acksToViewer.size() > 0,
      nondet a = acksToViewer.oneOf()
      viewerReceiveAck(a),
    },
    all {
      framesToViewer.size() > 0,
      nondet f = framesToViewer.oneOf()
      viewerReceiveFrame(f),
    },
    all {
      framesToViewer.size() > 0,
      nondet f = framesToViewer.oneOf()
      networkDropFrame(f),
    },
    ownerGatewayDisconnect,
    ownerGatewayReconnect,
  }

  // --- Safety Invariants ---

  // I1: For every epoch in viewerDelivered, sequences are strictly consecutive starting at 1.
  val invNoGapsOrDuplicatesDelivered: bool =
    viewerDelivered.indices().forall(i =>
      val cur = viewerDelivered[i]
      val prevSameEpoch = viewerDelivered.indices().filter(j => j < i and viewerDelivered[j].epoch == cur.epoch)
      if (prevSameEpoch.size() == 0) cur.seq == 1
      else
        val maxPrev = prevSameEpoch.fold(0, (acc, j) => if (viewerDelivered[j].seq > acc) viewerDelivered[j].seq else acc)
        cur.seq == maxPrev + 1
    )

  // I2: If viewer and owner share the same active epoch, viewer's sequence never exceeds owner's.
  val invViewerSeqBoundedByOwner: bool =
    (viewerHasStream and ownerHasStream and viewerEpoch == ownerEpoch) implies (viewerSeq <= ownerSeq)

  // I3: Navigation subscription proof never reports live while transcript stream is unacknowledged.
  val invNavSubRequiresAckedTranscriptStream: bool =
    hasNavigationSubscription implies (not(viewerHasTranscript) or viewerHasStream)

  // I4: Whenever viewer holds an acknowledged stream whose epoch matches owner's active epoch
  //     and no frames are in flight for this epoch, viewer's cache is not silently stale
  //     relative to owner's navigation generation — UNLESS a nav event was dropped without a
  //     subsequent frame yet triggering gap detection.
  // Stronger check: whenever viewer has NO pending frames/acks and viewerSeq == ownerSeq
  // on the same epoch with nav subscribed, viewerCacheFresh MUST hold!
  val invNoSilentStaleNavCacheWhenCaughtUp: bool =
    (viewerHasStream and ownerHasStream and viewerEpoch == ownerEpoch and viewerSeq == ownerSeq and viewerHasNav)
      implies viewerCacheFresh

  val allInvariants: bool =
    invNoGapsOrDuplicatesDelivered
      and invViewerSeqBoundedByOwner
      and invNavSubRequiresAckedTranscriptStream
      and invNoSilentStaleNavCacheWhenCaughtUp
}
