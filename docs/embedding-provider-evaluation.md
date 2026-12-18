# Embedding provider evaluation

PwrAgent's owner service exposes one selected encoder at a time. Desktop and
Outpost use the same provider and permission checks. The consumer contract
lives in `@pwragent/shared/embeddings`, and the owner port is available as
`OwnerServices.embeddings`. For each dataset, keep the returned
`space.id` with the vectors. Use that ID as `expectedSpaceId` whenever
adding documents or querying the dataset. Changing an alias's weights,
quantization, pooling, or other server-side behavior requires a new
configuration version, even when the endpoint and dimensions stay the same.

## Candidates

These are vendor prices, model files, and benchmark results as reviewed in
December 2026. The GGUF sizes describe the weights on disk. Runtime memory
also includes the runtime, context, and backend buffers. Hosted execution
requires no local weights and includes network and service queue latency.
Warm local calls avoid that network path. Cold local calls include model
load, and the 4B model has more weights to load and process.

| Encoder | Input cost per million tokens | Local weights | Dimensions | Published quality and license |
| --- | ---: | ---: | ---: | --- |
| OpenAI text-embedding-3-small | $0.02 | Hosted | 1,536 default | OpenAI reports 62.3 on its MTEB evaluation. Available under API terms. [Model and price](https://developers.openai.com/api/docs/models/text-embedding-3-small), [evaluation](https://developers.openai.com/api/docs/guides/embeddings) |
| BGE-M3 via OpenRouter | $0.01 listed | Hosted | 1,024 | General multilingual dense retrieval. MIT weights. [API provider](https://openrouter.ai/baai/bge-m3), [model card](https://huggingface.co/BAAI/bge-m3) |
| Qwen3 Embedding 8B via OpenRouter | $0.01 listed | Hosted | Up to 4,096 | Qwen reports 69.44 on the MTEB English v2 retrieval subset. Apache-2.0 weights. [API provider](https://openrouter.ai/qwen/qwen3-embedding-8b), [model card](https://huggingface.co/Qwen/Qwen3-Embedding-8B) |
| Qwen3 Embedding 0.6B on llama.cpp | No service fee | 639 MB Q8_0 | 1,024 | Qwen reports 61.83 on the MTEB English v2 retrieval subset. Apache-2.0 weights. [Model card](https://huggingface.co/Qwen/Qwen3-Embedding-0.6B), [GGUF files](https://huggingface.co/Qwen/Qwen3-Embedding-0.6B-GGUF/tree/main) |
| Qwen3 Embedding 4B on llama.cpp | No service fee | 2.5 GB Q4_K_M | 2,560 | Qwen reports 68.46 on the MTEB English v2 retrieval subset. Apache-2.0 weights. [Model card](https://huggingface.co/Qwen/Qwen3-Embedding-4B), [GGUF files](https://huggingface.co/Qwen/Qwen3-Embedding-4B-GGUF/tree/main) |

The published scores use different benchmark and precision settings. The
0.6B model is the smaller local baseline and the 4B model is the local quality
candidate. Both Qwen GGUF cards use last-token pooling with llama.cpp. The
model cards format a query as an instruction followed by a newline and
`Query:`, then the query text. Retrieval documents are unprefixed in the
cards. [0.6B GGUF model card](https://huggingface.co/Qwen/Qwen3-Embedding-0.6B-GGUF),
[4B GGUF model card](https://huggingface.co/Qwen/Qwen3-Embedding-4B-GGUF)

PwrSuiteLab reported Flint and Bonsai chat runtimes and a Clef-flash decision
runtime. Clef serves System One classifications. The configured catalog had no
dedicated embedding encoder. The M5 Max has an installed Darwin arm64
`llama-server` 1.1.1 that supports an OpenAI-compatible embedding route when
launched with encoder weights. The PwrAgent local provider can also use
Ollama's OpenAI-compatible route on loopback. For a local-only Ollama server,
disable its cloud features. [Clef](https://blog.cloudflare.com/clef-decision-models/),
[llama.cpp server](https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md),
[Ollama interoperability](https://docs.ollama.com/api/openai-compatibility),
[Ollama local-only mode](https://docs.ollama.com/faq#how-do-i-disable-ollamas-cloud-features)

## Synthetic comparison cases

Score the expected document against all candidates with cosine similarity.
Record top-1 accuracy and mean reciprocal rank. Measure warm query and
document-batch p50 and p95 separately from first request after server start.
For local runs, also record peak process footprint and backend allocations at
the same context limit and batch size. Keep the model revision, format,
pooling, and prefixes with every sample.

| Query | Expected document |
| --- | --- |
| Why can two dispatchers start the same job? | `claimJob` updates a pending row and checks the affected-row count inside one transaction. |
| Which test catches disk writes when we only read credentials? | The write budget wraps a vault lookup plus a successful and rejected API call and counts SQLite commits. |
| What runs after the debounce is cancelled? | `cancelSearch` aborts the pending request and ignores any later result before updating the view. |
| Can we change the deployment URL while keeping the old token? | The credential record pins an origin. A hostname change requires a key approved for the new origin. |
| What needs to happen before the rollout can move to the next stage? | The synthetic Fleet rollout has completed the canary and is waiting for the release review to approve the next tier. |
| How is the existing project branch preserved during review? | The review uses a detached checkout pinned to the candidate commit, leaving the named branch in its original checkout. |

Use confusing negatives such as a deduplicated UI notification, a schema
migration that writes credentials, a render debounce, a URL path change on
the same origin, a completed rollout, and a checkout that moves a named
branch. Run the same labeled corpus against each embedding space independently.
The implementation tests use fabricated provider responses. Live retrieval
quality, inference latency, and peak runtime memory remain unmeasured until
an operator opts in to model downloads or hosted requests.
