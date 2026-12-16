export const modelOptionsSchema = {
  type: "object",
  description: "Pass an explicit model and map its advertised options[].id to exact choice values or booleans from list_instance_projects backends[].modelOptions. Omit to inherit settings.",
  additionalProperties: { anyOf: [{ type: "string" }, { type: "boolean" }] },
} as const;
