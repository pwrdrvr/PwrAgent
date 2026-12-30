import { enumeration, optional, refine, struct, u32, u53, type Infer } from "./pwf3-schema";

// The approved projection contains no checkout, Factory or network identifiers.
// Granted counts CPU units. Queued counts requests, not units or workers.
export const placementReport = struct({
  sampledAt: u53,
  cpu: optional(refine(struct({ capacity: u32, granted: u32, queued: u32 }),
    "machine CPU pool", cpu => cpu.capacity > 0 && cpu.granted <= cpu.capacity)),
  availability: optional(enumeration("available", "draining", "unavailable")),
  connection: optional(enumeration("wired", "wifi", "metered")),
});
export type PlacementReport = Infer<typeof placementReport>;
