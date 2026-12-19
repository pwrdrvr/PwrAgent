import { randomUUID } from "node:crypto";
import type { RenameThread } from "@pwragent/owner-core/owner-capabilities";
import type { Dispatch, Receipt } from "@pwragent/shared/contracts/pwf3-registry";
import type { FederationProtocolEngine } from "./federation-coordinator";

type RenameCommand = Omit<Extract<Dispatch, { tag: "thread.rename" }>, "owner" | "payloadHash">;

export class Pwf3Engine implements FederationProtocolEngine {
  constructor(private readonly client: { dispatch(command: RenameCommand): Promise<Receipt> }) {}

  async renameThread({ backend, threadId, name, expectedName }: RenameThread) {
    const result = await this.client.dispatch({
      tag: "thread.rename", requestId: randomUUID(), createdAtMs: BigInt(Date.now()),
      target: { backend, threadId }, typedInput: { title: name, ...(expectedName !== undefined && { expectedName }) },
    });
    if (result.outcome !== "completed") throw new Error("Rename was not confirmed.");
    return { backend, threadId, renamedAt: Number(result.updatedAtMs) };
  }
}
