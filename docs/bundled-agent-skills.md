# Bundled Agent skills

PwrAgent ships workflow skills inside the app
(`apps/desktop/src/main/agent-tools/skills/*/SKILL.md`, registered in
`pwragent-workflow-skills.ts`). Each harness PwrAgent drives loads them as its
own native skills, so a skill triggers on its description instead of on the
agent remembering to read a resource. The skills reach PwrAgent's sessions
only: nothing is written to the operator's global skill folders or into a
repository, and the operator's other Codex, Claude Code and OpenCode sessions
never see them.

## Where the files live

PwrAgent writes every bundled skill under the PwrAgent root:

```
<pwragentRoot>/skills/
  .claude-plugin/plugin.json   name "pwragent", skills "./bundled"
  bundled/<skill>/SKILL.md     plus each skill's supporting files
```

`materializeBundledSkills` (`bundled-skill-root.ts`) rewrites a file only when
its content differs and removes what an earlier release shipped. The same
files serve every harness.

## Delivery per harness

| Harness | How the skills load | Index in the capability orientation |
|---|---|---|
| Codex | `skills/extraRoots/set` with `skills/bundled` after each handshake | One line |
| Claude Code | The Agent SDK `plugins: [{ type: "local", path: <root>/skills }]` option, set only for a thread turn that has PwrAgent's MCP tools. Skills appear as `pwragent:<name>` | One line |
| OpenCode | A plugin staged beside the temporary `OPENCODE_CONFIG` whose `config` hook appends `skills/bundled` to `skills.paths` | One line |
| Every other ACP agent | Not natively. The orientation lists each skill's name, description and absolute `SKILL.md` path | Compact listing |

The `skill://<name>/<path>` MCP resources and `skills/list` stay as they are
for MCP clients, and Codex still reads the workflow guidance through
`read_tool_guide`.

The index line is part of the capability orientation
(`buildPwrAgentCapabilityOrientation`) and is sent only with
`read_tool_guide`, the marker of a catalog with the workflow tools. Managed
reviews and Job Monitor sessions get neither the skills nor the index.
`NATIVE_SKILL_BACKENDS` in `pwragent-workflow-skills.ts` decides which form a
backend gets. The MCP server instructions keep their 900-character budget and
carry no listing.

### Why OpenCode uses a plugin

Measured with OpenCode 1.19.6 and `opencode debug skill`: OpenCode merges its
config layers (global, `OPENCODE_CONFIG`, project) by replacing arrays, so a
`skills.paths` in the staged config hid the operator's own global
`skills.paths`, and a project `skills.paths` would hide PwrAgent's. A plugin's
`config` hook runs on the merged configuration. With PwrAgent's plugin, an
operator plugin, a global `skills.paths` and a project `skills.paths`, all
three sets of skills loaded. `opencode-skills-plugin.test.ts` holds the
append rule as a property.

When the operator sets `OPENCODE_CONFIG` themselves, PwrAgent stages nothing,
and OpenCode reaches the skills only through the MCP resources.

### Why Claude Code points at `./bundled`

A local plugin's manifest may name its skills folder. The Claude Code that
Agent SDK 0.3.332 bundles loads `"skills": "./bundled"` and lists each skill as
`pwragent:<name>` (measured with `initializationResult()`, no prompt sent). The
plugin therefore needs no symlinked `skills/` folder, and the namespace keeps
its skills from colliding with one the operator already has.

## Which skills go to which harness

Every bundled skill goes to every harness. Each skill describes how to work
with PwrAgent itself (its tools, its host, its Outposts), so it applies
wherever a thread has PwrAgent's tools, whatever the model. Delivery is gated
by the session, not the harness: thread sessions with PwrAgent's workflow
tools get the skills; helper, review and monitor sessions do not.

A skill that needs something only some harnesses have says so in its
`Not when` sentence rather than being withheld, because a withheld skill
cannot tell the agent why it is missing. Add a per-harness exception only for
a skill that would mislead a harness, and record it here.

## Writing a bundled skill

- Frontmatter has exactly `name` and `description`. The description says what
  the skill does, then `Use when …` and `Not when …` sentences, in at most
  1,024 characters (the Codex and OpenCode limit).
- Refer to another skill by name with its `skill://<name>/SKILL.md` URI.
- `bundled-skill-index.test.ts` fails when a description lacks the routing
  sentences, when a `skill://` reference anywhere in the instructions, tool
  guide, orientation or skill bodies names a skill or file that is not
  bundled, or when the listing exceeds its budget.
