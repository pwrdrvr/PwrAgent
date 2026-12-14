import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  compactSearchDescription,
  compactSearchSchema,
} from "../agent-tools/pwragent-tool-search";
import {
  CODEX_AUTH_FAILED_MCP_COOLDOWN_MS,
  CodexAuthFailedMcpTracker,
  isMcpAuthFailureMessage,
} from "../mcp-connections/codex-auth-failed-mcp-tracker";
import {
  directServerMatchesManagedConnection,
  findClaudeDuplicateManagedConnections,
  findCodexDuplicateInheritedServerNames,
  normalizeMcpUrlForDedup,
  type DirectMcpServerTarget,
  type ManagedMcpConnectionTarget,
} from "../mcp-connections/mcp-connection-dedup";
import { boundNativeBridgeInstructions } from "../mcp-connections/mcp-connection-gateway-service";

const identifierArb = fc.stringMatching(/^[a-z][a-z0-9_-]{1,18}$/);

describe("MCP deduplication, auth-failure gating, and compaction properties", () => {
  it("never disables a Codex server name outside the live inherited inventory", () => {
    const connectionArb: fc.Arbitrary<ManagedMcpConnectionTarget> = fc.record({
      id: identifierArb,
      displayName: identifierArb,
      kind: fc.constant("remote" as const),
      serverUrl: fc.constantFrom("https://api.linear.app/mcp", "https://lab.example/mcp/", "http://127.0.0.1:4100/mcp"),
      authMode: fc.constant("oauth" as const),
    });
    const directArb: fc.Arbitrary<DirectMcpServerTarget> = fc.record({
      serverName: identifierArb,
      draft: fc.record({
        kind: fc.constant("remote" as const),
        suggestedName: identifierArb,
        serverUrl: fc.constantFrom("https://api.linear.app/mcp/", "https://lab.example/mcp", "https://other.example/mcp"),
        headers: fc.constant([]),
        disabled: fc.boolean(),
        warnings: fc.constant([]),
      }),
    });

    fc.assert(
      fc.property(
        fc.array(connectionArb, { maxLength: 5 }),
        fc.array(directArb, { maxLength: 6 }),
        fc.array(identifierArb, { maxLength: 6 }),
        (connections, directServers, inheritedNames) => {
          const disabled = findCodexDuplicateInheritedServerNames(connections, directServers, inheritedNames);
          const inheritedSet = new Set(inheritedNames);
          for (const name of disabled) {
            expect(inheritedSet.has(name)).toBe(true);
          }
          expect(disabled).toEqual([...new Set(disabled)].sort());
        },
      ),
      { numRuns: 32 },
    );
  });

  it("deduplicates direct pwrlab-control against proxied pwrsuitelab managed connection by URL and ignores disabled entries", () => {
    const managed: ManagedMcpConnectionTarget[] = [
      {
        id: "pwrsuitelab_1234abcd",
        displayName: "PwrSuiteLab Control",
        kind: "remote",
        serverUrl: "https://Lab.Example.com/mcp/",
        authMode: "oauth",
      },
      {
        id: "linear",
        displayName: "Linear",
        kind: "remote",
        serverUrl: "https://mcp.linear.app/mcp",
        authMode: "oauth",
      },
      {
        id: "pwrsnap",
        displayName: "PwrSnap",
        kind: "pwrsnap",
        serverUrl: "",
        authMode: "none",
      },
    ];
    const direct: DirectMcpServerTarget[] = [
      {
        serverName: "pwrlab-control",
        draft: {
          kind: "remote",
          suggestedName: "pwrlab-control",
          serverUrl: "https://lab.example.com/mcp",
          headers: [],
          warnings: [],
        },
      },
      {
        serverName: "linear",
        draft: {
          kind: "remote",
          suggestedName: "linear",
          serverUrl: "https://mcp.linear.app/mcp",
          headers: [],
          disabled: true,
          warnings: [],
        },
      },
      {
        serverName: "pwrsnap-local",
        draft: {
          kind: "stdio",
          suggestedName: "pwrsnap-local",
          command: "/usr/local/bin/pwrsnap-mcp",
          args: [],
          env: [],
          warnings: [],
        },
      },
    ];

    const claudeDuplicates = findClaudeDuplicateManagedConnections(managed, direct);
    expect(claudeDuplicates.get("pwrsuitelab_1234abcd")).toBe("pwrlab-control");
    expect(claudeDuplicates.get("pwrsnap")).toBe("pwrsnap-local");
    // Disabled direct server must not suppress the managed connection.
    expect(claudeDuplicates.has("linear")).toBe(false);

    const codexDisabled = findCodexDuplicateInheritedServerNames(
      managed,
      direct,
      ["pwrlab-control", "pwrsnap-local", "unrelated-server"],
    );
    expect(codexDisabled).toEqual(["pwrlab-control", "pwrsnap-local"]);

    expect(normalizeMcpUrlForDedup("https://Lab.Example.com/mcp///")).toBe("https://lab.example.com/mcp");
    expect(directServerMatchesManagedConnection(direct[1]!, managed[1]!)).toBe(false);
  });

  it("models CodexAuthFailedMcpTracker state transitions, clears, and cooldown expiry", () => {
    type Step =
      | { kind: "startup"; name: string; status: "ready" | "failed" | "starting"; error?: string }
      | { kind: "oauth"; name: string; success: boolean }
      | { kind: "inventory"; name: string; authStatus: "notLoggedIn" | "oAuth" | "unsupported"; startupStatus?: string; startupError?: string }
      | { kind: "clear"; name?: string }
      | { kind: "advance"; deltaMs: number };

    const serverNameArb = fc.constantFrom("runpod", "rovo", "cloudflare-code-mode", "pwragent", "pwragent_linear");
    const stepArb: fc.Arbitrary<Step> = fc.oneof(
      fc.record({
        kind: fc.constant("startup" as const),
        name: serverNameArb,
        status: fc.constantFrom("ready" as const, "failed" as const, "starting" as const),
        error: fc.constantFrom(
          "runpod is not logged in",
          "OAuth authorization required (401)",
          "connect ECONNREFUSED 127.0.0.1:9999",
          "request timed out",
        ),
      }),
      fc.record({
        kind: fc.constant("oauth" as const),
        name: serverNameArb,
        success: fc.boolean(),
      }),
      fc.record({
        kind: fc.constant("inventory" as const),
        name: serverNameArb,
        authStatus: fc.constantFrom("notLoggedIn" as const, "oAuth" as const, "unsupported" as const),
        startupStatus: fc.constantFrom("ready", "failed", "starting"),
        startupError: fc.constantFrom("reauthorization required", "socket closed"),
      }),
      fc.record({
        kind: fc.constant("clear" as const),
        name: fc.option(serverNameArb, { nil: undefined }),
      }),
      fc.record({
        kind: fc.constant("advance" as const),
        deltaMs: fc.constantFrom(1_000, 60_000, CODEX_AUTH_FAILED_MCP_COOLDOWN_MS),
      }),
    );

    fc.assert(
      fc.property(fc.array(stepArb, { minLength: 1, maxLength: 25 }), (steps) => {
        let now = 1_000_000;
        const tracker = new CodexAuthFailedMcpTracker({ now: () => now });
        const model = new Map<string, number>();
        const isOwned = (name: string) => name === "pwragent" || name.startsWith("pwragent_");

        for (const step of steps) {
          switch (step.kind) {
            case "startup":
              tracker.observeStartupStatus(step.name, step.status, step.error);
              if (!isOwned(step.name)) {
                if (step.status === "ready") {
                  model.delete(step.name);
                } else if (step.status === "failed" && isMcpAuthFailureMessage(step.error)) {
                  model.set(step.name, now);
                }
              }
              break;
            case "oauth":
              tracker.observeOAuthLoginCompleted(step.name, step.success);
              if (step.success) model.delete(step.name);
              break;
            case "inventory":
              tracker.observeInventory([{
                name: step.name,
                authStatus: step.authStatus,
                startupStatus: step.startupStatus,
                startupError: step.startupError,
              }]);
              if (!isOwned(step.name)) {
                if (step.startupStatus === "ready" || step.authStatus === "oAuth") {
                  model.delete(step.name);
                } else if (
                  step.authStatus === "notLoggedIn"
                  || (step.startupStatus === "failed" && isMcpAuthFailureMessage(step.startupError))
                ) {
                  model.set(step.name, now);
                }
              }
              break;
            case "clear":
              tracker.clear(step.name);
              if (step.name === undefined) model.clear();
              else model.delete(step.name);
              break;
            case "advance":
              now += step.deltaMs;
              break;
          }

          for (const [name, recordedAt] of [...model.entries()]) {
            if (now - recordedAt >= CODEX_AUTH_FAILED_MCP_COOLDOWN_MS) {
              model.delete(name);
            }
          }
          expect(tracker.disabledServerNames()).toEqual([...model.keys()].sort());
        }
      }),
      { numRuns: 32 },
    );
  });

  it("caps native bridge instructions without exceeding maxChars and preserves short strings verbatim", () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 0, maxLength: 600 }),
        fc.integer({ min: 40, max: 300 }),
        (text, maxChars) => {
          const result = boundNativeBridgeInstructions(text, maxChars);
          if (!text.trim()) {
            expect(result).toBeUndefined();
            return;
          }
          expect(result).toBeDefined();
          expect(result!.length).toBeLessThanOrEqual(maxChars);
          if (text.trim().length <= maxChars) {
            expect(result).toBe(text.trim());
          }
        },
      ),
      { numRuns: 32 },
    );
  });

  it("compacts search schemas without mutating input or dropping structural JSON Schema keywords", () => {
    const propSchemaArb = fc.record({
      type: fc.constantFrom("string", "integer", "boolean"),
      description: fc.string({ minLength: 0, maxLength: 260 }),
      minLength: fc.option(fc.integer({ min: 0, max: 10 }), { nil: undefined }),
      enum: fc.option(fc.array(fc.constantFrom("a", "b", "c"), { minLength: 1, maxLength: 3 }), { nil: undefined }),
    });

    fc.assert(
      fc.property(
        fc.string({ minLength: 0, maxLength: 200 }),
        fc.dictionary(identifierArb, propSchemaArb, { minKeys: 1, maxKeys: 6 }),
        fc.constantFrom(0, 48, 100),
        (rootDescription, properties, maxPropDescChars) => {
          const required = Object.keys(properties).slice(0, 2);
          const input = {
            type: "object",
            description: rootDescription,
            additionalProperties: false,
            required,
            properties,
          };
          const snapshot = structuredClone(input);
          const compacted = compactSearchSchema(input, maxPropDescChars);

          // Input is never mutated.
          expect(input).toEqual(snapshot);
          // Root description and top-level structural constraints stay intact.
          expect(compacted.description).toBe(rootDescription);
          expect(compacted.type).toBe("object");
          expect(compacted.additionalProperties).toBe(false);
          expect(compacted.required).toEqual(required);
          expect(Object.keys(compacted.properties)).toEqual(Object.keys(properties));

          for (const [key, origProp] of Object.entries(properties)) {
            const outProp = (compacted.properties as Record<string, Record<string, unknown>>)[key]!;
            expect(outProp.type).toBe(origProp.type);
            expect(outProp.minLength).toBe(origProp.minLength);
            expect(outProp.enum).toEqual(origProp.enum);
            if (maxPropDescChars === 0) {
              expect(outProp.description).toBeUndefined();
            } else {
              expect(String(outProp.description).length).toBeLessThanOrEqual(maxPropDescChars);
              expect(outProp.description).toBe(compactSearchDescription(origProp.description, maxPropDescChars));
            }
          }
        },
      ),
      { numRuns: 32 },
    );
  });
});
