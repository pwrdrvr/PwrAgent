import { MAX_PORTFOLIO_PROJECTS, MAX_PORTFOLIO_WAVE } from "@pwragent/shared/factory-portfolio";

const key = { type: "string", minLength: 1, maxLength: 2048 };
const slug = { type: "string", pattern: "^[a-z0-9][a-z0-9_-]{0,63}$" };
const options = { coordinate: { type: "boolean" }, dreaming: { type: "boolean" } };
const steps = {
  type: "array", minItems: 1, maxItems: MAX_PORTFOLIO_PROJECTS,
  items: {
    type: "object", additionalProperties: false, required: ["projectKey", "title"],
    properties: {
      projectKey: key, title: { type: "string", minLength: 1, maxLength: 240 },
      description: { type: "string", minLength: 1, maxLength: 1024 },
      after: { type: "array", items: key, maxItems: MAX_PORTFOLIO_PROJECTS },
    },
  },
};

export function portfolioSchema(write: boolean) {
  return {
    type: "object", additionalProperties: false, required: write ? ["action", "name"] : ["action"],
    properties: {
      action: { type: "string", enum: write ? ["save", "remove", "start", "advance"] : ["list", "status", "preview"] },
      name: slug, effortId: slug, steps,
      ...(write ? {
        expectedRevision: { type: "integer", minimum: 0 },
        expectedPlanDigest: { type: "string", pattern: "^[a-f0-9]{64}$" },
        projectKeys: { type: "array", minItems: 1, maxItems: MAX_PORTFOLIO_WAVE, items: key },
        defaults: { type: "object", additionalProperties: false, required: ["coordinate", "dreaming"], properties: options },
        members: {
          type: "array", minItems: 1, maxItems: MAX_PORTFOLIO_PROJECTS, items: {
            type: "object", additionalProperties: false, required: ["projectKey"], properties: { projectKey: key, ...options },
          },
        },
      } : {}),
    },
  };
}
