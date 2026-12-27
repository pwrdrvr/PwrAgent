import { describe, expect, it } from "vitest";
import { PWRAGENT_FEDERATION_OPERATION_NAMES } from "@pwragent/shared/contracts/federation-tools";
import { Pwf3OtlpExporter } from "../../federation/pwf3-otlp-exporter";
import { PWRAGENT_NATIVE_SKILLS, PWRAGENT_WORKFLOW_SKILLS } from "../pwragent-workflow-skills";

const skill = PWRAGENT_WORKFLOW_SKILLS.find((entry) => entry.name === "federation-observability");

describe("federation-observability skill", () => {
  it("is served to MCP clients and written natively for every harness", () => {
    expect(skill).toBeDefined();
    expect(PWRAGENT_NATIVE_SKILLS.map((entry) => entry.name)).toContain("federation-observability");
  });

  it("references only real federation observability tools and exported OTLP metric names", async () => {
    const body = skill!.body;
    expect(body).toContain("get_federation_telemetry");
    expect(body).toContain("configure_federation_observability");
    expect(PWRAGENT_FEDERATION_OPERATION_NAMES).toContain("get_federation_telemetry");
    expect(PWRAGENT_FEDERATION_OPERATION_NAMES).toContain("configure_federation_observability");

    // Exercise every metric family on Pwf3OtlpExporter and verify every metric
    // name documented in SKILL.md is actually emitted.
    const exporter = new Pwf3OtlpExporter({
      endpoint: "http://127.0.0.1:4318",
      now: () => 1_700_000_000_000,
    });
    exporter.recordFrame({
      peerId: "peer-1",
      protocol: "pwf3",
      direction: "received",
      lane: "rpc",
      frameType: "RPC_ERR",
      wireBytes: 64,
      uncompressedBytes: 128,
      compressed: true,
      method: "navigation.read",
      error: "ERR_INTERNAL",
      latencyMs: 10,
    });
    exporter.recordFrame({
      peerId: "peer-1",
      protocol: "pwf3",
      direction: "sent",
      lane: "events",
      frameType: "SUB_RESET",
      wireBytes: 32,
      error: "ERR_OVERLOADED_BUSY",
    });
    exporter.recordRefusal({ peerId: "peer-1", reason: "contained_egress", surface: "egress" });
    await exporter.traceRequest("peer-1", {
      kind: "request",
      id: "queue-read",
      protocolVersion: 1,
      sourceInstanceId: "peer-1",
      targetInstanceId: "peer-2",
      createdAt: 1_700_000_000_000,
      method: "operatorRequests.list",
      params: { backend: "codex", threadId: "thread-1" },
    }, async () => ({ status: "relayed", targetInstanceId: "peer-2" }));
    exporter.operatorQueue("peer-2", "list", "thread", 1);

    const emittedMetrics = new Set(
      (await exporter.collectMetricsPayload()).resourceMetrics[0].scopeMetrics[0].metrics.map((m) => m.name),
    );
    const documentedMetrics = [...body.matchAll(/`(pwragent\.(?:federation|operator\.queue)\.[a-z0-9._]+)`/gu)].map(([, m]) => m);
    expect(new Set(documentedMetrics).size).toBeGreaterThanOrEqual(13);
    for (const metricName of documentedMetrics) {
      expect(emittedMetrics.has(metricName), metricName).toBe(true);
    }
  });

  it("documents build diagnostics resource attributes and lifecycle log fields accurately", async () => {
    const body = skill!.body;
    expect(body).toContain("localBuild");
    expect(body).toContain("pwragent.build.kind");
    expect(body).toContain("pwragent.build.commit");
    expect(body).toContain("pwragent.build.detached_head");
    expect(body).toContain("peer.build.kind");
    expect(body).toContain("peer.build.commit");
    expect(body).toContain("federation.peer.identity");

    const exporter = new Pwf3OtlpExporter({
      endpoint: "http://127.0.0.1:4318",
      appVersion: "1.6.33",
      build: {
        kind: "development",
        commitSha: "b565dfdc1234567890abcdef",
        branch: "private/feature-branch",
        detachedHead: false,
      },
      now: () => 1_700_000_000_000,
    });
    const payload = await exporter.collectMetricsPayload();
    const resourceAttrs = new Map(
      payload.resourceMetrics[0].resource.attributes.map((kv) => [kv.key, kv.value]),
    );
    expect(resourceAttrs.get("service.version")).toEqual({ stringValue: "1.6.33" });
    expect(resourceAttrs.get("pwragent.build.kind")).toEqual({ stringValue: "development" });
    expect(resourceAttrs.get("pwragent.build.commit")).toEqual({ stringValue: "b565dfdc1234567890abcdef" });
    expect(JSON.stringify(payload)).not.toContain("private/feature-branch");
  });
});
