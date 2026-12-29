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
    // git.merge now selects WORKSPACE_GIT 3 only for a voice card.
    "command.dispatch": "D8pkcYXgTKi0fy9jPrvmf27zfkikNkrxyO2WGClwYoA=",
    "command.receipt": "BpLV7jy6H27Yyz90IVwFhOrB6WNJeNnQ9BSmSQBnSA8=",
    "connect.image": "RxtZexCOJ4kjpqRpbtAVBdbOEJlSor7FUTEzeOkIb6w=",
    "connect.inbox": "uvEiJ/y0NO/okts5rKEZqMqw9Qj3HIszfUwaRfyeRgo=",
    "connect.link": "VcPlIIwV7tzEmcjKH1s4CzOChRlAU5nUS3XZ7qUTH10=",
    "connect.voice": "xI9D+2bNPQlOwOtOsWTcOCeKMAfkcAwSdjMlGCkHVn4=",
    "directory": "ICikzB7Vr9DpGCs/Gu5ST3o4PEqeCrU3J1g3xig6tcs=",
    "domain.read": "wYwmWhDMLBpe0vhApZT8FN0IRsrouqu29qyh3xdlAj4=",
    // Dashboard batches now select their coverage schema using negotiated features.
    "events.subscribe": "S6eo2Gq+MVbod3uLuHE2siTKCr7eBwdLM2ERR5bnYJM=",
    "relay.pty": "TfBy3ErcO3N0jjBbtAqxOh+dXhHIYioemvbkxG4K8B8=",
    "relay.tcp": "TQYIZsliE4YoWuDbAUxqXqPxo3FVBuS0iWQgRRyKnAM=",
    "resource.abort": "c77voRuxu2xKnBk4GwmzZH0vF7Znj/vL88YITl5P6oY=",
    "resource.commit": "c77voRuxu2xKnBk4GwmzZH0vF7Znj/vL88YITl5P6oY=",
    "resource.open": "c77voRuxu2xKnBk4GwmzZH0vF7Znj/vL88YITl5P6oY=",
    "resource.prepare": "+7fbfYtMR0g8GvL6gyUX2q5bnKh4Ejd2IyhYkUajE+c=",
    "resource.status": "c77voRuxu2xKnBk4GwmzZH0vF7Znj/vL88YITl5P6oY=",
    "search.content": "7kkg87Wgi7T4GAhlsuELcULoCuCtF1YjTw2dYtTOmcw=",
    "search.threads": "UnvLeCX00G/T7dMhegJDf+HomHanaAb4pAUiFBWv8pw=",
    "thread.describe": "ohuMp8AH2fq8+xRwLuq7VFXx0Hf0tORnzpFR6WcwaQ4=",
    "thread.history": "u34a+53A+4g3dei//jmQbTJJl56kKt0wh0FXiR/ZE9U=",
    "thread.subscribe": "uAPQ9voTTL0YSlglqAExfdZf8Iu3xoX20A4E8N/beuM=",
    "thread.window": "KA1RHKcCwsjiCHazBrN6MPH2WiwXnEvHK4on4E1lUrM=",
  });
});
