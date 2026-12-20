import { createHmac } from "node:crypto";
import { expect } from "vitest";
import type { WorkflowEventEndpoint } from "@pwragent/shared/workflow-event-catalog";

export async function postWorkflowEvent(pair: WorkflowEventEndpoint, id: string, data: unknown, suffix = "") {
  const body = JSON.stringify(data);
  const stamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac("sha256", Buffer.from(pair.signingKey!.slice(6), "base64"))
    .update([id, stamp, body].join(".")).digest("base64");
  const response = await fetch(pair.url!, {
    method: "POST", body: body + suffix,
    headers: {
      "content-type": "application/json", "webhook-id": id,
      "webhook-timestamp": stamp, "webhook-signature": "v1," + signature,
    },
  });
  expect(await response.text()).toBe("");
  return response.status;
}
