import path from "node:path";
import fc from "fast-check";
import { buildCodexClientArgs } from "../app-server/codex-thread-config";
import { OUTPOST_PERMISSION_PROFILE_IDS } from "../headless/outpost-codex-sandbox";
import { expect, it } from "vitest";
import { assertOwnerExecutionPolicy, createOutpostRuntimePolicy, ownerSandboxForMode, type OwnerRuntimePolicy } from "../owner-runtime-policy";

const policy: OwnerRuntimePolicy = {
  enabledBackends: ["codex"], approvals: "never", executionModes: ["default", "auto"],
  sandboxByMode: { default: "read-only", auto: "workspace-write" }, memberRole: "contained",
  codexProtectedRoots: [path.resolve("/srv/pwragent/profiles")], codexReadOnlyRoots: [path.resolve("/srv/codex-home")],
};
it("the Outpost host enables Codex only, independent of inherited provider environment", () => {
  fc.assert(fc.property(fc.constantFrom("claude", "acp:gemini", "codex,claude"), value => {
    expect(createOutpostRuntimePolicy({ PWRAGENT_HEADLESS_BACKENDS: value }).enabledBackends).toEqual(["codex"]);
  }));
});

it("only the operator's OpenAI setting restricts explicit models, including collaboration models", () => {
  fc.assert(fc.property(
    fc.constantFrom(undefined, "", "on", " OFF "), fc.string({ minLength: 1 }),
    fc.constantFrom("openai", "unqualified", "proxy"), fc.boolean(),
    (value, suffix, provider, collaboration) => {
      const host = createOutpostRuntimePolicy({ PWRAGENT_OUTPOST_OPENAI_PROVIDER: value });
      const name = `gpt-${suffix}`;
      const model = provider === "unqualified" ? name : `@${provider}/${name}`;
      const request = { backend: "codex" as const, ...(collaboration
        ? { collaborationMode: { mode: "plan" as const, settings: { model } } } : { model }) };
      expect(host.enabledBackends).toEqual(["codex"]);
      if (value?.trim().toLowerCase() === "off" && provider !== "proxy") {
        expect(() => assertOwnerExecutionPolicy(host, request)).toThrow(/OpenAI.*disabled/i);
      } else {
        expect(() => assertOwnerExecutionPolicy(host, request)).not.toThrow();
      }
      expect(() => assertOwnerExecutionPolicy(undefined, request)).not.toThrow();
    },
  ));
  expect(() => createOutpostRuntimePolicy({ PWRAGENT_OUTPOST_OPENAI_PROVIDER: "typo" })).toThrow(/must be on or off/);
});
it("rejects every unsafe explicit provider, mode, approval or sandbox combination before admission", () => {
  fc.assert(fc.property(
    fc.constantFrom("ask", "never"), fc.constantFrom("codex", "claude"), fc.constantFrom(undefined, "default", "auto", "full-access"),
    fc.constantFrom(undefined, "never", "on-request", "untrusted"), fc.constantFrom(undefined, "read-only", "workspace-write", "danger-full-access"),
    (approvals, backend, executionMode, approvalPolicy, sandbox) => {
      const request = { backend, executionMode, approvalPolicy, sandbox };
      const host = { ...policy, approvals } as const;
      // The mode chooses the sandbox. A caller may restate it, never change it,
      // and a sandbox without a mode is refused before any queue accepts it.
      const modeSandbox = executionMode ? policy.sandboxByMode[executionMode] : undefined;
      // Only an operator who turned approvals off pins the approval policy.
      const allowed = backend === "codex" && executionMode !== "full-access"
        && (approvals === "ask" || approvalPolicy === undefined || approvalPolicy === "never")
        && sandbox !== "danger-full-access"
        && (sandbox === undefined || sandbox === modeSandbox);
      if (allowed) expect(() => assertOwnerExecutionPolicy(host, request)).not.toThrow();
      else expect(() => assertOwnerExecutionPolicy(host, request)).toThrow();
      expect(() => assertOwnerExecutionPolicy(undefined, request)).not.toThrow();
    },
  ));
});
it("the execution mode, not the caller, chooses the sandbox at every provider call site", () => {
  fc.assert(fc.property(
    fc.constantFrom("default", "auto", "full-access"), fc.option(fc.constantFrom("read-only", "workspace-write", "danger-full-access", "anything"), { nil: undefined }),
    (mode, requested) => {
      const expected = policy.sandboxByMode[mode];
      if (!expected || (requested !== undefined && requested !== expected)) {
        expect(() => ownerSandboxForMode(policy, mode, requested, "workspace-write")).toThrow();
      } else {
        expect(ownerSandboxForMode(policy, mode, requested, "workspace-write")).toBe(expected);
      }
      // Desktop has no policy: the caller's sandbox still wins there.
      expect(ownerSandboxForMode(undefined, mode, requested, "workspace-write")).toBe(requested ?? "workspace-write");
    },
  ));
});
it("uses the operator's enabled backends without relaxing unattended execution", () => {
  expect(() => assertOwnerExecutionPolicy({ ...policy, enabledBackends: ["codex", "claude"] }, { backend: "claude", approvalPolicy: "never", executionMode: "auto" })).not.toThrow();
  expect(() => assertOwnerExecutionPolicy({ ...policy, enabledBackends: ["codex", "claude"] }, { backend: "claude", executionMode: "full-access" })).toThrow();
});

