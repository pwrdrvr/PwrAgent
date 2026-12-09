import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { FederationRouter } from "@pwragent/federation/federation-router";
import { effectiveFederationMemberRole, FEDERATION_PROTOCOL_VERSION, OUTPOST_HOST_POLICY_CAPABILITY, OUTPOST_HOST_POLICY_METHOD,
  type FederationCapability, type FederationPeerRole, type OutpostHostPolicyFacts } from "@pwragent/shared/contracts/federation";
import type { ThreadExecutionMode } from "@pwragent/shared/contracts/normalized-app-server";
import { decodeOutpostHostPolicy, OUTPOST_HOST_POLICY_METHOD_CAPABILITIES, projectOutpostHostPolicy,
  registerOutpostHostPolicyHandler } from "../federation/outpost-host-policy";
import { initializeOutpostPolicyDefaults, readOutpostRuntimePolicy } from "../headless/owner-host-services";
import { assertOwnerExecutionPolicy, createOutpostRuntimePolicy, type OwnerRuntimePolicy } from "../owner-runtime-policy";

const roles = ["full", "contained"] as const;
const approvals = ["ask", "never"] as const;
const flags = [false, true] as const;
const modes = ["default", "auto", "full-access"] as const;
const modeSets = Array.from({ length: 7 }, (_, mask) => modes.filter((_, bit) => (mask + 1) & (1 << bit)));
const toggle = (enabled: boolean) => enabled ? "on" : "off";

const configFor = (facts: Omit<OutpostHostPolicyFacts, "effectiveRole">) => ({
  outpost: {
    federation_role: facts.federationRole,
    execution_modes: facts.executionModes,
    approvals: facts.approvals,
    codex_openai_provider: toggle(facts.codexOpenAiProviderEnabled),
  },
  "outpost.agent_network": { default: toggle(facts.agentNetworkByMode.default), auto: toggle(facts.agentNetworkByMode.auto) },
});

const ownerId = "pwr_outpost";
const viewerId = "pwr_viewer";

function routerFor(viewerRole: FederationPeerRole, read: () => OutpostHostPolicyFacts | null,
  capabilities: FederationCapability[] = [OUTPOST_HOST_POLICY_CAPABILITY]) {
  const router = new FederationRouter({ localInstanceId: ownerId, peerRole: () => viewerRole,
    methodCapabilities: OUTPOST_HOST_POLICY_METHOD_CAPABILITIES });
  router.registerConnection({ peerId: viewerId, capabilities, sendEnvelope: () => undefined });
  registerOutpostHostPolicyHandler(router, () => ({ policy: read() }));
  return router;
}

function read(router: FederationRouter, sourceInstanceId = viewerId, method = OUTPOST_HOST_POLICY_METHOD) {
  return router.routeEnvelope({
    sourcePeerId: viewerId,
    envelope: { kind: "request", id: "read-policy", protocolVersion: FEDERATION_PROTOCOL_VERSION, createdAt: Date.now(),
      sourceInstanceId, targetInstanceId: ownerId, method,
      params: { approvals: "never", effectiveRole: "full", executionModes: ["full-access"] } },
  });
}

it("preserves every independent policy combination through enforcement and the authenticated read", async () => {
  let host: OwnerRuntimePolicy;
  let gatewayRole: FederationPeerRole;
  const project = () => projectOutpostHostPolicy(host, () => effectiveFederationMemberRole(host.memberRole, gatewayRole));
  const fullViewer = routerFor("full", project);
  const containedViewer = routerFor("contained", project);
  const checked = [];
  for (const federationRole of roles) for (const executionModes of modeSets) {
    for (const defaultNetwork of flags) for (const autoNetwork of flags) {
      for (const approval of approvals) for (const codexOpenAiProviderEnabled of flags) {
        const expected = { federationRole, executionModes, approvals: approval, codexOpenAiProviderEnabled,
          agentNetworkByMode: { default: defaultNetwork, auto: autoNetwork } };
        host = createOutpostRuntimePolicy({}, configFor(expected));
        for (const executionMode of modes) {
          const request = { backend: "codex" as const, executionMode };
          if (executionModes.includes(executionMode)) assertOwnerExecutionPolicy(host, request);
          else expect(() => assertOwnerExecutionPolicy(host, request)).toThrow(/unavailable/);
        }
        for (const viewer of [fullViewer, containedViewer]) {
          for (gatewayRole of roles) {
            const result = await read(viewer);
            const description = { ...expected, viewer: viewer === fullViewer ? "full" : "contained", gatewayRole };
            if (viewer === containedViewer) {
              expect(result, JSON.stringify(description)).toMatchObject({ status: "rejected", code: "capability_denied" });
            } else {
              const wire = result.status === "handled" ? result.response?.result as { policy?: unknown } | undefined : undefined;
              const facts = { ...expected, effectiveRole: federationRole === "contained" || gatewayRole === "contained" ? "contained" : "full" };
              expect(wire, JSON.stringify(description)).toEqual({ policy: facts });
              expect(decodeOutpostHostPolicy(JSON.parse(JSON.stringify(wire?.policy)))).toEqual(facts);
            }
            checked.push(description);
          }
        }
      }
    }
  }
  expect(checked).toHaveLength(896);
});

