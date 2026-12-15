import { automationSavings } from "@pwragent/owner-core/automation-savings-ledger";
import { savingsRequest } from "@pwragent/shared/automation-savings";
import { automationSavingsStorage } from "../storage/desktop-automation-savings";

export function readAutomationSavings(input: unknown) {
  return automationSavings(automationSavingsStorage(), savingsRequest(input));
}
