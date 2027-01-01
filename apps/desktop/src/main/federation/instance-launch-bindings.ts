import { createHash } from "node:crypto";
import { DURABLE_TURN_REQUEST_RETENTION_MS } from "@pwragent/shared/contracts/durable-turn-requests";
import type { PwrAgentFederationResponse } from "@pwragent/shared/contracts/federation-tools";
import { canonicalJson } from "@pwragent/shared/openai-decisions";
import { LAUNCH_RECEIPT_RETENTION_MS } from "../app-server/launchpad-creation-operations";
import type { PhoneStart } from "./connect-start-admission";

type Destination = "local" | "remote";
type Launch = (onDispatch: (destination: Destination) => void) => Promise<PwrAgentFederationResponse>;
type Binding = { digest: string; expires: number };

// Each destination owns a separate receipt table. Bind the operation on the
// sending instance before selecting a destination or preparing any files.
export class InstanceLaunchBindings {
  private readonly pending = new Map<string, { digest: string; result: Promise<PwrAgentFederationResponse>; grant?: PhoneStart }>();
  // Separate expiry queues keep the oldest deadline first within each lifetime.
  private readonly finished = {
    local: new Map<string, Binding>(),
    remote: new Map<string, Binding>(),
  };

  constructor(
    private readonly elapsedNow = () => performance.now(),
    private readonly capacity = 65_536,
  ) {}

  async run(operationId: string | undefined, input: object, launch: Launch, grant?: PhoneStart): Promise<PwrAgentFederationResponse> {
    if (!operationId) return await launch(() => {});
    const digest = createHash("sha256").update(canonicalJson(input)).digest("hex");
    const now = this.elapsedNow();
    for (const queue of Object.values(this.finished)) {
      for (const [id, entry] of queue) {
        if (entry.expires >= now) break;
        queue.delete(id);
      }
    }
    const pending = this.pending.get(operationId);
    const { local, remote } = this.finished;
    const previous = pending ?? remote.get(operationId) ?? local.get(operationId);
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
    if (!previous && this.pending.size + local.size + remote.size >= this.capacity) {
      return { ok: false, error: { code: "internal_error", message: "The instance launch receipt limit was reached." } };
    }

    // Publish before any reentrant work. A later retry must pass placement
    // and access checks again, so retain only the digest after dispatch.
    let destination: Destination | undefined = remote.delete(operationId) ? "remote"
      : local.delete(operationId) ? "local" : undefined;
    const result = Promise.resolve().then(() => launch(scope => { destination = scope; }));
    this.pending.set(operationId, { digest, result, grant });
    try {
      return await result;
    } finally {
      this.pending.delete(operationId);
      // A lost reply or a failed retry cannot release an earlier binding.
      if (destination) {
        const lifetime = destination === "remote" ? DURABLE_TURN_REQUEST_RETENTION_MS : LAUNCH_RECEIPT_RETENTION_MS;
        this.finished[destination].set(operationId, { digest, expires: this.elapsedNow() + lifetime });
      }
    }
  }
}
