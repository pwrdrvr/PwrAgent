import type { describe, detail } from "@pwragent/shared/contracts/pwf3-registry";
import type { Infer } from "@pwragent/shared/contracts/pwf3-schema";

export type DescribeRequest = Infer<typeof describe>;
export type DescribeResult = Infer<typeof detail>;