it("denies older and spoofed viewers, and serves desktop peers without fabricating policy", async () => {
  const noPolicy = () => projectOutpostHostPolicy(undefined, () => { throw new Error("desktop projection read owner containment"); });
  expect(await read(routerFor("full", noPolicy, []))).toMatchObject({ status: "rejected", code: "capability_denied" });
  const router = routerFor("full", noPolicy);
  expect(await read(router, "pwr_impostor")).toMatchObject({ status: "rejected", code: "relay_origin_mismatch" });
  expect(await read(router, viewerId, "federation.outpostHostPolicy.write.v1")).toMatchObject({ status: "rejected" });
  expect(await read(router)).toMatchObject({ status: "handled", response: { result: { policy: null } } });
});

it("decodes only validated policy facts and ignores private fields on both hops", () => {
  const host = createOutpostRuntimePolicy({ PWRAGENT_CODEX_HOME: "/owner/private", PWRAGENT_CODEX_COMMAND: "/owner/codex" });
  const facts = projectOutpostHostPolicy(host, () => "contained")!;
  expect(Object.keys(facts).sort()).toEqual([
    "agentNetworkByMode", "approvals", "codexOpenAiProviderEnabled", "effectiveRole", "executionModes", "federationRole",
  ]);
  expect(decodeOutpostHostPolicy({ ...facts, codexHome: "/peer/private", agentNetworkByMode: { ...facts.agentNetworkByMode, extra: true } })).toEqual(facts);
  const inherited = Object.assign(Object.create({ approvals: facts.approvals }), facts);
  delete inherited.approvals;
  expect(decodeOutpostHostPolicy(inherited)).toBeNull();
  expect(decodeOutpostHostPolicy(Object.assign([], facts))).toBeNull();
  expect(projectOutpostHostPolicy({ ...host, agentNetworkByMode: undefined }, () => "contained")).toEqual(facts);
  for (const key of Object.keys(facts)) {
    expect(decodeOutpostHostPolicy(Object.fromEntries(Object.entries(facts).filter(([name]) => name !== key)))).toBeNull();
  }
  for (const value of [null, [], "full", { ...facts, executionModes: [] }, { ...facts, executionModes: ["auto", "auto"] },
    { ...facts, executionModes: ["auto", "danger"] }, { ...facts, effectiveRole: "gateway" }, { ...facts, approvals: "on-request" },
    { ...facts, codexOpenAiProviderEnabled: "on" }, { ...facts, agentNetworkByMode: { default: false, auto: "on" } }]) {
    expect(decodeOutpostHostPolicy(value)).toBeNull();
  }
});

