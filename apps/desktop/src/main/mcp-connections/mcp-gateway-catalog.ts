import { createHash } from "node:crypto";
import type { Tool, Implementation, InitializeResult } from "@modelcontextprotocol/sdk/types.js";
import { lazyModule } from "../lazy-module";
import { mcpTypes } from "./mcp-sdk";
import type { McpConnectionToolApproval, McpStdioEventDiscovery } from "@pwragent/shared/contracts/mcp-connections";
import type { McpSkillSummary } from "./mcp-skills-relay";
import type { McpContextMethod } from "./mcp-gateway-context";

export type McpGatewaySource = {
  connectionId: string;
  serverName: string;
  toolName: string;
  schemaRevision: string;
};

export type McpGatewayIdentity = { serverInfo?: Implementation; metadata?: InitializeResult["_meta"] };

export type McpGatewayTool = McpGatewaySource & {
  /** A definition pin for script manifests. Never a session or approval. */
  scriptSchemaRevision?: string;
  serverIdentity?: McpGatewayIdentity;
  /** Owner-issued schema/authorization identity, stable across worker scopes. */
  consentRevision?: string;
  /** Same definition under this request's session immediately before SSO. */
  priorSchemaRevision?: string;
  definition: Tool;
  /**
   * The server's `initialize` instructions, on the catalog's first entry only
   * so a large catalog does not repeat them. Search lifts them out per server.
   */
  serverInstructions?: string;
};

/**
 * What `gateway/tools/list` returns to a search asking for skills or Events. The
 * server's own facts sit beside its tools rather than on the first one, so
 * a server that publishes skills and no tools still has somewhere to put
 * them. Without the request, and from an owner that predates it, the list is
 * a bare `McpGatewayTool[]`.
 */
export type McpGatewayCatalog = {
  tools: McpGatewayTool[];
  /** Observed on the live session, never taken from a cached tool definition. */
  eventDiscovery?: McpStdioEventDiscovery;
  serverName: string;
  serverIdentity?: McpGatewayIdentity;
  contextMethods?: McpContextMethod[];
  /** A context-aware search can still return context capabilities after a failed tools/list. */
  toolListError?: string;
  /**
   * The workflow skills the server publishes, cleaned by `listedMcpSkills`.
   * Present only when the server offers skills and resources.
   */
  serverSkills?: { skills: McpSkillSummary[]; complete: boolean };
};

/** Host-owned guidance. No server instructions or tool arguments are relayed here. */
export function eventDiscoveryDelayNotice(outcome: McpStdioEventDiscovery | undefined): string | undefined {
  return outcome === "late"
    ? "The server offered MCP Events too late for this session. To retry, the user can choose Reconnect in the thread’s PwrAgent MCPs panel, then search for tools again."
    : undefined;
}

export type McpGatewayInvocation = McpGatewaySource & {
  arguments: Record<string, unknown>;
};

/**
 * Codex's `requires_mcp_tool_approval_for_mode`, so a tool asks for approval
 * through the gateway exactly when it would through Codex. The modes are
 * Codex's own names; its `writes` mode is left out because it differs from
 * `auto` only for a tool marked non-destructive and closed-world. The
 * annotations are the server's own hints; an unannotated tool counts as
 * destructive and open world, so it still asks.
 */
export function gatewayToolRequiresApproval(
  annotations: Tool["annotations"],
  mode: McpConnectionToolApproval = "auto",
): boolean {
  switch (mode) {
    case "prompt":
      return true;
    case "approve":
      return false;
    case "auto":
      if (annotations?.destructiveHint === true) return true;
      if (annotations?.readOnlyHint === true) return false;
      return (annotations?.destructiveHint ?? true) || (annotations?.openWorldHint ?? true);
  }
}

