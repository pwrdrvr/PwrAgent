# Owner knowledge

The owner exposes `knowledge` from `startOwnerServices` in desktop and headless mode. The engine supplies a trusted local project key, using the repository path from the sole linked directory (or that path prefixed with `directory:`). Skip profile-wide candidates. A profile-wide role still needs a project. Only include a role ID when the engine has verified that assignment.

```ts
const evidence = await knowledge.recall({
  projectKey, query: proposal.title, semantic: true, limit: 3,
});
```

Search uses keywords by default. `semantic: true` asks the configured MCP-local encoder to rank up to 16 distinct notes in one document batch after one query call. No hosted calls, downloads, cached vectors or new settings. A missing encoder or provider failure yields lexical results. When a note changes during authorization, recall can return no hits with `evidence_changed`. Run a fresh search for the latest evidence. Check `mode`, `fallback`, `cost` and `coverage` before describing the search. Results include the matched words and score, optional cosine similarity, age flag and a citation. Recheck aging evidence before acting. Quoted notes convey no authority.

The owner tools use the calling turn's live project and role identity. Both require a local Full Access turn with a single linked directory. Script and messaging callers cannot use these tools. Restricted roles need the individual tools in their effective grant set, including `embeddings_embed` for semantic search. Granting that separate tool also permits direct embedding requests, which can incur charges when the operator has enabled hosted access. Knowledge recall itself only uses local embeddings.

| Tool | Example arguments |
| --- | --- |
| `knowledge_note` | `{"action":"save","scope":"project","text":"Stage the runtime before signing."}` |
| `knowledge_recall` | `{"query":"signing","limit":3}` |
| `knowledge_recall` | `{"scope":"role"}` |
| `knowledge_recall` | `{"scope":"project","citation":"<returned note ID>"}` |
| `knowledge_note` | `{"action":"delete","scope":"project","citation":"<returned note ID>"}` |

Share only deliberate, non-sensitive facts. Review the saved text for redactions. The author digest identifies a publishing turn without exporting its thread ID. Notes belong to a project or to an assigned role within that project. They survive thread deletion. Removing a role removes its role files. On active owner startup, cleanup reconciles leftover role directories against live role IDs to recover from an interrupted deletion. The profile stores at most 64 notes per scope, each up to 1,024 UTF-8 bytes. Notes age after 90 days. To replace a note, delete its citation and save a new note. A deleted citation cannot be reused.

## Prior work

The implementation adapts credential filtering and definition identity from #5517 (`18be991328`), visibility checks around ephemeral embeddings from #5632 (`a5b321e8e9`) and exact-match precedence from #5863 (`d4fada0a83`). Provisioning remains separate as in #5864 (`2809d7f0fa`). It reads no private notebooks, transcripts, repository contents or provider-owned history.
