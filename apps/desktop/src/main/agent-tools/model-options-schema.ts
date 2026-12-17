export const modelOptionsSchema = {
  type: "object",
  description: "Requires model. Map options[].id to value or boolean.",
  additionalProperties: { anyOf: [{ type: "string" }, { type: "boolean" }] },
} as const;