// AJV and its draft builds cost ~25 ms of cold loading. Only a tool call or
// a form answer validates, so load them then.
const ajv = lazyModule(async () => {
  const [draft07, draft2019, draft2020] = await Promise.all([
    import("ajv"), import("ajv/dist/2019.js"), import("ajv/dist/2020.js"),
  ]);
  return { Ajv: draft07.default, Ajv2019: draft2019.default, Ajv2020: draft2020.default };
});

export function gatewayToolRevision(identity: string, generation: number, tool: Tool): string {
  return createHash("sha256").update(JSON.stringify([identity, generation, tool])).digest("hex");
}

/** Bind connection-wide consent to the owner's exact tools and authorization. */
export function gatewayCatalogRevision(tools: McpGatewayTool[]): string {
  const revisions = tools.map((tool) => [tool.toolName, tool.consentRevision ?? tool.schemaRevision] as const)
    .sort(([left], [right]) => left.localeCompare(right));
  return createHash("sha256").update(JSON.stringify(revisions)).digest("hex");
}

export async function validateGatewayArguments(tool: Tool, args: Record<string, unknown>): Promise<void> {
  try {
    await validateJsonSchemaValue(tool.inputSchema, args);
  } catch (error) {
    const { ErrorCode, McpError } = await mcpTypes.load();
    throw new McpError(ErrorCode.InvalidParams,
      `Arguments could not be validated against ${tool.name}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export type CompiledSchema = (value: unknown) => string | undefined;

// Compiling costs milliseconds of owner main-thread time, and scripts and
// agents call the same few tools repeatedly. The key is the whole schema text,
// so a changed schema never matches. Oldest use leaves first.
const COMPILED_SCHEMA_LIMIT = 64;
const COMPILED_SCHEMA_MAX_CHARS = 65_536;
const compiledSchemas = new Map<string, CompiledSchema>();

function compileJsonSchema(
  { Ajv, Ajv2019, Ajv2020 }: Awaited<ReturnType<typeof ajv.load>>, text: string,
): CompiledSchema {
  // Compile a private copy: the validator outlives this call and reads enum
  // and const values from its schema, which the caller may later change.
  const schema = JSON.parse(text) as Record<string, unknown>;
  // Never share an AJV $id cache across servers or schema revisions: each
  // schema text gets its own instance.
  // Compilation is local only; unresolved remote references fail closed.
  const draft = schema.$schema;
  const Validator = typeof draft === "string" && draft.includes("draft-07") ? Ajv
    : typeof draft === "string" && draft.includes("2019-09") ? Ajv2019 : Ajv2020;
  // JSON Schema formats are annotations. Never coerce, default or remove input.
  const validator = new Validator({ strict: false, validateFormats: false, allErrors: false });
  const validate = validator.compile(schema);
  if ("$async" in validate && validate.$async) throw new Error("Asynchronous schemas are not supported.");
  return (value) => validate(value) ? undefined : validator.errorsText(validate.errors);
}

/** Callers with a bounded catalog can retain even a large validator for that entry's lifetime. */
export async function prepareJsonSchemaValidator(schema: Record<string, unknown>): Promise<CompiledSchema> {
  const text = JSON.stringify(schema);
  let check = compiledSchemas.get(text);
  if (!check) {
    const builds = await ajv.load();
    // Look again: a call that waited alongside this one may have compiled it.
    // Nothing awaits from here to the store, so calls started together share it.
    check = compiledSchemas.get(text) ?? compileJsonSchema(builds, text);
  }
  if (text.length <= COMPILED_SCHEMA_MAX_CHARS) {
    compiledSchemas.delete(text);
    compiledSchemas.set(text, check);
    if (compiledSchemas.size > COMPILED_SCHEMA_LIMIT) {
      compiledSchemas.delete(compiledSchemas.keys().next().value!);
    }
  }
  return check;
}

/** Validate tool arguments and upstream form answers against a server-supplied schema. */
export async function validateJsonSchemaValue(schema: Record<string, unknown>, value: unknown): Promise<void> {
  const check = await prepareJsonSchemaValidator(schema);
  const problem = check(value);
  if (problem !== undefined) throw new Error(problem);
}
