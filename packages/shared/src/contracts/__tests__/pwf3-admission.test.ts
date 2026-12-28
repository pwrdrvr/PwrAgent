import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { describePwf3Operation, pwf3Operations, type Operation } from "../pwf3-registry";
import { sample } from "./pwf3-minimal-request";

// Revision 1 is the pre-freeze application cutover. Keep the historical
// compatibility fixtures and carrier vectors separate. The published static
// signatures do not cover ingress, phone routing or resolved payload gates.
function revision(operations: readonly Operation[]) {
  const byMethod = new Map<string, string[]>();
  for (const op of operations) {
    const descriptor = describePwf3Operation(op);
    const wire = sample(descriptor.request);
    const resolved = describePwf3Operation(op.resolve(wire));
    const entries = byMethod.get(op.method) ?? [];
    entries.push(JSON.stringify([op.variant, descriptor.admission, resolved.admission]));
    byMethod.set(op.method, entries);
  }
  return Object.fromEntries([...byMethod].map(([method, entries]) =>
    [method, createHash("sha256").update(JSON.stringify(entries.sort())).digest("base64")]));
}

it("pins every registered variant's declared and minimum-request admission at application revision 1", () => {
  expect(revision(pwf3Operations)).toEqual({
    "collection.read": "euQ4S76KHFgV2An9p6t4kHG+Pwr44+29L4V6vnhG3Gw=",
    "command.dispatch": "rGNfky7JuiQWCyIwqByQ4hsViKNzVx/KrymCycNtfUQ=",
    "command.receipt": "mnBlUM6PZv1BUi25q1Xoi4pTCyVNJ8dog7KNLquYGrM=",
    "connect.image": "RxtZexCOJ4kjpqRpbtAVBdbOEJlSor7FUTEzeOkIb6w=",
    "connect.inbox": "uvEiJ/y0NO/okts5rKEZqMqw9Qj3HIszfUwaRfyeRgo=",
    "connect.link": "VcPlIIwV7tzEmcjKH1s4CzOChRlAU5nUS3XZ7qUTH10=",
    "connect.voice": "dX/vSQNJSMoNwfnuI+pr17BqDVB8mbr/92XMojIObzg=",
    "directory": "ICikzB7Vr9DpGCs/Gu5ST3o4PEqeCrU3J1g3xig6tcs=",
    "domain.read": "pZcXnsWK4VrUQx4jwmG0c0u3Vodwbt9sTEP5n9/S17g=",
    // Dashboard batches now select their coverage schema using negotiated features.
    "events.subscribe": "TY31vllra5zJBh4RgykCWc8KlUZiJQsv7dJEY+GOoHs=",
    "relay.pty": "TaLYo5RncCDsgF5dGNWRdAu6d99ZDcX1XPkVvwLmzTQ=",
    "relay.tcp": "TQYIZsliE4YoWuDbAUxqXqPxo3FVBuS0iWQgRRyKnAM=",
    "resource.abort": "E/ig/yVbig/V03fab85SJWdYN9QP/QlM5EEmBD+CmN0=",
    "resource.commit": "E/ig/yVbig/V03fab85SJWdYN9QP/QlM5EEmBD+CmN0=",
    "resource.open": "E/ig/yVbig/V03fab85SJWdYN9QP/QlM5EEmBD+CmN0=",
    "resource.prepare": "E/ig/yVbig/V03fab85SJWdYN9QP/QlM5EEmBD+CmN0=",
    "resource.status": "E/ig/yVbig/V03fab85SJWdYN9QP/QlM5EEmBD+CmN0=",
    "search.content": "7kkg87Wgi7T4GAhlsuELcULoCuCtF1YjTw2dYtTOmcw=",
    "search.threads": "UnvLeCX00G/T7dMhegJDf+HomHanaAb4pAUiFBWv8pw=",
    "thread.describe": "ohuMp8AH2fq8+xRwLuq7VFXx0Hf0tORnzpFR6WcwaQ4=",
    "thread.history": "u34a+53A+4g3dei//jmQbTJJl56kKt0wh0FXiR/ZE9U=",
    "thread.subscribe": "uAPQ9voTTL0YSlglqAExfdZf8Iu3xoX20A4E8N/beuM=",
    "thread.window": "7cR+PDnYi+AOFqkDl312Pb6Gq7VxeE3F5gMapnHBPrQ=",
  });
});
