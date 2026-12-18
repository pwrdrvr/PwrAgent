import { expect, it, vi } from "vitest";
import ts from "typescript";
import { resolveAgentToolCatalogs } from "../agent-tools/agent-tool-catalog-registry";
import type { TurnRoutingService } from "../turn-routing";
import { describeScriptSdk } from "../scripts/script-sdk";

it("typechecks author code against live declarations and rejects missing, misspelled and invalid inputs", () => {
  const names = [
    "get_ci_job", "get_forge_status", "handoff_task", "get_thread_status",
    "decisions_invoke", "prompt_template_render", "routing_rule_test",
  ];
  const tools = resolveAgentToolCatalogs({
    forgeReadHandler: vi.fn(), threadOrchestrationHandler: vi.fn(), threadInspectionHandler: vi.fn(),
    promptTemplateOwner: vi.fn(), routingTools: { access: vi.fn(), service: {} as TurnRoutingService },
  })
    .flatMap(({ router }) => router.buildMcpTools(new Set(names)));
  const sdk = describeScriptSdk(tools, names);
  if (!("definitions" in sdk)) throw new Error("Missing definitions");
  const file = "script-author.ts";
  const source = ts.createSourceFile(file, sdk.definitions + `
    declare const ctx: ScriptContext;
    ctx.tools.get_forge_status();
    ctx.tools.call("get_ci_job", { jobId: 4 });
    ctx.tools.handoff_task({ task: "Review", seedMode: "clean" });
    ctx.agent.select({ selector: "plan" });
    ctx.agent.prompt({ template: "review", vars: { count: 0 } });
    ctx.agent.start({ selector: "plan", template: "work" }).then(handle => {
      // @ts-expect-error a redirected task has no thread to inspect
      ctx.agent.status(handle);
      if (!handle.redirectedToTodo) ctx.agent.status(handle);
    });
    ctx.prompts.render("work");
    ctx.prompts.render("work", { batch: { items: [1, null], ready: false } });
    // @ts-expect-error arrays are only permitted inside object bindings
    ctx.prompts.render("work", { items: [1, 2] });
    // @ts-expect-error top-level null is rejected by prompt rendering
    ctx.agent.prompt({ template: "work", vars: { value: null } });
    // @ts-expect-error absent owner tool
    ctx.prompts.delete("work");
    // @ts-expect-error mutually exclusive prompt sources
    ctx.agent.prompt({ prompt: "inline", template: "work" });
    ctx.decisions.classify({ decisionId: "triage", inputs: ["ok"] });
    // @ts-expect-error closed input rejects misspelled version pins
    ctx.decisions.classify({ decisionId: "triage", input: "x", versoin: 2 });
    // @ts-expect-error invalid batch item
    ctx.decisions.invokeBatch("triage", [false]);
    // @ts-expect-error unknown name
    ctx.tools.guess();
    // @ts-expect-error required field
    ctx.tools.get_ci_job({});
    // @ts-expect-error required argument
    ctx.tools.call("get_ci_job");
    // @ts-expect-error not an enum member
    ctx.tools.handoff_task({ task: "Review", seedMode: "bogus" });
    // @ts-expect-error type mismatch
    ctx.tools.call("get_forge_status", { refresh: "yes" });
    // @ts-expect-error decisions are metered separately
    ctx.tools.decisions_invoke({});
    // @ts-expect-error one inline input or batch required
    ctx.decisions.classify({ decisionId: "triage" });
  `, ts.ScriptTarget.ESNext);
  const options = { strict: true, noEmit: true, types: [], lib: ["lib.es5.d.ts"], skipLibCheck: true };
  const host = ts.createCompilerHost(options);
  const read = host.getSourceFile.bind(host);
  host.getSourceFile = (path, ...args) => path === file ? source : read(path, ...args);
  const program = ts.createProgram([file], options, host);
  expect(ts.getPreEmitDiagnostics(program).map(d => d.messageText)).toEqual([]);
});
