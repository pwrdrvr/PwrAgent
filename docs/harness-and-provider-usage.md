# Harness Auth and Provider Usage

Read this before adding or changing usage limits, account or quota probes, sign-in flows, or anything else that touches a harness's credentials.

## The rule

PwrAgent never uses a harness's own credentials to call that vendor's API.

- Do not extract, copy, or refresh a harness's auth token, keyring secret, OAuth file, or session credential.
- Do not call a provider's API with that credential, and do not impersonate the harness's User-Agent or client identity.
- Talk to the vendor only through the harness's supported protocol (Codex App Server, the Claude Agent SDK, ACP) or through the vendor's own CLI, so the vendor's binary makes the request.

If the supported protocol or CLI does not expose what you want, such as a quota bucket or a plan tier, PwrAgent does not show it. Ask the vendor to expose it; do not work around the gap.

## Why

A subscription login is granted to the vendor's client, not to every program on the machine. Several vendors say so in their terms, and they enforce it against the user's account, not against PwrAgent. An operator can lose their subscription because PwrAgent read a token it was never meant to have. Internal endpoints also change without notice, so a workaround breaks even when nobody objects.

When the vendor's binary makes the request, the vendor sees its own client, its own rate limits, and its own auth refresh. PwrAgent only reads what that binary chooses to report.

## The Antigravity incident

t3code was asked to remove its Antigravity usage-limit reporting. t3code read the Antigravity CLI's OAuth token from the OS keyring or an `antigravity-oauth-token` file. It then called `v1internal:retrieveUserQuotaSummary` and `v1internal:fetchAvailableModels` on `https://cloudcode-pa.googleapis.com` and `https://daily-cloudcode-pa.googleapis.com`, sending a forged `antigravity/hub/...` User-Agent. t3code removed that code on 2026-11-25 in [pingdotgg/t3code#43026](https://github.com/pingdotgg/t3code/pull/43026). Julius Marminge confirmed that the violation was calling the internal API instead of using ACP.

