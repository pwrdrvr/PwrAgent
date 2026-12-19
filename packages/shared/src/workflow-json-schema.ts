type Scalar = string | number | boolean | null;
export type WorkflowJsonSchema = {
  type: "string" | "boolean" | "number" | "integer" | "null" | "array" | "object";
  enum?: readonly Scalar[];
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  minItems?: number;
  maxItems?: number;
  items?: WorkflowJsonSchema;
  properties?: Record<string, WorkflowJsonSchema>;
  required?: readonly string[];
  additionalProperties?: boolean;
};

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("Invalid workflow JSON schema or value");
}

function record(value: unknown): asserts value is Record<string, unknown> {
  check(value && typeof value === "object" && !Array.isArray(value)
    && [Object.prototype, null].includes(Object.getPrototypeOf(value)));
}

function bounds(min: unknown, max: unknown, length = true) {
  for (const value of [min, max]) {
    if (value === undefined) continue;
    check(typeof value === "number" && Number.isFinite(value)
      && (!length || (Number.isSafeInteger(value) && value >= 0)));
  }
  check(min === undefined || max === undefined || Number(min) <= Number(max));
}

function checkSchema(s: unknown, depth: number) {
  record(s);
  check(depth <= 8);
  const keys = (...names: string[]) => check(Object.keys(s).every(key => key === "type" || names.includes(key)));
  switch (s.type) {
    case "object": {
      keys("properties", "required", "additionalProperties");
      const fields = s.properties === undefined ? {} : s.properties;
      record(fields);
      check(Object.keys(fields).length <= 64);
      for (const [name, field] of Object.entries(fields)) {
        check(name.length && name.length <= 128 && !["__proto__", "constructor", "prototype"].includes(name));
        checkSchema(field, depth + 1);
      }
      if (s.required !== undefined) {
        check(Array.isArray(s.required) && s.required.length <= 64 && new Set(s.required).size === s.required.length
          && s.required.every(k => typeof k === "string" && Object.hasOwn(fields, k)));
      }
      check(s.additionalProperties === undefined || typeof s.additionalProperties === "boolean");
      return;
    }
    case "array":
      keys("items", "minItems", "maxItems");
      if (s.items !== undefined) checkSchema(s.items, depth + 1);
      bounds(s.minItems, s.maxItems);
      return;
    case "number":
    case "integer":
      keys("minimum", "maximum", "enum");
      bounds(s.minimum, s.maximum, false);
      break;
    case "string":
      keys("minLength", "maxLength", "enum");
      bounds(s.minLength, s.maxLength);
      break;
    case "boolean":
    case "null":
      keys("enum");
      break;
    default:
      throw new Error("Invalid workflow JSON schema type");
  }
  if (s.enum !== undefined) {
    check(Array.isArray(s.enum) && s.enum.length > 0 && s.enum.length <= 64 && new Set(s.enum).size === s.enum.length);
    for (const value of s.enum) checkValue(value, { type: s.type });
  }
}

export function assertWorkflowSchema(schema: unknown): asserts schema is WorkflowJsonSchema {
  checkSchema(schema, 0);
}

function checkValue(value: unknown, s: WorkflowJsonSchema): void {
  if (s.enum) check(s.enum.includes(value as Scalar));
  switch (s.type) {
    case "object":
      record(value);
      for (const key of s.required ?? []) check(Object.hasOwn(value, key));
      for (const [key, v] of Object.entries(value)) {
        if (s.properties && Object.hasOwn(s.properties, key)) checkValue(v, s.properties[key]!);
        else check(s.additionalProperties !== false);
      }
      return;
    case "array":
      check(Array.isArray(value) && value.length >= (s.minItems ?? 0) && value.length <= (s.maxItems ?? Infinity));
      if (s.items) for (const item of value) checkValue(item, s.items);
      return;
    case "number":
    case "integer":
      check(typeof value === "number" && Number.isFinite(value) && (s.type !== "integer" || Number.isInteger(value))
        && value >= (s.minimum ?? -Infinity) && value <= (s.maximum ?? Infinity));
      return;
    case "string": {
      check(typeof value === "string");
      const length = Array.from(value).length;
      check(length >= (s.minLength ?? 0) && length <= (s.maxLength ?? Infinity));
      return;
    }
    case "boolean": return check(typeof value === "boolean");
    case "null": return check(value === null);
  }
}

// The graph and the value are separate trust boundaries. Reject unknown
// keywords even when callers bypass graph publication (e.g. a preview).
export function validateWorkflowValue(value: unknown, schema: WorkflowJsonSchema): void {
  assertWorkflowSchema(schema);
  checkValue(value, schema);
}
