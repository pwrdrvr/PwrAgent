import { z } from "zod";
import { MAX_PORTFOLIO_PROJECTS, MAX_PORTFOLIO_WAVE } from "@pwragent/shared/factory-portfolio";

const name = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);
const key = z.string().min(1).max(2048);
const options = z.strictObject({ coordinate: z.boolean(), dreaming: z.boolean() });
const expectedRevision = z.number().int().nonnegative();
const steps = z.array(z.strictObject({
  projectKey: key, title: z.string().trim().min(1).max(240),
  description: z.string().trim().min(1).max(1024).optional(),
  after: z.array(key).max(MAX_PORTFOLIO_PROJECTS).optional(),
})).min(1).max(MAX_PORTFOLIO_PROJECTS);
const launch = {
  name, effortId: name, projectKeys: z.array(key).min(1).max(MAX_PORTFOLIO_WAVE),
  expectedPlanDigest: z.string().regex(/^[a-f0-9]{64}$/),
};

export const readPortfolio = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("list") }),
  z.strictObject({ action: z.literal("status"), name, effortId: name.optional() }),
  z.strictObject({ action: z.literal("preview"), name, effortId: name, steps }),
]);

export const managePortfolio = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("save"), name, expectedRevision, defaults: options,
    members: z.array(options.partial().extend({ projectKey: key })).min(1).max(MAX_PORTFOLIO_PROJECTS),
  }),
  z.strictObject({ action: z.literal("remove"), name, expectedRevision }),
  z.strictObject({ action: z.literal("start"), ...launch, steps }),
  z.strictObject({ action: z.literal("advance"), ...launch }),
]);
