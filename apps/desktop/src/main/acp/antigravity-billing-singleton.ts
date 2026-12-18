import { AntigravityBillingDetector } from "./antigravity-billing-detector.js";

let detector: AntigravityBillingDetector | undefined;

export function getAntigravityBillingDetector(): AntigravityBillingDetector {
  detector ??= new AntigravityBillingDetector();
  return detector;
}

export function resetAntigravityBillingDetectorForTests(
  replacement?: AntigravityBillingDetector,
): void {
  detector = replacement;
}
