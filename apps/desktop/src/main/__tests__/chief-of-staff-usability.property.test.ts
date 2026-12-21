import fc from "fast-check";
import { expect, it } from "vitest";
import type { AssignedAgent, TaskEdge } from "@pwragent/shared/assigned-agents";
import type { PersonaMutation } from "@pwragent/shared/persona-directory";
import type { AssignedDispatchRecord } from "@pwragent/sqlite-storage/assigned-agent-store";
import {
  describeTasks,
  FORBIDDEN_ROLE_WORKER_TOOLS,
  resolveConfigurableRoleTools,
  roleChange,
} from "../assigned-agents/persona-directory";

const PROJECTS = ["directory:/work/alpha", "directory:/work/beta"] as const;
const PROMPTS = new Set(["chief-prompt", "reviewer-prompt", "triage-prompt"]);
const GRANTABLE = resolveConfigurableRoleTools().map((tool) => tool.name);
const GRANTABLE_SET = new Set(GRANTABLE);

type RoleOp =
  | { kind: "create"; slug: string; scope: "profile" | "project"; projectIdx: number; mode: "singleton" | "isolated"; prompt?: string }
  | { kind: "edit"; roleIdx: number; prompt?: string | null }
  | { kind: "grant"; roleIdx: number; tools: string[] }
  | { kind: "revoke"; roleIdx: number; tool: string }
  | { kind: "pause"; roleIdx: number }
  | { kind: "resume"; roleIdx: number };

const roleOpArb: fc.Arbitrary<RoleOp> = fc.oneof(
  fc.record({
    kind: fc.constant("create" as const),
    slug: fc.constantFrom("chief", "reviewer", "triage", "ops"),
    scope: fc.constantFrom("profile" as const, "project" as const),
    projectIdx: fc.integer({ min: 0, max: PROJECTS.length - 1 }),
    mode: fc.constantFrom("singleton" as const, "isolated" as const),
    prompt: fc.option(fc.constantFrom("chief-prompt", "reviewer-prompt", "triage-prompt"), { nil: undefined }),
  }),
  fc.record({
    kind: fc.constant("edit" as const),
    roleIdx: fc.integer({ min: 0, max: 3 }),
    prompt: fc.oneof(fc.constant(undefined), fc.constant(null), fc.constantFrom("chief-prompt", "reviewer-prompt")),
  }),
  fc.record({
    kind: fc.constant("grant" as const),
    roleIdx: fc.integer({ min: 0, max: 3 }),
    tools: fc.uniqueArray(fc.constantFrom(...GRANTABLE, ...FORBIDDEN_ROLE_WORKER_TOOLS), { minLength: 1, maxLength: 3 }),
  }),
  fc.record({
    kind: fc.constant("revoke" as const),
    roleIdx: fc.integer({ min: 0, max: 3 }),
    tool: fc.constantFrom(...GRANTABLE),
  }),
  fc.record({
    kind: fc.constant("pause" as const),
    roleIdx: fc.integer({ min: 0, max: 3 }),
  }),
  fc.record({
    kind: fc.constant("resume" as const),
    roleIdx: fc.integer({ min: 0, max: 3 }),
  }),
);

