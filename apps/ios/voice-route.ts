import type { Way } from "./carriers";

// The raw report can contain addresses, device identifiers and credentials.
// Keep only fixed vocabulary and numbers, even on the error path.
const ms = (seconds: unknown) => typeof seconds === "number" && Number.isFinite(seconds) && seconds >= 0
  ? Math.round(seconds * 1000) + " ms" : "unknown";
const count = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) ? String(value) : "unknown";

function candidate(value?: { candidateType?: string; protocol?: string }) {
  const type = ["host", "srflx", "prflx", "relay"].find(key => key === value?.candidateType);
  const protocol = ["udp", "tcp"].find(key => key === value?.protocol);
  return (type ?? "unknown") + "/" + (protocol ?? "unknown");
}

/** One audio transceiver. Nomination alone does not establish selection. */
export function audioStats(report: RTCStatsReport) {
  const rows: RTCStats[] = [...report.values()];
  const transport = rows.find(row => row.type === "transport") as RTCTransportStats | undefined;
  const selected = transport?.selectedCandidatePairId && report.get(transport.selectedCandidatePairId);
  const pair: RTCIceCandidatePairStats | undefined = selected?.type === "candidate-pair" ? selected : undefined;
  const audio = rows.find((row: RTCStats & { kind?: string }) => row.type === "inbound-rtp" && row.kind === "audio") as RTCInboundRtpStreamStats | undefined;
  const path = pair ? candidate(report.get(pair.localCandidateId)) + " → " + candidate(report.get(pair.remoteCandidateId)) : "unknown";
  return "WebRTC selected pair: " + path + ", RTT " + ms(pair?.currentRoundTripTime)
    + "\n  Inbound audio: jitter " + ms(audio?.jitter) + ", lost " + count(audio?.packetsLost) + ", received " + count(audio?.packetsReceived);
}

/** No history of reports or network requests. Only the last sample survives. */
export class VoiceRoute {
  private sample?: string;
  private sampled?: number;
  private busy = false;
  private control?: Way;
  private connected?: number;
  private gap?: number;
  private recovered?: number;
  private gaps = 0;
  private ended?: number;

  constructor(private readonly start: number) {}

  remember(way?: Way) {
    if (way) this.control = way;
  }

  observe(now: number, ready: boolean, lost: boolean, over: boolean) {
    if (over) this.ended = now;
    else if (lost && this.gap === undefined) {
      this.gap = now;
      this.gaps++;
    } else if (ready && !lost) {
      this.connected ??= now;
      if (this.gap !== undefined) {
        this.recovered = now - this.gap;
        this.gap = undefined;
      }
    }
  }

  async measure(peer: RTCPeerConnection, now: () => number) {
    if (this.busy || !peer.getStats) return;
    this.busy = true;
    try {
      const stats = await peer.getStats();
      if (this.ended !== undefined) return;
      this.sample = audioStats(stats);
      this.sampled = now();
    } catch {
      // WebKit can close the peer during a read. Measurement never controls the call.
    } finally { this.busy = false; }
  }

  describe(now: number, way?: Way) {
    const elapsed = (value?: number) => value === undefined ? "unknown" : Math.round(value) + " ms";
    return "Voice call (" + (this.ended !== undefined ? "ended" : this.gap !== undefined ? "reconnecting" : "active") + ")"
      + "\n  Control: " + (way ?? this.control ?? "unknown") + (way ? "" : " (last known)")
      + "\n  Connected in " + elapsed(this.connected === undefined ? undefined : this.connected - this.start)
      + ", gaps " + this.gaps + ", last recovery " + elapsed(this.recovered)
      + (this.gap === undefined ? "" : ", unresolved " + elapsed((this.ended ?? now) - this.gap))
      + "\n  " + (this.sample ?? "WebRTC: not measured")
      + (this.sampled === undefined ? "" : ", sampled " + elapsed(now - this.sampled) + " ago");
  }
}
