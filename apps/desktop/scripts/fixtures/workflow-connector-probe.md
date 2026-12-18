# Pinned workflow connector acceptance fixture

Use an isolated test profile and a disposable local Agent. This test exercises
one stdio server. It requires no external accounts. See `connectorFixture()`
and the restart test in `src/main/__tests__/workflow-script.integration.test.ts`
for the executable script, graph, grant and receipt assertions.

1. Create a fresh empty directory. Add a local MCP command named
   **Workflow probe** with an absolute Node executable, the absolute path to
   `workflow-connector-probe.mjs` and the directory as two separate arguments.
   Set the working directory to that directory. Leave environment variables
   empty and default selection off. Only select it for the test Agent.
   Record the new connection ID. Never substitute its display name.
2. During a live Agent turn call `script_sdk({tool:"call_mcp_tool"})` and
   `search_mcp_tools({connectionId,query:"read_probe"})`. Use the returned
   connection ID verbatim. Keep both revisions for comparison.
3. Publish the example with `script_upsert` in private Agent scope. Use
   `expectedVersion: 0` and unique disposable slugs. Declare `call_mcp_tool`
   and `mcp__<connectionId>__read_probe` in `capabilities.tools`. In
   `capabilities.connectorGrants` put the exact triple of connection ID,
   tool name and `schemaRevision` set to **`scriptSchemaRevision`**. Pass
   that triple and `arguments: {project:"B"}` to the script method.
4. Read the manifest with `script_get`. Copy its scope, version, sourceHash
   and revision into the script node's pin. An unpinned node cannot call
   a connector even if the current manifest permits it. Publish the graph with
   `workflow_upsert`. Check `workflow_setup` read and the desktop Setup tab
   for the same tool, revision and Agent selection.
5. Trigger from a live Agent turn with `input: {override:{}}`. Keep the turn
   open through completion. Approve only the expected probe if prompted.
   Inspect `workflow_runs` by run ID, `script_runs` by slug and the line count
   in `calls.jsonl` in the disposable directory. A missing file means zero.
   Each line represents one actual downstream call, including rejected calls.
   The script catches typed denials, so check the exit as well as run status.

| Action with the same pins | Expected exit | New lines |
| --- | --- | --- |
| First trigger | verified | 1 |
| Restart the isolated owner, use a new turn on the same Agent | verified | 1 |
| Deselect the test connection | refused | 0 |
| Reselect it and create an empty file named `changed` in the directory | refused | 0 |
| Remove `changed`, supply `override:{toolName:"unlisted_probe"}` | refused | 0 |
| Supply `override:{connectionId:"other"}` | refused | 0 |
| Supply the current session revision as `override.schemaRevision` | refused | 0 |
| Return to an empty override | verified | 1 |

The `changed` file changes the actual advertised schema while keeping the same
tool name. A new search must return a different script fingerprint. The
`refused` branch matches only `CAPABILITY_DENIED`. Verify the script revision
in every receipt and the three `ok:true` lines. A desktop Run or automated
trigger lacks the live Agent turn and cannot make an allowed call.

Deselect and remove only the disposable connection. Once its process exits,
remove the disposable directory and discard the isolated profile.