it("the App Server launch configuration follows the operator's approvals and never grants tool network access", () => {
  fc.assert(fc.property(fc.string(), fc.constantFrom("ask", "never"), (path, approvals) => {
    const args = buildCodexClientArgs({ PATH: path }, [], [], { ...policy, approvals });
    const values = new Map<string, string>();
    for (let index = 0; index < args.length; index++) {
      if (args[index] !== "-c") continue;
      const override = args[++index]!;
      const separator = override.indexOf("=");
      values.set(override.slice(0, separator), override.slice(separator + 1));
    }
    expect(values.get("approval_policy")).toBe(approvals === "never" ? '"never"' : '"on-request"');
    // Sandbox profiles and their deny entries: outpost-codex-sandbox.property.test.ts.
    expect(values.get("default_permissions")).toBe('"pwragent-outpost-read-only"');
    expect(values.get("permissions.pwragent-outpost-read-only.network.enabled")).toBe("false");
    expect(values.get("permissions.pwragent-outpost-workspace-write.network.enabled")).toBe("false");
  }));
});

function launchOverrides(args: string[]): Map<string, string> {
  const values = new Map<string, string>();
  for (let index = 0; index < args.length; index++) {
    if (args[index] !== "-c") continue;
    const override = args[++index]!;
    const separator = override.indexOf("=");
    values.set(override.slice(0, separator), override.slice(separator + 1));
  }
  return values;
}

function profileNetwork(args: string[]): string[] {
  return Object.values(OUTPOST_PERMISSION_PROFILE_IDS)
    .map(id => launchOverrides(args).get(`permissions.${id}.network.enabled`) ?? "missing");
}

it("a per-mode network override changes only that mode's Codex permission profile", () => {
  fc.assert(fc.property(fc.boolean(), fc.boolean(), (defaultNetwork, autoNetwork) => {
    const created = createOutpostRuntimePolicy({
      PWRAGENT_OUTPOST_AGENT_NETWORK_DEFAULT: defaultNetwork ? "on" : "off",
      PWRAGENT_OUTPOST_AGENT_NETWORK_AUTO: autoNetwork ? "on" : "off",
    });
    expect(profileNetwork(buildCodexClientArgs({}, [], [], created))).toEqual([String(defaultNetwork), String(autoNetwork)]);
  }));
});

it("with no operator settings the Outpost keeps the locked-down policy", () => {
  const created = createOutpostRuntimePolicy({});
  expect(created.executionModes).toEqual(["default", "auto"]);
  expect(created.sandboxByMode).toEqual({ default: "read-only", auto: "workspace-write" });
  expect(created.agentNetworkByMode).toEqual({ default: false, auto: false });
  // A person approves escalations, and the member cannot call into the federation.
  expect(created.approvals).toBe("ask");
  expect(created.memberRole).toBe("contained");
  expect(profileNetwork(buildCodexClientArgs({}, [], [], created))).toEqual(["false", "false"]);
});

it("operator execution modes and agent network are independent, and admission follows exactly the allowed modes", () => {
  const allModes = ["default", "auto", "full-access"] as const;
  fc.assert(fc.property(
    fc.subarray([...allModes], { minLength: 1 }), fc.constantFrom(undefined, "", "off", "on", " ON "),
    fc.constantFrom(...allModes), fc.constantFrom(undefined, "read-only", "workspace-write", "danger-full-access"),
    (modes, network, requestedMode, sandbox) => {
      const created = createOutpostRuntimePolicy({ PWRAGENT_OUTPOST_EXECUTION_MODES: modes.join(" , "), PWRAGENT_OUTPOST_AGENT_NETWORK: network });
      expect(created.executionModes).toEqual(allModes.filter(mode => modes.includes(mode)));
      const enabled = network?.trim().toLowerCase() === "on";
      expect(created.agentNetworkByMode).toEqual({ default: enabled, auto: enabled });
      expect(created.approvals).toBe("ask");
      expect(created.memberRole).toBe("contained");
      // Both Outpost permission profiles carry the operator's network choice,
      // and no legacy sandbox setting reaches Codex.
      const args = buildCodexClientArgs({}, [], [], created);
      expect(profileNetwork(args)).toEqual([String(enabled), String(enabled)]);
      expect([...launchOverrides(args).keys()].some(key => key.startsWith("sandbox"))).toBe(false);
      const sandboxOf = { default: "read-only", auto: "workspace-write", "full-access": "danger-full-access" } as const;
      // An allowed mode, and at most a restatement of that mode's own sandbox.
      const allowed = modes.includes(requestedMode)
        && (sandbox === undefined || sandbox === sandboxOf[requestedMode]);
      const request = { backend: "codex" as const, executionMode: requestedMode, approvalPolicy: "never", sandbox };
      if (allowed) expect(() => assertOwnerExecutionPolicy(created, request)).not.toThrow();
      else expect(() => assertOwnerExecutionPolicy(created, request)).toThrow();
    },
  ));
});

