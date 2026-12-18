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

## Managed local setup on Apple Silicon

The managed local setup downloads a pinned model and llama.cpp release only
after an operator confirms in AI Providers → Embeddings. The owner verifies
the archive, extracted runtime, and weights before activation, and starts the
saved installation without a network request on subsequent launches. It
waits for the child to bind an ephemeral loopback port, verifies that access
requires the child key, and requests a synthetic vector of the pinned width
before publishing the provider. For manual providers, configure the server
address and model as before.

The pins are Unsloth's 67,582,560-byte BGE Small English v1.5 F16 GGUF (MIT)
and ggml-org's 17,775,148-byte llama.cpp b13435 arm64 macOS archive (MIT).
The latter's upstream license is retained when extracted. No weights or
runtime binaries are bundled in the desktop or Outpost builds.
[Model and license](https://huggingface.co/unsloth/bge-small-en-v1.5-GGUF)
and [runtime release](https://github.com/ggml-org/llama.cpp/releases/tag/b13435).

The small local retrieval check uses 17 synthetic documents and 12 labeled
queries spanning English memories, exact names, code symbols, and longer
chunks. All queries have one labeled target. Rankings are cosine similarity
only. The measurements use the pinned b13435 runtime on an Apple M5 Max with
64 GB unified memory and two server threads. Launch time includes one
successful embedding. The repeat launches are on the same host and may reuse
OS caches. Warm throughput is the median of five passes of 12 short documents
in batches of four. RSS is sampled process resident memory and does not
measure total unified memory or GPU allocation.

| Model | Hit@1 | Hit@3 | MRR | Launch to validated response | Warm documents/s | Maximum warm RSS sample |
| --- | ---: | ---: | ---: | --- | ---: | ---: |
| BGE Small English v1.5 F16 | 10/12 | 12/12 | 0.917 | 0.231 s, 0.116 s, 0.173 s | 241.14 | 184.8 MiB |
| Qwen3-Embedding-0.6B Q8_0 | 11/12 | 12/12 | 0.958 | 0.593 s, 0.220 s, 0.228 s | 94.56 | 818.9 MiB |

These are sequential runs. The first standalone BGE launch took 7.653 s and
the next two took 0.178 s and 0.183 s. The paired launches used cached weights,
so their first-process measurements do not represent a cold machine or first
model download. The harness requested offload and did not verify which
layers executed on Metal. The fixture is small, and its rates apply to its
short inputs rather than full-corpus indexing.

BGE is the first managed model. It put all 12 relevant results in the top
three, with one fewer first-place result than Qwen. In this run, it embedded
short documents about 2.55 times as fast, used about 23% of Qwen's sampled
warm RSS, and requires about 11% of the model download. Its 512-token input
limit matters for longer text. The manual Qwen preset remains available.

To reproduce with existing GGUFs, run
\`python3 scripts/embedding-local-eval.py --llama-server PATH --bge PATH --qwen PATH\`.
The script emits each query's rank and performance samples without contacting
a hosted inference service.
