import type { FactoryProjectModelRole } from "@pwragent/shared/factory-workflow";

const model = { type: "string", minLength: 1, maxLength: 128 };
const accountRef = { type: "string", pattern: "^[a-f0-9]{64}$", description: "Full opaque reference from this owner's modelChoices." };
const coding = {
  type: "object", additionalProperties: false,
  properties: { reasoningEffort: model, contextWindow: { type: "integer", minimum: 1 }, accountRef },
};

export const selectionProperties = {
  models: {
    type: "object", additionalProperties: false,
    description: "Exact IDs from modelChoices. Review is independent. Include context suffixes.",
    properties: { investigation: model, review: model, repair: model, fallback: model, decision: model } satisfies Record<FactoryProjectModelRole, unknown>,
  },
  modelOptions: {
    type: "object", additionalProperties: false,
    properties: {
      investigation: coding, review: coding, repair: coding, fallback: coding,
      decision: { type: "object", required: ["accountRef"], additionalProperties: false, properties: { accountRef } },
    } satisfies Record<FactoryProjectModelRole, unknown>,
  },
};
