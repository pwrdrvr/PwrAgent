import { createHash } from "node:crypto";
import type { PwrAgentFederationResponse } from "@pwragent/shared/contracts/federation-tools";
import { canonicalJson } from "@pwragent/shared/openai-decisions";
import { LAUNCH_RECEIPT_RETENTION_MS } from "../app-server/launchpad-creation-operations";
import type { PhoneStart } from "./connect-start-admission";

type Launch = (onDispatch: () => void) => Promise<PwrAgentFederationResponse>;

// Each destination owns a separate receipt table. Bind the operation on the
// sending instance before selecting a destination or preparing any files.
export class InstanceLaunchBindings {
  private readonly pending = new Map<string, { digest: string; result: Promise<PwrAgentFederationResponse>; grant?: PhoneStart }>();
  private readonly finished = new Map<string, { digest: string; at: number }>();

  constructor(
    private readonly elapsedNow = () => performance.now(),
    private readonly capacity = 65_536,
  ) {}

  async run(operationId: string | undefined, input: object, launch: Launch, grant?: PhoneStart): Promise<PwrAgentFederationResponse> {
    if (!operationId) return await launch(() => {});
    const digest = createHash("sha256").update(canonicalJson(input)).digest("hex");
    const cutoff = this.elapsedNow() - LAUNCH_RECEIPT_RETENTION_MS;
    for (const [id, entry] of this.finished) {
      if (entry.at >= cutoff) break;
      this.finished.delete(id);
    }
    const pending = this.pending.get(operationId);
    const previous = pending ?? this.finished.get(operationId);
    if (previous && previous.digest !== digest) {
      return { ok: false, error: {
        code: "invalid_arguments",
        message: "This create_instance_thread operation was already used with different inputs.",
      } };
    }
    if (pending && pending.grant !== grant) {
      return { ok: false, error: { code: "forbidden", message: "Another phone admission is still pending." } };
    }
    if (pending) return await pending.result;
    // Never evict a live binding to make room for a new operation.
    if (!previous && this.pending.size + this.finished.size >= this.capacity) {
      return { ok: false, error: { code: "internal_error", message: "The instance launch receipt limit was reached." } };
    }

    // Publish before any reentrant work. A later retry must pass placement
    // and access checks again, so retain only the digest after dispatch.
    let dispatched = false;
    const result = Promise.resolve().then(() => launch(() => { dispatched = true; }));
    this.finished.delete(operationId);
    this.pending.set(operationId, { digest, result, grant });
    try {
      return await result;
    } finally {
      this.pending.delete(operationId);
      // A lost reply or a failed retry cannot release an earlier binding.
      if (dispatched || previous) this.finished.set(operationId, { digest, at: this.elapsedNow() });
    }
  }
}
