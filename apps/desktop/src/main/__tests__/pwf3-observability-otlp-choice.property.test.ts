import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { Pwf3ObservabilityHub, type Pwf3OtlpSettings } from "../federation/pwf3-observability";
import { PWF3_OTLP_ENDPOINT_ENV, type OtlpFetch } from "../federation/pwf3-otlp-exporter";
import { dstRunCount } from "./helpers/dst-kit";

/**
 * Rule: the live OTLP exporter follows the latest explicit choice. An agent's
 * session choice wins until the saved setting changes or Settings ends it,
 * then the launch environment, then the saved setting, then off. A
 * Federation restart (stop, then start) changes none of that, and the same
 * endpoint and interval keep the same exporter so cumulative counters carry on.
 */

const ENDPOINTS = ["http://127.0.0.1:4318", "http://127.0.0.1:18889", "http://localhost:4318"] as const;
const INTERVALS = [5_000, 15_000, 60_000] as const;

type Choice = { endpoint: string; intervalMs: number };
type Step =
  | { kind: "save"; settings: Pwf3OtlpSettings }
  | { kind: "agentEnable"; choice: Choice }
  | { kind: "agentDisable" }
  | { kind: "endAgentSession" }
  | { kind: "restart" }
  | { kind: "flush" };

const choiceArb = fc.record({
  endpoint: fc.constantFrom(...ENDPOINTS),
  intervalMs: fc.constantFrom(...INTERVALS),
});

const stepArb: fc.Arbitrary<Step> = fc.oneof(
  fc.record({
    kind: fc.constant("save" as const),
    settings: fc.record({
      enabled: fc.boolean(),
      endpoint: fc.option(fc.constantFrom(...ENDPOINTS, "http://collector.example.test:4318"), { nil: undefined }),
      intervalMs: fc.option(fc.constantFrom(...INTERVALS), { nil: undefined }),
    }),
  }),
  fc.record({ kind: fc.constant("agentEnable" as const), choice: choiceArb }),
  fc.constant({ kind: "agentDisable" as const }),
  fc.constant({ kind: "endAgentSession" as const }),
  fc.constant({ kind: "restart" as const }),
  fc.constant({ kind: "flush" as const }),
);

type Model = {
  session?: { enabled: false } | ({ enabled: true } & Choice);
  settings: Pwf3OtlpSettings;
  /** Exports counted by the exporter that the hub currently holds. */
  batches: number;
  key?: string;
};

function expected(model: Model, env: Choice | undefined): (Choice & { source: string }) | undefined {
  if (model.session) {
    return model.session.enabled
      ? { source: "runtime", endpoint: model.session.endpoint, intervalMs: model.session.intervalMs }
      : undefined;
  }
  if (env) return { source: "env", ...env };
  const { enabled, endpoint, intervalMs } = model.settings;
  if (!enabled || !endpoint || !endpoint.includes("://127.0.0.1") && !endpoint.includes("://localhost")) {
    return undefined;
  }
  return { source: "settings", endpoint, intervalMs: intervalMs ?? 15_000 };
}

const settingsKey = (settings: Pwf3OtlpSettings) =>
  JSON.stringify([settings.enabled ?? false, settings.endpoint ?? "", settings.intervalMs ?? null]);

function keyOf(choice: Choice | undefined): string | undefined {
  return choice ? `${choice.endpoint}|${choice.intervalMs}` : undefined;
}