PwrAgent runs Antigravity threads through the official ACP server (`agy acp`). [Antigravity's Additional Terms](https://antigravity.google/terms/), section 6, reviewed 2026-12-01, explicitly permit the unmodified harness through supported ACP, headless CLI, and cross-harness tool/subagent interfaces. Consumer OAuth and unknown billing no longer impose a PwrAgent direct-operator dispatch requirement. Explicit operator-configured provider restrictions still apply.

This permission does not cover credential reuse outside the official runtime, runtime bypass, raw model proxying, or sharing individual entitlements across users. Section 6 describes Antigravity-access suspension and an appeal path, with no impact on the broader Google account for those violations. Other applicable terms still govern. Enterprise/Workspace and Gemini for business access described in the terms' opening paragraph follow administrator-accepted terms; third-party models have their own terms. Sections 3–5 and the incorporated [Privacy Policy](https://policies.google.com/privacy) govern interactions and data settings. This policy change is limited to supported invocation, not blanket account or enterprise clearance.

The on-demand quota reader uses the official CLI's `agy --print /usage` and parses its output. Supported headless use does not justify recurring quota probes or ACP prompts asking a model for quota data. This update changes neither cadence nor rate/backoff protection.

The plan an Antigravity sign-in bills to (a Google AI plan, a Workspace team plan, Gemini Enterprise, or a Google Cloud project billed by usage) is chosen only on the official CLI's own Select plan screen, which `agy login` shows. PwrAgent does not write the plan, the Google Cloud project, or Antigravity's saved sign-in, and does not type into that screen; Settings gives the operator the exact `agy login` command for the Antigravity it runs. PwrAgent reads the result from ACP: `session/new` reports the plan name in `_meta.antigravity.tier`, and a session refused for a missing or disallowed plan ("billing plan selection is required", "Personal plans are not allowed…", "GCP project … is not permitted by administrator policy") becomes a plan step in Settings. The plan check opens one session with no prompt, only after sign-in, when Settings opens without a reading from the last 15 minutes, or on Check plan. ACP does not report the Google Cloud project, so PwrAgent never shows one.

Only a usage gesture from a visible, focused window can request this CLI read. The owning PwrAgent root allows one attempt at a time, followed by at least 15 minutes before another gesture can launch the CLI. The cooldown covers failed CLI attempts and survives restarts and profile switches. A denied owner or a cancellation before launch leaves the read eligible. A successful reading stays cached in the owner with its observation time and is returned to the requesting viewer. The cooldown is shared across profiles in the same root. Separate machines and separate roots have independent cooldowns.

## Every harness, not only Antigravity

The same boundary applies to every backend PwrAgent integrates:

- No token extraction from keyrings, credential files, or environment variables a harness set up for itself.
- No direct quota, account, model-list, or billing calls made with the harness's credential.
- No scraping a harness's local session database, rollout files, or logs as a substitute for a protocol field. Local session stores are not a side door for quota or account data. Two narrow, read-only Antigravity transcript exceptions apply to Antigravity's documented `~/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/transcript_full.jsonl` with canonical root containment, symlink-escape guards (`openSafeRegularFile`), and silent fallback when unavailable, non-default (`--app_data_dir` / `--gemini-dir`), or unrecognized: (1) `apps/desktop/src/main/acp/antigravity-subagent-brain-transcript.ts` for sub-agent inspection when ACP cannot serve a worker transcript, and (2) `apps/desktop/src/main/acp/antigravity-brain-transcript.ts` for zero-duplication cold-open thread hydration merged with PwrAgent's local `rollout.jsonl` overlays (falling back cleanly to ACP `session/load` on miss or mismatch, and never touching credentials, quota, or account data).

This document adds to the [Codex data boundary](../apps/desktop/docs/codex-data-boundary.md) and does not weaken it. PwrAgent still never reads Codex-owned session JSONL, rollout files, or SQLite databases, and `pnpm lint:codex-storage` still enforces that.

Current usage sources follow the rule: Codex rate limits come from App Server `account/rateLimits`, Claude limits come from the Agent SDK's rate-limit events, and Antigravity usage comes from `agy --print /usage`.

An API key the operator enters in PwrAgent Settings for PwrAgent's own use is not a harness credential. This rule covers credentials that a harness's own sign-in created. The same holds for a vault key the operator enables for **Agent environment** and assigns to a variable in an agent's Settings environment rows (Bedrock, Vertex, OpenRouter or a company gateway): PwrAgent hands it to the harness's own process environment at launch, and the harness makes the request. PwrAgent never calls the provider with it and never reads a credential the harness stored.

## Vendor terms

These are the terms for each harness PwrAgent ships, linked from each vendor's own site. Read the current text before you build anything near the boundary.

| Harness | Vendor | Terms |
| --- | --- | --- |
| Codex | OpenAI | [Terms of Use](https://openai.com/policies/terms-of-use/) (no sharing account credentials; no circumventing rate limits), [Usage Policies](https://openai.com/policies/usage-policies/) |
| Claude | Anthropic | [Claude Code legal and compliance](https://code.claude.com/docs/en/legal-and-compliance) ("Authentication and credential use": third parties may not offer Claude.ai login or route requests through plan credentials), [Consumer Terms](https://www.anthropic.com/legal/consumer-terms), [Commercial Terms](https://www.anthropic.com/legal/commercial-terms) |
| Grok | xAI | [Terms of Service, Consumer](https://x.ai/legal/terms-of-service), [Terms of Service, Enterprise](https://x.ai/legal/terms-of-service-enterprise), [Acceptable Use Policy](https://x.ai/legal/acceptable-use-policy) |
| Antigravity | Google | [Antigravity Additional Terms of Service](https://antigravity.google/terms) (section 6: supported unmodified harness use is permitted; credential reuse outside the runtime, bypass, raw proxying, and entitlement pooling are prohibited) |
| Gemini CLI | Google | [Gemini CLI terms and privacy](https://www.geminicli.com/docs/resources/tos-privacy) (directly accessing the services behind Gemini CLI with third-party software, such as reusing its OAuth, violates the terms) |
| Qwen Code | Alibaba (Qwen) | [Qwen Code terms and privacy](https://github.com/QwenLM/qwen-code/blob/main/docs/users/support/tos-privacy.md), [Qwen Terms of Service](https://qwen.ai/termsservice) |
| Kimi Code | Moonshot AI | No general terms page is published for Kimi Code. Its [membership rules](https://www.kimi.com/code/docs/kimi-code/membership.html) share one quota across devices and say that spoofing the client User-Agent violates them. |
| OpenCode | Anomaly | [OpenCode Terms of Service](https://opencode.ai/legal/terms-of-service) (MIT-licensed CLI invoked over official `opencode acp`; PwrAgent supplies only operator-configured third-party provider endpoints and API keys via ephemeral process environment variables). |

Add a row when PwrAgent ships a new harness. Link only a page on the vendor's own site; if the vendor publishes none, say so.

## Harness selection for third-party providers

Prefer a vendor's first-party harness whenever one exists:

- **Codex** for OpenAI models
- **Claude Code** for Anthropic models
- **Grok Build** (`acp:grok`) for xAI models
- **Kimi Code** (`acp:kimi`) for Moonshot Kimi models
- **Qwen Code** (`acp:qwen`) for Alibaba Qwen models
- **Antigravity** (`acp:antigravity`) and **Gemini CLI** (`acp:gemini`) for Google models

For third-party, multi-model, or OpenAI-compatible inference providers that do not ship their own first-party coding harness — including **Refuseless** (`api.refuseless.com`), **Abliteration.ai**, **MathOS** (`os.openmathmodel.org`), and similar gateways — prefer **OpenCode via ACP** (`acp:opencode`, using `POST /v1/chat/completions`) rather than routing them through Codex:

- Many open-weight thinking models (especially DeepSeek V4.1 Flash/Pro) require `reasoning_content` to be replayed on every tool-call round over `/v1/chat/completions`. Stateless `/v1/responses` translators such as Refuseless do not store `previous_response_id` and return thinking summaries with `encrypted_content: null`, which Codex cannot replay — causing the model to restart its reasoning from scratch on every tool call.
- OpenCode natively speaks `POST /v1/chat/completions` through `@ai-sdk/openai-compatible` and preserves `reasoning_content` across tool-call turns via `interleaved: { field: "reasoning_content" }`. PwrAgent stages a secret-free OpenCode config in a private temporary directory and passes operator API keys solely through ephemeral process environment variables, never in workspace files, SQLite records, or transcripts.
- Operators do **not** need an OpenCode login or subscription to run multiple third-party providers through OpenCode: every configured OpenAI-compatible provider and eligible standalone API key vault entry (`mathos`, `openrouter`, or `custom` with `baseUrl`) is emitted into the staged `opencode.json` (with models populated from `GET /models` discovery when not explicitly listed), and surfaces in PwrAgent pickers and thread chips as **`OC <name>`** (for example, `OC Refuseless`, `OC MathOS`).
- PwrAgent prepends its bundled `rg` (ripgrep) directory onto `PATH` for `acp:opencode` so OpenCode uses the bundled ripgrep without downloading its own binary, stages an ephemeral Token Miser plugin (`tool.execute.before` / `tool.execute.after` on `bash` via the loopback hook bridge) for automatic bounded command reduction, and enables managed reviews and concurrent `session/prompt` mid-turn steering.
- A local provider (`local = true`, a Bonsai bridge, or a loopback `base_url`; `isLocalCodexModelProvider`) usually serves one request at a time from one prompt cache, so any side request waits behind the turn and evicts its cache. Helper work never runs on one: `acpModelMayRunOnLocalProvider` sends an OpenCode thread's title to the Codex title helper (or keeps the prompt-derived title) and its task monitors to the Helper model, also when the model is not known yet and OpenCode runs a local provider (the agent would pick its default). A standalone `custom` vault entry with a loopback base URL is local too (`isLocalOpenCodeVaultProvider`): callers pass the classified vault providers (`classifyOpenCodeVaultProviderEndpoints`) as `vaultProviders`. Settings and the thread transport both size local models through `probeLocalContextWindows` and `probeLocalVaultContextWindows`. While any local provider runs on OpenCode, the staged config sets `agent.title.disable` (OpenCode 1.19.6 otherwise titles every session on that session's model) and gives the provider's models a `limit`: `context_window_cap`, else llama.cpp's `GET /props` `n_ctx`, else 65,536. Without a `limit` OpenCode sends no `usage_update`, so the thread has no context indicator, and it never compacts before the server refuses the request. Agents read the operator-facing version in the bundled `provider-tuning` skill.
- Non-OpenAI providers do not implement OpenAI's native Responses `tool_search` items. When Codex must be used with a custom provider, PwrAgent automatically routes non-Bonsai providers without verified native `supports_search_tool` through its Portable Code Mode discovery transport (`usesPortableCodexToolDiscovery` in `packages/shared/src/codex-model-providers.ts`) so MCP tool schemas stay deferred instead of inlining hundreds of thousands of tokens on Turn 1.
- On Refuseless specifically: Responses/chat `reasoning.effort` only accepts `off`, `low`, `high`, and `max` (`medium`, `xhigh`, `minimal`, and `ultra` return HTTP 400); only DeepSeek IDs and `qwen4-35b-abliterated` accept `off`; GLM, Kimi, and MiniMax require at least `low`. Prefix caching is short-lived and best-effort, and `prompt_cache_key` exists only on `/v1/chat/completions`. If Codex is unavoidable with DeepSeek on Refuseless, set reasoning effort to `off` for tool-heavy loops.
