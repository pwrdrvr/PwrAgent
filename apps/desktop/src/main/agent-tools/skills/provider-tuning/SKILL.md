---
name: provider-tuning
description: Use when a local or self-hosted model (llama.cpp, Ollama, vLLM, LM Studio) runs through PwrAgent and turns are slow, stall, overflow the context, show no context indicator, or receive side requests. Not when choosing a hosted model.
---

# Tuning a local model provider

A local inference server usually runs one request at a time from one prompt
cache. Every extra request on it waits behind the thread's turn and then
evicts that cache, so the next turn reprocesses its whole prompt. Keep side
work off the local model and give OpenCode the server's real context size.

## Where the settings live

Providers are PwrAgent settings, not harness files. Change them in Settings →
AI Providers, or propose the change to the operator. Edit the profile file
yourself only when the operator asks you to:
`~/.pwragent/profiles/<profile>/config.toml` (under `PWRAGENT_HOME` when set).

```toml
[[models.codex.providers]]
id = "flint"
name = "Flint"
base_url = "http://127.0.0.1:18081/v1"
local = true                  # a server on hardware the operator owns
context_window_cap = 65536    # optional: "Context cap (tokens)" in Settings
harnesses = ["opencode"]      # optional: which harnesses run this provider

[[models.codex.provider_model_metadata]]
provider = "flint"
base_url = "http://127.0.0.1:18081/v1"
model = "flint"
context_window = 65536        # optional per-model window
supports_image = false        # the model cannot read images
```

A provider counts as local when `local = true`, when it is a Bonsai bridge,
or when `base_url` is a loopback address (`localhost`, `127.x`, `::1`). A
server on another machine on the LAN needs `local = true`. A server saved
only as a `custom` API key counts as local when its base URL is loopback;
such a key cannot be marked local, so add a LAN server as a provider.

## What PwrAgent already does for a local provider

- Thread titles and task monitors never run on the local model. A thread on
  it is named by the Codex title helper, or keeps its prompt-derived title
  when Codex is unavailable. Its monitors run on the Helper model on Codex.
- Token Miser helpers run only on Codex, Claude, or Grok models.
- OpenCode's own hidden `title` agent is turned off for the OpenCode process
  while any local provider runs on OpenCode. PwrAgent names threads itself.
- OpenCode budgets the provider's models against a context limit: the
  `context_window_cap`, else the size the server reports at `GET /props`
  (llama.cpp's `default_generation_settings.n_ctx`), else 65536. With a
  limit OpenCode compacts before the server refuses a request, and reports
  the window to PwrAgent, which shows the thread's context indicator.

## Do not edit

- PwrAgent's generated OpenCode config. It sits in a temp directory and is
  rebuilt every time PwrAgent starts OpenCode; edits there are lost.
- Global harness files such as `~/.config/opencode/opencode.json` to work
  around PwrAgent settings. OpenCode merges that file into every session,
  including the operator's own terminal sessions.

## Diagnosing a slow or stalled local turn

1. Ask the server what it serves: `curl -s http://127.0.0.1:<port>/props`
   (llama.cpp) for `total_slots` and `default_generation_settings.n_ctx`, and
   `/slots` for whether a slot is busy. One slot means every other request
   waits.
2. Read the server log for its request sequence. In llama.cpp, a small
   `f_keep` on `selected slot by LCP similarity` means the cache was evicted
   by a different prompt; `exceeds the available context size` means the
   provider's context limit is missing or too large.
3. A turn whose GPU goes idle while the thread shows a running command is
   waiting on a shell tool, not on the model. OpenCode stops a shell command
   at its timeout and the turn continues.
4. Configure the smaller of the server's `n_ctx` and the window the model
   handles well. Only llama.cpp reports its window at `/props`; for Ollama,
   LM Studio and vLLM, set `context_window_cap` to the window the server
   actually serves (for example Ollama's `num_ctx`), or OpenCode budgets
   against 65536 and the server truncates or refuses the prompt. llama.cpp splits its `-c` context across `--parallel`
   slots; `/props` reports the per-slot size, which is what one request gets.
5. Images: set `supports_image = false` for a text-only model so OpenCode
   does not send it image input it cannot read.