it("maintains capability ceilings, forbidden-tool refusal, and standing identity under arbitrary role lifecycle sequences", () => {
  fc.assert(
    fc.property(fc.array(roleOpArb, { minLength: 1, maxLength: 20 }), (ops) => {
      const roles: AssignedAgent[] = [];
      let clock = 100;

      for (const op of ops) {
        if (op.kind === "create") {
          const projectKey = op.scope === "project" ? PROJECTS[op.projectIdx] : undefined;
          const mutation: PersonaMutation = {
            action: "create",
            definition: {
              name: `Role ${op.slug}`,
              slug: op.slug,
              description: "Generated role",
              mode: op.mode,
              scope: op.scope,
              ...(projectKey ? { projectKey } : {}),
              defaultBackend: "codex",
              defaultModel: "fixture",
              defaultReasoningEffort: "medium",
              ...(op.prompt ? { instructionsTemplateId: op.prompt } : {}),
              toolAllowlist: [],
            },
          };
          const duplicate = roles.some(
            (r) => r.slug === op.slug && (r.projectKey ?? "") === (projectKey ?? ""),
          );
          if (duplicate) {
            expect(() =>
              roleChange(mutation, roles, [...PROJECTS], {
                availablePromptNames: PROMPTS,
                allowedGrantTools: GRANTABLE_SET,
              }),
            ).toThrow();
            continue;
          }
          const changed = roleChange(mutation, roles, [...PROJECTS], {
            availablePromptNames: PROMPTS,
            allowedGrantTools: GRANTABLE_SET,
          });
          // New roles always start with an explicit empty allowlist.
          expect(changed.definition.toolAllowlist).toEqual([]);
          roles.push({
            ...changed.definition,
            id: `role-${roles.length + 1}`,
            createdAt: ++clock,
            updatedAt: clock,
          });
          continue;
        }

        if (roles.length === 0) continue;
        const idx = op.roleIdx % roles.length;
        const target = roles[idx]!;

        if (op.kind === "edit") {
          const changed = roleChange(
            {
              action: "edit",
              id: target.id,
              updatedAt: target.updatedAt,
              name: target.name,
              description: target.description,
              ...(op.prompt !== undefined ? { instructionsTemplateId: op.prompt } : {}),
            },
            roles,
            [...PROJECTS],
            { availablePromptNames: PROMPTS, allowedGrantTools: GRANTABLE_SET },
          );
          // Edit never alters toolAllowlist.
          expect(changed.definition.toolAllowlist).toEqual(target.toolAllowlist);
          roles[idx] = { ...target, ...changed.definition, updatedAt: ++clock };
        } else if (op.kind === "grant") {
          const hasForbidden = op.tools.some((tool) => FORBIDDEN_ROLE_WORKER_TOOLS.has(tool));
          const mutation: PersonaMutation = {
            action: "grant",
            id: target.id,
            updatedAt: target.updatedAt,
            tools: op.tools,
          };
          if (hasForbidden) {
            expect(() =>
              roleChange(mutation, roles, [...PROJECTS], {
                availablePromptNames: PROMPTS,
                allowedGrantTools: GRANTABLE_SET,
              }),
            ).toThrow();
          } else {
            const changed = roleChange(mutation, roles, [...PROJECTS], {
              availablePromptNames: PROMPTS,
              allowedGrantTools: GRANTABLE_SET,
            });
            for (const tool of changed.definition.toolAllowlist ?? []) {
              expect(FORBIDDEN_ROLE_WORKER_TOOLS.has(tool)).toBe(false);
              expect(GRANTABLE_SET.has(tool)).toBe(true);
            }
            for (const requested of op.tools) {
              expect(changed.definition.toolAllowlist).toContain(requested);
            }
            roles[idx] = { ...target, ...changed.definition, updatedAt: ++clock };
          }
        } else if (op.kind === "revoke") {
          const hasGrant = Boolean(target.toolAllowlist?.includes(op.tool));
          if (!hasGrant) {
            expect(() =>
              roleChange(
                { action: "revoke", id: target.id, updatedAt: target.updatedAt, grant: op.tool },
                roles,
                [...PROJECTS],
                { availablePromptNames: PROMPTS, allowedGrantTools: GRANTABLE_SET },
              ),
            ).toThrow(/Unknown grant/);
          } else {
            const changed = roleChange(
              { action: "revoke", id: target.id, updatedAt: target.updatedAt, grant: op.tool },
              roles,
              [...PROJECTS],
              { availablePromptNames: PROMPTS, allowedGrantTools: GRANTABLE_SET },
            );
            expect(changed.definition.toolAllowlist).not.toContain(op.tool);
            roles[idx] = { ...target, ...changed.definition, updatedAt: ++clock };
          }
        } else {
          const changed = roleChange(
            { action: op.kind, id: target.id, updatedAt: target.updatedAt },
            roles,
            [...PROJECTS],
            { availablePromptNames: PROMPTS, allowedGrantTools: GRANTABLE_SET },
          );
          expect(Boolean(changed.definition.paused)).toBe(op.kind === "pause");
          roles[idx] = { ...target, ...changed.definition, updatedAt: ++clock };
        }
      }
    }),
    { numRuns: 60 },
  );
});

it("scales describeTasks linearly across 200 dispatches and 400 child edges with single-pass excerpt lookups", () => {
  const roles: AssignedAgent[] = [
    {
      id: "role-chief",
      slug: "chief",
      name: "Chief of Staff",
      description: "Lead",
      mode: "singleton",
      scope: "project",
      projectKey: PROJECTS[0],
      defaultBackend: "codex",
      defaultModel: "fixture",
      defaultReasoningEffort: "medium",
      toolAllowlist: ["assigned_agent_dispatch"],
      createdAt: 1,
      updatedAt: 1,
    },
    {
      id: "role-reviewer",
      slug: "reviewer",
      name: "Independent Reviewer",
      description: "Reviewer",
      mode: "isolated",
      scope: "project",
      projectKey: PROJECTS[0],
      defaultBackend: "codex",
      defaultModel: "fixture",
      defaultReasoningEffort: "medium",
      toolAllowlist: ["read_thread"],
      createdAt: 1,
      updatedAt: 1,
    },
  ];
  const dispatches: AssignedDispatchRecord[] = [];
  const recent: TaskEdge[] = [];
  for (let i = 0; i < 200; i++) {
    const workerTurn = `turn-${i}`;
    dispatches.push({
      requestId: `req-${i}`,
      roleId: "role-chief",
      roleSlug: "chief",
      roleName: "Chief of Staff",
      projectKey: PROJECTS[0],
      origin: { backend: "codex", threadId: "origin-1" },
      worker: { backend: "codex", threadId: "worker-chief", turnId: workerTurn },
      title: `Task ${i}`,
      status: "completed",
      ownerPid: process.pid,
      createdAt: 1000 + i,
      updatedAt: 2000 + i,
      resultDelivered: true,
      deliveryState: "delivered",
    });
    for (let j = 0; j < 2; j++) {
      recent.push({
        parent: { backend: "codex", threadId: "worker-chief", turnId: workerTurn },
        child: { backend: "codex", threadId: `worker-rev-${i}-${j}`, turnId: `rev-turn-${i}-${j}` },
        roleId: "role-reviewer",
        roleSlug: "reviewer",
        roleName: "Independent Reviewer",
        agentMode: "isolated",
        model: "fixture",
        startedAt: 1500 + i,
        finishedAt: 1900 + i,
        status: "completed",
        title: `Review ${i}-${j}`,
      });
    }
  }

  let requestLookups = 0;
  let turnLookups = 0;
  const tasks = describeTasks({
    roles,
    dispatches,
    recent,
    excerptForRequest: () => {
      requestLookups++;
      return "Summary";
    },
    excerptForTurn: () => {
      turnLookups++;
      return "Review summary";
    },
  });

  expect(tasks).toHaveLength(200);
  expect(tasks[0]!.children).toHaveLength(2);
  expect(requestLookups).toBe(200);
  expect(turnLookups).toBe(400);
});