it("rejects unknown operator settings instead of falling back", () => {
  fc.assert(fc.property(fc.constantFrom("full", "yolo", "auto,danger", ",", " , "), value => {
    expect(() => createOutpostRuntimePolicy({ PWRAGENT_OUTPOST_EXECUTION_MODES: value })).toThrow();
  }));
  fc.assert(fc.property(fc.constantFrom("true", "1", "yes", "enabled"), value => {
    expect(() => createOutpostRuntimePolicy({ PWRAGENT_OUTPOST_AGENT_NETWORK: value })).toThrow();
  }));
  fc.assert(fc.property(fc.constantFrom("on-request", "off", "yes", "untrusted"), value => {
    expect(() => createOutpostRuntimePolicy({ PWRAGENT_OUTPOST_APPROVALS: value })).toThrow();
  }));
  fc.assert(fc.property(fc.constantFrom("viewer", "trusted", "none", "contained,full"), value => {
    expect(() => createOutpostRuntimePolicy({ PWRAGENT_OUTPOST_FEDERATION_ROLE: value })).toThrow();
  }));
});

it("the operator's approvals and federation role are read exactly, defaulting to ask and contained", () => {
  fc.assert(fc.property(
    fc.constantFrom(undefined, "", "ask", " ASK ", "never", "Never"), fc.constantFrom(undefined, "", "contained", " Full ", "full"),
    (approvals, role) => {
      const created = createOutpostRuntimePolicy({ PWRAGENT_OUTPOST_APPROVALS: approvals, PWRAGENT_OUTPOST_FEDERATION_ROLE: role });
      expect(created.approvals).toBe(approvals?.trim().toLowerCase() === "never" ? "never" : "ask");
      expect(created.memberRole).toBe(role?.trim().toLowerCase() === "full" ? "full" : "contained");
    },
  ));
});

it("OpenCode is opt-in, defaults to off, requires an absolute pinned binary when on, and honors execution policy", () => {
  fc.assert(fc.property(
    fc.constantFrom(undefined, "", "off", " OFF ", "on", " ON "),
    fc.constantFrom(undefined, "", "opencode", "/opt/outpost-tools/node_modules/.bin/opencode"),
    fc.subarray(["default", "auto", "full-access"] as const, { minLength: 1 }),
    fc.constantFrom("ask", "never"),
    (setting, command, modes, approvals) => {
      const env: NodeJS.ProcessEnv = {
        ...(setting !== undefined ? { PWRAGENT_OUTPOST_OPENCODE: setting } : {}),
        ...(command !== undefined ? { PWRAGENT_OPENCODE_COMMAND: command } : {}),
        PWRAGENT_OUTPOST_EXECUTION_MODES: modes.join(","),
        PWRAGENT_OUTPOST_APPROVALS: approvals,
      };
      const enabled = setting?.trim().toLowerCase() === "on";
      const validCommand = Boolean(command && path.isAbsolute(command));
      if (enabled && !validCommand) {
        expect(() => createOutpostRuntimePolicy(env)).toThrow(/absolute --opencode-bin/i);
        return;
      }
      const host = createOutpostRuntimePolicy(env);
      expect(host.enabledBackends).toEqual(enabled ? ["codex", "acp:opencode"] : ["codex"]);
      for (const executionMode of ["default", "auto", "full-access"] as const) {
        const request = { backend: "acp:opencode" as const, executionMode };
        if (enabled && modes.includes(executionMode)) {
          expect(() => assertOwnerExecutionPolicy(host, request)).not.toThrow();
        } else {
          expect(() => assertOwnerExecutionPolicy(host, request)).toThrow();
        }
      }
    },
  ));
  expect(() => createOutpostRuntimePolicy({
    PWRAGENT_OUTPOST_OPENCODE: "yes",
    PWRAGENT_OPENCODE_COMMAND: "/opt/outpost-tools/node_modules/.bin/opencode",
  })).toThrow(/must be on or off/);
  const fromConfig = createOutpostRuntimePolicy(
    { PWRAGENT_OPENCODE_COMMAND: "/opt/outpost-tools/node_modules/.bin/opencode" },
    { outpost: { opencode: "on" } },
  );
  expect(fromConfig.enabledBackends).toEqual(["codex", "acp:opencode"]);
  expect(fromConfig.opencodeCommand).toBe("/opt/outpost-tools/node_modules/.bin/opencode");
});