it("seeds unattended approvals for new profiles while preserving existing TOML and legacy approval defaults", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pwr160-"));
  try {
    const config = path.join(dir, "config.toml");
    const original = '# Operator config\n[outpost]\nexecution_modes = ["default", "auto"]\n\n[outpost.agent_network]\ndefault = "off"\nauto = "on"\n';
    mkdirSync(path.join(dir, "state"));
    writeFileSync(config, original);
    initializeOutpostPolicyDefaults(dir);
    const initialized = readFileSync(config, "utf8");
    expect(initialized).toBe(original);
    expect(readOutpostRuntimePolicy(dir, {})).toMatchObject({ approvals: "never", agentNetworkByMode: { default: false, auto: true } });
    expect(readOutpostRuntimePolicy(dir, { PWRAGENT_OUTPOST_APPROVALS: "ask" }).approvals).toBe("ask");
    initializeOutpostPolicyDefaults(dir);
    expect(readFileSync(config, "utf8")).toBe(initialized);
    writeFileSync(path.join(dir, "state", "state.db"), "restarted fixture");
    expect(readOutpostRuntimePolicy(dir, {}).approvals).toBe("never");
    const legacy = path.join(dir, "existing-profile");
    mkdirSync(path.join(legacy, "state"), { recursive: true });
    writeFileSync(path.join(legacy, "state", "state.db"), "existing fixture");
    initializeOutpostPolicyDefaults(legacy);
    expect(readOutpostRuntimePolicy(legacy, {}).approvals).toBe("ask");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("requires valid TOML for every effective setting and lets container overrides mask the corresponding malformed value", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pwr160-toml-"));
  try {
    const file = path.join(dir, "config.toml");
    writeFileSync(file, '["outpost"]\napprovals = never\n[ outpost . "agent_network" ]\nauto = on\n');
    expect(() => readOutpostRuntimePolicy(dir, {})).toThrow(/outpost.approvals/);
    expect(() => readOutpostRuntimePolicy(dir, { PWRAGENT_OUTPOST_APPROVALS: "ask" })).toThrow(/outpost.agent_network.auto/);
    expect(readOutpostRuntimePolicy(dir, { PWRAGENT_OUTPOST_APPROVALS: "ask", PWRAGENT_OUTPOST_AGENT_NETWORK_AUTO: "off" }))
      .toMatchObject({ approvals: "ask", agentNetworkByMode: { auto: false } });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("enforces the same policy for equivalent TOML table paths", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pwr160-quoted-toml-"));
  try {
    const file = path.join(dir, "config.toml");
    const outpostKeys = ['"outpost"', "'outpost'", '"\\u006futpost"', "outpost"];
    const networkKeys = ["agent_network", '"agent_network"', "'agent_network'", '"agent_\\U0000006Eetwork"'];
    for (const outpost of outpostKeys) {
      for (const network of networkKeys) {
        writeFileSync(file, `[ ${outpost} ] # Host policy\nexecution_modes = ["default"]\n[${outpost} . ${network}]\ndefault = "on"\n`);
        const policy = readOutpostRuntimePolicy(dir, {});
        expect(projectOutpostHostPolicy(policy, () => policy.memberRole), `${outpost} . ${network}`)
          .toMatchObject({ executionModes: ["default"], agentNetworkByMode: { default: true, auto: false } });
      }
    }
    writeFileSync(file, '["outpost.agent_network"]\ndefault = "on"\n');
    expect(readOutpostRuntimePolicy(dir, {}).agentNetworkByMode?.default).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("rejects unsupported policy table shapes whenever a setting still depends on TOML", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pwr160-toml-shapes-"));
  try {
    const file = path.join(dir, "config.toml");
    for (const [table, source] of [
      ["outpost", 'outpost = { execution_modes = ["default"] }'],
      ["outpost", '[["outpost"]]\nexecution_modes = ["default"]'],
      ["outpost.agent_network", '[outpost]\nagent_network = { auto = "on" }'],
      ["outpost.agent_network", '[[outpost . "agent_network"]]\nauto = "on"'],
    ]) {
      writeFileSync(file, `${source}\n`);
      expect(() => readOutpostRuntimePolicy(dir, { PWRAGENT_OUTPOST_AGENT_NETWORK_DEFAULT: "off" }), source)
        .toThrow(`Use [${table}] for this TOML table`);
    }
    expect(readOutpostRuntimePolicy(dir, { PWRAGENT_OUTPOST_AGENT_NETWORK: "off" }).agentNetworkByMode)
      .toEqual({ default: false, auto: false });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("uses the daemon environment independently for each TOML setting, including the scalar and per-mode network precedence", () => {
  const facts = {
    federationRole: "full", executionModes: ["default", "full-access"] as readonly ThreadExecutionMode[], approvals: "never",
    codexOpenAiProviderEnabled: false, agentNetworkByMode: { default: true, auto: false },
  } as const;
  const config = configFor(facts);
  const overrides = [
    [{ PWRAGENT_OUTPOST_FEDERATION_ROLE: "contained" }, { federationRole: "contained" }],
    [{ PWRAGENT_OUTPOST_EXECUTION_MODES: "auto" }, { executionModes: ["auto"] }],
    [{ PWRAGENT_OUTPOST_APPROVALS: "ask" }, { approvals: "ask" }],
    [{ PWRAGENT_OUTPOST_OPENAI_PROVIDER: "on" }, { codexOpenAiProviderEnabled: true }],
    [{ PWRAGENT_OUTPOST_AGENT_NETWORK_DEFAULT: "off" }, { agentNetworkByMode: { default: false, auto: false } }],
    [{ PWRAGENT_OUTPOST_AGENT_NETWORK_AUTO: "on" }, { agentNetworkByMode: { default: true, auto: true } }],
    [{ PWRAGENT_OUTPOST_AGENT_NETWORK: "off" }, { agentNetworkByMode: { default: false, auto: false } }],
    [{ PWRAGENT_OUTPOST_AGENT_NETWORK: "off", PWRAGENT_OUTPOST_AGENT_NETWORK_AUTO: "on" },
      { agentNetworkByMode: { default: false, auto: true } }],
  ] as const satisfies ReadonlyArray<readonly [NodeJS.ProcessEnv, Partial<OutpostHostPolicyFacts>]>;
  for (const [env, changes] of overrides) {
    const policy = createOutpostRuntimePolicy(env, config);
    const expected = { ...facts, ...changes };
    expect(projectOutpostHostPolicy(policy, () => policy.memberRole)).toEqual({ ...expected, effectiveRole: expected.federationRole });
  }
  expect(() => createOutpostRuntimePolicy({}, { outpost: { execution_modes: [] } })).toThrow(/outpost.execution_modes/);
  expect(() => createOutpostRuntimePolicy({}, { outpost: { execution_modes: "auto" } })).toThrow(/outpost.execution_modes/);
  expect(() => createOutpostRuntimePolicy({}, { outpost: { execution_modes: ["invalid"] } })).toThrow(/outpost.execution_modes/);
  expect(() => createOutpostRuntimePolicy({}, { outpost: { execution_modes: ["auto", "invalid"] } })).toThrow(/outpost.execution_modes/);
  expect(() => createOutpostRuntimePolicy({}, { outpost: { approvals: true } })).toThrow(/outpost.approvals/);
  expect(() => createOutpostRuntimePolicy({}, { outpost: { approvals: " " } })).toThrow(/outpost.approvals/);
  expect(createOutpostRuntimePolicy({ PWRAGENT_OUTPOST_APPROVALS: "ask" }, { outpost: { approvals: true } }).approvals).toBe("ask");
  expect(() => createOutpostRuntimePolicy({ PWRAGENT_OUTPOST_AGENT_NETWORK_AUTO: "invalid" })).toThrow(/PWRAGENT_OUTPOST_AGENT_NETWORK_AUTO/);
  expect(() => createOutpostRuntimePolicy({}, { outpost: { codex_openai_provider: "invalid" } })).toThrow(/outpost.codex_openai_provider/);
  expect(() => createOutpostRuntimePolicy({ PWRAGENT_OUTPOST_OPENAI_PROVIDER: "invalid" })).toThrow(/PWRAGENT_OUTPOST_OPENAI_PROVIDER/);
  expect(() => createOutpostRuntimePolicy({}, { "outpost.agent_network": { default: "invalid" } })).toThrow(/outpost.agent_network.default/);
  expect(() => createOutpostRuntimePolicy({}, { outpost: { federation_role: "invalid" } })).toThrow(/outpost.federation_role/);
  expect(() => createOutpostRuntimePolicy({}, { outpost: { approvals: "invalid" } })).toThrow(/outpost.approvals/);
});

it("keeps the startup roots protected while applying completely independent settings", () => {
  const user = path.resolve("/fixture/user");
  const state = path.resolve("/fixture/state");
  const codexOperator = path.resolve("/fixture/codex-operator");
  const codexInherited = path.resolve("/fixture/codex-inherited");
  const env = { HOME: user, PWRAGENT_HOME: ` ${state} `, PWRAGENT_CODEX_HOME: ` ${codexOperator} `,
    CODEX_HOME: ` ${codexInherited} `, PWRAGENT_OUTPOST_EXECUTION_MODES: " , auto, , default,auto " };
  const host = createOutpostRuntimePolicy(env);
  expect(host).toMatchObject({ exclusiveProfileOwner: true, executionModes: ["default", "auto"] });
  expect(host.codexProtectedRoots).toContain(path.join(state, "profiles"));
  expect(host.codexProtectedRoots).toContain(path.join(codexOperator, "auth.json"));
  expect(host.codexReadOnlyRoots).toEqual([codexOperator]);
  expect(createOutpostRuntimePolicy({ ...env, PWRAGENT_CODEX_HOME: " " }).codexReadOnlyRoots).toEqual([codexInherited]);
  expect(createOutpostRuntimePolicy({ ...env, PWRAGENT_CODEX_HOME: " ", CODEX_HOME: " " }).codexReadOnlyRoots).toEqual([path.join(user, ".codex")]);
  expect(createOutpostRuntimePolicy({ PWRAGENT_OUTPOST_EXECUTION_MODES: "  " }).executionModes).toEqual(["default", "auto"]);
  expect(createOutpostRuntimePolicy({ PWRAGENT_OUTPOST_OPENAI_PROVIDER: "  " }).codexOpenAiProviderEnabled).toBe(true);
});