describe("Pwf3ObservabilityHub OTLP choice", () => {
  it("model: session, environment and saved setting resolve in order and survive Federation restarts", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.option(choiceArb, { nil: undefined }),
        fc.array(stepArb, { minLength: 1, maxLength: 24 }),
        async (env, steps) => {
          let posts = 0;
          const fetchImpl: OtlpFetch = async () => {
            posts += 1;
            return { ok: true, status: 200 };
          };
          const model: Model = { settings: {}, batches: 0 };
          let saved: Pwf3OtlpSettings = {};
          const hub = new Pwf3ObservabilityHub({
            env: env
              ? { [PWF3_OTLP_ENDPOINT_ENV]: env.endpoint, PWRAGENT_FEDERATION_OTLP_INTERVAL_MS: String(env.intervalMs) }
              : {},
            otlpFetch: fetchImpl,
            onTrafficRecord: () => {},
            now: () => 1_700_000_000_000,
            readOtlpSettings: () => saved,
          });
          hub.start({ instanceId: "pwr_model", appVersion: "1.0.0" });
          model.key = keyOf(expected(model, env));
          try {
            for (const step of steps) {
              switch (step.kind) {
                case "save": {
                  const changed = settingsKey(step.settings) !== settingsKey(saved);
                  saved = step.settings;
                  hub.refreshOtlpSettings();
                  if (changed) {
                    model.settings = step.settings;
                    model.session = undefined;
                  }
                  break;
                }
                case "agentEnable": {
                  const result = await hub.configureOtlp({
                    otlpEnabled: true,
                    otlpEndpoint: step.choice.endpoint,
                    otlpIntervalMs: step.choice.intervalMs,
                  });
                  expect(result.ok).toBe(true);
                  model.session = { enabled: true, ...step.choice };
                  break;
                }
                case "agentDisable":
                  await hub.configureOtlp({ otlpEnabled: false });
                  model.session = { enabled: false };
                  break;
                case "endAgentSession":
                  hub.clearOtlpSessionChoice();
                  model.session = undefined;
                  break;
                case "restart":
                  hub.stop();
                  hub.start({ appVersion: "1.0.0" });
                  break;
                case "flush": {
                  // A flush with nothing new to send succeeds without a batch.
                  const before = posts;
                  await hub.configureOtlp({ flushNow: true });
                  if (posts > before) model.batches += 1;
                  break;
                }
              }
              const want = expected(model, env);
              const nextKey = keyOf(want);
              if (nextKey !== model.key) {
                model.key = nextKey;
                model.batches = 0;
              }
              const read = await hub.configureOtlp({});
              expect(read.ok).toBe(true);
              if (!read.ok) return;
              if (!want) {
                expect(read.data.otlpSource).toBe("disabled");
                expect(read.data.otlpExporter.enabled).toBe(false);
                continue;
              }
              expect(read.data.otlpSource).toBe(want.source);
              expect(read.data.otlpExporter).toMatchObject({
                enabled: true,
                source: want.source,
                endpoint: want.endpoint,
                intervalMs: want.intervalMs,
                exportedBatches: model.batches,
              });
            }
          } finally {
            hub.stop();
          }
        },
      ),
      { numRuns: dstRunCount(40) },
    );
  });

  // Counterexample from the model: before this change, stop() discarded the
  // exporter and start() rebuilt only the environment's, so a Federation
  // restart silently ended an agent's live export.
  it("keeps an agent's export across a Federation restart", async () => {
    const hub = new Pwf3ObservabilityHub({
      env: {},
      otlpFetch: async () => ({ ok: true, status: 200 }),
      onTrafficRecord: () => {},
      now: () => 1_700_000_000_000,
    });
    hub.start({ appVersion: "1.0.0" });
    try {
      await hub.configureOtlp({ otlpEnabled: true, otlpEndpoint: "http://127.0.0.1:4318", flushNow: true });
      hub.stop();
      hub.start({ appVersion: "1.0.0" });
      const read = await hub.configureOtlp({});
      expect(read.ok && read.data.otlpExporter).toMatchObject({
        enabled: true,
        source: "runtime",
        endpoint: "http://127.0.0.1:4318",
        exportedBatches: 1,
      });
    } finally {
      hub.stop();
    }
  });

  it("constructs no exporter while every source is off", async () => {
    const hub = new Pwf3ObservabilityHub({
      env: {},
      onTrafficRecord: () => {},
      readOtlpSettings: () => ({ enabled: false, endpoint: "http://127.0.0.1:4318" }),
    });
    hub.start();
    try {
      const read = await hub.configureOtlp({ flushNow: true });
      expect(read.ok && read.data).toMatchObject({
        otlpSource: "disabled",
        otlpExporter: { enabled: false, source: "disabled" },
      });
      expect(read.ok && read.data.flushed).toBeUndefined();
    } finally {
      hub.stop();
    }
  });

  it("ignores a saved remote collector, which only the launch environment may allow", async () => {
    const hub = new Pwf3ObservabilityHub({
      env: { PWRAGENT_FEDERATION_OTLP_ALLOW_REMOTE: "1" },
      onTrafficRecord: () => {},
      readOtlpSettings: () => ({ enabled: true, endpoint: "https://collector.example.test:4318" }),
    });
    hub.start();
    try {
      const read = await hub.configureOtlp({});
      expect(read.ok && read.data.otlpSource).toBe("disabled");
    } finally {
      hub.stop();
    }
  });

  it("resumes the saved collector when an agent turns export on without a URL", async () => {
    const hub = new Pwf3ObservabilityHub({
      env: {},
      onTrafficRecord: () => {},
      readOtlpSettings: () => ({ enabled: false, endpoint: "http://127.0.0.1:18889", intervalMs: 5_000 }),
    });
    hub.start();
    try {
      const read = await hub.configureOtlp({ otlpEnabled: true });
      expect(read.ok && read.data.otlpExporter).toMatchObject({
        enabled: true,
        source: "runtime",
        endpoint: "http://127.0.0.1:18889",
        intervalMs: 5_000,
      });
    } finally {
      hub.stop();
    }
  });

  it("refuses an agent's enable without a URL when the saved collector is remote", async () => {
    const hub = new Pwf3ObservabilityHub({
      env: {},
      onTrafficRecord: () => {},
      readOtlpSettings: () => ({ enabled: false, endpoint: "https://collector.example.test:4318" }),
    });
    hub.start();
    try {
      const read = await hub.configureOtlp({ otlpEnabled: true });
      expect(read.ok).toBe(false);
    } finally {
      hub.stop();
    }
  });
});
