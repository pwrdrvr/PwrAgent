import type { FactoryProjectModelRole } from "@pwragent/shared/factory-workflow";

export const modelSelectionDescriptions = {
  alternatives: "Additional approved choices in order. Only eligible before dispatch. Copy each exact account from modelChoices.",
  models: "Exact IDs from modelChoices. Review is independent. Include context suffixes.",
  accountRef: "Full opaque reference from this owner's modelChoices.",
};

const model = { type: "string", minLength: 1, maxLength: 128 };
const accountRef = { type: "string", pattern: "^[a-f0-9]{64}$", description: modelSelectionDescriptions.accountRef };
const coding = {
  type: "object", additionalProperties: false,
  properties: {
    reasoningEffort: model,
    contextWindow: { type: "integer", exclusiveMinimum: 0, maximum: Number.MAX_SAFE_INTEGER },
    accountRef,
  },
};

const ordered = {
  ...coding,
  properties: {
    ...coding.properties,
    alternatives: {
      type: "array", minItems: 1, maxItems: 3,
      description: modelSelectionDescriptions.alternatives,
      items: {
        ...coding,
        properties: { ...coding.properties, backend: model, model, reasoningEffort: { ...model, maxLength: 64 } },
        required: ["accountRef", "backend", "model"],
      },
    },
  },
};

export const selectionProperties = {
  models: {
    type: "object", additionalProperties: false,
    description: modelSelectionDescriptions.models,
    properties: { investigation: model, review: model, repair: model, fallback: model, decision: model } satisfies Record<FactoryProjectModelRole, unknown>,
  },
  modelOptions: {
    type: "object", additionalProperties: false,
    properties: {
      investigation: ordered, review: ordered, repair: ordered, fallback: coding,
      decision: { type: "object", required: ["accountRef"], additionalProperties: false, properties: { accountRef } },
    } satisfies Record<FactoryProjectModelRole, unknown>,
  },
};
